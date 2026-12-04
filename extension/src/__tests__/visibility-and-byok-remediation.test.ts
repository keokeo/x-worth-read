import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BYOK_CLEAR_FAILED_MESSAGE,
  BYOK_FORBIDDEN_SENDER_MESSAGE,
  BYOK_SAVE_FAILED_MESSAGE,
  BYOK_SECRETS_KEY,
  BYOK_STATE_UNCERTAIN_MESSAGE,
  BYOK_STORAGE_WRITE_TIMEOUT_MS,
  BYOK_TRANSITION_PERSIST_FAILED_MESSAGE,
  BYOK_TRANSITION_RECOVERY_MS,
  clearMemoryCacheForTests,
  getActiveByokOpIdsForTests,
  getByokModeEpochForTests,
  handleBatchRatings,
  handleRuntimeMessage,
  SETTINGS_KEY,
} from "../background";
import {
  BYOK_RECOVERY_TRANSITION_ID,
  BYOK_TRANSITIONS_KEY,
  readByokSecrets,
  readByokSecretsStatus,
} from "../byok";
import {
  applySettingsUpdatedBroadcast,
  clearContentStateForTests,
  scanFeed,
  setContentSettingsForTests,
  setupFeedObservers,
} from "../content";
import {
  detectLongFormArticleNode,
  extractFeedArticleMeta,
  extractPrimaryTweetId,
  extractVisibleText,
  isNodeActuallyVisible,
} from "../dom-utils";
import {
  BYOK_WORKER_UNREACHABLE_MESSAGE,
  requestClearByokSecrets,
  requestSaveByokSecrets,
} from "../popup";
import type {
  ByokTransitionRecord,
  RatingRecord,
  RuntimeRequest,
  RuntimeResponse,
} from "../types";

type Rect = { top: number; bottom: number; left: number; right: number; width: number; height: number };

const rect = (top: number, left: number, height: number, width: number): Rect => ({
  top,
  left,
  bottom: top + height,
  right: left + width,
  width,
  height,
});

const IN_VIEW = rect(100, 10, 200, 500);

/** Mock element with real-DOM-like childNodes (elements + text nodes) and layout. */
class Node2 {
  nodeType: number;
  tagName: string;
  attributes = new Map<string, string>();
  childNodes: Node2[] = [];
  parentElement: Node2 | null = null;
  style: Record<string, string> = {};
  hidden = false;
  rect: Rect | null = IN_VIEW;
  private text: string;

  constructor(tag: string, nodeType = 1, text = "") {
    this.tagName = tag.toUpperCase();
    this.nodeType = nodeType;
    this.text = text;
  }

  get children(): Node2[] {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }

  get textContent(): string {
    if (this.nodeType === 3) return this.text;
    return this.childNodes.map((c) => c.textContent).join("");
  }

  getAttribute(k: string): string | null {
    return this.attributes.get(k) ?? null;
  }

  hasAttribute(k: string): boolean {
    return this.attributes.has(k);
  }

  getBoundingClientRect() {
    return this.rect ?? undefined;
  }

