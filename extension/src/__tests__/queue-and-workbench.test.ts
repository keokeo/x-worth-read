import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BYOK_SECRETS_KEY,
  clearMemoryCacheForTests,
  formatBadgeText,
  handleBatchRatings,
  handleRateTweet,
  handleRuntimeMessage,
  initBackgroundListeners,
  QUEUE_STORAGE_KEY,
  SETTINGS_KEY,
} from "../background";
import {
  clearContentStateForTests,
  renderBarContent,
  scanFeed,
  setContentSettingsForTests,
  setupFeedObservers,
} from "../content";
import {
  EMPTY_QUEUE_TEXT,
  isRateLimitOrQuotaError,
  renderQueueItemsDom,
  runSerialBatchRating,
} from "../popup";
import {
  buildCanonicalTweetUrl,
  sanitizeExtensionSettings,
  sanitizeFeedArticleCandidate,
  sanitizeStoredQueueItem,
  sanitizeStoredQueueState,
  validateRuntimeRequest,
} from "../security";
import type {
  FeedArticleCandidate,
  QueueItem,
  QueueStoreState,
  RatingRecord,
  RuntimeResponse,
} from "../types";

function makeTweetId(n: number): string {
  return String(2126661354790785000n + BigInt(n));
}

function makeCandidate(
  n: number,
  overrides: Partial<FeedArticleCandidate> = {}
): FeedArticleCandidate {
  const tweetId = overrides.tweetId ?? makeTweetId(n);
  return {
    tweetId,
    kind: "article",
    authorName: `Author ${n}`,
    authorHandle: `author_${n}`,
    titleOrExcerpt: `Article title ${n}`,
    likes: 100 + n,
    bookmarks: 200 + n,
    url: `https://x.com/i/web/status/${tweetId}`,
    ...overrides,
  };
}

function makeRating(
  tweetId: string,
  overrides: Partial<RatingRecord> = {}
): RatingRecord {
  return {
    tweet_id: tweetId,
    url: `https://x.com/tester/status/${tweetId}`,
    author_name: "Tester",
    author_handle: "tester",
    author_avatar: null,
    title: "Rated Long Article",
    is_article: true,
    char_len: 4200,
    estimated_read_mins: 8,
    metrics: {
      likes: 120,
      bookmarks: 280,
      replies: 15,
      retweets: 20,
      views: 15000,
      char_len: 4200,
      estimated_read_mins: 8,
      bookmark_to_like_ratio: 2.33,
      reply_to_like_ratio: 0.13,
      engagement_rate_pct: 2.9,
    },
    scoring_version: 2,
    grade: "S",
    total_score: 91,
    breakdown: { content: 91, parts: { evidence: 40, density: 31, honesty: 20 } },
    penalties: [],
    penalty_total: 0,
    tags: ["硬核实测", "AI"],
    verdict: "一手硬核实测，含完整数据和代码，强烈推荐精读。",
    unique_value: "给出可复现成本对比与避坑清单。",
    model: "gemini-4-hydrogen",
    rated_at: "2026-12-03T02:00:00.000Z",
    expires_at: "2026-12-04T02:00:00.000Z",
    ...overrides,
  };
}

function createMockChrome(
  initialSync: Record<string, unknown> = {},
  initialLocal: Record<string, unknown> = {}
) {
  const syncStore = new Map<string, unknown>(Object.entries(initialSync));
  const localStore = new Map<string, unknown>(Object.entries(initialLocal));

  const makeArea = (store: Map<string, unknown>) => ({
    get: vi.fn(async (key?: string | string[]) => {
      if (!key) return Object.fromEntries(store.entries());
      const keys = Array.isArray(key) ? key : [key];
      const out: Record<string, unknown> = {};
      for (const k of keys) {
        if (store.has(k)) out[k] = store.get(k);
      }
      return out;
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(items)) {
        store.set(k, v);
      }
    }),
    remove: vi.fn(async (key: string | string[]) => {
      const keys = Array.isArray(key) ? key : [key];
      for (const k of keys) {
        store.delete(k);
      }
    }),
  });

  const setBadgeText = vi.fn(async () => {});
  const setBadgeBackgroundColor = vi.fn(async () => {});
  const setBadgeTextColor = vi.fn(async () => {});

  return {
    syncStore,
    localStore,
    setBadgeText,
    chromeMock: {
      storage: {
        sync: makeArea(syncStore),
        local: {
          ...makeArea(localStore),
          setAccessLevel: vi.fn(async () => undefined),
        },
      },
      action: {
        setBadgeText,
        setBadgeBackgroundColor,
        setBadgeTextColor,
      },
      runtime: {
        onInstalled: { addListener: vi.fn() },
        onStartup: { addListener: vi.fn() },
        onMessage: { addListener: vi.fn() },
      },
    },
  };
}

function createStrictFakeDom() {
  class FakeNode {
    nodeType: number;
    tagName: string;
    children: FakeNode[] = [];
    attributes = new Map<string, string>();
    listeners = new Map<string, Array<(e: unknown) => unknown>>();
    style: Record<string, string> = {};
    id = "";
    className = "";
    type = "";
    title = "";
    disabled = false;
    shadowRoot: FakeNode | null = null;
    shadowMode: "open" | "closed" | null = null;
    _internalShadow: FakeNode | null = null;
    private _text = "";

    constructor(tagName: string, nodeType = 1, text = "") {
      this.tagName = tagName.toUpperCase();
      this.nodeType = nodeType;
      this._text = text;
    }

    get textContent(): string {
      if (this.nodeType === 3) return this._text;
      return this._text + this.children.map((c) => c.textContent).join("");
    }

    set textContent(v: string) {
      this._text = String(v);
      this.children = [];
    }

    set innerHTML(_v: string) {
      throw new Error("SECURITY VIOLATION: innerHTML must never be assigned");
    }

    set outerHTML(_v: string) {
      throw new Error("SECURITY VIOLATION: outerHTML must never be assigned");
    }

    insertAdjacentHTML() {
      throw new Error("SECURITY VIOLATION: insertAdjacentHTML must never be called");
    }

    appendChild(child: FakeNode): FakeNode {
      this.children.push(child);
      return child;
    }

    replaceChildren(...nodes: FakeNode[]) {
      this.children = [...nodes];
    }

    setAttribute(k: string, v: string) {
      this.attributes.set(k, v);
    }

    getAttribute(k: string): string | null {
      return this.attributes.get(k) ?? null;
    }

    addEventListener(type: string, cb: (e: unknown) => unknown) {
      const list = this.listeners.get(type) ?? [];
      list.push(cb);
      this.listeners.set(type, list);
    }

    async dispatchClick(isTrusted = true) {
      const list = this.listeners.get("click") ?? [];
      for (const cb of list) {
        await cb({ isTrusted, stopPropagation: vi.fn() });
      }
    }

    attachShadow(init: { mode: "open" | "closed" }): FakeNode {
      this.shadowMode = init.mode;
      const root = new FakeNode("#SHADOW-ROOT", 11);
      this._internalShadow = root;
      this.shadowRoot = init.mode === "open" ? root : null;
      return root;
    }
  }

  const body = new FakeNode("body");
  (globalThis as { document?: unknown }).document = {
    body,
    getElementById: () => null,
    createElement: (tag: string) => new FakeNode(tag),
    createTextNode: (text: string) => new FakeNode("#text", 3, text),
  };

  return { FakeNode, body };
}

