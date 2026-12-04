import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FetchedTweet } from "../types";
import { SqliteStorage } from "../db";
import { proxyFetch, UpstreamTimeoutError } from "../http";
import { clearInflightEntriesForTests } from "../inflight";
import {
  DB_FINALIZE_RESERVE_MS,
  RATE_PIPELINE_BUDGET_MS,
  rateOrGetCachedTweet,
} from "../rate-service";
import { buildIpQuotaKey, GLOBAL_ANON_QUOTA_KEY, getDayKey } from "../ratelimit";
import type { RepliesProvider } from "../replies";
import {
  MIN_MODEL_ATTEMPT_MS,
  MODEL_CALL_TIMEOUT_MS,
  rateTweetWithVertex,
  VertexConfigError,
  VertexUnavailableError,
} from "../vertex";

const ENV_KEYS = [
  "VERTEX_API_KEY",
  "GCP_PROJECT_ID",
  "VERTEX_MODEL",
  "GEMINI_API_KEY",
  "GEMINI_MODEL",
] as const;

function makeSampleTweet(): FetchedTweet {
  return {
    tweet_id: "2126661354790785099",
    url: "https://x.com/tester/status/2126661354790785099",
    author_name: "Tester",
    author_handle: "tester",
    author_avatar: null,
    title: "Deep Dive on GPU Cost Benchmarks",
    content: "这是一篇包含真实压测数据与复现命令的长文。".repeat(25),
    is_article: true,
    created_at: "2026-12-03T00:00:00Z",
    metrics: {
      likes: 150,
      bookmarks: 320,
      replies: 18,
      retweets: 25,
      views: 20000,
    },
  };
}

function makeSampleArgs() {
  const tweet = makeSampleTweet();
  return {
    tweet,
    metrics: {
      ...tweet.metrics,
      char_len: tweet.content.length,
      estimated_read_mins: 2,
      bookmark_to_like_ratio: 2.13,
      reply_to_like_ratio: 0.12,
      engagement_rate_pct: 2.57,
    },
    repliesResult: {
      source: "unavailable" as const,
      reason: "mock",
      replies: [],
    },
    filteredReplies: {
      substantive_replies: [],
      water_reply_count: 0,
      author_self_reply_count: 0,
      substantive_reply_count: 0,
    },
  };
}

function makeOkModelResponse(overrides: Record<string, unknown> = {}) {
  return {
    status: 200,
    ok: true,
    json: async () => ({
      candidates: [
        {
          content: {
            parts: [
              {
                text: JSON.stringify({
                  grade: "S",
                  total_score: 88,
                  breakdown: { content_45: 42, replies_35: 27, metrics_20: 19 },
                  tags: ["硬核实测", "成本对比"],
                  verdict: "一手压测数据翔实，结论可复现。",
                  reply_sentiment: "样本评论稀疏/未展开。",
                  unique_value: "给出了清晰成本测算与命令。",
                  ...overrides,
                }),
              },
            ],
          },
        },
      ],
      usageMetadata: {
        promptTokenCount: 200,
        candidatesTokenCount: 80,
        thoughtsTokenCount: 20,
      },
    }),
  } as unknown as Response;
}