  querySelectorAll(sel: string): Node2[] {
    const out: Node2[] = [];
    const parts = sel.split(",").map((s) => s.trim());
    const matches = (n: Node2) =>
      parts.some((p) => {
        const tag = p.match(/^([a-z0-9]+)/i)?.[1];
        if (tag && n.tagName !== tag.toUpperCase()) return false;
        const attr = p.match(/\[([^\]=*]+)(\*)?="([^"]*)"\]$/);
        if (attr) {
          const v = n.getAttribute(attr[1]);
          if (v === null) return false;
          return attr[2] ? v.includes(attr[3]) : v === attr[3];
        }
        return Boolean(tag) && !p.includes("[") && !p.includes(" ");
      });
    const walk = (n: Node2) => {
      for (const c of n.children) {
        if (matches(c)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }

  querySelector(sel: string): Node2 | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }
}

function el(
  tag: string,
  attrs: Record<string, string> = {},
  kids: Array<Node2 | string> = [],
  r: Rect | null = IN_VIEW
): Node2 {
  const node = new Node2(tag);
  node.rect = r;
  for (const [k, v] of Object.entries(attrs)) node.attributes.set(k, v);
  for (const kid of kids) {
    const child = typeof kid === "string" ? new Node2("#text", 3, kid) : kid;
    if (typeof kid === "string") child.rect = r;
    child.parentElement = node;
    node.childNodes.push(child);
  }
  return node;
}

function text(t: string, r: Rect | null): Node2 {
  const n = new Node2("#text", 3, t);
  n.rect = r;
  return n;
}

const asEl = (n: Node2) => n as unknown as Element;

const originalWindow = (globalThis as { window?: unknown }).window;
const originalDocument = (globalThis as { document?: unknown }).document;
const originalGetComputedStyle = (globalThis as { getComputedStyle?: unknown }).getComputedStyle;
const originalChrome = (globalThis as { chrome?: unknown }).chrome;

function restoreGlobals() {
  const g = globalThis as Record<string, unknown>;
  for (const [key, value] of [
    ["window", originalWindow],
    ["document", originalDocument],
    ["getComputedStyle", originalGetComputedStyle],
    ["chrome", originalChrome],
  ] as const) {
    if (value === undefined) delete g[key];
    else g[key] = value;
  }
}

function installLayout(computed = new Map<unknown, Record<string, string>>()) {
  (globalThis as { window?: unknown }).window = { innerWidth: 1280, innerHeight: 800 };
  (globalThis as { getComputedStyle?: unknown }).getComputedStyle = (node: unknown) => ({
    display: "block",
    visibility: "visible",
    opacity: "1",
    ...computed.get(node),
  });
  (globalThis as { document?: unknown }).document = {
    createRange: () => {
      let target: Node2 | null = null;
      return {
        selectNodeContents: (n: Node2) => {
          target = n;
        },
        getClientRects: () => (target?.rect ? [target.rect] : []),
        detach: () => undefined,
      };
    },
  };
  return computed;
}

// ---------------------------------------------------------------------------
// BLOCK 1: visible-only collection (IDs, links, text)
// ---------------------------------------------------------------------------

describe("BLOCK-1: hidden or off-screen <time> / status links are never used as the primary ID", () => {
  afterEach(restoreGlobals);

  const HIDDEN_ID = "2126661354790790001";
  const VISIBLE_ID = "2126661354790790002";

  function articleWith(hiddenTimeLink: Node2, visibleLink?: Node2) {
    return el("article", {}, [hiddenTimeLink, ...(visibleLink ? [visibleLink] : [])]);
  }

  it("skips hidden-attribute / aria-hidden / CSS-hidden / clipped / zero-size / off-viewport <time> links", () => {
    const computed = installLayout();
    const variants: Array<[string, () => Node2]> = [
      ["hidden attr on <time>", () =>
        el("a", { href: `/h/status/${HIDDEN_ID}` }, [el("time", { hidden: "" }, ["1h"])])],
      ["aria-hidden on link", () =>
        el("a", { href: `/h/status/${HIDDEN_ID}`, "aria-hidden": "true" }, [el("time", {}, ["1h"])])],
      ["display:none on <time>", () => {
        const t = el("time", {}, ["1h"]);
        computed.set(t, { display: "none" });
        return el("a", { href: `/h/status/${HIDDEN_ID}` }, [t]);
      }],
      ["visibility:hidden on link", () => {
        const a = el("a", { href: `/h/status/${HIDDEN_ID}` }, [el("time", {}, ["1h"])]);
        computed.set(a, { visibility: "hidden" });
        return a;
      }],
      ["opacity:0 on link", () => {
        const a = el("a", { href: `/h/status/${HIDDEN_ID}` }, [el("time", {}, ["1h"])]);
        computed.set(a, { opacity: "0" });
        return a;
      }],
      ["clip-path inset(50%) sr-only", () => {
        const a = el("a", { href: `/h/status/${HIDDEN_ID}` }, [el("time", {}, ["1h"])]);
        computed.set(a, { clipPath: "inset(50%)" });
        return a;
      }],
      ["clip rect(0 0 0 0) sr-only", () => {
        const a = el("a", { href: `/h/status/${HIDDEN_ID}` }, [el("time", {}, ["1h"])]);
        computed.set(a, { clip: "rect(0px, 0px, 0px, 0px)" });
        return a;
      }],
      ["zero-size <time>", () =>
        el("a", { href: `/h/status/${HIDDEN_ID}` }, [el("time", {}, ["1h"], rect(100, 10, 0, 0))])],
      ["off-viewport link (left:-9999px)", () =>
        el("a", { href: `/h/status/${HIDDEN_ID}` }, [el("time", {}, ["1h"])], rect(100, -9999, 20, 40))],
      ["<time> scrolled above viewport", () =>
        el("a", { href: `/h/status/${HIDDEN_ID}` }, [el("time", {}, ["1h"], rect(-120, 10, 20, 40))])],
    ];

    for (const [label, make] of variants) {
      const visibleLink = el("a", { href: `/v/status/${VISIBLE_ID}` }, [el("time", {}, ["2h"])]);
      const res = extractPrimaryTweetId(asEl(articleWith(make(), visibleLink)));
      expect(res.tweetId, label).toBe(VISIBLE_ID);

      const onlyHidden = extractPrimaryTweetId(asEl(articleWith(make())));
      expect(onlyHidden.tweetId, `${label} (no visible fallback)`).toBeNull();
      expect(detectLongFormArticleNode(asEl(articleWith(make()))).tweetId).toBeNull();
    }
  });

  it("fallback status-link scan also ignores hidden / off-screen anchors", () => {
    const computed = installLayout();
    const hiddenAnchor = el("a", { href: `/h/status/${HIDDEN_ID}` }, ["permalink"]);
    computed.set(hiddenAnchor, { display: "none" });
    const offscreenAnchor = el("a", { href: `/o/status/${HIDDEN_ID}` }, ["permalink"], rect(900, 10, 20, 80));
    const visibleAnchor = el("a", { href: `/v/status/${VISIBLE_ID}` }, ["permalink"]);

    expect(
      extractPrimaryTweetId(asEl(el("article", {}, [hiddenAnchor, offscreenAnchor, visibleAnchor]))).tweetId
    ).toBe(VISIBLE_ID);
    expect(extractPrimaryTweetId(asEl(el("article", {}, [hiddenAnchor, offscreenAnchor]))).tweetId).toBeNull();
  });
});

describe("BLOCK-1: text extraction checks every element AND text node actually used", () => {
  afterEach(restoreGlobals);

  it("drops off-screen text nodes, sr-only/clip/scale(0)/font-size:0 nodes and hidden ancestors of the root", () => {
    const computed = installLayout();
    const srOnly = el("span", {}, ["[SR_ONLY]"], rect(150, 10, 1, 1));
    computed.set(srOnly, { overflow: "hidden" });
    const clipped = el("span", {}, ["[CLIP]"]);
    computed.set(clipped, { clip: "rect(1px, 1px, 1px, 1px)" });
    const scaled = el("span", {}, ["[SCALE0]"]);
    computed.set(scaled, { transform: "matrix(0, 0, 0, 0, 0, 0)" });
    const tiny = el("span", {}, ["[FONT0]"]);
    computed.set(tiny, { fontSize: "0px" });
    const offLeft = el("span", {}, ["[OFF_LEFT]"], rect(120, -9999, 20, 100));

    const para = el("div", { "data-testid": "tweetText" }, [
      text("屏幕内第一行。", rect(700, 10, 20, 500)),
      text("[BELOW_FOLD_LINE]", rect(820, 10, 20, 500)),
      srOnly,
      clipped,
      scaled,
      tiny,
      offLeft,
      el("span", {}, ["屏幕内第二段。"]),
    ], rect(700, 10, 300, 500));

    const out = extractVisibleText(asEl(para));
    expect(out).toBe("屏幕内第一行。屏幕内第二段。");
    for (const marker of ["BELOW_FOLD", "SR_ONLY", "CLIP", "SCALE0", "FONT0", "OFF_LEFT"]) {
      expect(out).not.toContain(marker);
    }

    // Root itself inside a hidden ancestor -> nothing.
    const wrapper = el("div", { "aria-hidden": "true" }, [el("div", {}, ["秘密正文"])]);
    expect(extractVisibleText(asEl(wrapper.children[0]))).toBe("");
    // Root clipped away by an overflow:hidden ancestor box.
    const scroller = el("div", {}, [el("div", {}, ["溢出正文"], rect(500, 10, 50, 300))], rect(100, 10, 100, 300));
    computed.set(scroller, { overflow: "hidden" });
    expect(extractVisibleText(asEl(scroller.children[0]))).toBe("");
    expect(isNodeActuallyVisible(asEl(scroller.children[0]))).toBe(false);
  });

  it("without real layout (no viewport / no rect) it only applies style checks", () => {
    // Vitest mock DOM without a viewport: geometry is not judged.
    const para = el("div", {}, ["A", el("span", { hidden: "" }, ["B"]), text("C", null)], null);
    expect(extractVisibleText(asEl(para))).toBe("AC");
  });

  it("a partially visible card never collects its off-screen status link, title or excerpt", () => {
    installLayout();
    const ID_TOP = "2126661354790790101";
    // Card straddles the top edge: header (time link + title) is above the fold.
    const card = el("article", {}, [
      el("a", { href: `/top/status/${ID_TOP}` }, [el("time", {}, ["3h"], rect(-260, 10, 20, 40))], rect(-260, 10, 20, 40)),
      // Cover straddles the fold (still marks the card as an X Article).
      el("div", { "data-testid": "article-cover" }, [], rect(-240, 10, 300, 500)),
      el("div", { "data-testid": "article-title" }, ["[OFFSCREEN_TITLE]"], rect(-30, 10, 20, 500)),
      el("div", { "data-testid": "tweetText" }, ["底部可见摘要"], rect(40, 10, 40, 500)),
    ], rect(-260, 10, 380, 500));

    // No visible status link -> no ID -> nothing can be queued or looked up.
    expect(extractPrimaryTweetId(asEl(card)).tweetId).toBeNull();
    expect(extractFeedArticleMeta(asEl(card))).toBeNull();

    // Same card with a visible permalink: the meta never contains off-screen text.
    const ID_VISIBLE = "2126661354790790102";
    const withVisibleLink = el("article", {}, [
      ...card.childNodes,
      el("a", { href: `/vis/status/${ID_VISIBLE}` }, [el("time", {}, ["3h"])], rect(90, 10, 20, 40)),
    ], rect(-260, 10, 380, 500));
    const meta = extractFeedArticleMeta(asEl(withVisibleLink));
    expect(meta?.tweetId).toBe(ID_VISIBLE);
    expect(meta?.titleOrExcerpt).not.toContain("OFFSCREEN_TITLE");
    expect(meta?.titleOrExcerpt).toBe("底部可见摘要");
  });
});

// ---------------------------------------------------------------------------
// BLOCK 2: BYOK fail-closed + mode-switch ordering in the background
// ---------------------------------------------------------------------------

const RUNTIME_ID = "kbpceplfigpjpddnhflkjilflecghfnj";
const POPUP_SENDER = { id: RUNTIME_ID, url: `chrome-extension://${RUNTIME_ID}/popup.html` };
const CONTENT_SENDER = {
  id: RUNTIME_ID,
  url: "https://x.com/home",
  tab: { id: 7 } as chrome.tabs.Tab,
};

function makeBackgroundChrome(options: {
  localGet?: (key: unknown) => Promise<Record<string, unknown>>;
  syncGet?: (key: unknown) => Promise<Record<string, unknown>>;
  tabs?: Array<{ id?: number; url?: string }>;
} = {}) {
  const local = new Map<string, unknown>();
  const sync = new Map<string, unknown>([
    [SETTINGS_KEY, { apiBaseUrl: "https://x-worth-read.vercel.app", followedTags: [], blockedTags: [], autoCollectFromFeed: true }],
  ]);
  const area = (store: Map<string, unknown>, getOverride?: (key: unknown) => Promise<Record<string, unknown>>) => ({
    get: vi.fn(async (key?: string | string[]) => {
      if (getOverride) return getOverride(key);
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
      local: { ...area(local, options.localGet), setAccessLevel: vi.fn(async () => undefined) },
      sync: area(sync, options.syncGet),
      onChanged: { addListener: vi.fn() },
    },
    runtime: {
      id: RUNTIME_ID,
      onInstalled: { addListener: vi.fn() },
      onStartup: { addListener: vi.fn() },
      onMessage: { addListener: vi.fn() },
    },
    tabs: {
      query: vi.fn(async () => options.tabs ?? []),
      sendMessage: tabsSend,
    },
    action: { setBadgeText: vi.fn(async () => undefined) },
  };
  (globalThis as { chrome?: unknown }).chrome = chromeMock;
  return { local, sync, chromeMock, tabsSend };
}

const okBatchFetch = () =>
  vi.fn(async () => ({ status: 200, ok: true, json: async () => ({ ratings: {} }) }) as unknown as Response);

describe("BLOCK-2: background fails closed when the BYOK state is unknown", () => {
  afterEach(() => {
    clearMemoryCacheForTests();
    restoreGlobals();
  });

  it("readByokSecretsStatus distinguishes configured / absent / unknown", async () => {
    const { local } = makeBackgroundChrome();
    expect((await readByokSecretsStatus()).state).toBe("absent");
    local.set(BYOK_SECRETS_KEY, { geminiApiKey: "k-1", geminiModel: "gemini-2.5-flash", twitterApiIoKey: "" });
    expect((await readByokSecretsStatus()).state).toBe("configured");
    local.set(BYOK_SECRETS_KEY, "garbage");
    expect(await readByokSecretsStatus()).toEqual({ state: "unknown", reason: "CORRUPTED" });

    makeBackgroundChrome({ localGet: async () => { throw new Error("IO error"); } });
    expect(await readByokSecretsStatus()).toEqual({ state: "unknown", reason: "READ_FAILED" });
    // Display helper still degrades to empty secrets for the form only.
    expect((await readByokSecrets()).geminiApiKey).toBe("");

    delete (globalThis as { chrome?: unknown }).chrome;
    expect(await readByokSecretsStatus()).toEqual({ state: "unknown", reason: "STORAGE_UNAVAILABLE" });
  });

  it("storage.local.get throwing => BATCH_RATINGS never calls /api/ratings/batch; GET_SETTINGS reports hasByokKey; RATE_TWEET refuses", async () => {
    makeBackgroundChrome({ localGet: async () => { throw new Error("storage.local unavailable"); } });
    const fetchSpy = okBatchFetch();

    const batch = await handleBatchRatings(["2126661354790790201", "2126661354790790202"], fetchSpy as never);
    expect(batch).toEqual({ ok: true, ratings: {} });
    const viaMessage = await handleRuntimeMessage(
      { type: "BATCH_RATINGS", tweetIds: ["2126661354790790203"] },
      fetchSpy as never,
      CONTENT_SENDER
    );
    expect(viaMessage).toEqual({ ok: true, ratings: {} });

    const settings = await handleRuntimeMessage({ type: "GET_SETTINGS" }, fetchSpy as never, CONTENT_SENDER);
    expect(settings.ok && "settings" in settings && settings.settings.hasByokKey).toBe(true);

    const rate = await handleRuntimeMessage(
      { type: "RATE_TWEET", tweetId: "2126661354790790204" },
      fetchSpy as never,
      CONTENT_SENDER
    );
    expect(rate).toMatchObject({ ok: false, error: "BYOK_STATE_UNKNOWN" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a settings read failure also fails closed", async () => {
    makeBackgroundChrome({ syncGet: async () => { throw new Error("sync down"); } });
    const fetchSpy = okBatchFetch();
    expect(await handleBatchRatings(["2126661354790790205"], fetchSpy as never)).toEqual({ ok: true, ratings: {} });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

const KEY_A = { geminiApiKey: "k-a", geminiModel: "gemini-2.5-flash", twitterApiIoKey: "" };
const EXISTING_KEY = { geminiApiKey: "old-key", geminiModel: "gemini-2.5-flash", twitterApiIoKey: "" };

const saveMsg = (secrets: typeof KEY_A = KEY_A) =>
  handleRuntimeMessage({ type: "SAVE_BYOK_SECRETS", ...secrets }, okBatchFetch() as never, POPUP_SENDER);
const clearMsg = () =>
  handleRuntimeMessage({ type: "CLEAR_BYOK_SECRETS" }, okBatchFetch() as never, POPUP_SENDER);

function deferred<T = void>() {
  let resolveFn!: (v: T) => void;
  let rejectFn!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

/** Lets pending microtask chains (no timers involved) run to completion. */
async function drain(rounds = 300) {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

const persistedRecords = (local: Map<string, unknown>) =>
  Object.values((local.get(BYOK_TRANSITIONS_KEY) ?? {}) as Record<string, ByokTransitionRecord>);

const wroteByokKey = (set: ReturnType<typeof vi.fn>) =>
  set.mock.calls.some((c) => BYOK_SECRETS_KEY in ((c as unknown[])[0] as Record<string, unknown>));
const removedByokKey = (remove: ReturnType<typeof vi.fn>) =>
  remove.mock.calls.some((c) => {
    const key = (c as unknown[])[0] as string | string[];
    return (Array.isArray(key) ? key : [key]).includes(BYOK_SECRETS_KEY);
  });

function mockClock(start = 1_800_000_000_000) {
  const clock = { now: start };
  vi.spyOn(Date, "now").mockImplementation(() => clock.now);
  return clock;
}

describe("BLOCK-2: BYOK key changes vs BATCH_RATINGS interleavings never leak Tweet IDs", () => {
  afterEach(() => {
    clearMemoryCacheForTests();
    restoreGlobals();
    vi.restoreAllMocks();
  });

  it("baseline: public mode issues exactly one batch request (settings -> BYOK -> recheck -> fetch)", async () => {
    const { chromeMock } = makeBackgroundChrome();
    const order: string[] = [];
    chromeMock.storage.sync.get.mockImplementation(async () => {
      order.push("settings");
      return { [SETTINGS_KEY]: { apiBaseUrl: "https://x-worth-read.vercel.app" } };
    });
    chromeMock.storage.local.get.mockImplementation(async (key?: unknown) => {
      // Only count BYOK key reads (getSettings also purges legacy local keys).
      if (key === BYOK_SECRETS_KEY) order.push("byok");
      return {};
    });
    const fetchSpy = vi.fn(async () => {
      order.push("fetch");
      return { status: 200, ok: true, json: async () => ({ ratings: {} }) } as unknown as Response;
    });
    await handleBatchRatings(["2126661354790790301"], fetchSpy as never);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(order.filter((o) => o !== "settings")).toEqual(["byok", "byok", "fetch"]);
    expect(order.indexOf("settings")).toBeLessThan(order.indexOf("byok"));
  });

  it("SAVE requested while a lookup is mid-check: the earlier lookup finishes first, the key is written only after, later lookups are blocked", async () => {
    let releaseSettings!: () => void;
    const settingsGate = new Promise<void>((r) => (releaseSettings = r));
    const { local, chromeMock } = makeBackgroundChrome({ tabs: [] });
    const events: string[] = [];
    const realSyncGet = chromeMock.storage.sync.get.getMockImplementation()!;
    chromeMock.storage.sync.get.mockImplementation(async (key?: unknown) => {
      if (key === SETTINGS_KEY) await settingsGate;
      return realSyncGet(key as string);
    });
    chromeMock.storage.local.set.mockImplementation(async (items: Record<string, unknown>) => {
      if (BYOK_SECRETS_KEY in items) events.push("write");
      for (const [k, v] of Object.entries(items)) local.set(k, v);
    });
    const fetchSpy = vi.fn(async () => {
      events.push("fetch");
      return { status: 200, ok: true, json: async () => ({ ratings: {} }) } as unknown as Response;
    });

    const batchPromise = handleBatchRatings(["2126661354790790302"], fetchSpy as never);
    await Promise.resolve();
    const saving = saveMsg();
    releaseSettings();
    await batchPromise;
    expect(await saving).toEqual({ ok: true, acknowledged: true, hasByokKey: true });
    // The lookup was decided (and issued) BEFORE the key change started.
    expect(events).toEqual(["fetch", "write"]);

    await handleBatchRatings(["2126661354790790309"], fetchSpy as never);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("key written between the first BYOK read and the request: the pre-flight re-check aborts", async () => {
    const { local, chromeMock } = makeBackgroundChrome();
    let reads = 0;
    chromeMock.storage.local.get.mockImplementation(async (key?: unknown) => {
      if (key !== BYOK_SECRETS_KEY) return {}; // transition-record reads: none active
      reads += 1;
      if (reads === 1) {
        // A racing write lands right after our first (absent) read.
        local.set(BYOK_SECRETS_KEY, { geminiApiKey: "raced-key", geminiModel: "gemini-2.5-flash", twitterApiIoKey: "" });
        return {};
      }
      return { [BYOK_SECRETS_KEY]: local.get(BYOK_SECRETS_KEY) };
    });
    const fetchSpy = okBatchFetch();
    expect(await handleBatchRatings(["2126661354790790303"], fetchSpy as never)).toEqual({ ok: true, ratings: {} });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a mode-change signal (epoch bump) during the checks aborts even if storage still reads absent", async () => {
    const { chromeMock } = makeBackgroundChrome();
    const bg = await import("../background");
    bg.initBackgroundListeners();
    await new Promise((r) => setTimeout(r, 0));
    const listener = chromeMock.storage.onChanged.addListener.mock.calls[0]?.[0] as
      | ((changes: Record<string, unknown>, area: string) => void)
      | undefined;
    expect(listener).toBeTypeOf("function");
    let armed = true;
    chromeMock.storage.local.get.mockImplementation(async (key?: unknown) => {
      if (armed && key === BYOK_SECRETS_KEY) {
        armed = false;
        // storage.onChanged for the BYOK key fires mid-check; storage itself still reads "absent".
        listener?.({ [BYOK_SECRETS_KEY]: { newValue: {} } }, "local");
      }
      return {};
    });
    const epochBefore = getByokModeEpochForTests();
    const fetchSpy = okBatchFetch();
    expect(await handleBatchRatings(["2126661354790790304"], fetchSpy as never)).toEqual({ ok: true, ratings: {} });
    expect(getByokModeEpochForTests()).toBeGreaterThan(epochBefore);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("SAVE waits for an already-issued request; afterwards no lookup until CLEAR is confirmed", async () => {
    makeBackgroundChrome({ tabs: [] });
    const events: string[] = [];
    const fetchSpy = vi.fn(async () => {
      events.push("fetch");
      return { status: 200, ok: true, json: async () => ({ ratings: {} }) } as unknown as Response;
    });

    const first = handleBatchRatings(["2126661354790790305"], fetchSpy as never);
    const saving = saveMsg().then((r) => {
      events.push("saved");
      return r;
    });
    await Promise.all([first, saving]);
    expect(events).toEqual(["fetch", "saved"]);
    expect(await saving).toEqual({ ok: true, acknowledged: true, hasByokKey: true });

    await handleBatchRatings(["2126661354790790306"], fetchSpy as never);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    expect(await clearMsg()).toEqual({ ok: true, acknowledged: true, hasByokKey: false });
    await handleBatchRatings(["2126661354790790308"], fetchSpy as never);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("the legacy split PREPARE / CHANGED messages no longer exist", async () => {
    const { chromeMock } = makeBackgroundChrome();
    for (const type of ["BYOK_MODE_PREPARE", "BYOK_SETTINGS_CHANGED"]) {
      expect(await handleRuntimeMessage({ type }, okBatchFetch() as never, POPUP_SENDER)).toMatchObject({
        ok: false,
        error: "INVALID_MESSAGE",
      });
    }
    expect(chromeMock.storage.local.set).not.toHaveBeenCalled();
    expect(chromeMock.storage.local.remove).not.toHaveBeenCalled();
  });

  it("a confirmed SAVE / CLEAR notifies every open X tab (skipping known non-X URLs)", async () => {
    const { tabsSend } = makeBackgroundChrome({
      tabs: [
        { id: 1, url: "https://x.com/home" },
        { id: 2, url: "https://example.com/" },
        { id: 3 }, // URL hidden without the "tabs" permission
        { id: 4, url: "https://mobile.twitter.com/i/bookmarks" },
        { url: "https://x.com/no-id" },
      ],
    });
    await saveMsg();
    expect(tabsSend.mock.calls.map((c) => (c as unknown[])[0])).toEqual([1, 3, 4]);
    for (const call of tabsSend.mock.calls) {
      expect((call as unknown[])[1]).toEqual({ type: "SETTINGS_UPDATED", hasByokKey: true });
    }
    tabsSend.mockClear();
    await clearMsg();
    expect(tabsSend).toHaveBeenCalledWith(1, { type: "SETTINGS_UPDATED", hasByokKey: false });
  });
});

// ---------------------------------------------------------------------------
// Popup: only sends SAVE / CLEAR requests, never touches the key itself
// ---------------------------------------------------------------------------

describe("Popup only requests BYOK changes; the Service Worker owns every key write", () => {
  afterEach(() => {
    clearMemoryCacheForTests();
    restoreGlobals();
    vi.restoreAllMocks();
  });

  it("popup.ts source has no storage.local write / remove path and no legacy PREPARE / CHANGED flow", async () => {
    // Node-only module, loaded dynamically (the extension tsconfig has no Node types).
    const fsModule = "node:fs";
    const { readFileSync } = (await import(/* @vite-ignore */ fsModule)) as {
      readFileSync: (path: URL, encoding: "utf8") => string;
    };
    const popupSrc = readFileSync(new URL("../popup.ts", import.meta.url), "utf8");
    for (const forbidden of [
      /storage\.local\.set\s*\(/,
      /storage\.local\.remove\s*\(/,
      /storage\.local\.clear\s*\(/,
      /\bsaveByokSecrets\s*\(/,
      /\bclearByokSecrets\s*\(/,
      /BYOK_MODE_PREPARE/,
      /BYOK_SETTINGS_CHANGED/,
      /verifyByokTransitionLease/,
    ]) {
      expect(popupSrc).not.toMatch(forbidden);
    }
    expect(popupSrc).toMatch(/type: "SAVE_BYOK_SECRETS"/);
    expect(popupSrc).toMatch(/type: "CLEAR_BYOK_SECRETS"/);
  });

  it("save / clear send exactly one SAVE_BYOK_SECRETS / CLEAR_BYOK_SECRETS and never write storage.local from the popup", async () => {
    const { chromeMock } = makeBackgroundChrome();
    const send = vi.fn(async (): Promise<RuntimeResponse> => ({ ok: true, acknowledged: true, hasByokKey: true }));
    expect(await requestSaveByokSecrets(KEY_A, send)).toEqual({ ok: true, acknowledged: true, hasByokKey: true });
    expect(await requestClearByokSecrets(send)).toMatchObject({ ok: true });
    expect(send.mock.calls.map((c) => (c as unknown[])[0])).toEqual([
      { type: "SAVE_BYOK_SECRETS", ...KEY_A },
      { type: "CLEAR_BYOK_SECRETS" },
    ]);
    expect(chromeMock.storage.local.set).not.toHaveBeenCalled();
    expect(chromeMock.storage.local.remove).not.toHaveBeenCalled();
    expect(chromeMock.storage.local.setAccessLevel).not.toHaveBeenCalled();
  });

  it("an unreachable / failing worker is reported as a failure and nothing is written", async () => {
    const { chromeMock, local } = makeBackgroundChrome();
    local.set(BYOK_SECRETS_KEY, EXISTING_KEY);
    const throwing = vi.fn(async (): Promise<RuntimeResponse> => {
      throw new Error("worker unreachable");
    });
    const empty = vi.fn(async () => undefined as unknown as RuntimeResponse);
    for (const send of [throwing, empty]) {
      expect(await requestSaveByokSecrets(KEY_A, send)).toEqual({
        ok: false,
        error: "RUNTIME_ERROR",
        message: BYOK_WORKER_UNREACHABLE_MESSAGE,
      });
      expect(await requestClearByokSecrets(send)).toMatchObject({ ok: false, error: "RUNTIME_ERROR" });
    }
    const refusing = vi.fn(async (): Promise<RuntimeResponse> => ({
      ok: false,
      error: "BYOK_SAVE_FAILED",
      message: BYOK_SAVE_FAILED_MESSAGE,
    }));
    expect(await requestSaveByokSecrets(KEY_A, refusing)).toMatchObject({ ok: false, error: "BYOK_SAVE_FAILED" });
    expect(chromeMock.storage.local.set).not.toHaveBeenCalled();
    expect(chromeMock.storage.local.remove).not.toHaveBeenCalled();
    expect(local.get(BYOK_SECRETS_KEY)).toEqual(EXISTING_KEY);
  });

  it("end-to-end: popup save / clear -> worker critical section -> storage + tabs, records cleaned up", async () => {
    const { local, tabsSend, chromeMock } = makeBackgroundChrome({ tabs: [{ id: 9, url: "https://x.com/home" }] });
    const send = (req: RuntimeRequest) => handleRuntimeMessage(req, okBatchFetch() as never, POPUP_SENDER);
    expect(await requestSaveByokSecrets(KEY_A, send)).toEqual({ ok: true, acknowledged: true, hasByokKey: true });
    expect(local.get(BYOK_SECRETS_KEY)).toEqual(KEY_A);
    expect(local.has(BYOK_TRANSITIONS_KEY)).toBe(false);
    expect(chromeMock.storage.local.setAccessLevel).toHaveBeenCalledWith({ accessLevel: "TRUSTED_CONTEXTS" });
    expect(tabsSend).toHaveBeenCalledWith(9, { type: "SETTINGS_UPDATED", hasByokKey: true });

    expect(await requestClearByokSecrets(send)).toEqual({ ok: true, acknowledged: true, hasByokKey: false });
    expect(local.has(BYOK_SECRETS_KEY)).toBe(false);
    expect(local.has(BYOK_TRANSITIONS_KEY)).toBe(false);
    expect(tabsSend).toHaveBeenLastCalledWith(9, { type: "SETTINGS_UPDATED", hasByokKey: false });
    expect(chromeMock.storage.sync.set).not.toHaveBeenCalled();
    expect(getActiveByokOpIdsForTests()).toEqual([]);
  });

  it("concurrent save + clear from the popup are serialized; the last confirmed state wins", async () => {
    const { local, chromeMock } = makeBackgroundChrome({ tabs: [] });
    const log: string[] = [];
    chromeMock.storage.local.set.mockImplementation(async (items: Record<string, unknown>) => {
      if (BYOK_SECRETS_KEY in items) log.push("write");
      for (const [k, v] of Object.entries(items)) local.set(k, v);
    });
    chromeMock.storage.local.remove.mockImplementation(async (key: string | string[]) => {
      const keys = Array.isArray(key) ? key : [key];
      if (keys.includes(BYOK_SECRETS_KEY)) log.push("remove");
      for (const k of keys) local.delete(k);
    });
    const send = vi.fn(async (req: RuntimeRequest): Promise<RuntimeResponse> => {
      log.push(req.type);
      await new Promise((r) => setTimeout(r, 0));
      return handleRuntimeMessage(req, okBatchFetch() as never, POPUP_SENDER);
    });
    const [saved, cleared] = await Promise.all([
      requestSaveByokSecrets(KEY_A, send),
      requestClearByokSecrets(send),
    ]);
    expect(saved).toMatchObject({ ok: true, hasByokKey: true });
    expect(cleared).toMatchObject({ ok: true, hasByokKey: false });
    expect(log).toEqual(["SAVE_BYOK_SECRETS", "write", "CLEAR_BYOK_SECRETS", "remove"]);
    expect(local.has(BYOK_SECRETS_KEY)).toBe(false);
    expect(local.has(BYOK_TRANSITIONS_KEY)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// BLOCK 2: content script switches modes immediately on the broadcast
// ---------------------------------------------------------------------------

class FakeEl {
  nodeType = 1;
  isConnected = true;
  tagName: string;
  children: FakeEl[] = [];
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  parentElement: FakeEl | null = null;
  textContent = "";
  className = "";
  id = "";
  type = "";
  disabled = false;
  rect: Rect | null = null;
  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }
  setAttribute(k: string, v: string) {
    this.attributes.set(k, v);
  }
  getAttribute(k: string) {
    return this.attributes.get(k) ?? null;
  }
  appendChild(c: FakeEl) {
    c.parentElement = this;
    this.children.push(c);
    return c;
  }
  replaceChildren(...nodes: FakeEl[]) {
    this.children = [...nodes];
  }
  addEventListener() {}
  attachShadow() {
    return new FakeEl("#shadow");
  }
  getBoundingClientRect() {
    return this.rect ?? undefined;
  }
  querySelectorAll(sel: string): FakeEl[] {
    const out: FakeEl[] = [];
    const walk = (n: FakeEl) => {
      for (const c of n.children) {
        if (sel === "time" && c.tagName === "TIME") out.push(c);
        if (sel.includes('a[href*="/status/"]') && c.tagName === "A") out.push(c);
        if (sel.includes("article-cover") && c.getAttribute("data-testid") === "article-cover") out.push(c);
        if (sel === '[data-testid="article-title"]' && c.getAttribute("data-testid") === "article-title") out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel: string) {
    return this.querySelectorAll(sel)[0] ?? null;
  }
}

function makeContentArticle(tweetId: string): FakeEl {
  const article = new FakeEl("article");
  article.rect = rect(80, 20, 240, 600);
  const a = new FakeEl("a");
  a.setAttribute("href", `/u/status/${tweetId}`);
  a.appendChild(new FakeEl("time"));
  article.appendChild(a);
  const cover = new FakeEl("div");
  cover.setAttribute("data-testid", "article-cover");
  article.appendChild(cover);
  const title = new FakeEl("div");
  title.setAttribute("data-testid", "article-title");
  title.textContent = "模式切换测试长文";
  article.appendChild(title);
  return article;
}

describe("BLOCK-2: content.ts reacts to SETTINGS_UPDATED immediately", () => {
  let sendMessage: ReturnType<typeof vi.fn>;
  let backgroundHasKey = false;
  let onMessageListeners: Array<(msg: unknown, sender: unknown) => unknown>;

  beforeEach(() => {
    vi.useFakeTimers();
    backgroundHasKey = false;
    onMessageListeners = [];
    (globalThis as { window?: unknown }).window = { innerWidth: 1280, innerHeight: 800 };
    (globalThis as { document?: unknown }).document = {
      body: new FakeEl("body"),
      createElement: (tag: string) => new FakeEl(tag),
      querySelectorAll: () => [],
    };
    sendMessage = vi.fn((req: { type: string }, cb: (res: RuntimeResponse) => void) => {
      if (req.type === "GET_SETTINGS") {
        cb({
          ok: true,
          settings: {
            apiBaseUrl: "https://x-worth-read.vercel.app",
            followedTags: [],
            blockedTags: [],
            autoCollectFromFeed: false,
            hasByokKey: backgroundHasKey,
          },
        });
        return;
      }
      if (req.type === "BATCH_RATINGS") {
        cb({ ok: true, ratings: {} as Record<string, RatingRecord> });
        return;
      }
      cb({ ok: true, items: [], summary: { total: 0, pending: 0, rated: 0 } });
    });
    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        id: RUNTIME_ID,
        lastError: undefined,
        sendMessage,
        onMessage: {
          addListener: (fn: (msg: unknown, sender: unknown) => unknown) => onMessageListeners.push(fn),
          removeListener: (fn: (msg: unknown, sender: unknown) => unknown) => {
            onMessageListeners = onMessageListeners.filter((l) => l !== fn);
          },
        },
      },
    };
    clearContentStateForTests();
  });

  afterEach(() => {
    clearContentStateForTests();
    vi.useRealTimers();
    restoreGlobals();
  });

  const batchCalls = () =>
    sendMessage.mock.calls.filter((c) => (c[0] as { type: string }).type === "BATCH_RATINGS");

  it("enabling BYOK drops the pending batch lookup before it is sent", async () => {
    const id = "2126661354790790401";
    const article = makeContentArticle(id);
    (document as unknown as { querySelectorAll: (s: string) => unknown[] }).querySelectorAll = (s) =>
      s === "article" ? [article] : [];
    setContentSettingsForTests({ autoCollectFromFeed: false, hasByokKey: false });
    scanFeed(); // schedules a public lookup in 350ms

    backgroundHasKey = true;
    expect(await applySettingsUpdatedBroadcast({ type: "SETTINGS_UPDATED", hasByokKey: true }, { id: RUNTIME_ID } as never)).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(batchCalls()).toHaveLength(0);
  });

  it("clearing the key restores public cache lookups for the visible article", async () => {
    const id = "2126661354790790402";
    const article = makeContentArticle(id);
    (document as unknown as { querySelectorAll: (s: string) => unknown[] }).querySelectorAll = (s) =>
      s === "article" ? [article] : [];
    setContentSettingsForTests({ autoCollectFromFeed: false, hasByokKey: true });
    scanFeed();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(batchCalls()).toHaveLength(0);

    backgroundHasKey = false;
    await applySettingsUpdatedBroadcast({ type: "SETTINGS_UPDATED", hasByokKey: false });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(batchCalls()).toHaveLength(1);
    expect((batchCalls()[0][0] as { tweetIds: string[] }).tweetIds).toEqual([id]);
  });

  it("a stale 'no key' broadcast cannot override the background's live BYOK state", async () => {
    const id = "2126661354790790403";
    const article = makeContentArticle(id);
    (document as unknown as { querySelectorAll: (s: string) => unknown[] }).querySelectorAll = (s) =>
      s === "article" ? [article] : [];
    setContentSettingsForTests({ hasByokKey: true });
    scanFeed();
    backgroundHasKey = true; // background still has a key
    await applySettingsUpdatedBroadcast({ type: "SETTINGS_UPDATED", hasByokKey: false });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(batchCalls()).toHaveLength(0);
  });

  it("setupFeedObservers wires the runtime listener; malformed or foreign messages are ignored", async () => {
    const cleanup = setupFeedObservers();
    expect(onMessageListeners).toHaveLength(1);
    const id = "2126661354790790404";
    const article = makeContentArticle(id);
    (document as unknown as { querySelectorAll: (s: string) => unknown[] }).querySelectorAll = (s) =>
      s === "article" ? [article] : [];
    setContentSettingsForTests({ hasByokKey: false });
    scanFeed();

    expect(await applySettingsUpdatedBroadcast({ type: "SETTINGS_UPDATED", hasByokKey: "yes" })).toBe(false);
    expect(await applySettingsUpdatedBroadcast({ type: "SETTINGS_UPDATED", hasByokKey: true }, { id: "evil" } as never)).toBe(false);

    backgroundHasKey = true;
    onMessageListeners[0]({ type: "SETTINGS_UPDATED", hasByokKey: true }, { id: RUNTIME_ID });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(batchCalls()).toHaveLength(0);

    cleanup();
    expect(onMessageListeners).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Final review: partially visible text nodes are conservatively skipped
// ---------------------------------------------------------------------------

describe("FINAL-1: a text node with lines both on and off screen is skipped as a whole", () => {
  afterEach(restoreGlobals);

  /** Layout whose Range reports per-line boxes (lineRects) plus their union. */
  function installLineLayout(computed = new Map<unknown, Record<string, string>>()) {
    installLayout(computed);
    (globalThis as { document?: unknown }).document = {
      createRange: () => {
        let target: (Node2 & { lineRects?: Rect[] }) | null = null;
        const lines = () => target?.lineRects ?? (target?.rect ? [target.rect] : []);
        return {
          selectNodeContents: (n: Node2) => {
            target = n;
          },
          getClientRects: () => lines(),
          getBoundingClientRect: () => {
            const ls = lines();
            if (ls.length === 0) return undefined;
            const top = Math.min(...ls.map((l) => l.top));
            const bottom = Math.max(...ls.map((l) => l.bottom));
            const left = Math.min(...ls.map((l) => l.left));
            const right = Math.max(...ls.map((l) => l.right));
            return { top, bottom, left, right, width: right - left, height: bottom - top };
          },
          detach: () => undefined,
        };
      },
    };
    return computed;
  }

  function multiLine(t: string, lines: Rect[]): Node2 {
    const n = text(t, lines[0]) as Node2 & { lineRects?: Rect[] };
    n.lineRects = lines;
    return n;
  }

  it("skips a long text node straddling the bottom of the viewport; fully visible nodes are kept", () => {
    installLineLayout();
    const straddling = multiLine("可见行[OFFSCREEN_LINE_2][OFFSCREEN_LINE_3]", [
      rect(760, 10, 20, 500), // on screen (viewport height 800)
      rect(780, 10, 20, 500), // bottom edge exactly at 800 -> still inside
      rect(800, 10, 20, 500), // fully below the fold
      rect(820, 10, 20, 500),
    ]);
    const para = el("div", { "data-testid": "tweetText" }, [
      multiLine("完整可见第一段。", [rect(600, 10, 20, 500), rect(620, 10, 20, 300)]),
      straddling,
      multiLine("完整可见第二段。", [rect(700, 10, 20, 500)]),
    ], rect(600, 10, 400, 500));
    const out = extractVisibleText(asEl(para));
    expect(out).toBe("完整可见第一段。完整可见第二段。");
    expect(out).not.toContain("OFFSCREEN_LINE");
    expect(out).not.toContain("可见行");
  });

  it("skips a text node whose lines are partly clipped by an overflow:hidden ancestor", () => {
    const computed = installLineLayout();
    const clipped = multiLine("裁切内首行[CLIPPED_LINE]", [
      rect(110, 10, 20, 280),
      rect(130, 10, 20, 280),
      rect(150, 10, 20, 280), // below the scroller's bottom edge (140)
    ]);
    const inner = el("div", {}, [
      multiLine("裁切框内完整文本。", [rect(100, 10, 20, 280)]),
      clipped,
    ], rect(100, 10, 200, 300));
    const scroller = el("div", {}, [inner], rect(100, 10, 40, 300));
    computed.set(scroller, { overflow: "hidden" });
    const out = extractVisibleText(asEl(inner));
    expect(out).toBe("裁切框内完整文本。");
    expect(out).not.toContain("CLIPPED_LINE");
  });

  it("skips a text node whose overall bounding box exceeds the viewport horizontally", () => {
    installLineLayout();
    const wide = multiLine("[WIDE_LINE]", [rect(100, 1200, 20, 200)]); // right edge 1400 > 1280
    const para = el("div", {}, [multiLine("正常。", [rect(100, 10, 20, 100)]), wide], rect(100, 10, 100, 1270));
    expect(extractVisibleText(asEl(para))).toBe("正常。");
  });

  it("without real layout (no viewport) plain-text extraction is unchanged", () => {
    restoreGlobals();
    const para = el("div", {}, [multiLine("无布局文本A", [rect(5000, 10, 20, 500)]), "无布局文本B"], null);
    expect(extractVisibleText(asEl(para))).toBe("无布局文本A无布局文本B");
  });
});

// ---------------------------------------------------------------------------
// STRUCTURAL: key write / removal inside the worker's serialized critical section
// ---------------------------------------------------------------------------

const batchMsg = (id: string, fetchSpy: ReturnType<typeof okBatchFetch>) =>
  handleRuntimeMessage({ type: "BATCH_RATINGS", tweetIds: [id] }, fetchSpy as never, CONTENT_SENDER);

describe("STRUCT-1: a hang between the passed checks and the commit never lets a lookup through", () => {
  afterEach(() => {
    clearMemoryCacheForTests();
    restoreGlobals();
    vi.restoreAllMocks();
  });

  it("SAVE: TRUSTED_CONTEXTS checked + in_flight record persisted, then a hang right before storage.local.set: 0 batch requests", async () => {
    const { local, chromeMock } = makeBackgroundChrome({ tabs: [] });
    const order: string[] = [];
    const reached = deferred();
    const gate = deferred();
    let armed = true;
    chromeMock.storage.local.setAccessLevel.mockImplementation(async () => {
      order.push("trusted");
      // The TRUSTED_CONTEXTS call right before the key write (after the record
      // was persisted) hangs: every check has passed, nothing is committed yet.
      if (armed && order.includes("record")) {
        armed = false;
        reached.resolve();
        await gate.promise;
      }
    });
    chromeMock.storage.local.set.mockImplementation(async (items: Record<string, unknown>) => {
      if (BYOK_TRANSITIONS_KEY in items) order.push("record");
      if (BYOK_SECRETS_KEY in items) order.push("write");
      for (const [k, v] of Object.entries(items)) local.set(k, v);
    });
    const fetchSpy = okBatchFetch();

    const saving = saveMsg();
    await reached.promise;
    expect(order[0]).toBe("trusted");
    expect(persistedRecords(local)).toEqual([
      expect.objectContaining({ op: "save", state: "in_flight" }),
    ]);
    expect(getActiveByokOpIdsForTests()).toHaveLength(1);

    for (const id of ["2126661354790790601", "2126661354790790602", "2126661354790790603"]) {
      expect(await batchMsg(id, fetchSpy)).toEqual({ ok: true, ratings: {} });
      expect(await handleBatchRatings([id], fetchSpy as never)).toEqual({ ok: true, ratings: {} });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(order).not.toContain("write");

    gate.resolve();
    expect(await saving).toEqual({ ok: true, acknowledged: true, hasByokKey: true });
    expect(order.filter((o) => o !== "trusted")).toEqual(["record", "write"]);
    expect(local.has(BYOK_TRANSITIONS_KEY)).toBe(false);
    expect(getActiveByokOpIdsForTests()).toEqual([]);
    await batchMsg("2126661354790790604", fetchSpy);
    expect(fetchSpy).not.toHaveBeenCalled(); // BYOK confirmed: public lookups stay off
  });

  it("CLEAR: hang after the record is persisted, before storage.local.remove: blocked; resumes only once removal is confirmed", async () => {
    const { local, chromeMock } = makeBackgroundChrome({ tabs: [] });
    local.set(BYOK_SECRETS_KEY, EXISTING_KEY);
    const reached = deferred();
    const gate = deferred();
    let armed = true;
    chromeMock.storage.local.set.mockImplementation(async (items: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(items)) local.set(k, v);
      if (armed && BYOK_TRANSITIONS_KEY in items) {
        armed = false;
        reached.resolve();
        await gate.promise; // record already persisted; the commit has not started
      }
    });
    const fetchSpy = okBatchFetch();
    const clearing = clearMsg();
    await reached.promise;
    expect(persistedRecords(local)).toEqual([expect.objectContaining({ op: "clear", state: "in_flight" })]);
    expect(await batchMsg("2126661354790790611", fetchSpy)).toEqual({ ok: true, ratings: {} });
    expect(removedByokKey(chromeMock.storage.local.remove)).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();

    gate.resolve();
    expect(await clearing).toEqual({ ok: true, acknowledged: true, hasByokKey: false });
    await batchMsg("2126661354790790612", fetchSpy);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe("STRUCT-2: a storage write slower than the old 30 s lease keeps blocking until its result is confirmed", () => {
  afterEach(() => {
    clearMemoryCacheForTests();
    restoreGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("SAVE: storage.local.set resolves only after 31 s / 45 s / 61 s of fake clock: no request at any point, BYOK afterwards", async () => {
    const { local, chromeMock } = makeBackgroundChrome({ tabs: [] });
    const clock = mockClock();
    const reached = deferred();
    const gate = deferred();
    chromeMock.storage.local.set.mockImplementation(async (items: Record<string, unknown>) => {
      if (BYOK_SECRETS_KEY in items) {
        reached.resolve();
        await gate.promise;
      }
      for (const [k, v] of Object.entries(items)) local.set(k, v);
    });
    const fetchSpy = okBatchFetch();
    const saving = saveMsg();
    await reached.promise;

    for (const advance of [31_000, 14_000, 16_000, BYOK_TRANSITION_RECOVERY_MS]) {
      clock.now += advance; // 31 s, 45 s, 61 s, 121 s since the write started
      expect(await batchMsg("2126661354790790621", fetchSpy)).toEqual({ ok: true, ratings: {} });
      expect(await handleBatchRatings(["2126661354790790622"], fetchSpy as never)).toEqual({ ok: true, ratings: {} });
      expect(persistedRecords(local)).toEqual([expect.objectContaining({ op: "save", state: "in_flight" })]);
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    gate.resolve();
    expect(await saving).toEqual({ ok: true, acknowledged: true, hasByokKey: true });
    await batchMsg("2126661354790790623", fetchSpy);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(local.has(BYOK_TRANSITIONS_KEY)).toBe(false);
  });

  it("CLEAR: storage.local.remove resolves after 60 s: blocked throughout, public lookups resume only after confirmation", async () => {
    const { local, chromeMock } = makeBackgroundChrome({ tabs: [] });
    local.set(BYOK_SECRETS_KEY, EXISTING_KEY);
    const clock = mockClock();
    const reached = deferred();
    const gate = deferred();
    chromeMock.storage.local.remove.mockImplementation(async (key: string | string[]) => {
      const keys = Array.isArray(key) ? key : [key];
      if (keys.includes(BYOK_SECRETS_KEY)) {
        reached.resolve();
        await gate.promise;
      }
      for (const k of keys) local.delete(k);
    });
    const fetchSpy = okBatchFetch();
    const clearing = clearMsg();
    await reached.promise;
    for (const advance of [31_000, 29_000]) {
      clock.now += advance;
      expect(await batchMsg("2126661354790790631", fetchSpy)).toEqual({ ok: true, ratings: {} });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    gate.resolve();
    expect(await clearing).toEqual({ ok: true, acknowledged: true, hasByokKey: false });
    await batchMsg("2126661354790790632", fetchSpy);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("a write still pending past the hard wait limit: answers 'uncertain', keeps blocking until the write settles and is confirmed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { local, chromeMock, tabsSend } = makeBackgroundChrome({ tabs: [{ id: 5, url: "https://x.com/home" }] });
    local.set(BYOK_SECRETS_KEY, EXISTING_KEY);
    const reached = deferred();
    const gate = deferred();
    chromeMock.storage.local.remove.mockImplementation(async (key: string | string[]) => {
      const keys = Array.isArray(key) ? key : [key];
      if (keys.includes(BYOK_SECRETS_KEY)) {
        reached.resolve();
        await gate.promise;
      }
      for (const k of keys) local.delete(k);
    });
    const fetchSpy = okBatchFetch();
    const clearing = clearMsg();
    await reached.promise;
    await vi.advanceTimersByTimeAsync(BYOK_STORAGE_WRITE_TIMEOUT_MS + 1);
    expect(await clearing).toEqual({
      ok: false,
      error: "BYOK_STATE_UNCERTAIN",
      message: BYOK_STATE_UNCERTAIN_MESSAGE,
    });
    // The write may still land: marker and in_flight record are kept.
    expect(getActiveByokOpIdsForTests()).toHaveLength(1);
    expect(persistedRecords(local)).toEqual([expect.objectContaining({ op: "clear", state: "in_flight" })]);
    expect(await batchMsg("2126661354790790641", fetchSpy)).toEqual({ ok: true, ratings: {} });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(tabsSend).toHaveBeenLastCalledWith(5, { type: "SETTINGS_UPDATED", hasByokKey: true });

    gate.resolve(); // the slow removal finally lands
    await drain();
    expect(getActiveByokOpIdsForTests()).toEqual([]);
    expect(local.has(BYOK_TRANSITIONS_KEY)).toBe(false);
    expect(tabsSend).toHaveBeenLastCalledWith(5, { type: "SETTINGS_UPDATED", hasByokKey: false });
    await batchMsg("2126661354790790642", fetchSpy);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe("STRUCT-3: worker restarted mid-write / unknown write result: fail closed, recoverable, never stuck", () => {
  afterEach(() => {
    clearMemoryCacheForTests();
    restoreGlobals();
    vi.restoreAllMocks();
  });

  /** Starts a SAVE whose key write never settles in the "old" worker. */
  async function startHangingSave(local: Map<string, unknown>, chromeMock: ReturnType<typeof makeBackgroundChrome>["chromeMock"]) {
    const reached = deferred();
    let armed = true;
    chromeMock.storage.local.set.mockImplementation(async (items: Record<string, unknown>) => {
      if (armed && BYOK_SECRETS_KEY in items) {
        armed = false;
        reached.resolve();
        await new Promise(() => undefined); // Chrome stops the worker here
      }
      for (const [k, v] of Object.entries(items)) local.set(k, v);
    });
    void saveMsg();
    await reached.promise;
    expect(persistedRecords(local)).toEqual([expect.objectContaining({ op: "save", state: "in_flight" })]);
  }

  it("new worker after a crash mid-SAVE: blocked within the recovery grace (key never landed), recovers after it", async () => {
    const { local, chromeMock } = makeBackgroundChrome({ tabs: [] });
    const clock = mockClock();
    const fetchSpy = okBatchFetch();
    await startHangingSave(local, chromeMock);

    vi.resetModules();
    const fresh = await import("../background");
    expect(fresh.getActiveByokOpIdsForTests()).toEqual([]);

    expect(await fresh.handleBatchRatings(["2126661354790790701"], fetchSpy as never)).toEqual({ ok: true, ratings: {} });
    expect(
      await fresh.handleRuntimeMessage({ type: "BATCH_RATINGS", tweetIds: ["2126661354790790702"] }, fetchSpy as never, CONTENT_SENDER)
    ).toEqual({ ok: true, ratings: {} });
    clock.now += BYOK_TRANSITION_RECOVERY_MS - 1;
    await fresh.handleBatchRatings(["2126661354790790703"], fetchSpy as never);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(persistedRecords(local)).toHaveLength(1);

    clock.now += 2; // grace elapsed, storage readable, key state determinate (absent)
    await fresh.handleBatchRatings(["2126661354790790704"], fetchSpy as never);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(local.has(BYOK_TRANSITIONS_KEY)).toBe(false);
    fresh.clearMemoryCacheForTests();
  });

  it("new worker: past the grace but the key state is unreadable -> still blocked; readable again -> recovers", async () => {
    const { local, chromeMock } = makeBackgroundChrome({ tabs: [] });
    const clock = mockClock();
    const fetchSpy = okBatchFetch();
    await startHangingSave(local, chromeMock);
    vi.resetModules();
    const fresh = await import("../background");

    const realGet = chromeMock.storage.local.get.getMockImplementation()!;
    chromeMock.storage.local.get.mockImplementation(async (key?: unknown) => {
      if (key === BYOK_SECRETS_KEY) throw new Error("IO error");
      return realGet(key as string);
    });
    clock.now += BYOK_TRANSITION_RECOVERY_MS * 5;
    await fresh.handleBatchRatings(["2126661354790790711"], fetchSpy as never);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(persistedRecords(local)).toHaveLength(1);

    chromeMock.storage.local.get.mockImplementation(realGet);
    await fresh.handleBatchRatings(["2126661354790790712"], fetchSpy as never);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    fresh.clearMemoryCacheForTests();
  });

  it("new worker: a new SAVE / CLEAR confirmed within the grace clears the orphan at once", async () => {
    for (const next of ["clear", "save"] as const) {
      const { local, chromeMock } = makeBackgroundChrome({ tabs: [] });
      mockClock();
      const fetchSpy = okBatchFetch();
      await startHangingSave(local, chromeMock);
      vi.resetModules();
      const fresh = await import("../background");
      await fresh.handleBatchRatings(["2126661354790790721"], fetchSpy as never);
      expect(fetchSpy).not.toHaveBeenCalled();

      const res =
        next === "clear"
          ? await fresh.handleRuntimeMessage({ type: "CLEAR_BYOK_SECRETS" }, fetchSpy as never, POPUP_SENDER)
          : await fresh.handleRuntimeMessage({ type: "SAVE_BYOK_SECRETS", ...KEY_A }, fetchSpy as never, POPUP_SENDER);
      expect(res).toEqual({ ok: true, acknowledged: true, hasByokKey: next === "save" });
      expect(local.has(BYOK_TRANSITIONS_KEY)).toBe(false);
      await fresh.handleBatchRatings(["2126661354790790722"], fetchSpy as never);
      expect(fetchSpy).toHaveBeenCalledTimes(next === "clear" ? 1 : 0);
      fresh.clearMemoryCacheForTests();
      // The "crashed" worker module still holds its lock on the never-settling write.
      clearMemoryCacheForTests();
      vi.restoreAllMocks();
      restoreGlobals();
    }
  });

  it("storage.local.set throws (SAVE result unknown, no key): 'uncertain' record keeps blocking; a retried SAVE recovers", async () => {
    const { local, chromeMock } = makeBackgroundChrome({ tabs: [] });
    const clock = mockClock();
    const fetchSpy = okBatchFetch();
    let failNext = true;
    chromeMock.storage.local.set.mockImplementation(async (items: Record<string, unknown>) => {
      if (failNext && BYOK_SECRETS_KEY in items) {
        failNext = false;
        throw new Error("QUOTA_BYTES exceeded");
      }
      for (const [k, v] of Object.entries(items)) local.set(k, v);
    });
    const failed = await saveMsg();
    expect(failed).toEqual({ ok: false, error: "BYOK_SAVE_FAILED", message: BYOK_SAVE_FAILED_MESSAGE });
    expect(JSON.stringify(failed)).not.toContain(KEY_A.geminiApiKey);
    expect(persistedRecords(local)).toEqual([expect.objectContaining({ op: "save", state: "uncertain" })]);
    expect(getActiveByokOpIdsForTests()).toEqual([]);

    clock.now += BYOK_TRANSITION_RECOVERY_MS - 1;
    expect(await batchMsg("2126661354790790731", fetchSpy)).toEqual({ ok: true, ratings: {} });
    expect(fetchSpy).not.toHaveBeenCalled();

    expect(await saveMsg()).toEqual({ ok: true, acknowledged: true, hasByokKey: true });
    expect(local.has(BYOK_TRANSITIONS_KEY)).toBe(false);
    expect(local.get(BYOK_SECRETS_KEY)).toEqual(KEY_A);
    await batchMsg("2126661354790790732", fetchSpy);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("storage.local.set throws and the user gives up: the uncertain record self-heals after the grace once the state is readable", async () => {
    const { local, chromeMock } = makeBackgroundChrome({ tabs: [] });
    const clock = mockClock();
    const fetchSpy = okBatchFetch();
    chromeMock.storage.local.set.mockImplementation(async (items: Record<string, unknown>) => {
      if (BYOK_SECRETS_KEY in items) throw new Error("IO error");
      for (const [k, v] of Object.entries(items)) local.set(k, v);
    });
    expect(await saveMsg()).toMatchObject({ ok: false, error: "BYOK_SAVE_FAILED" });
    await batchMsg("2126661354790790741", fetchSpy);
    expect(fetchSpy).not.toHaveBeenCalled();
    clock.now += BYOK_TRANSITION_RECOVERY_MS + 1;
    await batchMsg("2126661354790790742", fetchSpy);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(local.has(BYOK_TRANSITIONS_KEY)).toBe(false);
  });

  it("key state unreadable right after the write: 'uncertain' + fail closed; a retried CLEAR recovers", async () => {
    const { local, chromeMock } = makeBackgroundChrome({ tabs: [] });
    mockClock();
    const fetchSpy = okBatchFetch();
    const realGet = chromeMock.storage.local.get.getMockImplementation()!;
    let unreadable = false;
    chromeMock.storage.local.set.mockImplementation(async (items: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(items)) local.set(k, v);
      if (BYOK_SECRETS_KEY in items) unreadable = true; // storage breaks right after the write
    });
    chromeMock.storage.local.get.mockImplementation(async (key?: unknown) => {
      if (unreadable && key === BYOK_SECRETS_KEY) throw new Error("IO error");
      return realGet(key as string);
    });
    expect(await saveMsg()).toEqual({
      ok: false,
      error: "BYOK_STATE_UNCERTAIN",
      message: BYOK_STATE_UNCERTAIN_MESSAGE,
    });
    expect(persistedRecords(local)).toEqual([expect.objectContaining({ state: "uncertain" })]);
    await batchMsg("2126661354790790751", fetchSpy);
    expect(fetchSpy).not.toHaveBeenCalled();

    unreadable = false;
    expect(await clearMsg()).toEqual({ ok: true, acknowledged: true, hasByokKey: false });
    expect(local.has(BYOK_TRANSITIONS_KEY)).toBe(false);
    await batchMsg("2126661354790790752", fetchSpy);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("storage.local.remove throws while the key is still stored: CLEAR fails, BYOK stays active, no public request", async () => {
    const { local, chromeMock } = makeBackgroundChrome({ tabs: [] });
    local.set(BYOK_SECRETS_KEY, EXISTING_KEY);
    const fetchSpy = okBatchFetch();
    chromeMock.storage.local.remove.mockImplementation(async (key: string | string[]) => {
      const keys = Array.isArray(key) ? key : [key];
      if (keys.includes(BYOK_SECRETS_KEY)) throw new Error("IO error");
      for (const k of keys) local.delete(k);
    });
    expect(await clearMsg()).toEqual({ ok: false, error: "BYOK_CLEAR_FAILED", message: BYOK_CLEAR_FAILED_MESSAGE });
    expect(local.get(BYOK_SECRETS_KEY)).toEqual(EXISTING_KEY);
    await batchMsg("2126661354790790761", fetchSpy);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("TRUSTED_CONTEXTS unavailable or the record cannot be persisted: refused before the key is touched", async () => {
    for (const failure of ["trusted", "persist"] as const) {
      const { local, chromeMock } = makeBackgroundChrome({ tabs: [] });
      local.set(BYOK_SECRETS_KEY, EXISTING_KEY);
      if (failure === "trusted") {
        chromeMock.storage.local.setAccessLevel.mockImplementation(async () => {
          throw new Error("denied");
        });
      } else {
        chromeMock.storage.local.set.mockImplementation(async () => {
          throw new Error("quota");
        });
      }
      for (const send of [saveMsg, clearMsg]) {
        const res = await send();
        expect(res).toMatchObject({
          ok: false,
          error: failure === "trusted" ? "TRUSTED_STORAGE_UNAVAILABLE" : "BYOK_TRANSITION_PERSIST_FAILED",
        });
        if (failure === "persist") expect(res).toMatchObject({ message: BYOK_TRANSITION_PERSIST_FAILED_MESSAGE });
      }
      expect(wroteByokKey(chromeMock.storage.local.set)).toBe(false);
      expect(removedByokKey(chromeMock.storage.local.remove)).toBe(false);
      expect(local.get(BYOK_SECRETS_KEY)).toEqual(EXISTING_KEY);
      expect(getActiveByokOpIdsForTests()).toEqual([]);
      clearMemoryCacheForTests();
      restoreGlobals();
    }
  });

  it("unreadable record store fails closed; a corrupted one fails closed for one grace and then heals; future deadlines are clamped", async () => {
    const { local, chromeMock } = makeBackgroundChrome({ tabs: [] });
    const clock = mockClock();
    const fetchSpy = okBatchFetch();
    const realGet = chromeMock.storage.local.get.getMockImplementation()!;

    chromeMock.storage.local.get.mockImplementation(async (key?: unknown) => {
      if (key === BYOK_TRANSITIONS_KEY) throw new Error("IO error");
      return realGet(key as string);
    });
    expect(await handleBatchRatings(["2126661354790790771"], fetchSpy as never)).toEqual({ ok: true, ratings: {} });
    chromeMock.storage.local.get.mockImplementation(realGet);

    chromeMock.storage.local.setAccessLevel.mockImplementationOnce(async () => {
      throw new Error("denied");
    });
    await handleBatchRatings(["2126661354790790772"], fetchSpy as never);
    expect(fetchSpy).not.toHaveBeenCalled();

    local.set(BYOK_TRANSITIONS_KEY, "garbage");
    await handleBatchRatings(["2126661354790790773"], fetchSpy as never);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(persistedRecords(local)).toEqual([
      expect.objectContaining({ id: BYOK_RECOVERY_TRANSITION_ID, state: "uncertain" }),
    ]);
    clock.now += BYOK_TRANSITION_RECOVERY_MS + 1;
    await handleBatchRatings(["2126661354790790774"], fetchSpy as never);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(local.has(BYOK_TRANSITIONS_KEY)).toBe(false);

    const far = clock.now + 10 * 365 * 24 * 3600 * 1000;
    local.set(BYOK_TRANSITIONS_KEY, {
      opFuture: { id: "opFuture", op: "save", state: "in_flight", startedAt: far, updatedAt: far, expiresAt: far },
    });
    await handleBatchRatings(["2126661354790790775"], fetchSpy as never);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    clock.now += BYOK_TRANSITION_RECOVERY_MS + 1;
    await handleBatchRatings(["2126661354790790776"], fetchSpy as never);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});

describe("STRUCT-4: forged senders can never save / clear the BYOK key", () => {
  afterEach(() => {
    clearMemoryCacheForTests();
    restoreGlobals();
    vi.restoreAllMocks();
  });

  const OTHER_ID = "abcdefghijklmnopabcdefghijklmnop";
  const POPUP_URL = `chrome-extension://${RUNTIME_ID}/popup.html`;
  const FORGED_SENDERS: Array<[string, unknown]> = [
    ["content script (sender.tab)", CONTENT_SENDER],
    ["content script claiming the popup URL", { id: RUNTIME_ID, url: POPUP_URL, tab: { id: 3 } }],
    ["web page URL", { id: RUNTIME_ID, url: "https://x.com/home" }],
    ["other extension", { id: OTHER_ID, url: `chrome-extension://${OTHER_ID}/popup.html` }],
    ["other extension id with our URL", { id: OTHER_ID, url: POPUP_URL }],
    ["missing sender.url", { id: RUNTIME_ID }],
    ["missing sender.id", { url: POPUP_URL }],
    ["host-prefix spoof", { id: RUNTIME_ID, url: `chrome-extension://${RUNTIME_ID}.evil.com/popup.html` }],
    ["other page of ours", { id: RUNTIME_ID, url: `chrome-extension://${RUNTIME_ID}/evil.html` }],
    ["mismatching origin", { id: RUNTIME_ID, url: POPUP_URL, origin: "https://x.com" }],
    ["non-string url", { id: RUNTIME_ID, url: 42 }],
    ["empty sender", {}],
    ["null sender", null],
    ["no sender", undefined],
  ];

  it.each(FORGED_SENDERS)("%s: SAVE / CLEAR refused with zero storage.local access", async (_label, sender) => {
    const { local, chromeMock, tabsSend } = makeBackgroundChrome({ tabs: [{ id: 1, url: "https://x.com/home" }] });
    local.set(BYOK_SECRETS_KEY, EXISTING_KEY);
    for (const msg of [
      { type: "SAVE_BYOK_SECRETS", geminiApiKey: "attacker-key-123", geminiModel: "gemini-2.5-flash", twitterApiIoKey: "" },
      { type: "CLEAR_BYOK_SECRETS" },
      { type: "SAVE_BYOK_SECRETS", junk: true },
    ]) {
      const res = await handleRuntimeMessage(msg, okBatchFetch() as never, sender as never);
      expect(res).toEqual({ ok: false, error: "FORBIDDEN_SENDER", message: BYOK_FORBIDDEN_SENDER_MESSAGE });
      expect(JSON.stringify(res)).not.toContain("attacker-key-123");
    }
    expect(chromeMock.storage.local.set).not.toHaveBeenCalled();
    expect(chromeMock.storage.local.remove).not.toHaveBeenCalled();
    expect(chromeMock.storage.local.get).not.toHaveBeenCalled();
    expect(chromeMock.storage.local.setAccessLevel).not.toHaveBeenCalled();
    expect(tabsSend).not.toHaveBeenCalled();
    expect(local.get(BYOK_SECRETS_KEY)).toEqual(EXISTING_KEY);
  });

  it("without a runtime id even the real popup URL is refused (fail closed)", async () => {
    const { chromeMock } = makeBackgroundChrome();
    (chromeMock.runtime as { id?: string }).id = undefined;
    expect(await saveMsg()).toMatchObject({ ok: false, error: "FORBIDDEN_SENDER" });
    expect(await clearMsg()).toMatchObject({ ok: false, error: "FORBIDDEN_SENDER" });
    expect(chromeMock.storage.local.set).not.toHaveBeenCalled();
    expect(chromeMock.storage.local.remove).not.toHaveBeenCalled();
  });

  it("the trusted popup with a malformed payload is rejected without echoing the key or touching storage", async () => {
    const { chromeMock } = makeBackgroundChrome();
    for (const bad of [
      { type: "SAVE_BYOK_SECRETS", geminiApiKey: "leak-me-999", geminiModel: "gemini-2.5-flash", twitterApiIoKey: "", extra: 1 },
      { type: "SAVE_BYOK_SECRETS", geminiApiKey: "leak-me-999", geminiModel: "../evil", twitterApiIoKey: "" },
      { type: "SAVE_BYOK_SECRETS", geminiApiKey: "leak-me-999", geminiModel: "gemini-2.5-flash" },
      { type: "SAVE_BYOK_SECRETS", geminiApiKey: "x".repeat(513), geminiModel: "gemini-2.5-flash", twitterApiIoKey: "" },
      { type: "CLEAR_BYOK_SECRETS", geminiApiKey: "leak-me-999" },
    ]) {
      const res = await handleRuntimeMessage(bad, okBatchFetch() as never, POPUP_SENDER);
      expect(res).toMatchObject({ ok: false, error: "INVALID_MESSAGE" });
      expect(JSON.stringify(res)).not.toContain("leak-me-999");
    }
    expect(chromeMock.storage.local.set).not.toHaveBeenCalled();
    expect(chromeMock.storage.local.remove).not.toHaveBeenCalled();
  });

  it("the real popup sender is accepted (query / hash on popup.html allowed)", async () => {
    const { local } = makeBackgroundChrome({ tabs: [] });
    const res = await handleRuntimeMessage(
      { type: "SAVE_BYOK_SECRETS", ...KEY_A },
      okBatchFetch() as never,
      { id: RUNTIME_ID, url: `${POPUP_URL}?tab=settings#byok`, origin: `chrome-extension://${RUNTIME_ID}` } as never
    );
    expect(res).toEqual({ ok: true, acknowledged: true, hasByokKey: true });
    expect(local.get(BYOK_SECRETS_KEY)).toEqual(KEY_A);
  });
});