describe("Queue storage, deduplication, caps, dismissedIds, and Action Badge", () => {
  const originalChrome = (globalThis as { chrome?: unknown }).chrome;

  afterEach(() => {
    clearMemoryCacheForTests();
    if (originalChrome === undefined) {
      delete (globalThis as { chrome?: unknown }).chrome;
    } else {
      (globalThis as { chrome?: unknown }).chrome = originalChrome;
    }
  });

  it("stores queue strictly in chrome.storage.local, orders newest first, deduplicates without downgrading rated, and caps at 100", async () => {
    const { syncStore, localStore, setBadgeText, chromeMock } = createMockChrome({
      [SETTINGS_KEY]: { apiBaseUrl: "https://worthread.example.com" },
    });
    (globalThis as { chrome?: unknown }).chrome = chromeMock;

    // Enqueue 3 items
    const res1 = await handleRuntimeMessage({
      type: "ENQUEUE_FEED_ARTICLES",
      items: [makeCandidate(1), makeCandidate(2), makeCandidate(3)],
    });
    expect(res1.ok).toBe(true);
    if (res1.ok && "items" in res1) {
      expect(res1.items.map((i) => i.tweetId)).toEqual([
        makeTweetId(3),
        makeTweetId(2),
        makeTweetId(1),
      ]);
      expect(res1.summary).toEqual({ total: 3, pending: 3, rated: 0 });
      expect(res1.addedCount).toBe(3);
    }

    // Stored in chrome.storage.local, NEVER chrome.storage.sync
    expect(localStore.has(QUEUE_STORAGE_KEY)).toBe(true);
    expect(syncStore.has(QUEUE_STORAGE_KEY)).toBe(false);
    expect(setBadgeText).toHaveBeenLastCalledWith({ text: "3" });

    // Rate item #2 -> automatically promotes item #2 in queue to "rated" and updates badge to "2"
    const rated2 = makeRating(makeTweetId(2));
    const rateFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ cached: false, rating: rated2 }),
    }));
    const rateRes = await handleRateTweet(
      makeTweetId(2),
      rateFetch as unknown as typeof fetch
    );
    expect(rateRes.ok).toBe(true);
    expect(setBadgeText).toHaveBeenLastCalledWith({ text: "2" });

    // Re-seeing item #2 in feed updates likes/title WITHOUT downgrading status from "rated" back to "pending"
    const resReSee = await handleRuntimeMessage({
      type: "ENQUEUE_FEED_ARTICLES",
      items: [
        makeCandidate(2, {
          likes: 999,
          titleOrExcerpt: "Updated title for item 2",
        }),
      ],
    });
    expect(resReSee.ok).toBe(true);
    if (resReSee.ok && "items" in resReSee) {
      const item2 = resReSee.items.find((i) => i.tweetId === makeTweetId(2));
      expect(item2?.status).toBe("rated");
      expect(item2?.rating?.grade).toBe("S");
      expect(item2?.likes).toBe(999);
      expect(item2?.titleOrExcerpt).toBe("Updated title for item 2");
      expect(resReSee.summary).toEqual({ total: 3, pending: 2, rated: 1 });
    }

    // Enqueue 125 pending items across batches -> enforces 100-item cap while
    // protecting rated item #2 (evicts oldest pending items first).
    for (let start = 10; start < 125; start += 25) {
      const batch = Array.from({ length: 25 }, (_, i) => makeCandidate(start + i));
      const r = await handleRuntimeMessage({
        type: "ENQUEUE_FEED_ARTICLES",
        items: batch,
      });
      expect(r.ok).toBe(true);
    }

    const qRes = await handleRuntimeMessage({ type: "GET_QUEUE" });
    expect(qRes.ok).toBe(true);
    if (qRes.ok && "items" in qRes) {
      expect(qRes.items.length).toBe(100);
      // Most recently discovered pending item (#134) is first; oldest rated item (#2) is preserved
      expect(qRes.items[0].tweetId).toBe(makeTweetId(134));
      expect(qRes.items[98].tweetId).toBe(makeTweetId(36));
      expect(qRes.items[99].tweetId).toBe(makeTweetId(2));
      expect(qRes.items[99].status).toBe("rated");
      expect(qRes.summary).toEqual({ total: 100, pending: 99, rated: 1 });
      // 99 pending items + 1 protected rated item -> badge shows "99"
      expect(setBadgeText).toHaveBeenLastCalledWith({ text: "99" });
    }
  });

  it("evicts oldest pending items before rated items at cap=100, and trims oldest rated items only when rated alone exceeds 100", async () => {
    const { localStore, chromeMock } = createMockChrome({
      [SETTINGS_KEY]: { apiBaseUrl: "https://worthread.example.com" },
    });
    (globalThis as { chrome?: unknown }).chrome = chromeMock;

    // Seed 99 rated items (#1..#99, oldest=#1, newest=#99) + 1 pending item (#201) = 100 stored items
    const baseMs = Date.parse("2026-12-01T00:00:00.000Z");
    const seededItems: QueueItem[] = [
      ...Array.from({ length: 99 }, (_, i) => {
        const n = i + 1;
        const id = makeTweetId(n);
        return {
          ...makeCandidate(n),
          discoveredAt: new Date(baseMs + n * 1000).toISOString(),
          status: "rated" as const,
          rating: makeRating(id),
        };
      }),
      {
        ...makeCandidate(201),
        discoveredAt: new Date(baseMs + 500_000).toISOString(),
        status: "pending" as const,
      },
    ];
    localStore.set(QUEUE_STORAGE_KEY, { items: seededItems, dismissedIds: [] });

    // Pre-populate memoryCache with 3 freshly rated articles (#100, #101, #102)
    const freshRatedIds = [100, 101, 102].map((n) => makeTweetId(n));
    const batchFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ratings: Object.fromEntries(freshRatedIds.map((id) => [id, makeRating(id)])),
      }),
    }));
    await handleBatchRatings(freshRatedIds, batchFetch as unknown as typeof fetch);

    // Enqueue those 3 rated articles + 1 new pending article (#202) -> 102 rated + 2 pending total
    const res = await handleRuntimeMessage({
      type: "ENQUEUE_FEED_ARTICLES",
      items: [
        makeCandidate(100),
        makeCandidate(101),
        makeCandidate(102),
        makeCandidate(202),
      ],
    });
    expect(res.ok).toBe(true);
    if (res.ok && "items" in res) {
      expect(res.items.length).toBe(100);
      // All pending items (#201, #202) dropped first; oldest 2 rated items (#1, #2) trimmed -> #3..#102 kept
      expect(res.items.every((item) => item.status === "rated")).toBe(true);
      expect(res.items[0].tweetId).toBe(makeTweetId(102));
      expect(res.items[99].tweetId).toBe(makeTweetId(3));
      expect(res.summary).toEqual({ total: 100, pending: 0, rated: 100 });
    }
  });

  it("handleBatchRatings falls back to chrome.storage.local x_worthread_queue on BYOK skip, backend miss, or offline error and backfills memoryCache", async () => {
    const idLocalOnly = makeTweetId(501);
    const idBackendHit = makeTweetId(502);
    const idPending = makeTweetId(503);
    const idTampered = makeTweetId(504);

    const localRating = makeRating(idLocalOnly, {
      grade: "S",
      total_score: 91,
      breakdown: { content: 91, parts: { evidence: 37, density: 32, honesty: 22 } },
    });
    const staleLocalBackendHit = makeRating(idBackendHit, {
      grade: "B",
      total_score: 65,
      breakdown: { content: 65, parts: { evidence: 25, density: 22, honesty: 18 } },
    });
    const freshBackendHit = makeRating(idBackendHit, {
      grade: "A",
      total_score: 82,
      breakdown: { content: 82, parts: { evidence: 33, density: 29, honesty: 20 } },
    });
    const tamperedRating = {
      ...makeRating(idTampered),
      total_score: 99, // disagrees with breakdown sum 90 -> rejected by validateRatingRecord
    };

    const seedQueue = {
      items: [
        {
          ...makeCandidate(501),
          discoveredAt: "2026-12-01T01:00:00.000Z",
          status: "rated",
          rating: localRating,
        },
        {
          ...makeCandidate(502),
          discoveredAt: "2026-12-01T02:00:00.000Z",
          status: "rated",
          rating: staleLocalBackendHit,
        },
        {
          ...makeCandidate(503),
          discoveredAt: "2026-12-01T03:00:00.000Z",
          status: "pending",
        },
        {
          ...makeCandidate(504),
          discoveredAt: "2026-12-01T04:00:00.000Z",
          status: "rated",
          rating: tamperedRating,
        },
      ],
      dismissedIds: [],
    };

    // Case 1: BYOK mode -> zero backend calls, returns valid local rated entries, ignores pending/tampered
    const { localStore: byokLocal, chromeMock: byokChrome } = createMockChrome(
      { [SETTINGS_KEY]: { apiBaseUrl: "https://worthread.example.com" } },
      {
        [BYOK_SECRETS_KEY]: { geminiApiKey: "test-byok-key", geminiModel: "gemini-2.5-flash" },
        [QUEUE_STORAGE_KEY]: seedQueue,
      }
    );
    (globalThis as { chrome?: unknown }).chrome = byokChrome;
    const byokFetch = vi.fn();

    const byokRes = await handleBatchRatings(
      [idLocalOnly, idPending, idTampered],
      byokFetch as unknown as typeof fetch
    );
    expect(byokFetch).not.toHaveBeenCalled();
    expect(byokRes.ok).toBe(true);
    if (byokRes.ok && "ratings" in byokRes) {
      expect(Object.keys(byokRes.ratings)).toEqual([idLocalOnly]);
      expect(byokRes.ratings[idLocalOnly].total_score).toBe(91);
    }

    // Verify memoryCache was backfilled: even after clearing local queue, next lookup hits memoryCache
    byokLocal.delete(QUEUE_STORAGE_KEY);
    const cachedFollowUp = await handleBatchRatings(
      [idLocalOnly],
      byokFetch as unknown as typeof fetch
    );
    expect(byokFetch).not.toHaveBeenCalled();
    expect(cachedFollowUp.ok && "ratings" in cachedFollowUp && cachedFollowUp.ratings[idLocalOnly]?.total_score).toBe(91);

    // Case 2: Public mode -> backend hit wins for idBackendHit, backend miss falls back to local queue for idLocalOnly
    clearMemoryCacheForTests();
    const { chromeMock: publicChrome } = createMockChrome(
      { [SETTINGS_KEY]: { apiBaseUrl: "https://worthread.example.com" } },
      { [QUEUE_STORAGE_KEY]: seedQueue }
    );
    (globalThis as { chrome?: unknown }).chrome = publicChrome;
    const publicFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ratings: { [idBackendHit]: freshBackendHit } }),
    }));

    const pubRes = await handleBatchRatings(
      [idLocalOnly, idBackendHit, idPending, idTampered],
      publicFetch as unknown as typeof fetch
    );
    expect(publicFetch).toHaveBeenCalledTimes(1);
    expect(pubRes.ok).toBe(true);
    if (pubRes.ok && "ratings" in pubRes) {
      expect(Object.keys(pubRes.ratings).sort()).toEqual([idLocalOnly, idBackendHit]);
      expect(pubRes.ratings[idBackendHit].total_score).toBe(82);
      expect(pubRes.ratings[idLocalOnly].total_score).toBe(91);
    }

    // Case 3: Public mode offline / network error -> falls back to local queue
    clearMemoryCacheForTests();
    const offlineFetch = vi.fn(async () => {
      throw new Error("offline");
    });
    const offlineRes = await handleBatchRatings(
      [idLocalOnly],
      offlineFetch as unknown as typeof fetch
    );
    expect(offlineFetch).toHaveBeenCalledTimes(1);
    expect(offlineRes.ok && "ratings" in offlineRes && offlineRes.ratings[idLocalOnly]?.total_score).toBe(91);
  });

  it("enforces dismissedIds (max 200), blocks auto-recollect after dismiss, allows manual re-enqueue, and supports remove/clear", async () => {
    const { localStore, setBadgeText, chromeMock } = createMockChrome();
    (globalThis as { chrome?: unknown }).chrome = chromeMock;

    const id1 = makeTweetId(1);
    const id2 = makeTweetId(2);

    await handleRuntimeMessage({
      type: "ENQUEUE_FEED_ARTICLES",
      items: [makeCandidate(1), makeCandidate(2)],
    });

    // Dismiss item 1
    const disRes = await handleRuntimeMessage({
      type: "DISMISS_QUEUE_ITEM",
      tweetId: id1,
    });
    expect(disRes.ok).toBe(true);
    if (disRes.ok && "items" in disRes) {
      expect(disRes.items.map((i) => i.tweetId)).toEqual([id2]);
    }
    expect(setBadgeText).toHaveBeenLastCalledWith({ text: "1" });

    // Auto-collect MUST skip dismissed item 1
    const autoRetry = await handleRuntimeMessage({
      type: "ENQUEUE_FEED_ARTICLES",
      items: [makeCandidate(1)],
      manual: false,
    });
    expect(autoRetry.ok).toBe(true);
    if (autoRetry.ok && "items" in autoRetry) {
      expect(autoRetry.items.map((i) => i.tweetId)).toEqual([id2]);
      expect(autoRetry.addedCount).toBe(0);
    }

    // Explicit manual enqueue (+ 待评) un-dismisses and re-adds item 1
    const manualAdd = await handleRuntimeMessage({
      type: "ENQUEUE_FEED_ARTICLES",
      items: [makeCandidate(1)],
      manual: true,
    });
    expect(manualAdd.ok).toBe(true);
    if (manualAdd.ok && "items" in manualAdd) {
      expect(manualAdd.items.map((i) => i.tweetId)).toEqual([id1, id2]);
      expect(manualAdd.addedCount).toBe(1);
    }

    // REMOVE_QUEUE_ITEM removes item 2 WITHOUT adding it to dismissedIds
    const remRes = await handleRuntimeMessage({
      type: "REMOVE_QUEUE_ITEM",
      tweetId: id2,
    });
    expect(remRes.ok).toBe(true);
    const autoAfterRemove = await handleRuntimeMessage({
      type: "ENQUEUE_FEED_ARTICLES",
      items: [makeCandidate(2)],
    });
    expect(autoAfterRemove.ok).toBe(true);
    if (autoAfterRemove.ok && "items" in autoAfterRemove) {
      expect(autoAfterRemove.items.some((i) => i.tweetId === id2)).toBe(true);
    }

    // CLEAR_QUEUE mode "rated" keeps pending items; mode "all" clears everything
    const rated1 = makeRating(id1);
    localStore.set(QUEUE_STORAGE_KEY, {
      items: [
        {
          ...makeCandidate(1),
          discoveredAt: "2026-12-03T02:00:00.000Z",
          status: "rated",
          rating: rated1,
        },
        {
          ...makeCandidate(2),
          discoveredAt: "2026-12-03T01:00:00.000Z",
          status: "pending",
        },
      ],
      dismissedIds: [makeTweetId(500)],
    });

    const clearRated = await handleRuntimeMessage({
      type: "CLEAR_QUEUE",
      mode: "rated",
    });
    expect(clearRated.ok).toBe(true);
    if (clearRated.ok && "items" in clearRated) {
      expect(clearRated.items.map((i) => i.tweetId)).toEqual([id2]);
    }
    expect(setBadgeText).toHaveBeenLastCalledWith({ text: "1" });

    const clearAll = await handleRuntimeMessage({
      type: "CLEAR_QUEUE",
      mode: "all",
    });
    expect(clearAll.ok).toBe(true);
    if (clearAll.ok && "items" in clearAll) {
      expect(clearAll.items).toEqual([]);
    }
    expect(setBadgeText).toHaveBeenLastCalledWith({ text: "" });

    // Dismiss 215 distinct tweetIds -> dismissedIds capped at most recent 200
    for (let i = 1; i <= 215; i += 1) {
      await handleRuntimeMessage({
        type: "DISMISS_QUEUE_ITEM",
        tweetId: makeTweetId(1000 + i),
      });
    }
    const stored = localStore.get(QUEUE_STORAGE_KEY) as QueueStoreState;
    expect(stored.dismissedIds.length).toBe(200);
    expect(stored.dismissedIds[0]).toBe(makeTweetId(1016));
    expect(stored.dismissedIds[199]).toBe(makeTweetId(1215));
  });

  it("synchronizes BATCH_RATINGS hits and memoryCache hits into queue automatically and formats badges accurately", async () => {
    const { setBadgeText, chromeMock } = createMockChrome({
      [SETTINGS_KEY]: { apiBaseUrl: "https://worthread.example.com" },
    });
    (globalThis as { chrome?: unknown }).chrome = chromeMock;

    expect(formatBadgeText(0)).toBe("");
    expect(formatBadgeText(-1)).toBe("");
    expect(formatBadgeText(1)).toBe("1");
    expect(formatBadgeText(99)).toBe("99");
    expect(formatBadgeText(100)).toBe("99+");
    expect(formatBadgeText(250)).toBe("99+");

    const idA = makeTweetId(10);
    const idB = makeTweetId(11);

    await handleRuntimeMessage({
      type: "ENQUEUE_FEED_ARTICLES",
      items: [makeCandidate(10)],
    });
    expect(setBadgeText).toHaveBeenLastCalledWith({ text: "1" });

    // BATCH_RATINGS returns rating for idA AND idB (idB is not in queue yet)
    const batchFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ratings: {
          [idA]: makeRating(idA, {
            grade: "A",
            total_score: 82,
            breakdown: { content: 82, parts: { evidence: 33, density: 29, honesty: 20 } },
          }),
          [idB]: makeRating(idB, {
            grade: "S",
            total_score: 94,
            breakdown: { content: 94, parts: { evidence: 40, density: 33, honesty: 21 } },
          }),
        },
      }),
    }));
    await handleBatchRatings([idA, idB], batchFetch as unknown as typeof fetch);

    // idA in queue is now automatically rated, badge drops to ""
    expect(setBadgeText).toHaveBeenLastCalledWith({ text: "" });
    const qAfterBatch = await handleRuntimeMessage({ type: "GET_QUEUE" });
    expect(qAfterBatch.ok).toBe(true);
    if (qAfterBatch.ok && "items" in qAfterBatch) {
      expect(qAfterBatch.items[0].status).toBe("rated");
      expect(qAfterBatch.items[0].rating?.grade).toBe("A");
    }

    // Now enqueue idB which is already in memoryCache -> immediately stored as "rated"
    const enqB = await handleRuntimeMessage({
      type: "ENQUEUE_FEED_ARTICLES",
      items: [makeCandidate(11)],
    });
    expect(enqB.ok).toBe(true);
    if (enqB.ok && "items" in enqB) {
      const itemB = enqB.items.find((i) => i.tweetId === idB);
      expect(itemB?.status).toBe("rated");
      expect(itemB?.rating?.grade).toBe("S");
    }

    // Lifecycle listeners refresh action badge on install & startup
    initBackgroundListeners();
    expect(chromeMock.runtime.onInstalled.addListener).toHaveBeenCalled();
    expect(chromeMock.runtime.onStartup.addListener).toHaveBeenCalled();
  });

  it("propagates HTTP 429 / 503 status from handleRateTweet and keeps settings backwards-compatible", async () => {
    const { chromeMock } = createMockChrome({
      [SETTINGS_KEY]: { apiBaseUrl: "https://worthread.example.com" },
    });
    (globalThis as { chrome?: unknown }).chrome = chromeMock;

    // Legacy settings without autoCollectFromFeed default to true
    expect(
      sanitizeExtensionSettings({ apiBaseUrl: "http://localhost:3000" })
        .autoCollectFromFeed
    ).toBe(true);
    expect(
      sanitizeExtensionSettings({
        apiBaseUrl: "http://localhost:3000",
        autoCollectFromFeed: false,
      }).autoCollectFromFeed
    ).toBe(false);

    const rateLimitFetch = vi.fn(async () => ({
      ok: false,
      status: 429,
      json: async () => ({
        error: "QUOTA_EXCEEDED",
        message: "今日免费评级额度已用完",
      }),
    }));
    const res = await handleRateTweet(
      makeTweetId(55),
      rateLimitFetch as unknown as typeof fetch
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe(429);
      expect(res.error).toBe("QUOTA_EXCEEDED");
      expect(isRateLimitOrQuotaError(res)).toBe(true);
    }
  });
});