describe("vertex.ts dual-mode provider (Vertex AI & Google AI Studio)", () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  });

  it("calls Google AI Studio generativelanguage.googleapis.com with x-goog-api-key and redirect:error when only GEMINI_API_KEY is set", async () => {
    const fakeGeminiKey = "test-gemini-studio-key-001";
    process.env.GEMINI_API_KEY = fakeGeminiKey;

    let capturedUrl = "";
    let capturedHeaders: Record<string, string> | undefined;
    let capturedRedirect: string | undefined;
    let capturedBody = "";

    const mockFetch = vi.fn(
      async (
        url: unknown,
        init?: {
          headers?: Record<string, string>;
          redirect?: string;
          body?: string;
        }
      ) => {
        capturedUrl = String(url);
        capturedHeaders = init?.headers;
        capturedRedirect = init?.redirect;
        capturedBody = String(init?.body ?? "");
        return makeOkModelResponse();
      }
    );

    const result = await rateTweetWithVertex({
      ...makeSampleArgs(),
      fetchImpl: mockFetch as never,
    });

    expect(result.model).toBe("gemini-2.5-flash");
    expect(result.normalized.grade).toBe("S");
    expect(result.normalized.total_score).toBe(88);
    expect(capturedUrl).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent"
    );
    expect(capturedUrl).not.toContain("key=");
    expect(capturedUrl).not.toContain(fakeGeminiKey);
    expect(capturedHeaders?.["x-goog-api-key"]).toBe(fakeGeminiKey);
    expect(capturedRedirect).toBe("error");

    const parsedBody = JSON.parse(capturedBody) as {
      generationConfig?: Record<string, unknown>;
    };
    expect(parsedBody.generationConfig?.responseMimeType).toBe("application/json");
    expect(parsedBody.generationConfig?.thinkingConfig).toBeUndefined();
  });

  it("respects GEMINI_MODEL over VERTEX_MODEL in Google AI Studio mode and falls back to VERTEX_MODEL when GEMINI_MODEL is unset", async () => {
    process.env.GEMINI_API_KEY = "test-gemini-key-002";
    process.env.VERTEX_MODEL = "gemini-2.5-pro";
    process.env.GEMINI_MODEL = "gemini-2.5-flash-lite";

    const urls: string[] = [];
    const mockFetch = vi.fn(async (url: unknown) => {
      urls.push(String(url));
      return makeOkModelResponse();
    });

    const first = await rateTweetWithVertex({
      ...makeSampleArgs(),
      fetchImpl: mockFetch as never,
    });
    expect(first.model).toBe("gemini-2.5-flash-lite");
    expect(urls[0]).toContain("/models/gemini-2.5-flash-lite:generateContent");

    delete process.env.GEMINI_MODEL;
    const second = await rateTweetWithVertex({
      ...makeSampleArgs(),
      fetchImpl: mockFetch as never,
    });
    expect(second.model).toBe("gemini-2.5-pro");
    expect(urls[1]).toContain("/models/gemini-2.5-pro:generateContent");
  });

  it("throws VertexConfigError when VERTEX_API_KEY is configured without GCP_PROJECT_ID (no hardcoded project fallback)", async () => {
    process.env.VERTEX_API_KEY = "test-vertex-key-missing-project";
    // Even if GEMINI_API_KEY is set, explicit VERTEX_API_KEY with missing GCP_PROJECT_ID must fail loudly
    process.env.GEMINI_API_KEY = "test-gemini-fallback-should-not-mask";

    const mockFetch = vi.fn();
    await expect(
      rateTweetWithVertex({
        ...makeSampleArgs(),
        fetchImpl: mockFetch as never,
      })
    ).rejects.toBeInstanceOf(VertexConfigError);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("throws VertexConfigError when neither VERTEX_API_KEY nor GEMINI_API_KEY is configured", async () => {
    const mockFetch = vi.fn();
    await expect(
      rateTweetWithVertex({
        ...makeSampleArgs(),
        fetchImpl: mockFetch as never,
      })
    ).rejects.toBeInstanceOf(VertexConfigError);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("prioritizes Vertex AI when both VERTEX_API_KEY and GCP_PROJECT_ID are configured and never leaks API key on error", async () => {
    const secretVertexKey = "test-vertex-secret-key-999";
    process.env.VERTEX_API_KEY = secretVertexKey;
    process.env.GCP_PROJECT_ID = "my-custom-gcp-project";
    process.env.GEMINI_API_KEY = "test-gemini-unused-key";

    let capturedUrl = "";
    let capturedBody = "";
    const okFetch = vi.fn(
      async (url: unknown, init?: { body?: string }) => {
        capturedUrl = String(url);
        capturedBody = String(init?.body ?? "");
        return makeOkModelResponse();
      }
    );

    const res = await rateTweetWithVertex({
      ...makeSampleArgs(),
      fetchImpl: okFetch as never,
    });
    expect(res.model).toBe("gemini-4-hydrogen");
    expect(capturedUrl).toBe(
      "https://aiplatform.googleapis.com/v1/projects/my-custom-gcp-project/locations/global/publishers/google/models/gemini-4-hydrogen:generateContent"
    );
    const parsedBody = JSON.parse(capturedBody) as {
      generationConfig?: { thinkingConfig?: { thinkingLevel?: string } };
    };
    expect(parsedBody.generationConfig?.thinkingConfig?.thinkingLevel).toBe("LOW");

    // Non-200 error never echoes secret key
    const failFetch = vi.fn(async () => ({
      status: 401,
      ok: false,
      text: async () => `Unauthorized for key ${secretVertexKey}`,
    }));
    await expect(
      rateTweetWithVertex({
        ...makeSampleArgs(),
        fetchImpl: failFetch as never,
      })
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof VertexUnavailableError &&
        !err.message.includes(secretVertexKey)
      );
    });
  });
});

