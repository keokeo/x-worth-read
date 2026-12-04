import { afterEach, describe, expect, it, vi } from "vitest";
import manifestJson from "../../manifest.json";
import {
  BYOK_SECRETS_KEY,
  clearMemoryCacheForTests,
  handleBatchRatings,
  handleRateTweet,
  handleRuntimeMessage,
  initBackgroundListeners,
  purgeLegacyOwnerTokens,
  QUEUE_STORAGE_KEY,
  SETTINGS_KEY,
} from "../background";
import {
  BYOK_INVALID_MODEL_OUTPUT_MESSAGE,
  ByokInvalidModelOutputError,
  clearByokSecrets,
  ensureTrustedLocalStorageAccess,
  readByokSecrets,
  saveByokSecrets,
  TRUSTED_STORAGE_LOCK_FAILED_MESSAGE,
  TRUSTED_STORAGE_UNAVAILABLE_MESSAGE,
  validateAndNormalizeByokModelOutput,
} from "../byok";
import { sanitizeGeminiModel } from "../security";
import { DEFAULT_GEMINI_MODEL, DEFAULT_SETTINGS } from "../types";

function createMockChrome(
  initialSync: Record<string, unknown> = {},
  initialLocal: Record<string, unknown> = {},
  options: {
    setAccessLevel?: ReturnType<typeof vi.fn> | undefined;
    omitSetAccessLevel?: boolean;
  } = {}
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

  const localArea = {
    ...makeArea(localStore),
    ...(options.omitSetAccessLevel
      ? {}
      : {
          setAccessLevel:
            options.setAccessLevel ?? vi.fn(async () => undefined),
        }),
  };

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
        local: localArea,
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

describe("BYOK storage isolation, manifest ID, and direct rating pipeline", () => {
  const originalChrome = (globalThis as { chrome?: unknown }).chrome;

  afterEach(() => {
    clearMemoryCacheForTests();
    if (originalChrome === undefined) {
      delete (globalThis as { chrome?: unknown }).chrome;
    } else {
      (globalThis as { chrome?: unknown }).chrome = originalChrome;
    }
  });

  it("derives the exact fixed extension ID kbpceplfigpjpddnhflkjilflecghfnj from manifest.json key", async () => {
    const pubKey = (manifestJson as { key?: string }).key ?? "";
    expect(pubKey.length).toBeGreaterThan(100);
    const binStr = atob(pubKey);
    const der = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i += 1) {
      der[i] = binStr.charCodeAt(i);
    }
    const digest = new Uint8Array(
      await globalThis.crypto.subtle.digest("SHA-256", der)
    );
    const hex32 = Array.from(digest.slice(0, 16))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const derivedId = hex32
      .split("")
      .map((c: string) => String.fromCharCode("a".charCodeAt(0) + parseInt(c, 16)))
      .join("");
    expect(derivedId).toBe("kbpceplfigpjpddnhflkjilflecghfnj");
    expect(DEFAULT_SETTINGS.apiBaseUrl).toBe("https://x-worth-read.vercel.app");
  });

  it("saves, reads, and clears BYOK secrets strictly in chrome.storage.local and NEVER writes to chrome.storage.sync", async () => {
    const { syncStore, localStore, chromeMock } = createMockChrome();
    (globalThis as { chrome?: unknown }).chrome = chromeMock;

    const fakeGemini = "test-byok-gemini-secret-123";

    // Invalid model name is rejected before write (URL path injection protection)
    expect(sanitizeGeminiModel("../evil/path")).toBeNull();
    expect(sanitizeGeminiModel("gemini-2.5-flash?key=1")).toBeNull();
    expect(sanitizeGeminiModel("gemini-2.5-flash")).toBe("gemini-2.5-flash");
    expect(sanitizeGeminiModel("")).toBe(DEFAULT_GEMINI_MODEL);

    const badSave = await saveByokSecrets({
      geminiApiKey: fakeGemini,
      geminiModel: "../../etc/passwd",
    });
    expect(badSave.ok).toBe(false);
    expect(localStore.size).toBe(0);
    expect(syncStore.size).toBe(0);

    // Valid save writes ONLY to chrome.storage.local under BYOK_SECRETS_KEY
    const okSave = await saveByokSecrets({
      geminiApiKey: fakeGemini,
      geminiModel: "gemini-2.5-flash",
    });
    expect(okSave.ok).toBe(true);
    expect(localStore.has(BYOK_SECRETS_KEY)).toBe(true);
    expect(syncStore.has(BYOK_SECRETS_KEY)).toBe(false);
    expect(chromeMock.storage.sync.set).not.toHaveBeenCalled();

    const loaded = await readByokSecrets();
    expect(loaded).toEqual({
      geminiApiKey: fakeGemini,
      geminiModel: "gemini-2.5-flash",
    });
    expect(localStore.get(BYOK_SECRETS_KEY)).toEqual({
      geminiApiKey: fakeGemini,
      geminiModel: "gemini-2.5-flash",
    });

    // Clear removes from local storage completely
    await clearByokSecrets();
    expect(localStore.has(BYOK_SECRETS_KEY)).toBe(false);
    const afterClear = await readByokSecrets();
    expect(afterClear.geminiApiKey).toBe("");
    expect(afterClear).not.toHaveProperty("twitterApiIoKey");
    expect(afterClear.geminiModel).toBe(DEFAULT_GEMINI_MODEL);
  });

  it("GET_SETTINGS exposes only hasByokKey boolean and NEVER leaks plaintext keys to content script", async () => {
    const fakeGemini = "test-byok-gemini-never-leak-777";
    const fakeTwitter = "test-byok-twitter-never-leak-888";
    const { syncStore, chromeMock } = createMockChrome(
      {
        // Even if someone polluted sync with forbidden keys, purge cleans them
        geminiApiKey: "polluted-sync-key",
        [SETTINGS_KEY]: {
          apiBaseUrl: "https://x-worth-read.vercel.app",
          followedTags: ["AI"],
          blockedTags: [],
          autoCollectFromFeed: true,
          geminiApiKey: "nested-polluted-key",
        },
      },
      {
        [BYOK_SECRETS_KEY]: {
          geminiApiKey: fakeGemini,
          geminiModel: "gemini-2.5-flash",
          twitterApiIoKey: fakeTwitter,
        },
      }
    );
    (globalThis as { chrome?: unknown }).chrome = chromeMock;

    await purgeLegacyOwnerTokens();
    expect(syncStore.has("geminiApiKey")).toBe(false);

    const resWithKey = await handleRuntimeMessage({ type: "GET_SETTINGS" });
    expect(resWithKey.ok).toBe(true);
    if (resWithKey.ok && "settings" in resWithKey) {
      expect(resWithKey.settings.hasByokKey).toBe(true);
      expect(Object.keys(resWithKey.settings).sort()).toEqual([
        "apiBaseUrl",
        "autoCollectFromFeed",
        "blockedTags",
        "followedTags",
        "hasByokKey",
      ]);
      const serialized = JSON.stringify(resWithKey);
      expect(serialized).not.toContain(fakeGemini);
      expect(serialized).not.toContain(fakeTwitter);
      expect(serialized).not.toContain("polluted");
    }

    // After clearing local BYOK key, hasByokKey becomes false
    await clearByokSecrets();
    const resWithoutKey = await handleRuntimeMessage({ type: "GET_SETTINGS" });
    expect(resWithoutKey.ok).toBe(true);
    if (resWithoutKey.ok && "settings" in resWithoutKey) {
      expect(resWithoutKey.settings.hasByokKey).toBe(false);
    }
  });

  it("executes BYOK direct rating pipeline with header auth, redirect:error, zero apiBaseUrl / twitterapi.io calls, schema validation, cache & queue sync", async () => {
    const tweetId = "2126661354790785099";
    const fakeGemini = "test-byok-gemini-key-alpha";
    // A not-yet-purged v1.1 entry still holding a TwitterAPI.io key: it must never be used.
    const fakeTwitter = "test-byok-twitter-key-beta";

    const { setBadgeText, chromeMock } = createMockChrome(
      {
        [SETTINGS_KEY]: {
          apiBaseUrl: "https://x-worth-read.vercel.app",
          followedTags: [],
          blockedTags: [],
          autoCollectFromFeed: true,
        },
      },
      {
        [BYOK_SECRETS_KEY]: {
          geminiApiKey: fakeGemini,
          geminiModel: "gemini-2.5-flash",
          twitterApiIoKey: fakeTwitter,
        },
        [QUEUE_STORAGE_KEY]: {
          items: [
            {
              tweetId,
              kind: "article",
              authorName: "Author",
              authorHandle: "author_one",
              titleOrExcerpt: "Hardcore GPU Benchmark",
              likes: 120,
              bookmarks: 300,
              url: `https://x.com/i/web/status/${tweetId}`,
              discoveredAt: "2026-12-03T01:00:00.000Z",
              status: "pending",
            },
          ],
          dismissedIds: [],
        },
      }
    );
    (globalThis as { chrome?: unknown }).chrome = chromeMock;

    const calls: Array<{
      url: string;
      headers: Record<string, string>;
      redirect: RequestRedirect | undefined;
      body?: string;
    }> = [];

    const mockFetch = vi.fn(
      async (url: RequestInfo | URL, init?: RequestInit) => {
        const urlStr = String(url);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        calls.push({
          url: urlStr,
          headers,
          redirect: init?.redirect,
          body: typeof init?.body === "string" ? init.body : undefined,
        });

        if (urlStr.startsWith("https://api.fxtwitter.com/")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              tweet: {
                id: tweetId,
                likes: 120,
                bookmarks: 300,
                replies: 15,
                retweets: 20,
                views: 15000,
                author: {
                  name: "Author",
                  screen_name: "author_one",
                  avatar_url: "https://pbs.twimg.com/profile.jpg",
                },
                article: {
                  title: "Hardcore GPU Benchmark",
                  content: {
                    blocks: [
                      { text: "这是一篇含完整压测参数与账单明细的一手长文。".repeat(20) },
                    ],
                  },
                },
              },
            }),
          } as unknown as Response;
        }

        if (urlStr.startsWith("https://generativelanguage.googleapis.com/")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text: JSON.stringify({
                          grade: "S",
                          total_score: 90,
                          breakdown: { evidence: 36, density: 32, honesty: 22 },
                          tags: ["硬核实测", "GPU"],
                          verdict: "一手压测数据翔实，参数可复现。",
                          unique_value: "直接看账单表与启动命令即可避坑。",
                        }),
                      },
                    ],
                  },
                },
              ],
            }),
          } as unknown as Response;
        }

        throw new Error(`Unexpected URL called: ${urlStr}`);
      }
    );

    const res = await handleRateTweet(tweetId, mockFetch as typeof fetch);
    expect(res.ok).toBe(true);

    // 1. NEVER requested apiBaseUrl (x-worth-read.vercel.app) nor twitterapi.io
    expect(calls.length).toBe(2);
    for (const c of calls) {
      expect(c.url).not.toContain("x-worth-read.vercel.app");
      expect(c.url).not.toContain("twitterapi");
      expect(c.url).not.toContain(fakeGemini);
      expect(c.url).not.toContain(fakeTwitter);
      expect(c.url).not.toContain("key=");
      expect(JSON.stringify(c.headers)).not.toContain(fakeTwitter);
      expect(c.body ?? "").not.toContain(fakeTwitter);
      expect(c.redirect).toBe("error");
    }

    // 2. Correct endpoints & header-only auth
    expect(calls[0].url).toBe(`https://api.fxtwitter.com/i/status/${tweetId}`);
    expect(calls[1].url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent"
    );
    expect(calls[1].headers["x-goog-api-key"]).toBe(fakeGemini);
    // The model payload carries no replies data or reply-scoring instructions.
    // Cold-start fairness: no engagement numbers / ratios and no author ever reach the model.
    for (const banned of [
      "top_replies_sample", "replies_source", "water_reply_count", "reply_sentiment", "评论",
      '"likes"', '"bookmarks"', '"views"', '"retweets"', '"replies"', "bookmark_to_like", "engagement_rate",
      "author_one", '"metrics"',
    ]) {
      expect(calls[1].body).not.toContain(banned);
    }

    // 3. Validated current-scale RatingRecord
    if (res.ok && "rating" in res) {
      expect(res.cached).toBe(false);
      expect(res.rating.tweet_id).toBe(tweetId);
      expect(res.rating).toMatchObject({
        scoring_version: 2,
        grade: "S",
        total_score: 90,
        breakdown: { content: 90, parts: { evidence: 36, density: 32, honesty: 22 } },
      });
      expect(res.rating.model).toBe("gemini-2.5-flash");
      expect(res.rating).not.toHaveProperty("replies_source");
    }

    // 4. Memory cache hit works immediately (0 network calls on batch lookup)
    const batchFetch = vi.fn();
    const batchRes = await handleBatchRatings([tweetId], batchFetch as typeof fetch);
    expect(batchRes.ok).toBe(true);
    expect(batchFetch).not.toHaveBeenCalled();

    // 5. Queue item updated to "rated" and action badge dropped to ""
    expect(setBadgeText).toHaveBeenLastCalledWith({ text: "" });
    const qRes = await handleRuntimeMessage({ type: "GET_QUEUE" });
    expect(qRes.ok).toBe(true);
    if (qRes.ok && "items" in qRes) {
      expect(qRes.items[0].status).toBe("rated");
      expect(qRes.items[0].rating?.grade).toBe("S");
    }
  });

  it("never echoes BYOK API keys on upstream errors or thrown network errors", async () => {
    const tweetId = "2126661354790785100";
    const fakeGemini = "test-byok-secret-never-echo-999";
    const { chromeMock } = createMockChrome(
      {},
      {
        [BYOK_SECRETS_KEY]: {
          geminiApiKey: fakeGemini,
          geminiModel: "gemini-2.5-flash",
        },
      }
    );
    (globalThis as { chrome?: unknown }).chrome = chromeMock;

    // Case 1: Gemini returns 401 with key echoed in body
    const authFailFetch = vi.fn(async (url: RequestInfo | URL) => {
      const urlStr = String(url);
      if (urlStr.startsWith("https://api.fxtwitter.com/")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            tweet: {
              author: { name: "A", screen_name: "a" },
              article: {
                title: "BYOK Error Redaction Test Article",
                content: {
                  blocks: [{ text: "这是一篇用于测试 BYOK 脱敏与错误处理的 X Article 正文内容。".repeat(10) }],
                },
              },
            },
          }),
        } as unknown as Response;
      }
      return {
        ok: false,
        status: 401,
        text: async () => `Invalid key: ${fakeGemini}`,
      } as unknown as Response;
    });

    const res401 = await handleRateTweet(tweetId, authFailFetch as typeof fetch);
    expect(res401.ok).toBe(false);
    if (!res401.ok) {
      expect(res401.status).toBe(401);
      expect(res401.error).toBe("BYOK_AUTH_ERROR");
      expect(res401.message).not.toContain(fakeGemini);
    }

    // Case 2: Network rejection message containing key
    const throwFetch = vi.fn(async (url: RequestInfo | URL) => {
      const urlStr = String(url);
      if (urlStr.startsWith("https://api.fxtwitter.com/")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            tweet: {
              author: { name: "A", screen_name: "a" },
              article: {
                title: "BYOK Error Redaction Test Article",
                content: {
                  blocks: [{ text: "这是一篇用于测试 BYOK 脱敏与错误处理的 X Article 正文内容。".repeat(10) }],
                },
              },
            },
          }),
        } as unknown as Response;
      }
      throw new Error(`Network failed with header x-goog-api-key=${fakeGemini}`);
    });

    const resThrow = await handleRateTweet(tweetId, throwFetch as typeof fetch);
    expect(resThrow.ok).toBe(false);
    if (!resThrow.ok) {
      expect(resThrow.message).not.toContain(fakeGemini);
    }
  });

  it("falls back 100% to apiBaseUrl pipeline when geminiApiKey is not configured", async () => {
    const tweetId = "2126661354790785200";
    const { chromeMock } = createMockChrome(
      {
        [SETTINGS_KEY]: {
          apiBaseUrl: "https://x-worth-read.vercel.app",
          followedTags: [],
          blockedTags: [],
          autoCollectFromFeed: true,
        },
      },
      {}
    );
    (globalThis as { chrome?: unknown }).chrome = chromeMock;

    let calledUrl = "";
    const backendFetch = vi.fn(async (url: RequestInfo | URL) => {
      calledUrl = String(url);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          cached: true,
          rating: {
            tweet_id: tweetId,
            url: `https://x.com/tester/status/${tweetId}`,
            author_name: "Tester",
            author_handle: "tester",
            author_avatar: null,
            title: "Backend Rated",
            is_article: true,
            char_len: 3000,
            estimated_read_mins: 5,
            metrics: {
              likes: 50,
              bookmarks: 100,
              replies: 5,
              retweets: 10,
              views: 5000,
              char_len: 3000,
              estimated_read_mins: 5,
              bookmark_to_like_ratio: 2,
              reply_to_like_ratio: 0.1,
              engagement_rate_pct: 3.3,
            },
            grade: "A",
            total_score: 81,
            breakdown: { content_45: 36, replies_35: 27, metrics_20: 18 },
            tags: ["实战"],
            verdict: "有真实经验，值得读。",
            reply_sentiment: "样本评论稀疏/未展开。",
            unique_value: "给出了清晰步骤。",
            replies_source: "unavailable",
            replies_notice: "未配置评论数据源",
            water_reply_count: 0,
            substantive_reply_count: 0,
            model: "gemini-4-hydrogen",
            rated_at: "2026-12-03T00:00:00.000Z",
            expires_at: "2026-12-04T00:00:00.000Z",
          },
        }),
      } as unknown as Response;
    });

    const res = await handleRateTweet(tweetId, backendFetch as typeof fetch);
    expect(res.ok).toBe(true);
    expect(calledUrl).toBe("https://x-worth-read.vercel.app/api/rate");
    // The pre-v1.2 backend (v1 scale) is converted: round(36×100/45) = 80 → 80 A.
    if (res.ok && "rating" in res) {
      expect(res.rating).toMatchObject({
        scoring_version: 2,
        breakdown: { content: 80, parts: null },
        total_score: 80,
        grade: "A",
      });
    }
  });

  it("rejects short tweets, Blue-V long posts, and quote-tweets of articles with NOT_LONG_FORM in BYOK mode without calling Gemini", async () => {
    const { chromeMock } = createMockChrome(
      {},
      {
        [BYOK_SECRETS_KEY]: {
          geminiApiKey: "test-byok-gemini-key-short",
          geminiModel: "gemini-2.5-flash",
          twitterApiIoKey: "test-byok-twitter-key-short",
        },
      }
    );
    (globalThis as { chrome?: unknown }).chrome = chromeMock;

    const nonArticleCases: Array<{
      label: string;
      tweetId: string;
      tweet: Record<string, unknown>;
    }> = [
      {
        label: "short tweet",
        tweetId: "2126661354790785300",
        tweet: {
          text: "这是一条普通短帖。",
          author: { name: "Short", screen_name: "short_user" },
        },
      },
      {
        label: "Blue-V long post (>500 chars without article)",
        tweetId: "2126661354790785301",
        tweet: {
          text: "这是一篇超过五百字的蓝V长贴正文内容，包含详细复盘与数据。".repeat(30),
          author: { name: "LongPost", screen_name: "long_post_user" },
        },
      },
      {
        label: "normal tweet quoting an X Article via tweet.quote",
        tweetId: "2126661354790785302",
        tweet: {
          text: "强烈推荐大家看看下面这篇 X Article 长文！",
          author: { name: "Quoter", screen_name: "quoter_user" },
          quote: {
            article: {
              title: "Quoted X Article",
              content: { blocks: [{ text: "被引用长文正文".repeat(30) }] },
            },
          },
        },
      },
    ];

    for (const c of nonArticleCases) {
      const calledUrls: string[] = [];
      const mockFetch = vi.fn(async (url: RequestInfo | URL) => {
        calledUrls.push(String(url));
        return {
          ok: true,
          status: 200,
          json: async () => ({ tweet: c.tweet }),
        } as unknown as Response;
      });

      const res = await handleRateTweet(c.tweetId, mockFetch as typeof fetch);
      expect(res.ok, c.label).toBe(false);
      if (!res.ok) {
        expect(res.error, c.label).toBe("NOT_LONG_FORM");
        expect(res.status, c.label).toBe(422);
        expect(res.message, c.label).toContain("X Article");
      }
      // Strictly 0 calls to TwitterAPI.io and 0 calls to Gemini
      expect(calledUrls, c.label).toEqual([
        `https://api.fxtwitter.com/i/status/${c.tweetId}`,
      ]);
    }
  });

  it("BLOCK-1: locks chrome.storage.local to TRUSTED_CONTEXTS on initBackgroundListeners, onInstalled, and onStartup", async () => {
    const setAccessLevel = vi.fn(async () => undefined);
    const { chromeMock } = createMockChrome({}, {}, { setAccessLevel });
    (globalThis as { chrome?: unknown }).chrome = chromeMock;

    initBackgroundListeners();
    expect(setAccessLevel).toHaveBeenCalledTimes(1);
    expect(setAccessLevel).toHaveBeenNthCalledWith(1, {
      accessLevel: "TRUSTED_CONTEXTS",
    });

    const onInstalledCb = chromeMock.runtime.onInstalled.addListener.mock
      .calls[0]?.[0] as (() => void) | undefined;
    const onStartupCb = chromeMock.runtime.onStartup.addListener.mock
      .calls[0]?.[0] as (() => void) | undefined;
    expect(typeof onInstalledCb).toBe("function");
    expect(typeof onStartupCb).toBe("function");

    onInstalledCb!();
    expect(setAccessLevel).toHaveBeenCalledTimes(2);
    expect(setAccessLevel).toHaveBeenNthCalledWith(2, {
      accessLevel: "TRUSTED_CONTEXTS",
    });

    onStartupCb!();
    expect(setAccessLevel).toHaveBeenCalledTimes(3);
    expect(setAccessLevel).toHaveBeenNthCalledWith(3, {
      accessLevel: "TRUSTED_CONTEXTS",
    });

    // Even if setAccessLevel rejects during SW init, onMessage listener still registers cleanly
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const failingAccess = vi.fn(async () => {
        throw new Error("storage lock denied");
      });
      const { chromeMock: failChrome } = createMockChrome(
        {},
        {},
        { setAccessLevel: failingAccess }
      );
      (globalThis as { chrome?: unknown }).chrome = failChrome;
      initBackgroundListeners();
      await Promise.resolve();
      expect(failingAccess).toHaveBeenCalledWith({
        accessLevel: "TRUSTED_CONTEXTS",
      });
      expect(failChrome.runtime.onMessage.addListener).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("BLOCK-1: saveByokSecrets locks TRUSTED_CONTEXTS before writing and fails closed when setAccessLevel is missing or throws", async () => {
    // 1. Happy path: setAccessLevel is invoked BEFORE storage.local.set
    const callOrder: string[] = [];
    const setAccessLevel = vi.fn(async () => {
      callOrder.push("setAccessLevel");
    });
    const { chromeMock, localStore } = createMockChrome(
      {},
      {},
      { setAccessLevel }
    );
    const origSet = chromeMock.storage.local.set;
    chromeMock.storage.local.set = vi.fn(async (items: Record<string, unknown>) => {
      callOrder.push("local.set");
      return origSet(items);
    });
    (globalThis as { chrome?: unknown }).chrome = chromeMock;

    const saved = await saveByokSecrets({
      geminiApiKey: "test-byok-key-ordered",
      geminiModel: "gemini-2.5-flash",
    });
    expect(saved.ok).toBe(true);
    expect(setAccessLevel).toHaveBeenCalledWith({
      accessLevel: "TRUSTED_CONTEXTS",
    });
    expect(callOrder).toEqual(["setAccessLevel", "local.set"]);
    expect(localStore.has(BYOK_SECRETS_KEY)).toBe(true);

    // 2. Fail closed when setAccessLevel is unsupported / missing
    const { chromeMock: noApiChrome, localStore: noApiStore } = createMockChrome(
      {},
      {},
      { omitSetAccessLevel: true }
    );
    (globalThis as { chrome?: unknown }).chrome = noApiChrome;

    await expect(ensureTrustedLocalStorageAccess()).rejects.toThrow(
      TRUSTED_STORAGE_UNAVAILABLE_MESSAGE
    );
    await expect(
      saveByokSecrets({
        geminiApiKey: "test-byok-must-not-be-written",
        geminiModel: "gemini-2.5-flash",
      })
    ).rejects.toThrow(TRUSTED_STORAGE_UNAVAILABLE_MESSAGE);
    expect(noApiChrome.storage.local.set).not.toHaveBeenCalled();
    expect(noApiStore.size).toBe(0);

    // 3. Fail closed when setAccessLevel rejects
    const rejectingAccess = vi.fn(async () => {
      throw new Error("Chrome denied TRUSTED_CONTEXTS");
    });
    const { chromeMock: rejectChrome, localStore: rejectStore } =
      createMockChrome({}, {}, { setAccessLevel: rejectingAccess });
    (globalThis as { chrome?: unknown }).chrome = rejectChrome;

    await expect(
      saveByokSecrets({
        geminiApiKey: "test-byok-must-not-write-on-reject",
        geminiModel: "gemini-2.5-flash",
      })
    ).rejects.toThrow(TRUSTED_STORAGE_LOCK_FAILED_MESSAGE);
    expect(rejectingAccess).toHaveBeenCalledWith({
      accessLevel: "TRUSTED_CONTEXTS",
    });
    expect(rejectChrome.storage.local.set).not.toHaveBeenCalled();
    expect(rejectStore.size).toBe(0);

    // 4. Fail closed when setAccessLevel throws synchronously
    const syncThrowAccess = vi.fn(() => {
      throw new Error("sync failure");
    });
    const { chromeMock: syncChrome, localStore: syncStore } = createMockChrome(
      {},
      {},
      { setAccessLevel: syncThrowAccess }
    );
    (globalThis as { chrome?: unknown }).chrome = syncChrome;

    await expect(
      saveByokSecrets({
        geminiApiKey: "test-byok-must-not-write-on-sync-throw",
        geminiModel: "gemini-2.5-flash",
      })
    ).rejects.toThrow(TRUSTED_STORAGE_LOCK_FAILED_MESSAGE);
    expect(syncChrome.storage.local.set).not.toHaveBeenCalled();
    expect(syncStore.size).toBe(0);
  });

  it("BYOK privacy isolation: handleBatchRatings never calls apiBaseUrl/api/ratings/batch when BYOK key is configured", async () => {
    const { chromeMock } = createMockChrome(
      {
        [SETTINGS_KEY]: {
          apiBaseUrl: "https://x-worth-read.vercel.app",
          followedTags: [],
          blockedTags: [],
          autoCollectFromFeed: true,
        },
      },
      {
        [BYOK_SECRETS_KEY]: {
          geminiApiKey: "test-byok-privacy-key",
          geminiModel: "gemini-2.5-flash",
        },
      }
    );
    (globalThis as { chrome?: unknown }).chrome = chromeMock;

    const batchFetch = vi.fn();
    const res = await handleBatchRatings(
      ["2126661354790785901", "2126661354790785902"],
      batchFetch as unknown as typeof fetch
    );
    expect(res).toEqual({ ok: true, ratings: {} });
    expect(batchFetch).not.toHaveBeenCalled();
  });

  it("strictly validates BYOK model output and rejects {}, missing/invalid grade, score, breakdown, tags, or verdict with fixed safe error", async () => {
    const validRaw = {
      grade: "A",
      total_score: 82,
      breakdown: { evidence: 33, density: 29, honesty: 20 },
      tags: ["实战复盘", "出海"],
      verdict: "有真实业务数据支撑，值得花 5 分钟通读。",
      unique_value: "可直接复用文末的定价对比表。",
    };

    // Valid complete payload succeeds
    expect(validateAndNormalizeByokModelOutput(validRaw)).toEqual({
      ...validRaw,
      breakdown: { content: 82, parts: validRaw.breakdown },
      raw_total: 82,
      penalty_total: 0,
      penalties: [],
    });

    // Self-inconsistent but well-formed answer: grade/total are re-derived from the
    // validated breakdown (backend contract), never trusted blindly.
    const inconsistent = validateAndNormalizeByokModelOutput(
      {
        ...validRaw,
        grade: "S",
        total_score: 99,
        breakdown: { evidence: 24, density: 21, honesty: 15 },
      }
    );
    expect(inconsistent.total_score).toBe(60);
    expect(inconsistent.grade).toBe("B");
    expect(
      validateAndNormalizeByokModelOutput(
        {
          ...validRaw,
          grade: "A",
          total_score: 50,
          breakdown: { evidence: 20, density: 18, honesty: 12 },
        }
      ).grade
    ).toBe("C");

    const invalidPayloads: Array<{ label: string; payload: unknown }> = [
      { label: "empty object {}", payload: {} },
      { label: "null", payload: null },
      { label: "array", payload: [] },
      { label: "missing grade", payload: { ...validRaw, grade: undefined } },
      { label: "invalid grade", payload: { ...validRaw, grade: "X" } },
      { label: "numeric grade", payload: { ...validRaw, grade: 1 } },
      { label: "missing total_score", payload: { ...validRaw, total_score: undefined } },
      { label: "NaN total_score", payload: { ...validRaw, total_score: Number.NaN } },
      { label: "string total_score", payload: { ...validRaw, total_score: "82" } },
      { label: "negative total_score", payload: { ...validRaw, total_score: -5 } },
      { label: "over-100 total_score", payload: { ...validRaw, total_score: 105 } },
      { label: "missing verdict", payload: { ...validRaw, verdict: undefined } },
      { label: "empty verdict", payload: { ...validRaw, verdict: "   " } },
      { label: "missing breakdown", payload: { ...validRaw, breakdown: undefined } },
      {
        label: "out-of-range evidence",
        payload: { ...validRaw, breakdown: { evidence: 41, density: 29, honesty: 20 } },
      },
      {
        label: "out-of-range honesty",
        payload: { ...validRaw, breakdown: { evidence: 33, density: 29, honesty: 26 } },
      },
      {
        label: "missing honesty",
        payload: { ...validRaw, breakdown: { evidence: 33, density: 29 } },
      },
      {
        label: "old-scale (v1.1) breakdown",
        payload: { ...validRaw, breakdown: { content_45: 35, replies_35: 20, metrics_20: 15 } },
      },
      {
        label: "dropped engagement dimension (80 + 20 draft)",
        payload: { ...validRaw, breakdown: { content: 64, metrics: 18 } },
      },
      {
        label: "extra metrics key next to the sub-dimensions",
        payload: { ...validRaw, breakdown: { evidence: 33, density: 29, honesty: 20, metrics: 18 } },
      },
      { label: "empty tags array", payload: { ...validRaw, tags: [] } },
      { label: "missing tags", payload: { ...validRaw, tags: undefined } },
      { label: "empty unique_value", payload: { ...validRaw, unique_value: "  " } },
    ];

    for (const { label, payload } of invalidPayloads) {
      expect(
        () => validateAndNormalizeByokModelOutput(payload),
        `Expected rejection for case: ${label}`
      ).toThrowError(ByokInvalidModelOutputError);
      expect(
        () => validateAndNormalizeByokModelOutput(payload),
        `Expected fixed safe error message for case: ${label}`
      ).toThrowError(BYOK_INVALID_MODEL_OUTPUT_MESSAGE);
    }

    // End-to-end through handleRateTweet: Gemini returns `{}` -> returns fixed safe error, NEVER fake rating
    const tweetId = "2126661354790785400";
    const { chromeMock } = createMockChrome(
      {},
      {
        [BYOK_SECRETS_KEY]: {
          geminiApiKey: "test-byok-strict-parse-key",
          geminiModel: "gemini-2.5-flash",
        },
      }
    );
    (globalThis as { chrome?: unknown }).chrome = chromeMock;

    const emptyJsonFetch = vi.fn(async (url: RequestInfo | URL) => {
      const urlStr = String(url);
      if (urlStr.startsWith("https://api.fxtwitter.com/")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            tweet: {
              author: { name: "Tester", screen_name: "tester" },
              article: {
                title: "Strict Parse Test Article",
                content: {
                  blocks: [{ text: "这是一篇用于测试模型严格校验的 X Article 正文内容。".repeat(10) }],
                },
              },
            },
          }),
        } as unknown as Response;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [{ text: "{}" }],
              },
            },
          ],
        }),
      } as unknown as Response;
    });

    const res = await handleRateTweet(
      tweetId,
      emptyJsonFetch as unknown as typeof fetch
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toBe("INVALID_RESPONSE");
      expect(res.status).toBe(502);
      expect(res.message).toBe(BYOK_INVALID_MODEL_OUTPUT_MESSAGE);
    }
  });
});
