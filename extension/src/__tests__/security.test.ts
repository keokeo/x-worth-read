import { afterEach, describe, expect, it, vi } from "vitest";
import manifestJson from "../../manifest.json";
import {
  clearMemoryCacheForTests,
  handleBatchRatings,
  handleRateTweet,
  handleRuntimeMessage,
  initBackgroundListeners,
  purgeLegacyOwnerTokens,
  SETTINGS_KEY,
} from "../background";
import { clearContentStateForTests, renderBarContent } from "../content";
import { showFloatingRatingCard } from "../overlay";
import {
  buildSafeBackendUrl,
  isTrustedExtensionPageSender,
  MAX_BYOK_SECRET_LENGTH,
  sanitizeBackendOrigin,
  validateBatchRatingsResponse,
  validateRateApiResponse,
  validateRatingRecord,
  validateRuntimeRequest,
} from "../security";
import type { RatingRecord } from "../types";

function makeValidRating(overrides: Partial<RatingRecord> = {}): RatingRecord {
  return {
    tweet_id: "2126661354790785099",
    url: "https://x.com/tester/status/2126661354790785099",
    author_name: "Tester",
    author_handle: "tester",
    author_avatar: null,
    title: "Test X Article",
    is_article: true,
    char_len: 5000,
    estimated_read_mins: 9,
    metrics: {
      likes: 100,
      bookmarks: 200,
      replies: 12,
      retweets: 18,
      views: 12000,
      char_len: 5000,
      estimated_read_mins: 9,
      bookmark_to_like_ratio: 2.0,
      reply_to_like_ratio: 0.12,
      engagement_rate_pct: 2.75,
    },
    grade: "S",
    total_score: 88,
    breakdown: {
      content_45: 42,
      replies_35: 27,
      metrics_20: 19,
    },
    penalties: [],
    penalty_total: 0,
    tags: ["硬核实测", "可复现"],
    verdict: "一手硬核实测，非常值得精读。",
    reply_sentiment: "样本评论稀疏/未展开。",
    unique_value: "含完整命令与成本测算。",
    replies_source: "unavailable",
    replies_notice: "未配置评论数据源",
    water_reply_count: 0,
    substantive_reply_count: 0,
    model: "gemini-4-hydrogen",
    rated_at: "2026-12-03T00:00:00.000Z",
    expires_at: "2026-12-04T00:00:00.000Z",
    ...overrides,
  };
}

function createMockChromeStorage(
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

  return {
    syncStore,
    localStore,
    chromeMock: {
      storage: {
        sync: makeArea(syncStore),
        local: {
          ...makeArea(localStore),
          setAccessLevel: vi.fn(async () => undefined),
        },
      },
      runtime: {
        onInstalled: { addListener: vi.fn() },
        onStartup: { addListener: vi.fn() },
        onMessage: { addListener: vi.fn() },
      },
    },
  };
}

