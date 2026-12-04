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

const TW_ONLY = { geminiApiKey: "", geminiModel: DEFAULT_GEMINI_MODEL, twitterApiIoKey: "tw-secret-only-1234" };
const FULL = { geminiApiKey: "gm-secret-full-5678", geminiModel: "gemini-2.5-pro", twitterApiIoKey: "tw-secret-full-9012" };
const SECRET_VALUES = [TW_ONLY.twitterApiIoKey, FULL.geminiApiKey, FULL.twitterApiIoKey];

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
const saveMsg = (secrets: { geminiApiKey: string; geminiModel: string; twitterApiIoKey: string }) =>
  workerSend({ type: "SAVE_BYOK_SECRETS", ...secrets });

function makeForm(values: { geminiApiKey: string; geminiModel: string; twitterApiIoKey: string }): ByokFormView {
  return {
    geminiApiKey: { value: values.geminiApiKey },
    geminiModel: { value: values.geminiModel },
    twitterApiIoKey: { value: values.twitterApiIoKey },
    status: { textContent: "", style: { color: "" } },
  };
}

function formValues(form: ByokFormView) {
  return {
    geminiApiKey: form.geminiApiKey.value,
    geminiModel: form.geminiModel.value,
    twitterApiIoKey: form.twitterApiIoKey.value,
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
// Scenario 1: only a TwitterAPI.io key stored, storage.local.remove throws
// ---------------------------------------------------------------------------

describe("SCENARIO-1: TwitterAPI.io-only entry, CLEAR with storage.local.remove throwing", () => {
  it("worker: ok:false BYOK_CLEAR_FAILED (never a false success), entry kept, no secret echoed", async () => {
    const { local, chromeMock } = makeChrome({ [BYOK_SECRETS_KEY]: TW_ONLY });
    failByokRemove(chromeMock, local);

    // Gemini key empty: the status alone used to say "absent" (-> false success).
    expect(await readByokSecretsStatus()).toMatchObject({ state: "absent", entryPresent: true });

    const res = await clearMsg();
    expect(res).toEqual({ ok: false, error: "BYOK_CLEAR_FAILED", message: BYOK_CLEAR_FAILED_MESSAGE });
    expectNoSecretLeak(res);
    expect(local.get(BYOK_SECRETS_KEY)).toEqual(TW_ONLY);
    expect(getActiveByokOpIdsForTests()).toEqual([]);
    // Determinate state (no Gemini key either way): record released, BYOK mode
    // judgement unchanged (public mode, as before the clear).
    expect(local.has(BYOK_TRANSITIONS_KEY)).toBe(false);
  });

  it("worker: remove throws even though the entry vanished -> still ok:false (a throwing remove is never success)", async () => {
    const { local, chromeMock } = makeChrome({ [BYOK_SECRETS_KEY]: TW_ONLY });
    failByokRemove(chromeMock, local, true);
    expect(await clearMsg()).toEqual({ ok: false, error: "BYOK_CLEAR_FAILED", message: BYOK_CLEAR_FAILED_MESSAGE });
    expect(local.has(BYOK_SECRETS_KEY)).toBe(false);
  });

  it("primitive: clearByokSecrets rejects when remove throws", async () => {
    const { local, chromeMock } = makeChrome({ [BYOK_SECRETS_KEY]: TW_ONLY });
    failByokRemove(chromeMock, local);
    await expect(clearByokSecrets()).rejects.toThrow("IO error while removing");
  });

  it("popup -> worker: shows the error, keeps the TwitterAPI.io key and every other input, never says 'cleared'", async () => {
    const { local, chromeMock } = makeChrome({ [BYOK_SECRETS_KEY]: TW_ONLY });
    failByokRemove(chromeMock, local);
    const typed = { geminiApiKey: "", geminiModel: "", twitterApiIoKey: TW_ONLY.twitterApiIoKey };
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
    ["TwitterAPI.io key only", TW_ONLY],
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
      expect(formValues(form)).toEqual(stored);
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

  it("entry replaced by a TwitterAPI.io-only remnant (Gemini key gone) is still a failed clear", async () => {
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
    const { local, chromeMock } = makeChrome({ [BYOK_SECRETS_KEY]: TW_ONLY });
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

  it("baseline: a real removal of a TwitterAPI.io-only entry is confirmed by read-back", async () => {
    const { local } = makeChrome({ [BYOK_SECRETS_KEY]: TW_ONLY });
    const form = makeForm({ geminiApiKey: "", geminiModel: "", twitterApiIoKey: TW_ONLY.twitterApiIoKey });
    expect(await submitByokClearFromForm(form, workerSend)).toEqual({ ok: true, acknowledged: true, hasByokKey: false });
    expect(local.has(BYOK_SECRETS_KEY)).toBe(false);
    expect(formValues(form)).toEqual({ geminiApiKey: "", geminiModel: "", twitterApiIoKey: "" });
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
    ["twitterApiIoKey differs", (v) => ({ ...v, twitterApiIoKey: "tw-other-value-0000" })],
    ["twitterApiIoKey dropped", (v) => ({ ...v, twitterApiIoKey: "" })],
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

  it("worker: TwitterAPI.io-only save where set silently stores nothing -> ok:false (entry missing)", async () => {
    const { local, chromeMock } = makeChrome();
    tamperByokSet(chromeMock, local, () => undefined);
    expect(await saveMsg(TW_ONLY)).toEqual({
      ok: false,
      error: "BYOK_SAVE_FAILED",
      message: BYOK_SAVE_NOT_CONFIRMED_MESSAGE,
    });
    expect(local.has(BYOK_SECRETS_KEY)).toBe(false);
  });

  it("worker: all-empty save (= remove the entry) where the entry is still there -> ok:false", async () => {
    const { local, chromeMock } = makeChrome({ [BYOK_SECRETS_KEY]: TW_ONLY });
    noopByokRemove(chromeMock, local);
    const res = await saveMsg({ geminiApiKey: "", geminiModel: "", twitterApiIoKey: "" });
    expect(res).toEqual({ ok: false, error: "BYOK_SAVE_FAILED", message: BYOK_SAVE_EMPTY_NOT_REMOVED_MESSAGE });
    expect(local.get(BYOK_SECRETS_KEY)).toEqual(TW_ONLY);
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
    tamperByokSet(chromeMock, local, (v) => ({ ...v, twitterApiIoKey: "tw-other-value-0000" }));
    const form = makeForm(FULL);
    const res = await submitByokSaveFromForm(form, FULL.geminiModel, workerSend);
    expect(res).toMatchObject({ ok: false, error: "BYOK_SAVE_FAILED" });
    expect(formValues(form)).toEqual(FULL);
    expect(form.status.textContent).toBe(BYOK_SAVE_NOT_CONFIRMED_MESSAGE);
    expect(form.status.style.color).toBe("#DC2626");
    expect(byokFormHoldsUserInputForTests()).toBe(true);
  });

  it("popup -> worker: all-empty save not removed shows the error and keeps the inputs", async () => {
    const { local, chromeMock } = makeChrome({ [BYOK_SECRETS_KEY]: TW_ONLY });
    noopByokRemove(chromeMock, local);
    const typed = { geminiApiKey: "", geminiModel: "", twitterApiIoKey: "" };
    const form = makeForm(typed);
    const res = await submitByokSaveFromForm(form, DEFAULT_GEMINI_MODEL, workerSend);
    expect(res.ok).toBe(false);
    expect(formValues(form)).toEqual(typed);
    expect(form.status.textContent).toBe(BYOK_SAVE_EMPTY_NOT_REMOVED_MESSAGE);
  });

  it("baseline: an exact read-back confirms the save (TwitterAPI.io-only and full)", async () => {
    const { local } = makeChrome();
    expect(await saveMsg(TW_ONLY)).toEqual({ ok: true, acknowledged: true, hasByokKey: false });
    expect(local.get(BYOK_SECRETS_KEY)).toEqual(TW_ONLY);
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
    expect(verifyByokStorageEntry({ state: "present", raw: TW_ONLY }, null)).toMatchObject({
      state: "mismatch",
      reason: "STILL_PRESENT",
    });
    expect(verifyByokStorageEntry({ state: "present", raw: null }, null).state).toBe("mismatch");
    expect(verifyByokStorageEntry({ state: "unknown" }, null).state).toBe("unknown");
    expect(verifyByokStorageEntry({ state: "present", raw: { ...FULL } }, FULL).state).toBe("confirmed");
    expect(verifyByokStorageEntry({ state: "missing" }, FULL)).toMatchObject({ state: "mismatch", reason: "MISSING" });
    for (const field of ["geminiApiKey", "geminiModel", "twitterApiIoKey"] as const) {
      expect(
        verifyByokStorageEntry({ state: "present", raw: { ...FULL, [field]: "different" } }, FULL)
      ).toMatchObject({ state: "mismatch", reason: "FIELD_MISMATCH" });
    }
  });
});