describe("vertex.ts 38s model timeout budget & timeout classification (Vercel maxDuration = 60)", () => {
  const savedEnv: Record<string, string | undefined> = {};
  let storage: SqliteStorage | null = null;

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    clearInflightEntriesForTests();
    if (storage) {
      await storage.close();
      storage = null;
    }
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  });

  it("uses a 38_000ms AbortSignal.timeout for the model call in both Vertex AI and GEMINI_API_KEY modes", async () => {
    expect(MODEL_CALL_TIMEOUT_MS).toBe(38_000);
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    const okFetch = vi.fn(async () => makeOkModelResponse());

    // Google AI Studio (GEMINI_API_KEY) branch
    process.env.GEMINI_API_KEY = "test-gemini-timeout-key";
    await rateTweetWithVertex({ ...makeSampleArgs(), fetchImpl: okFetch as never });
    expect(timeoutSpy).toHaveBeenLastCalledWith(38_000);

    // Vertex AI branch
    process.env.VERTEX_API_KEY = "test-vertex-timeout-key";
    process.env.GCP_PROJECT_ID = "test-project";
    await rateTweetWithVertex({ ...makeSampleArgs(), fetchImpl: okFetch as never });
    expect(timeoutSpy).toHaveBeenLastCalledWith(38_000);

    // A larger caller budget is still clamped to 38s; a smaller one is honored.
    await rateTweetWithVertex({
      ...makeSampleArgs(),
      fetchImpl: okFetch as never,
      timeoutBudgetMs: 120_000,
    });
    expect(timeoutSpy).toHaveBeenLastCalledWith(38_000);
    await rateTweetWithVertex({
      ...makeSampleArgs(),
      fetchImpl: okFetch as never,
      timeoutBudgetMs: 21_500,
    });
    expect(timeoutSpy).toHaveBeenLastCalledWith(21_500);
  });

  it("proxyFetch converts AbortSignal.timeout TimeoutError/AbortError into UpstreamTimeoutError", async () => {
    for (const name of ["TimeoutError", "AbortError"]) {
      const failing = vi.fn(async () => {
        throw new DOMException("The operation was aborted due to timeout", name);
      });
      await expect(
        proxyFetch("https://example.invalid/model", {
          fetchImpl: failing as never,
          timeoutMs: 38_000,
        })
      ).rejects.toBeInstanceOf(UpstreamTimeoutError);
    }
  });

  it("classifies a real AbortSignal.timeout firing as a clean 503 VertexUnavailableError without retrying past the budget", async () => {
    process.env.GEMINI_API_KEY = "test-gemini-timeout-key";
    const requested: number[] = [];
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      requested.push(ms);
      const controller = new AbortController();
      setTimeout(
        () =>
          controller.abort(
            new DOMException("The operation was aborted due to timeout", "TimeoutError")
          ),
        5
      );
      return controller.signal;
    });

    const hangingFetch = vi.fn(
      (_url: unknown, init?: { signal?: AbortSignal }) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason)
          );
        })
    );

    const err = await rateTweetWithVertex({
      ...makeSampleArgs(),
      fetchImpl: hangingFetch as never,
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(VertexUnavailableError);
    expect((err as VertexUnavailableError).statusCode).toBe(503);
    expect((err as VertexUnavailableError).code).toBe("MODEL_UNAVAILABLE");
    expect((err as VertexUnavailableError).upstreamStatus).toBe(504);
    expect(requested).toEqual([38_000]);
    expect(hangingFetch).toHaveBeenCalledTimes(1);
  });

  it("also classifies a timeout while reading the model response body as 503", async () => {
    process.env.GEMINI_API_KEY = "test-gemini-timeout-key";
    const bodyTimeoutFetch = vi.fn(async () => ({
      status: 200,
      ok: true,
      json: async () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      },
    }));
    await expect(
      rateTweetWithVertex({ ...makeSampleArgs(), fetchImpl: bodyTimeoutFetch as never })
    ).rejects.toMatchObject({ name: "VertexUnavailableError", statusCode: 503 });
    expect(bodyTimeoutFetch).toHaveBeenCalledTimes(1);
  });

  it("fails fast with 503 and zero model calls when the remaining request budget is below the minimum", async () => {
    process.env.GEMINI_API_KEY = "test-gemini-timeout-key";
    const neverFetch = vi.fn();
    await expect(
      rateTweetWithVertex({
        ...makeSampleArgs(),
        fetchImpl: neverFetch as never,
        timeoutBudgetMs: MIN_MODEL_ATTEMPT_MS - 1,
      })
    ).rejects.toMatchObject({ name: "VertexUnavailableError", statusCode: 503 });
    expect(neverFetch).not.toHaveBeenCalled();
  });

  it("rate-service passes min(38s, remaining 50s request budget) to the model and refunds quota when the model times out", async () => {
    storage = new SqliteStorage(":memory:");
    const now = new Date("2026-12-03T10:00:00Z");
    const dayKey = getDayKey(now);
    const tweetId = "2126661354790785777";
    const noopReplies: RepliesProvider = {
      name: "noop",
      isConfigured: () => false,
      async fetchReplies() {
        return { source: "unavailable", reason: "mock", replies: [] };
      },
    };

    // Simulated clock: FxTwitter + Replies already consumed 28s of the request.
    let fakeNow = 1_000_000;
    const budgets: Array<number | undefined> = [];

    await expect(
      rateOrGetCachedTweet({
        tweetId,
        ip: "203.0.113.90",
        ownerToken: null,
        dailyLimit: 5,
        globalLimit: 100,
        probeLimit: 15,
        now,
        storage,
        repliesProvider: noopReplies,
        clock: () => fakeNow,
        deps: {
          fetchTweet: async () => {
            fakeNow += 28_000;
            return {
              ...makeSampleTweet(),
              tweet_id: tweetId,
            };
          },
          rateTweet: async (args) => {
            budgets.push(args.timeoutBudgetMs);
            throw new VertexUnavailableError("评分引擎响应超时，请稍后重试", 504);
          },
        },
      })
    ).rejects.toBeInstanceOf(VertexUnavailableError);

    // Model budget = absolute deadline (50s) - DB finalize/refund reserve - time spent.
    expect(budgets).toEqual([
      RATE_PIPELINE_BUDGET_MS - DB_FINALIZE_RESERVE_MS - 28_000,
    ]);
    expect(budgets[0]).toBeLessThanOrEqual(MODEL_CALL_TIMEOUT_MS);
    // 18s FxTwitter + 10s Replies worst case + model budget + DB reserve stays inside 50s
    expect(28_000 + (budgets[0] ?? 0) + DB_FINALIZE_RESERVE_MS).toBeLessThanOrEqual(50_000);

    // Model timeout is refundable: per-IP & global rating quota are rolled back.
    expect(await storage.getDailyUsage(buildIpQuotaKey("203.0.113.90"), dayKey)).toBe(0);
    expect(await storage.getDailyUsage(GLOBAL_ANON_QUOTA_KEY, dayKey)).toBe(0);

    // Fast upstream: model still gets the full 38s.
    fakeNow = 2_000_000;
    budgets.length = 0;
    await rateOrGetCachedTweet({
      tweetId: "2126661354790785778",
      ip: "203.0.113.91",
      ownerToken: null,
      dailyLimit: 5,
      globalLimit: 100,
      probeLimit: 15,
      now,
      storage,
      repliesProvider: noopReplies,
      clock: () => fakeNow,
      deps: {
        fetchTweet: async () => ({
          ...makeSampleTweet(),
          tweet_id: "2126661354790785778",
        }),
        rateTweet: async (args) => {
          budgets.push(args.timeoutBudgetMs);
          return rateTweetWithVertex({
            ...args,
            geminiApiKey: "test-gemini-budget-key",
            fetchImpl: (async () => makeOkModelResponse()) as never,
          });
        },
      },
    });
    expect(budgets).toEqual([38_000]);
  });
});