describe("P2-2: sanitizeBackendOrigin & buildSafeBackendUrl", () => {
  it("accepts valid https origins and exact dev loopback http origins", () => {
    expect(sanitizeBackendOrigin("https://worthread.example.com")).toBe(
      "https://worthread.example.com"
    );
    expect(sanitizeBackendOrigin("https://worthread.example.com/")).toBe(
      "https://worthread.example.com"
    );
    expect(sanitizeBackendOrigin("https://api.example.com:8443")).toBe(
      "https://api.example.com:8443"
    );
    expect(sanitizeBackendOrigin("http://localhost:3000")).toBe(
      "http://localhost:3000"
    );
    expect(sanitizeBackendOrigin("http://localhost")).toBe("http://localhost");
    expect(sanitizeBackendOrigin("http://127.0.0.1:3000")).toBe(
      "http://127.0.0.1:3000"
    );
    expect(buildSafeBackendUrl("https://worthread.example.com", "/api/rate")).toBe(
      "https://worthread.example.com/api/rate"
    );
  });

  it("rejects dangerous protocols, non-loopback http, prefix spoofing, and userinfo URLs", () => {
    expect(sanitizeBackendOrigin("javascript:alert(1)")).toBeNull();
    expect(sanitizeBackendOrigin("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(sanitizeBackendOrigin("file:///etc/passwd")).toBeNull();
    expect(sanitizeBackendOrigin("http://evil.com")).toBeNull();
    expect(sanitizeBackendOrigin("http://localhost.evil.com")).toBeNull();
    expect(sanitizeBackendOrigin("http://localhost.evil.com:3000")).toBeNull();
    expect(sanitizeBackendOrigin("http://127.0.0.1.evil.com")).toBeNull();
    expect(sanitizeBackendOrigin("https://user:pass@example.com")).toBeNull();
    expect(sanitizeBackendOrigin("https://example.com/unexpected/path")).toBeNull();
    expect(sanitizeBackendOrigin("https://example.com/?q=1")).toBeNull();
    expect(sanitizeBackendOrigin("")).toBeNull();
    expect(sanitizeBackendOrigin(null)).toBeNull();
    expect(sanitizeBackendOrigin(12345)).toBeNull();

    expect(buildSafeBackendUrl("javascript:alert(1)", "/")).toBeNull();
    expect(buildSafeBackendUrl("https://example.com", "//evil.com")).toBeNull();
  });
});

describe("P2-2: Runtime schema validation for backend responses", () => {
  it("accepts valid single and batch rating payloads", () => {
    const valid = makeValidRating();
    expect(validateRatingRecord(valid)).toEqual(valid);

    const rateRes = validateRateApiResponse({
      cached: true,
      rating: valid,
      quota: { bypassed: false, limit: 5, remaining: 4 },
    });
    expect(rateRes?.cached).toBe(true);
    expect(rateRes?.rating.tweet_id).toBe(valid.tweet_id);

    const batchRes = validateBatchRatingsResponse({
      ratings: { [valid.tweet_id]: valid },
    });
    expect(batchRes?.[valid.tweet_id]?.grade).toBe("S");
  });

  it("rejects malformed, out-of-range, wrong-type, or unsafe-URL payloads", () => {
    const base = makeValidRating();

    expect(validateRatingRecord(null)).toBeNull();
    expect(validateRatingRecord({ ...base, grade: "X" })).toBeNull();
    expect(validateRatingRecord({ ...base, total_score: 150 })).toBeNull();
    expect(validateRatingRecord({ ...base, total_score: Number.NaN })).toBeNull();
    expect(
      validateRatingRecord({
        ...base,
        breakdown: { content_45: 99, replies_35: 20, metrics_20: 10 },
      })
    ).toBeNull();
    expect(validateRatingRecord({ ...base, tweet_id: "not-a-tweet" })).toBeNull();
    expect(
      validateRatingRecord({ ...base, url: "javascript:alert(1)" })
    ).toBeNull();
    expect(validateRatingRecord({ ...base, tags: "not-an-array" })).toBeNull();
    expect(
      validateRatingRecord({ ...base, title: "x".repeat(600) })
    ).toBeNull();

    expect(
      validateRateApiResponse({
        cached: false,
        rating: { ...base, grade: "INVALID" },
      })
    ).toBeNull();
    expect(validateBatchRatingsResponse({ ratings: "bad" })).toBeNull();

    // Strict boolean cached check (reject truthy/falsy non-booleans)
    expect(validateRateApiResponse({ cached: "true", rating: base })).toBeNull();
    expect(validateRateApiResponse({ cached: 1, rating: base })).toBeNull();
    expect(validateRateApiResponse({ cached: 0, rating: base })).toBeNull();
    expect(validateRateApiResponse({ cached: null, rating: base })).toBeNull();
    expect(validateRateApiResponse({ rating: base })).toBeNull();

    // Reject rating whose tweet_id does not match requested tweetId
    expect(
      validateRateApiResponse(
        { cached: false, rating: base },
        "2126661354790785099"
      )
    ).not.toBeNull();
    expect(
      validateRateApiResponse(
        { cached: false, rating: base },
        "2126661354790785000"
      )
    ).toBeNull();
  });
});

describe("P1-2: Extension background token removal, storage purge, and safe messaging", () => {
  const originalChrome = (globalThis as { chrome?: unknown }).chrome;

  afterEach(() => {
    clearMemoryCacheForTests();
    if (originalChrome === undefined) {
      delete (globalThis as { chrome?: unknown }).chrome;
    } else {
      (globalThis as { chrome?: unknown }).chrome = originalChrome;
    }
  });

  it("purges legacy ownerToken and ownerBypassToken from sync/local storage and never returns credentials to content script", async () => {
    const { syncStore, localStore, chromeMock } = createMockChromeStorage(
      {
        ownerToken: "legacy-top-level-secret",
        ownerBypassToken: "legacy-top-level-secret-2",
        [SETTINGS_KEY]: {
          apiBaseUrl: "http://localhost:3000",
          followedTags: ["AI"],
          blockedTags: ["水文"],
          ownerToken: "nested-secret-1",
          ownerBypassToken: "nested-secret-2",
        },
      },
      {
        ownerToken: "legacy-local-secret",
        ownerBypassToken: "legacy-local-secret-2",
      }
    );

    (globalThis as { chrome?: unknown }).chrome = chromeMock;

    await purgeLegacyOwnerTokens();

    expect(syncStore.has("ownerToken")).toBe(false);
    expect(syncStore.has("ownerBypassToken")).toBe(false);
    expect(localStore.has("ownerToken")).toBe(false);
    expect(localStore.has("ownerBypassToken")).toBe(false);

    const res = await handleRuntimeMessage({ type: "GET_SETTINGS" });
    expect(res.ok).toBe(true);
    if (res.ok && "settings" in res) {
      expect(Object.keys(res.settings).sort()).toEqual([
        "apiBaseUrl",
        "autoCollectFromFeed",
        "blockedTags",
        "followedTags",
        "hasByokKey",
      ]);
      expect(res.settings.hasByokKey).toBe(false);
      expect("ownerToken" in res.settings).toBe(false);
      expect("ownerBypassToken" in res.settings).toBe(false);
      expect("geminiApiKey" in res.settings).toBe(false);
      expect("twitterApiIoKey" in res.settings).toBe(false);
      expect(JSON.stringify(res.settings)).not.toContain("secret");
    }
  });

  it("never sends x-owner-token or x-device-id headers and rejects schema-invalid backend responses", async () => {
    const { chromeMock } = createMockChromeStorage({
      [SETTINGS_KEY]: {
        apiBaseUrl: "https://worthread.example.com",
        followedTags: [],
        blockedTags: [],
      },
    });
    (globalThis as { chrome?: unknown }).chrome = chromeMock;

    let capturedHeaders: Record<string, string> | undefined;
    let capturedRedirect: RequestRedirect | undefined;
    const mockFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedHeaders = init?.headers as Record<string, string> | undefined;
      capturedRedirect = init?.redirect;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          cached: false,
          rating: makeValidRating(),
          quota: { bypassed: false, limit: 5, remaining: 4 },
        }),
      } as unknown as Response;
    });

    const okRes = await handleRateTweet("2126661354790785099", mockFetch as typeof fetch);
    expect(okRes.ok).toBe(true);
    expect(capturedHeaders).toEqual({ "Content-Type": "application/json" });
    expect(capturedHeaders?.["x-owner-token"]).toBeUndefined();
    expect(capturedHeaders?.["x-device-id"]).toBeUndefined();
    expect(capturedRedirect).toBe("error");

    // Batch fetch also enforces redirect: "error"
    let batchCapturedRedirect: RequestRedirect | undefined;
    const batchFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      batchCapturedRedirect = init?.redirect;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ratings: {
            "2126661354790785111": makeValidRating({ tweet_id: "2126661354790785111" }),
          },
        }),
      } as unknown as Response;
    });
    const batchRes = await handleBatchRatings(
      ["2126661354790785111"],
      batchFetch as typeof fetch
    );
    expect(batchRes.ok).toBe(true);
    expect(batchCapturedRedirect).toBe("error");

    // Schema-invalid payload is rejected safely
    const badFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        cached: false,
        rating: { tweet_id: "2126661354790785099", grade: "HACKED", total_score: 999 },
      }),
    }));
    const badRes = await handleRateTweet("2126661354790785098", badFetch as unknown as typeof fetch);
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) {
      expect(badRes.error).toBe("INVALID_RESPONSE");
    }

    // Mismatched rating.tweet_id !== requestedTweetId is rejected safely
    const mismatchFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        cached: false,
        rating: makeValidRating({ tweet_id: "2126661354790785999" }),
      }),
    }));
    const mismatchRes = await handleRateTweet(
      "2126661354790785123",
      mismatchFetch as unknown as typeof fetch
    );
    expect(mismatchRes.ok).toBe(false);
    if (!mismatchRes.ok) {
      expect(mismatchRes.error).toBe("INVALID_RESPONSE");
    }

    // Non-boolean cached in single rate response is rejected safely
    const badCachedFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        cached: "yes",
        rating: makeValidRating({ tweet_id: "2126661354790785124" }),
      }),
    }));
    const badCachedRes = await handleRateTweet(
      "2126661354790785124",
      badCachedFetch as unknown as typeof fetch
    );
    expect(badCachedRes.ok).toBe(false);
    if (!badCachedRes.ok) {
      expect(badCachedRes.error).toBe("INVALID_RESPONSE");
    }
  });

  it("enforces runtime allowlist validation on chrome.runtime.onMessage payloads without calling fetch", async () => {
    const { chromeMock } = createMockChromeStorage({
      [SETTINGS_KEY]: {
        apiBaseUrl: "https://worthread.example.com",
        followedTags: [],
        blockedTags: [],
      },
    });
    (globalThis as { chrome?: unknown }).chrome = chromeMock;

    const mockFetch = vi.fn();
    const oversizedIds = Array.from({ length: 51 }, (_, i) =>
      String(2126661354790785000n + BigInt(i))
    );

    const invalidMessages: unknown[] = [
      null,
      undefined,
      "RATE_TWEET",
      123,
      [],
      {},
      { type: "UNKNOWN_ACTION" },
      { type: "GET_SETTINGS", extra: true },
      { type: "RATE_TWEET" },
      { type: "RATE_TWEET", tweetId: 2126661354790785099 },
      { type: "RATE_TWEET", tweetId: "not-digits" },
      { type: "RATE_TWEET", tweetId: "12345" },
      { type: "RATE_TWEET", tweetId: "2126661354790785099", injected: "evil" },
      { type: "BATCH_RATINGS", tweetIds: "2126661354790785099" },
      { type: "BATCH_RATINGS", tweetIds: ["2126661354790785099", "bad-id"] },
      { type: "BATCH_RATINGS", tweetIds: [null] },
      { type: "BATCH_RATINGS", tweetIds: oversizedIds },
      { type: "BATCH_RATINGS", tweetIds: ["2126661354790785099"], extra: 1 },
    ];

    for (const msg of invalidMessages) {
      expect(validateRuntimeRequest(msg)).toBeNull();
      const res = await handleRuntimeMessage(msg, mockFetch as unknown as typeof fetch);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error).toBe("INVALID_MESSAGE");
      }
    }
    expect(mockFetch).not.toHaveBeenCalled();

    // Also verify the actual registered onMessage listener rejects malformed input
    initBackgroundListeners();
    const onMessageCb = chromeMock.runtime.onMessage.addListener.mock.calls.at(-1)?.[0] as
      | ((req: unknown, sender: unknown, sendResponse: (r: unknown) => void) => boolean)
      | undefined;
    expect(typeof onMessageCb).toBe("function");

    const listenerResponse = await new Promise<Record<string, unknown>>((resolve) => {
      onMessageCb!({ type: "RATE_TWEET", tweetId: "invalid" }, {}, (r) =>
        resolve(r as Record<string, unknown>)
      );
    });
    expect(listenerResponse.ok).toBe(false);
    expect(listenerResponse.error).toBe("INVALID_MESSAGE");
  });
});

