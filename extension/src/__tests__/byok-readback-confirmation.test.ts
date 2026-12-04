import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BYOK_CLEAR_FAILED_MESSAGE,
  BYOK_CLEAR_NOT_REMOVED_MESSAGE,
  BYOK_SAVE_EMPTY_NOT_REMOVED_MESSAGE,
  BYOK_SAVE_FAILED_MESSAGE,
  BYOK_SAVE_NOT_CONFIRMED_MESSAGE,
  BYOK_SECRETS_KEY,
  BYOK_STATE_UNCERTAIN_MESSAGE,
  BYOK_TRANSITIONS_KEY,
  clearMemoryCacheForTests,
  getActiveByokOpIdsForTests,
  handleBatchRatings,
  handleRuntimeMessage,
  initBackgroundListeners,
  purgeLegacyByokFields,
  SETTINGS_KEY,
} from "../background";
import {
  ByokStorageNotConfirmedError,
  clearByokSecrets,
  readByokSecretsStatus,
  saveByokSecrets,
  verifyByokStorageEntry,
} from "../byok";
import {
  BYOK_CLEARED_STATUS_TEXT,
  byokFormHoldsUserInputForTests,
  resetByokFormStateForTests,
  submitByokClearFromForm,
  submitByokSaveFromForm,
  type ByokFormView,
} from "../popup";
import type { ByokTransitionRecord, RuntimeRequest, RuntimeResponse } from "../types";
import { DEFAULT_GEMINI_MODEL } from "../types";

const RUNTIME_ID = "kbpceplfigpjpddnhflkjilflecghfnj";
const POPUP_SENDER = { id: RUNTIME_ID, url: `chrome-extension://${RUNTIME_ID}/popup.html` };

/** Pre-v1.2 entries still holding the removed TwitterAPI.io key (no Gemini key / with one). */
const LEGACY_TW_ONLY = { geminiApiKey: "", geminiModel: DEFAULT_GEMINI_MODEL, twitterApiIoKey: "tw-secret-only-1234" };
const FULL = { geminiApiKey: "gm-secret-full-5678", geminiModel: "gemini-2.5-pro" };
const LEGACY_FULL = { ...FULL, twitterApiIoKey: "tw-secret-full-9012" };
/** No Gemini key, custom model only: a present entry whose status is still "absent". */
const MODEL_ONLY = { geminiApiKey: "", geminiModel: "gemini-2.5-pro" };
const SECRET_VALUES = [LEGACY_TW_ONLY.twitterApiIoKey, FULL.geminiApiKey, LEGACY_FULL.twitterApiIoKey];
const formOf = (v: { geminiApiKey: string; geminiModel: string }) => ({
  geminiApiKey: v.geminiApiKey,
  geminiModel: v.geminiModel,
});

const originalChrome = (globalThis as { chrome?: unknown }).chrome;

function makeChrome(initialLocal: Record<string, unknown> = {}) {
  const local = new Map<string, unknown>(Object.entries(initialLocal));
  const sync = new Map<string, unknown>([
    [SETTINGS_KEY, { apiBaseUrl: "https://x-worth-read.vercel.app", followedTags: [], blockedTags: [], autoCollectFromFeed: true }],
  ]);
  const area = (store: Map<string, unknown>) => ({
    get: vi.fn(async (key?: string | string[]) => {
      const keys = key === undefined ? Array.from(store.keys()) : Array.isArray(key) ? key : [key];
      const out: Record<string, unknown> = {};
      for (const k of keys) if (store.has(k)) out[k] = store.get(k);
      return out;
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(items)) store.set(k, v);
    }),
    remove: vi.fn(async (key: string | string[]) => {
      for (const k of Array.isArray(key) ? key : [key]) store.delete(k);
    }),
  });
  const tabsSend = vi.fn(async () => undefined);
  const chromeMock = {
    storage: {
      local: { ...area(local), setAccessLevel: vi.fn(async () => undefined) },
      sync: area(sync),
      onChanged: { addListener: vi.fn() },
    },
    runtime: { id: RUNTIME_ID },
    tabs: { query: vi.fn(async () => [{ id: 4, url: "https://x.com/home" }]), sendMessage: tabsSend },
    action: { setBadgeText: vi.fn(async () => undefined) },
  };
  (globalThis as { chrome?: unknown }).chrome = chromeMock;
  return { local, chromeMock, tabsSend };
}