describe("Content script bar modes (+ 待评 vs 已收待评) and isTrusted protection", () => {
  const originalDocument = (globalThis as { document?: unknown }).document;
  const originalChrome = (globalThis as { chrome?: unknown }).chrome;

  afterEach(() => {
    clearContentStateForTests();
    if (originalDocument === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = originalDocument;
    }
    if (originalChrome === undefined) {
      delete (globalThis as { chrome?: unknown }).chrome;
    } else {
      (globalThis as { chrome?: unknown }).chrome = originalChrome;
    }
  });

  it("renders 已收待评 when autoCollectFromFeed=true and + 待评 (with isTrusted check) when autoCollectFromFeed=false", async () => {
    const { FakeNode } = createStrictFakeDom();
    const sendMessageMock = vi.fn(
      (_req: unknown, cb: (res: RuntimeResponse) => void) => {
        cb({
          ok: true,
          items: [],
          summary: { total: 1, pending: 1, rated: 0 },
          addedCount: 1,
        });
      }
    );

    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        lastError: undefined,
        sendMessage: sendMessageMock,
      },
    };

    const tweetId = makeTweetId(77);
    const candidate = makeCandidate(77);

    // Mode 1: autoCollectFromFeed = true -> shows "已收待评" tag, no "+ 待评" button
    setContentSettingsForTests({ autoCollectFromFeed: true });
    const barAuto = new FakeNode("div");
    const shadowAuto = renderBarContent(
      barAuto as unknown as HTMLElement,
      tweetId,
      undefined,
      candidate
    ) as unknown as InstanceType<typeof FakeNode>;
    expect(shadowAuto.textContent).toContain("已收待评");
    expect(shadowAuto.textContent).not.toContain("+ 待评");

    // Mode 2: autoCollectFromFeed = false -> shows "+ 待评" button, ignores untrusted clicks, accepts trusted click
    setContentSettingsForTests({ autoCollectFromFeed: false });
    const barManual = new FakeNode("div");
    const shadowManual = renderBarContent(
      barManual as unknown as HTMLElement,
      tweetId,
      undefined,
      candidate
    ) as unknown as InstanceType<typeof FakeNode>;

    const findById = (
      root: InstanceType<typeof FakeNode>,
      id: string
    ): InstanceType<typeof FakeNode> | undefined => {
      if (root.id === id) return root;
      for (const c of root.children) {
        const hit = findById(c, id);
        if (hit) return hit;
      }
      return undefined;
    };

    const queueBtn = findById(shadowManual, "xw-enqueue");
    expect(queueBtn).toBeDefined();
    expect(queueBtn?.textContent).toBe("+ 待评");

    // Untrusted click MUST be ignored
    await queueBtn!.dispatchClick(false);
    expect(sendMessageMock).not.toHaveBeenCalled();

    // Trusted click sends manual ENQUEUE_FEED_ARTICLES and switches tag to "已收待评"
    await queueBtn!.dispatchClick(true);
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(sendMessageMock.mock.calls[0]?.[0]).toEqual({
      type: "ENQUEUE_FEED_ARTICLES",
      items: [candidate],
      manual: true,
    });
    expect(shadowManual.textContent).toContain("已收待评");
    expect(shadowManual.textContent).not.toContain("+ 待评");
  });
});