describe("P2-2: overlay.ts & content.ts closed Shadow DOM, isTrusted clicks, and XSS-safe DOM", () => {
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

  function createFakeDom() {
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
      attachShadowCount = 0;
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

      async dispatchClick(isTrusted: boolean) {
        const list = this.listeners.get("click") ?? [];
        for (const cb of list) {
          await cb({ isTrusted, stopPropagation: vi.fn() });
        }
      }

      remove() {}

      attachShadow(init: { mode: "open" | "closed" }): FakeNode {
        if (this.attachShadowCount > 0) {
          throw new Error("attachShadow called more than once on same host");
        }
        this.attachShadowCount += 1;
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

  it("renders overlay inside a closed Shadow DOM without innerHTML or XSS execution and sanitizes malicious URLs", () => {
    const { FakeNode } = createFakeDom();

    const xssPayload1 = `<img src=x onerror=alert(1)>`;
    const xssPayload2 = `</style><script>alert(1)</script>`;

    const maliciousRating = makeValidRating({
      author_handle: `evil${xssPayload1}`,
      title: `Title ${xssPayload1} ${xssPayload2}`,
      verdict: `Verdict ${xssPayload1}`,
      reply_sentiment: `Reply ${xssPayload2}`,
      unique_value: `Value ${xssPayload1}`,
      tags: [xssPayload1, xssPayload2],
    });

    const host = showFloatingRatingCard(
      maliciousRating,
      {
        apiBaseUrl: "javascript:alert(1)",
        followedTags: [],
        blockedTags: [],
        autoCollectFromFeed: true,
      },
      { cached: true }
    ) as unknown as InstanceType<typeof FakeNode>;

    // Closed Shadow DOM: host.shadowRoot MUST remain null to page scripts
    expect(host.shadowMode).toBe("closed");
    expect(host.shadowRoot).toBeNull();
    expect(host._internalShadow).not.toBeNull();

    // Traverse every single element in the closed Shadow DOM
    const allNodes: Array<InstanceType<typeof FakeNode>> = [];
    const walk = (n: InstanceType<typeof FakeNode>) => {
      allNodes.push(n);
      for (const child of n.children) walk(child);
    };
    walk(host._internalShadow!);

    // Zero dangerous tags or inline event handler attributes
    const tagNames = allNodes.filter((n) => n.nodeType === 1).map((n) => n.tagName);
    expect(tagNames).not.toContain("IMG");
    expect(tagNames).not.toContain("SCRIPT");
    expect(tagNames).not.toContain("IFRAME");

    for (const node of allNodes) {
      for (const attr of node.attributes.keys()) {
        expect(attr.toLowerCase().startsWith("on")).toBe(false);
      }
    }

    // Payloads preserved strictly as inert text
    const renderedText = host._internalShadow!.textContent;
    expect(renderedText).toContain(xssPayload1);
    expect(renderedText).toContain(xssPayload2);

    // Leaderboard anchor href must NEVER be javascript:; falls back to safe default production origin
    const anchor = allNodes.find((n) => n.tagName === "A");
    expect(anchor).toBeDefined();
    expect(anchor?.getAttribute("href")).toBe("https://x-worth-read.vercel.app/");
  });

  it("uses closed Shadow DOM (WeakMap reuse) in content.ts and ignores untrusted synthetic clicks", async () => {
    const { FakeNode } = createFakeDom();
    const sendMessageMock = vi.fn(
      (req: unknown, cb: (res: unknown) => void) => {
        cb({
          ok: true,
          cached: false,
          rating: makeValidRating({
            tweet_id: (req as { tweetId: string }).tweetId,
          }),
        });
      }
    );

    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        lastError: undefined,
        sendMessage: sendMessageMock,
      },
    };

    const bar = new FakeNode("div");
    const tweetId = "2126661354790785099";

    const shadow = renderBarContent(
      bar as unknown as HTMLElement,
      tweetId,
      "高藏赞比"
    ) as unknown as InstanceType<typeof FakeNode>;

    expect(bar.shadowMode).toBe("closed");
    expect(bar.shadowRoot).toBeNull();
    expect(bar.attachShadowCount).toBe(1);

    // Re-rendering the same bar reuses the WeakMap closed shadow root (never calls attachShadow again)
    const shadow2 = renderBarContent(
      bar as unknown as HTMLElement,
      tweetId,
      "高藏赞比"
    ) as unknown as InstanceType<typeof FakeNode>;
    expect(shadow2).toBe(shadow);
    expect(bar.attachShadowCount).toBe(1);

    // Locate #xw-trigger inside the closed shadow root
    const allNodes: Array<InstanceType<typeof FakeNode>> = [];
    const walk = (n: InstanceType<typeof FakeNode>) => {
      allNodes.push(n);
      for (const child of n.children) walk(child);
    };
    walk(shadow);
    const triggerBtn = allNodes.find((n) => n.id === "xw-trigger");
    expect(triggerBtn).toBeDefined();

    // Untrusted synthetic click (isTrusted: false) MUST be ignored completely
    await triggerBtn!.dispatchClick(false);
    expect(sendMessageMock).not.toHaveBeenCalled();
    expect(triggerBtn!.disabled).toBe(false);
    expect(triggerBtn!.textContent).toBe("避雷评级");

    // Trusted user click (isTrusted: true) triggers RATE_TWEET normally
    await triggerBtn!.dispatchClick(true);
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(sendMessageMock.mock.calls[0]?.[0]).toEqual({
      type: "RATE_TWEET",
      tweetId,
    });
  });
});