type ChromeMock = ReturnType<typeof makeChrome>["chromeMock"];

/** remove() of the BYOK entry throws; other keys behave normally. */
function failByokRemove(chromeMock: ChromeMock, local: Map<string, unknown>, deleteAnyway = false) {
  chromeMock.storage.local.remove.mockImplementation(async (key: string | string[]) => {
    const keys = Array.isArray(key) ? key : [key];
    if (keys.includes(BYOK_SECRETS_KEY)) {
      if (deleteAnyway) local.delete(BYOK_SECRETS_KEY);
      throw new Error("IO error while removing");
    }
    for (const k of keys) local.delete(k);
  });
}

/** remove() of the BYOK entry resolves but does not delete it. */
function noopByokRemove(chromeMock: ChromeMock, local: Map<string, unknown>) {
  chromeMock.storage.local.remove.mockImplementation(async (key: string | string[]) => {
    for (const k of Array.isArray(key) ? key : [key]) if (k !== BYOK_SECRETS_KEY) local.delete(k);
  });
}

/** set() of the BYOK entry resolves but stores `tamper(value)` instead. */
function tamperByokSet(
  chromeMock: ChromeMock,
  local: Map<string, unknown>,
  tamper: (v: Record<string, unknown>) => unknown
) {
  chromeMock.storage.local.set.mockImplementation(async (items: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(items)) {
      if (k === BYOK_SECRETS_KEY) {
        const t = tamper({ ...(v as Record<string, unknown>) });
        if (t !== undefined) local.set(k, t);
      } else {
        local.set(k, v);
      }
    }
  });
}

const workerSend = (req: RuntimeRequest) =>
  handleRuntimeMessage(req, vi.fn() as never, POPUP_SENDER);

const clearMsg = () => workerSend({ type: "CLEAR_BYOK_SECRETS" });
const saveMsg = (secrets: { geminiApiKey: string; geminiModel: string }) =>
  workerSend({ type: "SAVE_BYOK_SECRETS", ...formOf(secrets) });

function makeForm(values: { geminiApiKey: string; geminiModel: string }): ByokFormView {
  return {
    geminiApiKey: { value: values.geminiApiKey },
    geminiModel: { value: values.geminiModel },
    status: { textContent: "", style: { color: "" } },
  };
}

function formValues(form: ByokFormView) {
  return {
    geminiApiKey: form.geminiApiKey.value,
    geminiModel: form.geminiModel.value,
  };
}

const persistedRecords = (local: Map<string, unknown>) =>
  Object.values((local.get(BYOK_TRANSITIONS_KEY) ?? {}) as Record<string, ByokTransitionRecord>);

function expectNoSecretLeak(res: unknown) {
  const text = JSON.stringify(res);
  for (const secret of SECRET_VALUES) expect(text).not.toContain(secret);
}

/** The popup never wrote / removed storage.local: every call came from the worker under test. */
function expectPopupNeverWrote(chromeMock: ChromeMock, sendsToWorker: boolean) {
  if (!sendsToWorker) {
    expect(chromeMock.storage.local.set).not.toHaveBeenCalled();
    expect(chromeMock.storage.local.remove).not.toHaveBeenCalled();
  }
}

afterEach(() => {
  clearMemoryCacheForTests();
  resetByokFormStateForTests();
  vi.restoreAllMocks();
  if (originalChrome === undefined) delete (globalThis as { chrome?: unknown }).chrome;
  else (globalThis as { chrome?: unknown }).chrome = originalChrome;
});

// ---------------------------------------------------------------------------
// Scenario 1: only a (legacy) TwitterAPI.io key stored, storage.local.remove throws
// ---------------------------------------------------------------------------