describe("Popup Workbench: serial batch rating, 429/503 halt, and XSS-safe pure DOM rendering", () => {
  const originalDocument = (globalThis as { document?: unknown }).document;

  afterEach(() => {
    if (originalDocument === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = originalDocument;
    }
  });

  it("executes batch rating strictly serially with 600ms delay and halts immediately on 429/503/quota or cancel", async () => {
    const items: QueueItem[] = [1, 2, 3].map((n) => ({
      ...makeCandidate(n),
      discoveredAt: `2026-12-03T0${n}:00:00.000Z`,
      status: "pending",
    }));

    // 1. Verify strict serial execution and immediate halt on HTTP 429
    let inFlight = 0;
    let maxConcurrent = 0;
    const calledIds: string[] = [];
    const delays: number[] = [];

    const rateLimitedResult = await runSerialBatchRating(
      items,
      {
        rateTweet: async (tweetId) => {
          inFlight += 1;
          maxConcurrent = Math.max(maxConcurrent, inFlight);
          calledIds.push(tweetId);
          await Promise.resolve();
          inFlight -= 1;

          if (tweetId === makeTweetId(1)) {
            return {
              ok: true,
              cached: false,
              rating: makeRating(tweetId),
            };
          }
          return {
            ok: false,
            error: "HTTP_429",
            message: "请求过于频繁，请稍后再试",
            status: 429,
          };
        },
      },
      {
        isCancelled: () => false,
        waitDelay: async (ms) => {
          delays.push(ms);
        },
      },
      600
    );

    expect(maxConcurrent).toBe(1);
    // Item 3 must NEVER be called after item 2 hit 429!
    expect(calledIds).toEqual([makeTweetId(1), makeTweetId(2)]);
    expect(delays).toEqual([600]);
    expect(rateLimitedResult.stoppedReason).toBe("rate_limited");
    expect(rateLimitedResult.completed).toBe(1);

    // 2. Verify immediate halt on HTTP 503
    const called503: string[] = [];
    const res503 = await runSerialBatchRating(
      items,
      {
        rateTweet: async (tweetId) => {
          called503.push(tweetId);
          return {
            ok: false,
            error: "SERVICE_UNAVAILABLE",
            message: "服务暂时不可用",
            status: 503,
          };
        },
      },
      {
        isCancelled: () => false,
        waitDelay: async () => {},
      },
      600
    );
    expect(called503).toEqual([makeTweetId(1)]);
    expect(res503.stoppedReason).toBe("rate_limited");

    // 3. Verify mid-batch manual stop
    let cancelled = false;
    const calledCancel: string[] = [];
    const resCancel = await runSerialBatchRating(
      items,
      {
        rateTweet: async (tweetId) => {
          calledCancel.push(tweetId);
          cancelled = true;
          return { ok: true, cached: false, rating: makeRating(tweetId) };
        },
      },
      {
        isCancelled: () => cancelled,
        waitDelay: async () => {},
      },
      600
    );
    expect(calledCancel).toEqual([makeTweetId(1)]);
    expect(resCancel.stoppedReason).toBe("cancelled");
    expect(resCancel.completed).toBe(1);
  });

  it("renders empty state and XSS payloads safely using pure DOM API with strict canonical links", async () => {
    const { FakeNode } = createStrictFakeDom();
    const container = new FakeNode("div");

    // Empty state exact text
    renderQueueItemsDom(container as unknown as HTMLElement, {
      items: [],
      apiBaseUrl: "http://localhost:3000",
      activeRatingId: null,
      isBatchRunning: false,
      itemErrors: new Map(),
      onRateSingle: vi.fn(),
      onDismiss: vi.fn(),
      onRemove: vi.fn(),
      onOpenUrl: vi.fn(),
      onInvalidUrl: vi.fn(),
    });
    expect(container.textContent).toBe(EMPTY_QUEUE_TEXT);

    // Render pending + rated items containing XSS payloads
    const xss1 = `<img src=x onerror=alert(1)>`;
    const xss2 = `<script>alert("xss")</script>`;
    const openedUrls: string[] = [];
    const invalidUrlMsgs: string[] = [];

    const pendingItem: QueueItem = {
      ...makeCandidate(1, {
        authorName: `Evil ${xss1}`,
        titleOrExcerpt: `Payload ${xss2}`,
      }),
      discoveredAt: "2026-12-03T02:00:00.000Z",
      status: "pending",
    };
    const ratedItem: QueueItem = {
      ...makeCandidate(2),
      discoveredAt: "2026-12-03T01:00:00.000Z",
      status: "rated",
      rating: makeRating(makeTweetId(2), {
        title: `Rated ${xss1}`,
        verdict: `Verdict ${xss2}`,
      }),
    };

    renderQueueItemsDom(container as unknown as HTMLElement, {
      items: [pendingItem, ratedItem],
      apiBaseUrl: "https://worthread.example.com",
      activeRatingId: null,
      isBatchRunning: false,
      itemErrors: new Map(),
      onRateSingle: vi.fn(),
      onDismiss: vi.fn(),
      onRemove: vi.fn(),
      onOpenUrl: (url) => openedUrls.push(url),
      onInvalidUrl: (msg) => invalidUrlMsgs.push(msg),
    });

    const allNodes: Array<InstanceType<typeof FakeNode>> = [];
    const walk = (n: InstanceType<typeof FakeNode>) => {
      allNodes.push(n);
      for (const c of n.children) walk(c);
    };
    walk(container);

    const tags = allNodes.filter((n) => n.nodeType === 1).map((n) => n.tagName);
    expect(tags).not.toContain("IMG");
    expect(tags).not.toContain("SCRIPT");
    expect(tags).not.toContain("IFRAME");
    for (const n of allNodes) {
      for (const attr of n.attributes.keys()) {
        expect(attr.toLowerCase().startsWith("on")).toBe(false);
      }
    }
    expect(container.textContent).toContain(xss1);
    expect(container.textContent).toContain(xss2);

    // Click "详情 ↗" and "原文 ↗" buttons -> verify strict canonical/safe URLs
    const detailBtn = allNodes.find((n) => n.textContent === "详情 ↗");
    const originBtns = allNodes.filter((n) => n.textContent === "原文 ↗");
    expect(detailBtn).toBeDefined();
    expect(originBtns.length).toBe(2);

    await detailBtn!.dispatchClick(true);
    await originBtns[0]!.dispatchClick(true);

    expect(openedUrls).toEqual([
      `https://worthread.example.com/article/${makeTweetId(2)}`,
      `https://x.com/i/web/status/${makeTweetId(1)}`,
    ]);
    expect(invalidUrlMsgs).toEqual([]);

    // Unsafe apiBaseUrl blocks "详情 ↗" navigation cleanly
    renderQueueItemsDom(container as unknown as HTMLElement, {
      items: [ratedItem],
      apiBaseUrl: "javascript:alert(1)",
      activeRatingId: null,
      isBatchRunning: false,
      itemErrors: new Map(),
      onRateSingle: vi.fn(),
      onDismiss: vi.fn(),
      onRemove: vi.fn(),
      onOpenUrl: (url) => openedUrls.push(url),
      onInvalidUrl: (msg) => invalidUrlMsgs.push(msg),
    });
    const badNodes: Array<InstanceType<typeof FakeNode>> = [];
    const walk2 = (n: InstanceType<typeof FakeNode>) => {
      badNodes.push(n);
      for (const c of n.children) walk2(c);
    };
    walk2(container);
    const blockedDetailBtn = badNodes.find((n) => n.textContent === "详情 ↗");
    await blockedDetailBtn!.dispatchClick(true);
    expect(invalidUrlMsgs.length).toBe(1);
    expect(openedUrls.length).toBe(2);
  });
});