describe("P2-4: Chrome MV3 manifest least privilege", () => {
  it("removes optional_host_permissions wildcard and locks exact 6 host_permissions in extension/manifest.json", () => {
    const manifest = manifestJson as Record<string, unknown>;
    const raw = JSON.stringify(manifest);

    expect("optional_host_permissions" in manifest).toBe(false);
    expect(raw).not.toContain("https://*/*");
    expect(raw).not.toContain("<all_urls>");
    expect(manifest.host_permissions).toEqual([
      "https://x-worth-read.vercel.app/*",
      "http://localhost:3000/*",
      "http://127.0.0.1:3000/*",
      "https://api.fxtwitter.com/*",
      "https://generativelanguage.googleapis.com/*",
      "https://api.twitterapi.io/*",
    ]);
    expect(typeof manifest.key).toBe("string");
    expect((manifest.key as string).length).toBeGreaterThan(100);
  });
});

describe("BYOK key-change messages: strict payload whitelist and trusted-sender check", () => {
  const EXT_ID = "kbpceplfigpjpddnhflkjilflecghfnj";
  const POPUP = `chrome-extension://${EXT_ID}/popup.html`;

  it("accepts only the exact SAVE_BYOK_SECRETS / CLEAR_BYOK_SECRETS shapes and cleans the fields", () => {
    expect(
      validateRuntimeRequest({
        type: "SAVE_BYOK_SECRETS",
        geminiApiKey: "  key\u0000-1\n ",
        geminiModel: "",
        twitterApiIoKey: "",
      })
    ).toEqual({
      type: "SAVE_BYOK_SECRETS",
      geminiApiKey: "key-1",
      geminiModel: "gemini-2.5-flash",
      twitterApiIoKey: "",
    });
    expect(validateRuntimeRequest({ type: "CLEAR_BYOK_SECRETS" })).toEqual({ type: "CLEAR_BYOK_SECRETS" });

    const base = { type: "SAVE_BYOK_SECRETS", geminiApiKey: "k", geminiModel: "gemini-2.5-flash", twitterApiIoKey: "" };
    for (const bad of [
      { ...base, extra: true },
      { ...base, geminiApiKey: 42 },
      { ...base, twitterApiIoKey: null },
      { ...base, geminiModel: "../../etc/passwd" },
      { ...base, geminiModel: 7 },
      { ...base, geminiApiKey: "a".repeat(MAX_BYOK_SECRET_LENGTH + 1) },
      { ...base, geminiApiKey: "a".repeat(5000) },
      { type: "SAVE_BYOK_SECRETS", geminiApiKey: "k", geminiModel: "gemini-2.5-flash" },
      { type: "CLEAR_BYOK_SECRETS", geminiApiKey: "k" },
      { type: "BYOK_MODE_PREPARE" },
      { type: "BYOK_SETTINGS_CHANGED", transitionId: "abc" },
    ]) {
      expect(validateRuntimeRequest(bad)).toBeNull();
    }
    expect(validateRuntimeRequest({ ...base, geminiApiKey: "a".repeat(MAX_BYOK_SECRET_LENGTH) })).not.toBeNull();
  });

  it("isTrustedExtensionPageSender only accepts this extension's popup page", () => {
    expect(isTrustedExtensionPageSender({ id: EXT_ID, url: POPUP }, EXT_ID)).toBe(true);
    expect(
      isTrustedExtensionPageSender({ id: EXT_ID, url: `${POPUP}#settings`, origin: `chrome-extension://${EXT_ID}` }, EXT_ID)
    ).toBe(true);
    const other = "abcdefghijklmnopabcdefghijklmnop";
    for (const [sender, runtimeId] of [
      [{ id: EXT_ID, url: POPUP }, undefined],
      [{ id: EXT_ID, url: POPUP }, ""],
      [{ id: EXT_ID, url: POPUP }, "not-an-extension-id"],
      [{ id: EXT_ID, url: POPUP, tab: { id: 1 } }, EXT_ID],
      [{ id: EXT_ID, url: "https://x.com/home" }, EXT_ID],
      [{ id: other, url: `chrome-extension://${other}/popup.html` }, EXT_ID],
      [{ id: EXT_ID, url: `chrome-extension://${other}/popup.html` }, EXT_ID],
      [{ id: EXT_ID }, EXT_ID],
      [{ url: POPUP }, EXT_ID],
      [{ id: EXT_ID, url: `chrome-extension://${EXT_ID}.evil.com/popup.html` }, EXT_ID],
      [{ id: EXT_ID, url: `chrome-extension://${EXT_ID}/background.js` }, EXT_ID],
      [{ id: EXT_ID, url: `chrome-extension://user:pw@${EXT_ID}/popup.html` }, EXT_ID],
      [{ id: EXT_ID, url: POPUP, origin: "null" }, EXT_ID],
      [null, EXT_ID],
      ["popup", EXT_ID],
    ] as Array<[unknown, unknown]>) {
      expect(isTrustedExtensionPageSender(sender, runtimeId)).toBe(false);
    }
  });
});