describe("SCENARIO-1: legacy TwitterAPI.io-only entry, CLEAR with storage.local.remove throwing", () => {
  it("worker: ok:false BYOK_CLEAR_FAILED (never a false success), entry kept, no secret echoed", async () => {
    const { local, chromeMock } = makeChrome({ [BYOK_SECRETS_KEY]: LEGACY_TW_ONLY });
    failByokRemove(chromeMock, local);

    // Gemini key empty: the status alone used to say "absent" (-> false success).
    expect(await readByokSecretsStatus()).toMatchObject({ state: "absent", entryPresent: true });

    const res = await clearMsg();
    expect(res).toEqual({ ok: false, error: "BYOK_CLEAR_FAILED", message: BYOK_CLEAR_FAILED_MESSAGE });
    expectNoSecretLeak(res);
    expect(local.get(BYOK_SECRETS_KEY)).toEqual(LEGACY_TW_ONLY);
    expect(getActiveByokOpIdsForTests()).toEqual([]);
    // Determinate state (no Gemini key either way): record released, BYOK mode
    // judgement unchanged (public mode, as before the clear).
    expect(local.has(BYOK_TRANSITIONS_KEY)).toBe(false);
  });

  it("worker: remove throws even though the entry vanished -> still ok:false (a throwing remove is never success)", async () => {
    const { local, chromeMock } = makeChrome({ [BYOK_SECRETS_KEY]: LEGACY_TW_ONLY });
    failByokRemove(chromeMock, local, true);
    expect(await clearMsg()).toEqual({ ok: false, error: "BYOK_CLEAR_FAILED", message: BYOK_CLEAR_FAILED_MESSAGE });
    expect(local.has(BYOK_SECRETS_KEY)).toBe(false);
  });

  it("primitive: clearByokSecrets rejects when remove throws", async () => {
    const { local, chromeMock } = makeChrome({ [BYOK_SECRETS_KEY]: LEGACY_TW_ONLY });
    failByokRemove(chromeMock, local);
    await expect(clearByokSecrets()).rejects.toThrow("IO error while removing");
  });

  it("popup -> worker: shows the error, keeps every input, never says 'cleared'", async () => {
    const { local, chromeMock } = makeChrome({ [BYOK_SECRETS_KEY]: LEGACY_TW_ONLY });
    failByokRemove(chromeMock, local);
    const typed = { geminiApiKey: "", geminiModel: "gemini-2.5-pro" };
    const form = makeForm(typed);

    const res = await submitByokClearFromForm(form, workerSend);
    expect(res.ok).toBe(false);
    expect(formValues(form)).toEqual(typed);
    expect(form.status.textContent).toBe(BYOK_CLEAR_FAILED_MESSAGE);
    expect(form.status.textContent).not.toBe(BYOK_CLEARED_STATUS_TEXT);
    expect(form.status.style.color).toBe("#DC2626");
    // Storage change events must not reload (wipe) the inputs afterwards.
    expect(byokFormHoldsUserInputForTests()).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Scenario 2: remove resolves but the entry is still there
// ---------------------------------------------------------------------------

describe("SCENARIO-2: CLEAR where remove does not error but the read-back still finds the entry", () => {
  for (const [label, stored] of [
    ["legacy TwitterAPI.io key only", LEGACY_TW_ONLY],
    ["model only", MODEL_ONLY],
    ["with a Gemini key", FULL],
  ] as const) {
    it(`worker (${label}): ok:false BYOK_CLEAR_FAILED with the 'still present' message`, async () => {
      const { local, chromeMock, tabsSend } = makeChrome({ [BYOK_SECRETS_KEY]: stored });
      noopByokRemove(chromeMock, local);

      const res = await clearMsg();
      expect(res).toEqual({ ok: false, error: "BYOK_CLEAR_FAILED", message: BYOK_CLEAR_NOT_REMOVED_MESSAGE });
      expectNoSecretLeak(res);
      expect(local.get(BYOK_SECRETS_KEY)).toEqual(stored);
      // Broadcast follows the real (re-read) state, never the failed intent.
      expect(tabsSend).toHaveBeenLastCalledWith(4, {
        type: "SETTINGS_UPDATED",
        hasByokKey: stored.geminiApiKey.length > 0,
      });
      await expect(clearByokSecrets()).rejects.toBeInstanceOf(ByokStorageNotConfirmedError);
    });

    it(`popup -> worker (${label}): error shown, inputs kept`, async () => {
      const { local, chromeMock } = makeChrome({ [BYOK_SECRETS_KEY]: stored });
      noopByokRemove(chromeMock, local);
      const form = makeForm(stored);
      const res = await submitByokClearFromForm(form, workerSend);
      expect(res.ok).toBe(false);
      expect(formValues(form)).toEqual(formOf(stored));
      expect(form.status.textContent).toBe(BYOK_CLEAR_NOT_REMOVED_MESSAGE);
    });
  }

  it("Gemini key still present after a failed clear: public batch lookups stay blocked", async () => {
    const { local, chromeMock } = makeChrome({ [BYOK_SECRETS_KEY]: FULL });
    noopByokRemove(chromeMock, local);
    expect(await clearMsg()).toMatchObject({ ok: false, error: "BYOK_CLEAR_FAILED" });
    const fetchSpy = vi.fn();
    await handleBatchRatings(["2126661354790790901"], fetchSpy as never);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("entry replaced by a model-only remnant (Gemini key gone) is still a failed clear", async () => {
    const { local, chromeMock } = makeChrome({ [BYOK_SECRETS_KEY]: FULL });
    chromeMock.storage.local.remove.mockImplementation(async (key: string | string[]) => {
      for (const k of Array.isArray(key) ? key : [key]) {
        if (k === BYOK_SECRETS_KEY) local.set(k, { ...FULL, geminiApiKey: "" });
        else local.delete(k);
      }
    });
    expect(await clearMsg()).toEqual({ ok: false, error: "BYOK_CLEAR_FAILED", message: BYOK_CLEAR_NOT_REMOVED_MESSAGE });
  });

  it("read-back itself fails after remove: ok:false BYOK_STATE_UNCERTAIN, record kept as uncertain (fail closed)", async () => {
    const { local, chromeMock } = makeChrome({ [BYOK_SECRETS_KEY]: LEGACY_TW_ONLY });
    const realGet = chromeMock.storage.local.get.getMockImplementation()!;
    let broken = false;
    chromeMock.storage.local.remove.mockImplementation(async (key: string | string[]) => {
      for (const k of Array.isArray(key) ? key : [key]) local.delete(k);
      broken = true;
    });
    chromeMock.storage.local.get.mockImplementation(async (key?: string | string[]) => {
      if (broken && key === BYOK_SECRETS_KEY) throw new Error("read failed");
      return realGet(key);
    });
    expect(await clearMsg()).toEqual({
      ok: false,
      error: "BYOK_STATE_UNCERTAIN",
      message: BYOK_STATE_UNCERTAIN_MESSAGE,
    });
    expect(persistedRecords(local)).toEqual([expect.objectContaining({ op: "clear", state: "uncertain" })]);
    const fetchSpy = vi.fn();
    await handleBatchRatings(["2126661354790790902"], fetchSpy as never);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("baseline: a real removal of a legacy TwitterAPI.io-only entry is confirmed by read-back", async () => {
    const { local } = makeChrome({ [BYOK_SECRETS_KEY]: LEGACY_TW_ONLY });
    const form = makeForm({ geminiApiKey: "", geminiModel: "gemini-2.5-pro" });
    expect(await submitByokClearFromForm(form, workerSend)).toEqual({ ok: true, acknowledged: true, hasByokKey: false });
    expect(local.has(BYOK_SECRETS_KEY)).toBe(false);
    expect(formValues(form)).toEqual({ geminiApiKey: "", geminiModel: "" });
    expect(form.status.textContent).toBe(BYOK_CLEARED_STATUS_TEXT);
    expect(byokFormHoldsUserInputForTests()).toBe(false);
    expect(await readByokSecretsStatus()).toMatchObject({ state: "absent", entryPresent: false });
  });
});

// ---------------------------------------------------------------------------
// Scenario 3: SAVE where set does not error but the read-back differs
// ---------------------------------------------------------------------------

describe("SCENARIO-3: SAVE where the read-back does not match the submitted values", () => {
  const fieldCases: Array<[string, (v: Record<string, unknown>) => unknown]> = [
    ["geminiApiKey differs", (v) => ({ ...v, geminiApiKey: "gm-other-value-0000" })],
    ["geminiModel differs", (v) => ({ ...v, geminiModel: "gemini-2.5-flash-lite" })],
    ["legacy twitterApiIoKey left behind", (v) => ({ ...v, twitterApiIoKey: "tw-other-value-0000" })],
    ["extra field", (v) => ({ ...v, injected: "x" })],
  ];

  for (const [label, tamper] of fieldCases) {
    it(`worker (${label}): ok:false BYOK_SAVE_FAILED with the 'read-back mismatch' message`, async () => {
      const { local, chromeMock } = makeChrome();
      tamperByokSet(chromeMock, local, tamper);
      const res = await saveMsg(FULL);
      expect(res).toEqual({ ok: false, error: "BYOK_SAVE_FAILED", message: BYOK_SAVE_NOT_CONFIRMED_MESSAGE });
      expectNoSecretLeak(res);
      expect(getActiveByokOpIdsForTests()).toEqual([]);
    });
  }

  for (const [label, tamper] of [
    ["Gemini key emptied", (v: Record<string, unknown>) => ({ ...v, geminiApiKey: "" })],
    ["non-object value", () => "corrupted"],
    ["nothing stored", () => undefined],
  ] as const) {
    it(`worker (${label}): Gemini key requested but read-back has none -> ok:false, 'uncertain' keeps public lookups blocked`, async () => {
      const { local, chromeMock } = makeChrome();
      tamperByokSet(chromeMock, local, tamper);
      const res = await saveMsg(FULL);
      expect(res).toEqual({ ok: false, error: "BYOK_SAVE_FAILED", message: BYOK_SAVE_FAILED_MESSAGE });
      expectNoSecretLeak(res);
      expect(persistedRecords(local)).toEqual([expect.objectContaining({ op: "save", state: "uncertain" })]);
      const fetchSpy = vi.fn();
      await handleBatchRatings(["2126661354790790903"], fetchSpy as never);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  }

  it("worker: model-only save where set silently stores nothing -> ok:false (entry missing)", async () => {
    const { local, chromeMock } = makeChrome();
    tamperByokSet(chromeMock, local, () => undefined);
    expect(await saveMsg(MODEL_ONLY)).toEqual({
      ok: false,
      error: "BYOK_SAVE_FAILED",
      message: BYOK_SAVE_NOT_CONFIRMED_MESSAGE,
    });
    expect(local.has(BYOK_SECRETS_KEY)).toBe(false);
  });

  it("worker: all-empty save (= remove the entry) where the entry is still there -> ok:false", async () => {
    const { local, chromeMock } = makeChrome({ [BYOK_SECRETS_KEY]: LEGACY_TW_ONLY });
    noopByokRemove(chromeMock, local);
    const res = await saveMsg({ geminiApiKey: "", geminiModel: "" });
    expect(res).toEqual({ ok: false, error: "BYOK_SAVE_FAILED", message: BYOK_SAVE_EMPTY_NOT_REMOVED_MESSAGE });
    expect(local.get(BYOK_SECRETS_KEY)).toEqual(LEGACY_TW_ONLY);
  });

  it("primitive: saveByokSecrets reports NOT_CONFIRMED on a field mismatch", async () => {
    const { local, chromeMock } = makeChrome();
    tamperByokSet(chromeMock, local, (v) => ({ ...v, geminiModel: "gemini-2.5-flash-lite" }));
    expect(await saveByokSecrets(FULL)).toEqual({
      ok: false,
      message: BYOK_SAVE_NOT_CONFIRMED_MESSAGE,
      reason: "NOT_CONFIRMED",
    });
  });

  it("popup -> worker: save mismatch shows the error and keeps every typed input", async () => {
    const { local, chromeMock } = makeChrome();
    tamperByokSet(chromeMock, local, (v) => ({ ...v, geminiModel: "gemini-2.5-flash-lite" }));
    const form = makeForm(FULL);
    const res = await submitByokSaveFromForm(form, FULL.geminiModel, workerSend);
    expect(res).toMatchObject({ ok: false, error: "BYOK_SAVE_FAILED" });
    expect(formValues(form)).toEqual(FULL);
    expect(form.status.textContent).toBe(BYOK_SAVE_NOT_CONFIRMED_MESSAGE);
    expect(form.status.style.color).toBe("#DC2626");
    expect(byokFormHoldsUserInputForTests()).toBe(true);
  });

  it("popup -> worker: all-empty save not removed shows the error and keeps the inputs", async () => {
    const { local, chromeMock } = makeChrome({ [BYOK_SECRETS_KEY]: LEGACY_TW_ONLY });
    noopByokRemove(chromeMock, local);
    const typed = { geminiApiKey: "", geminiModel: "" };
    const form = makeForm(typed);
    const res = await submitByokSaveFromForm(form, DEFAULT_GEMINI_MODEL, workerSend);
    expect(res.ok).toBe(false);
    expect(formValues(form)).toEqual(typed);
    expect(form.status.textContent).toBe(BYOK_SAVE_EMPTY_NOT_REMOVED_MESSAGE);
  });

  it("baseline: an exact read-back confirms the save (model-only and full)", async () => {
    const { local } = makeChrome();
    expect(await saveMsg(MODEL_ONLY)).toEqual({ ok: true, acknowledged: true, hasByokKey: false });
    expect(local.get(BYOK_SECRETS_KEY)).toEqual(MODEL_ONLY);
    expect(await saveMsg(FULL)).toEqual({ ok: true, acknowledged: true, hasByokKey: true });
    expect(local.get(BYOK_SECRETS_KEY)).toEqual(FULL);
    expect(local.has(BYOK_TRANSITIONS_KEY)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Popup failure handling with a stubbed worker (no storage writes from the popup)
// ---------------------------------------------------------------------------

describe("Popup: any !res.ok keeps the inputs and never touches storage.local", () => {
  it("save and clear failures from the worker leave inputs and storage untouched", async () => {
    const { chromeMock } = makeChrome();
    const failing = vi.fn(async (req: RuntimeRequest): Promise<RuntimeResponse> => ({
      ok: false,
      error: req.type === "CLEAR_BYOK_SECRETS" ? "BYOK_CLEAR_FAILED" : "BYOK_SAVE_FAILED",
      message: req.type === "CLEAR_BYOK_SECRETS" ? BYOK_CLEAR_NOT_REMOVED_MESSAGE : BYOK_SAVE_NOT_CONFIRMED_MESSAGE,
    }));
    const form = makeForm(FULL);
    expect((await submitByokSaveFromForm(form, FULL.geminiModel, failing)).ok).toBe(false);
    expect(formValues(form)).toEqual(FULL);
    expect(form.status.textContent).toBe(BYOK_SAVE_NOT_CONFIRMED_MESSAGE);
    expect((await submitByokClearFromForm(form, failing)).ok).toBe(false);
    expect(formValues(form)).toEqual(FULL);
    expect(form.status.textContent).toBe(BYOK_CLEAR_NOT_REMOVED_MESSAGE);
    expectPopupNeverWrote(chromeMock, false);
  });
});

// ---------------------------------------------------------------------------
// verifyByokStorageEntry unit checks
// ---------------------------------------------------------------------------

describe("verifyByokStorageEntry", () => {
  it("clear requires the whole entry to be undefined; save requires every field to match", () => {
    expect(verifyByokStorageEntry({ state: "missing" }, null).state).toBe("confirmed");
    expect(verifyByokStorageEntry({ state: "present", raw: LEGACY_TW_ONLY }, null)).toMatchObject({
      state: "mismatch",
      reason: "STILL_PRESENT",
    });
    expect(verifyByokStorageEntry({ state: "present", raw: null }, null).state).toBe("mismatch");
    expect(verifyByokStorageEntry({ state: "unknown" }, null).state).toBe("unknown");
    expect(verifyByokStorageEntry({ state: "present", raw: { ...FULL } }, FULL).state).toBe("confirmed");
    expect(verifyByokStorageEntry({ state: "missing" }, FULL)).toMatchObject({ state: "mismatch", reason: "MISSING" });
    for (const field of ["geminiApiKey", "geminiModel"] as const) {
      expect(
        verifyByokStorageEntry({ state: "present", raw: { ...FULL, [field]: "different" } }, FULL)
      ).toMatchObject({ state: "mismatch", reason: "FIELD_MISMATCH" });
    }
    // A legacy field left behind is never "confirmed" (exact shape required).
    expect(verifyByokStorageEntry({ state: "present", raw: LEGACY_FULL }, FULL)).toMatchObject({
      state: "mismatch",
      reason: "FIELD_MISMATCH",
    });
  });
});

// ---------------------------------------------------------------------------
// Scenario 4 (v1.2): the legacy TwitterAPI.io key is purged on startup / update
// ---------------------------------------------------------------------------

describe("SCENARIO-4: v1.2 purges the legacy TwitterAPI.io key with read-back confirmation", () => {
  it("Gemini key + legacy key: rewrites the entry to exactly the current fields, Gemini key byte-for-byte", async () => {
    const { local, chromeMock, tabsSend } = makeChrome({ [BYOK_SECRETS_KEY]: LEGACY_FULL });
    const res = await purgeLegacyByokFields();
    expect(res).toEqual({ ok: true, acknowledged: true, hasByokKey: true });
    expectNoSecretLeak(res);
    expect(local.get(BYOK_SECRETS_KEY)).toEqual(FULL);
    expect(local.has(BYOK_TRANSITIONS_KEY)).toBe(false);
    expect(chromeMock.storage.local.setAccessLevel).toHaveBeenCalledWith({ accessLevel: "TRUSTED_CONTEXTS" });
    expect(chromeMock.storage.sync.set).not.toHaveBeenCalled();
    expect(tabsSend).toHaveBeenLastCalledWith(4, { type: "SETTINGS_UPDATED", hasByokKey: true });
    expect(getActiveByokOpIdsForTests()).toEqual([]);
  });

  it("legacy key only (no Gemini key, default model): the whole entry is removed and confirmed gone", async () => {
    const { local } = makeChrome({ [BYOK_SECRETS_KEY]: LEGACY_TW_ONLY });
    expect(await purgeLegacyByokFields()).toEqual({ ok: true, acknowledged: true, hasByokKey: false });
    expect(local.has(BYOK_SECRETS_KEY)).toBe(false);
    expect(await readByokSecretsStatus()).toMatchObject({ state: "absent", entryPresent: false });
  });

  it("legacy key + custom model only: keeps the model, drops the key", async () => {
    const { local } = makeChrome({ [BYOK_SECRETS_KEY]: { ...MODEL_ONLY, twitterApiIoKey: "tw-x" } });
    expect(await purgeLegacyByokFields()).toEqual({ ok: true, acknowledged: true, hasByokKey: false });
    expect(local.get(BYOK_SECRETS_KEY)).toEqual(MODEL_ONLY);
  });

  it("nothing to purge (no entry / already clean): no write, no broadcast, returns null", async () => {
    for (const initial of [{}, { [BYOK_SECRETS_KEY]: FULL }]) {
      const { chromeMock, tabsSend } = makeChrome(initial);
      expect(await purgeLegacyByokFields()).toBeNull();
      expect(chromeMock.storage.local.set).not.toHaveBeenCalled();
      expect(chromeMock.storage.local.remove).not.toHaveBeenCalled();
      expect(tabsSend).not.toHaveBeenCalled();
    }
  });

  it("read-back still finds the legacy key (set silently keeps it) -> ok:false, never a false success", async () => {
    const { local, chromeMock } = makeChrome({ [BYOK_SECRETS_KEY]: LEGACY_FULL });
    tamperByokSet(chromeMock, local, (v) => ({ ...v, twitterApiIoKey: LEGACY_FULL.twitterApiIoKey }));
    const res = await purgeLegacyByokFields();
    expect(res).toEqual({ ok: false, error: "BYOK_SAVE_FAILED", message: BYOK_SAVE_NOT_CONFIRMED_MESSAGE });
    expectNoSecretLeak(res);
    // Gemini key still stored (BYOK mode unchanged): public lookups stay off.
    const fetchSpy = vi.fn();
    await handleBatchRatings(["2126661354790790904"], fetchSpy as never);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("remove throws for a legacy-only entry -> ok:false, entry kept (retried on the next startup)", async () => {
    const { local, chromeMock } = makeChrome({ [BYOK_SECRETS_KEY]: LEGACY_TW_ONLY });
    failByokRemove(chromeMock, local);
    expect(await purgeLegacyByokFields()).toMatchObject({ ok: false, error: "BYOK_SAVE_FAILED" });
    expect(local.get(BYOK_SECRETS_KEY)).toEqual(LEGACY_TW_ONLY);
    chromeMock.storage.local.remove.mockReset();
    chromeMock.storage.local.remove.mockImplementation(async (key: string | string[]) => {
      for (const k of Array.isArray(key) ? key : [key]) local.delete(k);
    });
    expect(await purgeLegacyByokFields()).toMatchObject({ ok: true });
    expect(local.has(BYOK_SECRETS_KEY)).toBe(false);
  });

  it("decides inside the BYOK lock: a concurrent popup save is never overwritten with stale values", async () => {
    const { local } = makeChrome({ [BYOK_SECRETS_KEY]: LEGACY_FULL });
    const NEW = { geminiApiKey: "gm-new-key-1111", geminiModel: "gemini-2.5-flash" };
    const [saved] = await Promise.all([saveMsg(NEW), purgeLegacyByokFields(), purgeLegacyByokFields()]);
    expect(saved).toMatchObject({ ok: true });
    expect(local.get(BYOK_SECRETS_KEY)).toEqual(NEW);
  });

  it("runs automatically from initBackgroundListeners (startup) and on onInstalled / onStartup", async () => {
    const { local, chromeMock } = makeChrome({ [BYOK_SECRETS_KEY]: LEGACY_FULL });
    const listeners: Record<string, Array<() => void>> = { installed: [], startup: [] };
    Object.assign(chromeMock.runtime, {
      onInstalled: { addListener: (fn: () => void) => listeners.installed.push(fn) },
      onStartup: { addListener: (fn: () => void) => listeners.startup.push(fn) },
      onMessage: { addListener: vi.fn() },
    });
    const flush = async () => {
      for (let i = 0; i < 50; i += 1) await new Promise((r) => setTimeout(r, 0));
    };
    initBackgroundListeners();
    await flush();
    expect(local.get(BYOK_SECRETS_KEY)).toEqual(FULL);

    // An update re-delivering a legacy entry (e.g. restored profile) is purged again.
    local.set(BYOK_SECRETS_KEY, LEGACY_FULL);
    listeners.installed.forEach((fn) => fn());
    await flush();
    expect(local.get(BYOK_SECRETS_KEY)).toEqual(FULL);
    local.set(BYOK_SECRETS_KEY, LEGACY_TW_ONLY);
    listeners.startup.forEach((fn) => fn());
    await flush();
    expect(local.has(BYOK_SECRETS_KEY)).toBe(false);
  });
});