describe("Security validation for queue inputs, stored items, and zero innerHTML audit", () => {
  it("rejects bad tweetIds, non-x.com hrefs, script handles, oversized strings, invalid kind/status, and unknown keys", () => {
    const valid = makeCandidate(1);
    expect(sanitizeFeedArticleCandidate(valid)).toEqual(valid);
    expect(buildCanonicalTweetUrl("bad-id")).toBeNull();
    expect(buildCanonicalTweetUrl(valid.tweetId)).toBe(
      `https://x.com/i/web/status/${valid.tweetId}`
    );

    // Reject bad tweetId
    expect(sanitizeFeedArticleCandidate({ ...valid, tweetId: "12345" })).toBeNull();
    expect(
      sanitizeFeedArticleCandidate({ ...valid, tweetId: "<script>1</script>" })
    ).toBeNull();

    // Reject non-x.com or javascript: URLs and mismatched tweetId URLs
    expect(
      sanitizeFeedArticleCandidate({ ...valid, url: "javascript:alert(1)" })
    ).toBeNull();
    expect(
      sanitizeFeedArticleCandidate({
        ...valid,
        url: `https://evil.com/i/web/status/${valid.tweetId}`,
      })
    ).toBeNull();
    expect(
      sanitizeFeedArticleCandidate({
        ...valid,
        url: `https://x.com/i/web/status/${makeTweetId(99)}`,
      })
    ).toBeNull();

    // Reject invalid kind (including legacy "long_post"), script payload in handle, oversized strings, bad counts, extra keys
    expect(
      sanitizeFeedArticleCandidate({ ...valid, kind: "video" })
    ).toBeNull();
    expect(
      sanitizeFeedArticleCandidate({ ...valid, kind: "long_post" })
    ).toBeNull();
    expect(
      sanitizeFeedArticleCandidate({
        ...valid,
        authorHandle: "evil<script>alert(1)</script>",
      })
    ).toBeNull();
    expect(
      sanitizeFeedArticleCandidate({ ...valid, authorName: "A".repeat(121) })
    ).toBeNull();
    expect(
      sanitizeFeedArticleCandidate({ ...valid, titleOrExcerpt: "T".repeat(301) })
    ).toBeNull();
    expect(sanitizeFeedArticleCandidate({ ...valid, likes: -5 })).toBeNull();
    expect(
      sanitizeFeedArticleCandidate({ ...valid, bookmarks: Number.NaN })
    ).toBeNull();
    expect(
      sanitizeFeedArticleCandidate({ ...valid, extraField: "injected" })
    ).toBeNull();

    // Stored queue item validation rejects invalid status & rated items missing valid rating
    expect(
      sanitizeStoredQueueItem({
        ...valid,
        discoveredAt: "2026-12-03T01:00:00.000Z",
        status: "hacked",
      })
    ).toBeNull();
    expect(
      sanitizeStoredQueueItem({
        ...valid,
        discoveredAt: "2026-12-03T01:00:00.000Z",
        status: "rated",
      })
    ).toBeNull();
    expect(
      sanitizeStoredQueueItem({
        ...valid,
        discoveredAt: "2026-12-03T01:00:00.000Z",
        status: "rated",
        rating: makeRating(makeTweetId(999)), // mismatched tweet_id
      })
    ).toBeNull();

    // sanitizeStoredQueueState drops corrupted items, legacy long_post entries, and invalid dismissedIds cleanly
    const cleanedState = sanitizeStoredQueueState({
      items: [
        { ...valid, discoveredAt: "2026-12-03T01:00:00.000Z", status: "pending" },
        {
          ...valid,
          tweetId: makeTweetId(77),
          url: `https://x.com/i/web/status/${makeTweetId(77)}`,
          kind: "long_post",
          discoveredAt: "2026-12-03T01:05:00.000Z",
          status: "pending",
        },
        { ...valid, tweetId: "invalid", discoveredAt: "2026-12-03T01:00:00.000Z", status: "pending" },
      ],
      dismissedIds: [makeTweetId(10), "not-an-id", 12345],
    });
    expect(cleanedState.items.length).toBe(1);
    expect(cleanedState.items[0]?.tweetId).toBe(valid.tweetId);
    expect(cleanedState.dismissedIds).toEqual([makeTweetId(10)]);

    // Runtime request validation for new queue messages
    expect(validateRuntimeRequest({ type: "GET_QUEUE", extra: 1 })).toBeNull();
    expect(validateRuntimeRequest({ type: "DISMISS_QUEUE_ITEM", tweetId: "bad" })).toBeNull();
    expect(validateRuntimeRequest({ type: "REMOVE_QUEUE_ITEM", tweetId: "bad" })).toBeNull();
    expect(validateRuntimeRequest({ type: "CLEAR_QUEUE", mode: "drop_db" })).toBeNull();
    expect(
      validateRuntimeRequest({
        type: "ENQUEUE_FEED_ARTICLES",
        items: [{ ...valid, url: "https://evil.com/status/1" }],
      })
    ).toBeNull();
    expect(
      validateRuntimeRequest({
        type: "ENQUEUE_FEED_ARTICLES",
        items: [valid],
        manual: "yes",
      })
    ).toBeNull();
  });

  it("gracefully ignores and cleans legacy kind:'long_post' entries already stored in chrome.storage.local", async () => {
    const originalChrome = (globalThis as { chrome?: unknown }).chrome;
    const validArticle = makeCandidate(41);
    const legacyLongPostId = makeTweetId(42);
    const { chromeMock, localStore } = createMockChrome(
      {},
      {
        [QUEUE_STORAGE_KEY]: {
          items: [
            {
              ...validArticle,
              discoveredAt: "2026-12-03T01:00:00.000Z",
              status: "pending",
            },
            {
              tweetId: legacyLongPostId,
              kind: "long_post",
              authorName: "Legacy Long Post Author",
              authorHandle: "legacy_lp",
              titleOrExcerpt: "旧版收录的蓝V长帖",
              likes: 120,
              bookmarks: 240,
              url: `https://x.com/i/web/status/${legacyLongPostId}`,
              discoveredAt: "2026-12-03T02:00:00.000Z",
              status: "pending",
            },
          ],
          dismissedIds: [],
        },
      }
    );
    (globalThis as { chrome?: unknown }).chrome = chromeMock;

    try {
      const res = await handleRuntimeMessage({ type: "GET_QUEUE" });
      expect(res.ok).toBe(true);
      if (res.ok && "items" in res) {
        expect(res.items.map((i) => i.tweetId)).toEqual([validArticle.tweetId]);
        expect(res.summary).toEqual({ total: 1, pending: 1, rated: 0 });
      }
      // Persisted storage is cleaned so legacy long_post entries are removed
      const stored = localStore.get(QUEUE_STORAGE_KEY) as { items: QueueItem[] };
      expect(stored.items.map((i) => i.tweetId)).toEqual([validArticle.tweetId]);
    } finally {
      if (originalChrome === undefined) {
        delete (globalThis as { chrome?: unknown }).chrome;
      } else {
        (globalThis as { chrome?: unknown }).chrome = originalChrome;
      }
    }
  });

  it("serializes concurrent queue storage mutations without lost updates", async () => {
    const originalChrome = (globalThis as { chrome?: unknown }).chrome;
    const { chromeMock } = createMockChrome();
    (globalThis as { chrome?: unknown }).chrome = chromeMock;

    try {
      await Promise.all([
        handleRuntimeMessage({
          type: "ENQUEUE_FEED_ARTICLES",
          items: [makeCandidate(1)],
        }),
        handleRuntimeMessage({
          type: "ENQUEUE_FEED_ARTICLES",
          items: [makeCandidate(2)],
        }),
        handleRuntimeMessage({
          type: "ENQUEUE_FEED_ARTICLES",
          items: [makeCandidate(3)],
        }),
      ]);

      const res = await handleRuntimeMessage({ type: "GET_QUEUE" });
      expect(res.ok).toBe(true);
      if (res.ok && "items" in res) {
        expect(res.items.length).toBe(3);
        const ids = res.items.map((i) => i.tweetId).sort();
        expect(ids).toEqual([makeTweetId(1), makeTweetId(2), makeTweetId(3)].sort());
      }
    } finally {
      clearMemoryCacheForTests();
      if (originalChrome === undefined) {
        delete (globalThis as { chrome?: unknown }).chrome;
      } else {
        (globalThis as { chrome?: unknown }).chrome = originalChrome;
      }
    }
  });

  it("auto-collects feed articles in scanFeed via ENQUEUE_FEED_ARTICLES without ever calling RATE_TWEET", async () => {
    const originalDocument = (globalThis as { document?: unknown }).document;
    const originalWindow = (globalThis as { window?: unknown }).window;
    const originalChrome = (globalThis as { chrome?: unknown }).chrome;
    vi.useFakeTimers();

    try {
      const { FakeNode } = createStrictFakeDom();
      (globalThis as { window?: unknown }).window = {
        innerWidth: 1280,
        innerHeight: 800,
      };
      const sendMessageMock = vi.fn(
        (req: { type: string }, cb: (res: RuntimeResponse) => void) => {
          if (req.type === "BATCH_RATINGS") {
            cb({ ok: true, ratings: {} });
            return;
          }
          cb({
            ok: true,
            items: [],
            summary: { total: 1, pending: 1, rated: 0 },
            addedCount: 1,
          });
        }
      );

      (globalThis as { chrome?: unknown }).chrome = {
        runtime: {
          lastError: undefined,
          sendMessage: sendMessageMock,
        },
      };

      const tweetId = makeTweetId(88);
      // Build a minimal visible article node matching detectLongFormArticleNode & extractFeedArticleMeta
      const timeNode = new FakeNode("time");
      const statusAnchor = new FakeNode("a");
      statusAnchor.setAttribute("href", `/keokeo/status/${tweetId}`);
      statusAnchor.appendChild(timeNode);
      (timeNode as unknown as { parentElement: unknown }).parentElement = statusAnchor;

      const coverNode = new FakeNode("div");
      coverNode.setAttribute("data-testid", "article-cover");
      const titleNode = new FakeNode("div");
      titleNode.setAttribute("data-testid", "article-title");
      titleNode.textContent = "自动收录测试长文";

      const articleEl = new FakeNode("article");
      (statusAnchor as unknown as { parentElement: unknown }).parentElement = articleEl;
      (coverNode as unknown as { parentElement: unknown }).parentElement = articleEl;
      (titleNode as unknown as { parentElement: unknown }).parentElement = articleEl;
      articleEl.appendChild(statusAnchor);
      articleEl.appendChild(coverNode);
      articleEl.appendChild(titleNode);
      (
        articleEl as unknown as {
          getBoundingClientRect: () => Record<string, number>;
        }
      ).getBoundingClientRect = () => ({
        top: 100,
        bottom: 400,
        left: 20,
        right: 620,
        width: 600,
        height: 300,
      });

      (articleEl as unknown as { querySelectorAll: (s: string) => unknown[] }).querySelectorAll =
        (sel: string) => {
          if (sel === "time") return [timeNode];
          if (sel.includes("article-cover")) return [coverNode];
          if (sel === '[data-testid="article-title"]') return [titleNode];
          return [];
        };
      (articleEl as unknown as { querySelector: (s: string) => unknown }).querySelector =
        (sel: string) => {
          if (sel.includes("article-cover")) return coverNode;
          if (sel === '[data-testid="article-title"]') return titleNode;
          return null;
        };

      ((globalThis as unknown as { document?: Record<string, unknown> }).document!).querySelectorAll =
        (sel: string) => (sel === "article" ? [articleEl] : []);

      setContentSettingsForTests({ autoCollectFromFeed: true, hasByokKey: false });
      scanFeed();
      // Scanning a second time must not re-enqueue the already-reported tweetId
      scanFeed();

      await vi.advanceTimersByTimeAsync(500);

      const sentTypes = sendMessageMock.mock.calls.map(
        (call) => (call[0] as { type: string }).type
      );
      expect(sentTypes).toContain("ENQUEUE_FEED_ARTICLES");
      expect(sentTypes).not.toContain("RATE_TWEET");

      const enqueueCalls = sendMessageMock.mock.calls.filter(
        (call) => (call[0] as { type: string }).type === "ENQUEUE_FEED_ARTICLES"
      );
      expect(enqueueCalls.length).toBe(1);
      expect(enqueueCalls[0]?.[0]).toMatchObject({
        type: "ENQUEUE_FEED_ARTICLES",
        manual: false,
        items: [
          {
            tweetId,
            kind: "article",
            titleOrExcerpt: "自动收录测试长文",
            url: `https://x.com/i/web/status/${tweetId}`,
          },
        ],
      });
    } finally {
      vi.useRealTimers();
      clearContentStateForTests();
      if (originalDocument === undefined) {
        delete (globalThis as { document?: unknown }).document;
      } else {
        (globalThis as { document?: unknown }).document = originalDocument;
      }
      if (originalWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = originalWindow;
      }
      if (originalChrome === undefined) {
        delete (globalThis as { chrome?: unknown }).chrome;
      } else {
        (globalThis as { chrome?: unknown }).chrome = originalChrome;
      }
    }
  });

  it("BLOCK-2: scanFeed ignores offscreen, zero-size, and hidden/ancestor-hidden articles, and collects offscreen articles once scrolled into viewport", async () => {
    const originalDocument = (globalThis as { document?: unknown }).document;
    const originalWindow = (globalThis as { window?: unknown }).window;
    const originalChrome = (globalThis as { chrome?: unknown }).chrome;
    const originalGetComputedStyle = (
      globalThis as { getComputedStyle?: unknown }
    ).getComputedStyle;
    vi.useFakeTimers();

    try {
      const { FakeNode } = createStrictFakeDom();
      const windowListeners = new Map<string, Set<() => void>>();
      const computedStyles = new Map<unknown, Partial<CSSStyleDeclaration>>();

      (globalThis as { window?: unknown }).window = {
        innerWidth: 1280,
        innerHeight: 800,
        addEventListener: vi.fn((type: string, cb: () => void) => {
          const set = windowListeners.get(type) ?? new Set();
          set.add(cb);
          windowListeners.set(type, set);
        }),
        removeEventListener: vi.fn((type: string, cb: () => void) => {
          windowListeners.get(type)?.delete(cb);
        }),
      };
      (globalThis as { getComputedStyle?: unknown }).getComputedStyle = (
        node: unknown
      ) => ({
        display: "block",
        visibility: "visible",
        opacity: "1",
        ...(computedStyles.get(node) ?? {}),
      });

      const sendMessageMock = vi.fn(
        (req: { type: string }, cb: (res: RuntimeResponse) => void) => {
          if (req.type === "BATCH_RATINGS") {
            cb({ ok: true, ratings: {} });
            return;
          }
          cb({
            ok: true,
            items: [],
            summary: { total: 1, pending: 1, rated: 0 },
            addedCount: 1,
          });
        }
      );
      (globalThis as { chrome?: unknown }).chrome = {
        runtime: {
          lastError: undefined,
          sendMessage: sendMessageMock,
        },
      };

      const buildMockArticle = (
        tweetId: string,
        title: string,
        rect: {
          top: number;
          bottom: number;
          left: number;
          right: number;
          width: number;
          height: number;
        }
      ) => {
        const timeNode = new FakeNode("time");
        const statusAnchor = new FakeNode("a");
        statusAnchor.setAttribute("href", `/author/status/${tweetId}`);
        statusAnchor.appendChild(timeNode);
        (timeNode as unknown as { parentElement: unknown }).parentElement =
          statusAnchor;

        const coverNode = new FakeNode("div");
        coverNode.setAttribute("data-testid", "article-cover");
        const titleNode = new FakeNode("div");
        titleNode.setAttribute("data-testid", "article-title");
        titleNode.textContent = title;

        const articleEl = new FakeNode("article");
        (statusAnchor as unknown as { parentElement: unknown }).parentElement =
          articleEl;
        (coverNode as unknown as { parentElement: unknown }).parentElement =
          articleEl;
        (titleNode as unknown as { parentElement: unknown }).parentElement =
          articleEl;
        articleEl.appendChild(statusAnchor);
        articleEl.appendChild(coverNode);
        articleEl.appendChild(titleNode);

        let currentRect = rect;
        (
          articleEl as unknown as {
            getBoundingClientRect: () => typeof currentRect;
            setRect: (next: typeof currentRect) => void;
            hasAttribute: (k: string) => boolean;
            querySelectorAll: (s: string) => unknown[];
            querySelector: (s: string) => unknown;
          }
        ).getBoundingClientRect = () => currentRect;
        (
          articleEl as unknown as { setRect: (next: typeof currentRect) => void }
        ).setRect = (next) => {
          currentRect = next;
        };
        (
          articleEl as unknown as { hasAttribute: (k: string) => boolean }
        ).hasAttribute = (k: string) => articleEl.attributes.has(k);
        (
          articleEl as unknown as { querySelectorAll: (s: string) => unknown[] }
        ).querySelectorAll = (sel: string) => {
          if (sel === "time") return [timeNode];
          if (sel.includes("article-cover")) return [coverNode];
          if (sel === '[data-testid="article-title"]') return [titleNode];
          return [];
        };
        (
          articleEl as unknown as { querySelector: (s: string) => unknown }
        ).querySelector = (sel: string) => {
          if (sel.includes("article-cover")) return coverNode;
          if (sel === '[data-testid="article-title"]') return titleNode;
          return null;
        };
        return articleEl;
      };

      const visibleRect = {
        top: 100,
        bottom: 350,
        left: 20,
        right: 620,
        width: 600,
        height: 250,
      };

      // Hidden / offscreen articles that MUST NEVER be enqueued or looked up
      const offscreenBelow = buildMockArticle(makeTweetId(301), "视口下方长文", {
        top: 900,
        bottom: 1200,
        left: 20,
        right: 620,
        width: 600,
        height: 300,
      });
      const offscreenAbove = buildMockArticle(makeTweetId(302), "视口上方长文", {
        top: -400,
        bottom: 0,
        left: 20,
        right: 620,
        width: 600,
        height: 400,
      });
      const offscreenRight = buildMockArticle(makeTweetId(303), "水平视口外长文", {
        top: 100,
        bottom: 300,
        left: 1400,
        right: 1900,
        width: 500,
        height: 200,
      });
      const zeroWidth = buildMockArticle(makeTweetId(304), "零宽度长文", {
        top: 100,
        bottom: 300,
        left: 20,
        right: 20,
        width: 0,
        height: 200,
      });
      const displayNone = buildMockArticle(
        makeTweetId(305),
        "display none 长文",
        visibleRect
      );
      computedStyles.set(displayNone, { display: "none" });
      const visibilityHidden = buildMockArticle(
        makeTweetId(306),
        "visibility hidden 长文",
        visibleRect
      );
      computedStyles.set(visibilityHidden, { visibility: "hidden" });
      const opacityZero = buildMockArticle(
        makeTweetId(307),
        "opacity 0 长文",
        visibleRect
      );
      computedStyles.set(opacityZero, { opacity: "0" });
      const hiddenAttr = buildMockArticle(
        makeTweetId(308),
        "hidden attr 长文",
        visibleRect
      );
      hiddenAttr.setAttribute("hidden", "");
      const ariaHidden = buildMockArticle(
        makeTweetId(309),
        "aria-hidden 长文",
        visibleRect
      );
      ariaHidden.setAttribute("aria-hidden", "true");
      const hiddenAncestorWrap = new FakeNode("div");
      computedStyles.set(hiddenAncestorWrap, { display: "none" });
      const ancestorHidden = buildMockArticle(
        makeTweetId(310),
        "祖先隐藏长文",
        visibleRect
      );
      (ancestorHidden as unknown as { parentElement: unknown }).parentElement =
        hiddenAncestorWrap;

      // One visible article in viewport initially
      const visibleNow = buildMockArticle(
        makeTweetId(311),
        "当前视口可见长文",
        visibleRect
      );

      const allArticles = [
        offscreenBelow,
        offscreenAbove,
        offscreenRight,
        zeroWidth,
        displayNone,
        visibilityHidden,
        opacityZero,
        hiddenAttr,
        ariaHidden,
        ancestorHidden,
        visibleNow,
      ];
      (
        (globalThis as unknown as { document?: Record<string, unknown> })
          .document!
      ).querySelectorAll = (sel: string) =>
        sel === "article" ? allArticles : [];

      setContentSettingsForTests({ autoCollectFromFeed: true, hasByokKey: false });
      const cleanup = setupFeedObservers();
      scanFeed();
      await vi.advanceTimersByTimeAsync(500);

      const enqueueCalls1 = sendMessageMock.mock.calls.filter(
        (c) => (c[0] as { type: string }).type === "ENQUEUE_FEED_ARTICLES"
      );
      const batchCalls1 = sendMessageMock.mock.calls.filter(
        (c) => (c[0] as { type: string }).type === "BATCH_RATINGS"
      );

      expect(enqueueCalls1.length).toBe(1);
      expect(
        (
          enqueueCalls1[0]?.[0] as unknown as { items: Array<{ tweetId: string }> }
        ).items.map((i) => i.tweetId)
      ).toEqual([makeTweetId(311)]);
      expect(batchCalls1.length).toBe(1);
      expect(
        (batchCalls1[0]?.[0] as unknown as { tweetIds: string[] }).tweetIds
      ).toEqual([makeTweetId(311)]);

      // Now scroll offscreenBelow into viewport and dispatch scroll event
      (
        offscreenBelow as unknown as {
          setRect: (next: typeof visibleRect) => void;
        }
      ).setRect(visibleRect);
      for (const cb of windowListeners.get("scroll") ?? []) {
        cb();
      }
      await vi.advanceTimersByTimeAsync(700);

      const enqueueCalls2 = sendMessageMock.mock.calls.filter(
        (c) => (c[0] as { type: string }).type === "ENQUEUE_FEED_ARTICLES"
      );
      const batchCalls2 = sendMessageMock.mock.calls.filter(
        (c) => (c[0] as { type: string }).type === "BATCH_RATINGS"
      );
      expect(enqueueCalls2.length).toBe(2);
      expect(
        (
          enqueueCalls2[1]?.[0] as unknown as { items: Array<{ tweetId: string }> }
        ).items.map((i) => i.tweetId)
      ).toEqual([makeTweetId(301)]);
      expect(batchCalls2.length).toBe(2);
      expect(
        (batchCalls2[1]?.[0] as unknown as { tweetIds: string[] }).tweetIds
      ).toEqual([makeTweetId(301)]);

      // Cleanup unregisters scroll listener
      cleanup();
      expect(windowListeners.get("scroll")?.size ?? 0).toBe(0);
    } finally {
      vi.useRealTimers();
      clearContentStateForTests();
      if (originalDocument === undefined) {
        delete (globalThis as { document?: unknown }).document;
      } else {
        (globalThis as { document?: unknown }).document = originalDocument;
      }
      if (originalWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = originalWindow;
      }
      if (originalChrome === undefined) {
        delete (globalThis as { chrome?: unknown }).chrome;
      } else {
        (globalThis as { chrome?: unknown }).chrome = originalChrome;
      }
      if (originalGetComputedStyle === undefined) {
        delete (globalThis as { getComputedStyle?: unknown }).getComputedStyle;
      } else {
        (globalThis as { getComputedStyle?: unknown }).getComputedStyle =
          originalGetComputedStyle;
      }
    }
  });

  it("BYOK privacy isolation: scanFeed skips BATCH_RATINGS when hasByokKey=true, re-checks live BYOK state from background before every batch, and fails closed when unreachable", async () => {
    const originalDocument = (globalThis as { document?: unknown }).document;
    const originalWindow = (globalThis as { window?: unknown }).window;
    const originalChrome = (globalThis as { chrome?: unknown }).chrome;
    vi.useFakeTimers();

    try {
      const { FakeNode } = createStrictFakeDom();
      (globalThis as { window?: unknown }).window = {
        innerWidth: 1280,
        innerHeight: 800,
      };
      // Live BYOK state as reported by the background Service Worker (the only
      // context that can read chrome.storage.local under TRUSTED_CONTEXTS).
      let backgroundSettingsResponse: RuntimeResponse | null = null;
      const sendMessageMock = vi.fn(
        (req: { type: string }, cb: (res: RuntimeResponse) => void) => {
          if (req.type === "GET_SETTINGS" && backgroundSettingsResponse) {
            cb(backgroundSettingsResponse);
            return;
          }
          if (req.type === "BATCH_RATINGS") {
            cb({ ok: true, ratings: {} });
            return;
          }
          cb({
            ok: true,
            items: [],
            summary: { total: 1, pending: 1, rated: 0 },
            addedCount: 1,
          });
        }
      );
      (globalThis as { chrome?: unknown }).chrome = {
        runtime: {
          lastError: undefined,
          sendMessage: sendMessageMock,
        },
      };

      const makeVisibleArticle = (tweetId: string) => {
        const timeNode = new FakeNode("time");
        const statusAnchor = new FakeNode("a");
        statusAnchor.setAttribute("href", `/privacy/status/${tweetId}`);
        statusAnchor.appendChild(timeNode);
        (timeNode as unknown as { parentElement: unknown }).parentElement =
          statusAnchor;

        const coverNode = new FakeNode("div");
        coverNode.setAttribute("data-testid", "article-cover");
        const titleNode = new FakeNode("div");
        titleNode.setAttribute("data-testid", "article-title");
        titleNode.textContent = "隐私隔离测试长文";

        const articleEl = new FakeNode("article");
        (statusAnchor as unknown as { parentElement: unknown }).parentElement =
          articleEl;
        (coverNode as unknown as { parentElement: unknown }).parentElement =
          articleEl;
        (titleNode as unknown as { parentElement: unknown }).parentElement =
          articleEl;
        articleEl.appendChild(statusAnchor);
        articleEl.appendChild(coverNode);
        articleEl.appendChild(titleNode);
        (
          articleEl as unknown as {
            getBoundingClientRect: () => Record<string, number>;
            querySelectorAll: (s: string) => unknown[];
            querySelector: (s: string) => unknown;
          }
        ).getBoundingClientRect = () => ({
          top: 80,
          bottom: 320,
          left: 20,
          right: 620,
          width: 600,
          height: 240,
        });
        (
          articleEl as unknown as { querySelectorAll: (s: string) => unknown[] }
        ).querySelectorAll = (sel: string) => {
          if (sel === "time") return [timeNode];
          if (sel.includes("article-cover")) return [coverNode];
          if (sel === '[data-testid="article-title"]') return [titleNode];
          return [];
        };
        (
          articleEl as unknown as { querySelector: (s: string) => unknown }
        ).querySelector = (sel: string) => {
          if (sel.includes("article-cover")) return coverNode;
          if (sel === '[data-testid="article-title"]') return titleNode;
          return null;
        };
        return articleEl;
      };

      // Case 1: hasByokKey === true -> ZERO BATCH_RATINGS calls
      const idByok = makeTweetId(401);
      const articleByok = makeVisibleArticle(idByok);
      (
        (globalThis as unknown as { document?: Record<string, unknown> })
          .document!
      ).querySelectorAll = (sel: string) =>
        sel === "article" ? [articleByok] : [];

      setContentSettingsForTests({ autoCollectFromFeed: true, hasByokKey: true });
      scanFeed();
      await vi.advanceTimersByTimeAsync(600);

      const batchWhenByok = sendMessageMock.mock.calls.filter(
        (c) => (c[0] as { type: string }).type === "BATCH_RATINGS"
      );
      const enqueueWhenByok = sendMessageMock.mock.calls.filter(
        (c) => (c[0] as { type: string }).type === "ENQUEUE_FEED_ARTICLES"
      );
      expect(batchWhenByok.length).toBe(0);
      expect(enqueueWhenByok.length).toBe(1);

      // Case 2: hasByokKey === false -> visible article triggers BATCH_RATINGS normally
      clearContentStateForTests();
      sendMessageMock.mockClear();

      const idFree = makeTweetId(402);
      const articleFree = makeVisibleArticle(idFree);
      (
        (globalThis as unknown as { document?: Record<string, unknown> })
          .document!
      ).querySelectorAll = (sel: string) =>
        sel === "article" ? [articleFree] : [];

      setContentSettingsForTests({ autoCollectFromFeed: true, hasByokKey: false });
      scanFeed();
      await vi.advanceTimersByTimeAsync(600);

      const batchWhenFree = sendMessageMock.mock.calls.filter(
        (c) => (c[0] as { type: string }).type === "BATCH_RATINGS"
      );
      expect(batchWhenFree.length).toBe(1);
      expect(
        (batchWhenFree[0]?.[0] as unknown as { tweetIds: string[] }).tweetIds
      ).toEqual([idFree]);

      // Case 3: content's cached hasByokKey is stale (false) but the user just saved
      // a BYOK key in the popup (sync storage unchanged, so no onChanged event reached
      // content). The pre-flight GET_SETTINGS re-check must block BATCH_RATINGS.
      clearContentStateForTests();
      sendMessageMock.mockClear();
      backgroundSettingsResponse = {
        ok: true,
        settings: {
          apiBaseUrl: "https://x-worth-read.vercel.app",
          followedTags: [],
          blockedTags: [],
          autoCollectFromFeed: true,
          hasByokKey: true,
        },
      };

      const idStale = makeTweetId(403);
      const articleStale = makeVisibleArticle(idStale);
      (
        (globalThis as unknown as { document?: Record<string, unknown> })
          .document!
      ).querySelectorAll = (sel: string) =>
        sel === "article" ? [articleStale] : [];

      setContentSettingsForTests({ autoCollectFromFeed: true, hasByokKey: false });
      scanFeed();
      await vi.advanceTimersByTimeAsync(600);

      const typesStale = sendMessageMock.mock.calls.map(
        (c) => (c[0] as { type: string }).type
      );
      expect(typesStale).toContain("GET_SETTINGS");
      expect(typesStale.filter((t) => t === "BATCH_RATINGS").length).toBe(0);

      // A later scan after the refresh never schedules batch lookups at all.
      const idStale2 = makeTweetId(404);
      const articleStale2 = makeVisibleArticle(idStale2);
      (
        (globalThis as unknown as { document?: Record<string, unknown> })
          .document!
      ).querySelectorAll = (sel: string) =>
        sel === "article" ? [articleStale, articleStale2] : [];
      scanFeed();
      await vi.advanceTimersByTimeAsync(600);
      expect(
        sendMessageMock.mock.calls.filter(
          (c) => (c[0] as { type: string }).type === "BATCH_RATINGS"
        ).length
      ).toBe(0);

      // Case 4: background unreachable on the pre-flight re-check -> fail closed.
      clearContentStateForTests();
      sendMessageMock.mockClear();
      backgroundSettingsResponse = {
        ok: false,
        error: "RUNTIME_ERROR",
        message: "插件后台连接失败",
      };
      const idUnreachable = makeTweetId(405);
      const articleUnreachable = makeVisibleArticle(idUnreachable);
      (
        (globalThis as unknown as { document?: Record<string, unknown> })
          .document!
      ).querySelectorAll = (sel: string) =>
        sel === "article" ? [articleUnreachable] : [];
      setContentSettingsForTests({ autoCollectFromFeed: true, hasByokKey: false });
      scanFeed();
      await vi.advanceTimersByTimeAsync(600);
      expect(
        sendMessageMock.mock.calls.filter(
          (c) => (c[0] as { type: string }).type === "BATCH_RATINGS"
        ).length
      ).toBe(0);

      // Case 5: user clears the BYOK key -> background reports hasByokKey=false,
      // batch lookups resume for newly visible articles.
      clearContentStateForTests();
      sendMessageMock.mockClear();
      backgroundSettingsResponse = {
        ok: true,
        settings: {
          apiBaseUrl: "https://x-worth-read.vercel.app",
          followedTags: [],
          blockedTags: [],
          autoCollectFromFeed: true,
          hasByokKey: false,
        },
      };
      const idCleared = makeTweetId(406);
      const articleCleared = makeVisibleArticle(idCleared);
      (
        (globalThis as unknown as { document?: Record<string, unknown> })
          .document!
      ).querySelectorAll = (sel: string) =>
        sel === "article" ? [articleCleared] : [];
      setContentSettingsForTests({ autoCollectFromFeed: true, hasByokKey: false });
      scanFeed();
      await vi.advanceTimersByTimeAsync(600);
      const batchAfterClear = sendMessageMock.mock.calls.filter(
        (c) => (c[0] as { type: string }).type === "BATCH_RATINGS"
      );
      expect(batchAfterClear.length).toBe(1);
      expect(
        (batchAfterClear[0]?.[0] as unknown as { tweetIds: string[] }).tweetIds
      ).toEqual([idCleared]);
    } finally {
      vi.useRealTimers();
      clearContentStateForTests();
      if (originalDocument === undefined) {
        delete (globalThis as { document?: unknown }).document;
      } else {
        (globalThis as { document?: unknown }).document = originalDocument;
      }
      if (originalWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = originalWindow;
      }
      if (originalChrome === undefined) {
        delete (globalThis as { chrome?: unknown }).chrome;
      } else {
        (globalThis as { chrome?: unknown }).chrome = originalChrome;
      }
    }
  });

  it("scanFeed mounts bars, auto-collects, and queries batch cache ONLY for primary X Articles (skips Blue-V long posts and quote-tweets of articles)", async () => {
    const originalDocument = (globalThis as { document?: unknown }).document;
    const originalWindow = (globalThis as { window?: unknown }).window;
    const originalChrome = (globalThis as { chrome?: unknown }).chrome;
    vi.useFakeTimers();

    try {
      const { FakeNode } = createStrictFakeDom();
      (globalThis as { window?: unknown }).window = {
        innerWidth: 1280,
        innerHeight: 800,
      };
      const sendMessageMock = vi.fn(
        (req: { type: string }, cb: (res: RuntimeResponse) => void) => {
          if (req.type === "GET_SETTINGS") {
            cb({
              ok: true,
              settings: {
                apiBaseUrl: "https://x-worth-read.vercel.app",
                followedTags: [],
                blockedTags: [],
                autoCollectFromFeed: true,
                hasByokKey: false,
              },
            });
            return;
          }
          if (req.type === "BATCH_RATINGS") {
            cb({ ok: true, ratings: {} });
            return;
          }
          cb({
            ok: true,
            items: [],
            summary: { total: 1, pending: 1, rated: 0 },
            addedCount: 1,
          });
        }
      );
      (globalThis as { chrome?: unknown }).chrome = {
        runtime: {
          lastError: undefined,
          sendMessage: sendMessageMock,
        },
      };

      const attachParent = (parent: InstanceType<typeof FakeNode>, child: InstanceType<typeof FakeNode>) => {
        parent.appendChild(child);
        (child as unknown as { parentElement: unknown }).parentElement = parent;
      };

      const makeFeedNode = (
        tweetId: string,
        mode: "article" | "long_post" | "quote_article"
      ) => {
        const articleEl = new FakeNode("article");
        const timeNode = new FakeNode("time");
        timeNode.textContent = "1h";
        const statusAnchor = new FakeNode("a");
        statusAnchor.setAttribute("href", `/user/status/${tweetId}`);
        attachParent(statusAnchor, timeNode);
        attachParent(articleEl, statusAnchor);

        const coverNode = new FakeNode("div");
        coverNode.setAttribute("data-testid", "article-cover");
        const titleNode = new FakeNode("div");
        titleNode.setAttribute("data-testid", "article-title");
        titleNode.textContent = `Title ${tweetId}`;
        const showMoreNode = new FakeNode("div");
        showMoreNode.setAttribute("data-testid", "tweet-text-show-more-link");
        showMoreNode.textContent = "Show more";
        const longTextNode = new FakeNode("div");
        longTextNode.setAttribute("data-testid", "tweetText");
        longTextNode.textContent = "蓝V长贴测试文本。".repeat(80);

        if (mode === "article") {
          attachParent(articleEl, coverNode);
          attachParent(articleEl, titleNode);
        } else if (mode === "long_post") {
          attachParent(articleEl, showMoreNode);
          attachParent(articleEl, longTextNode);
        } else {
          const quoteBox = new FakeNode("div");
          quoteBox.setAttribute("data-testid", "quoteTweet");
          attachParent(quoteBox, coverNode);
          attachParent(quoteBox, titleNode);
          attachParent(articleEl, longTextNode);
          attachParent(articleEl, quoteBox);
        }

        const qsa = (sel: string) => {
          if (sel === "time") return [timeNode];
          if (sel.includes("article-cover")) {
            return mode === "long_post" ? [] : [coverNode];
          }
          if (sel === '[data-testid="article-title"]') {
            return mode === "long_post" ? [] : [titleNode];
          }
          if (sel === '[data-testid="tweetText"]') {
            return mode === "article" ? [] : [longTextNode];
          }
          return [];
        };
        (articleEl as unknown as { querySelectorAll: (s: string) => unknown[] }).querySelectorAll = qsa;
        (articleEl as unknown as { querySelector: (s: string) => unknown }).querySelector = (s: string) =>
          qsa(s)[0] ?? null;
        (articleEl as unknown as { getBoundingClientRect: () => Record<string, number> }).getBoundingClientRect = () => ({
          top: 100,
          bottom: 400,
          left: 0,
          right: 600,
          width: 600,
          height: 300,
        });
        return articleEl;
      };

      const idArticle = makeTweetId(501);
      const idLongPost = makeTweetId(502);
      const idQuoteArticle = makeTweetId(503);
      const artEl = makeFeedNode(idArticle, "article");
      const longPostEl = makeFeedNode(idLongPost, "long_post");
      const quoteArtEl = makeFeedNode(idQuoteArticle, "quote_article");

      (
        (globalThis as unknown as { document?: Record<string, unknown> })
          .document!
      ).querySelectorAll = (sel: string) =>
        sel === "article" ? [artEl, longPostEl, quoteArtEl] : [];

      setContentSettingsForTests({ autoCollectFromFeed: true, hasByokKey: false });
      scanFeed();
      await vi.advanceTimersByTimeAsync(600);

      // Bar mounted ONLY on real X Article
      expect(artEl.getAttribute("data-x-worthread-id")).toBe(idArticle);
      expect(longPostEl.getAttribute("data-x-worthread-id")).toBeNull();
      expect(quoteArtEl.getAttribute("data-x-worthread-id")).toBeNull();

      // Auto-collect and batch lookup contain ONLY the real X Article
      const enqueueCalls = sendMessageMock.mock.calls.filter(
        (c) => (c[0] as { type: string }).type === "ENQUEUE_FEED_ARTICLES"
      );
      expect(enqueueCalls.length).toBe(1);
      expect(
        (enqueueCalls[0]?.[0] as unknown as { items: Array<{ tweetId: string }> }).items.map(
          (i) => i.tweetId
        )
      ).toEqual([idArticle]);

      const batchCalls = sendMessageMock.mock.calls.filter(
        (c) => (c[0] as { type: string }).type === "BATCH_RATINGS"
      );
      expect(batchCalls.length).toBe(1);
      expect(
        (batchCalls[0]?.[0] as unknown as { tweetIds: string[] }).tweetIds
      ).toEqual([idArticle]);
    } finally {
      vi.useRealTimers();
      clearContentStateForTests();
      if (originalDocument === undefined) {
        delete (globalThis as { document?: unknown }).document;
      } else {
        (globalThis as { document?: unknown }).document = originalDocument;
      }
      if (originalWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = originalWindow;
      }
      if (originalChrome === undefined) {
        delete (globalThis as { chrome?: unknown }).chrome;
      } else {
        (globalThis as { chrome?: unknown }).chrome = originalChrome;
      }
    }
  });
});
