import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OPTIONS as batchOptions, POST as batchPost } from "@/app/api/ratings/batch/route";
import { OPTIONS as rateOptions, POST as ratePost } from "@/app/api/rate/route";
import { API_ERROR_CODES, API_ERROR_MESSAGES } from "../api-error";
import { SqliteStorage } from "../db";
import {
  fetchTweetFromFxTwitter,
  NotLongFormError,
  TweetNotFoundError,
  UpstreamFetchError,
} from "../fxtwitter";
import { proxyFetch, UpstreamRedirectBlockedError } from "../http";
import { clearInflightEntriesForTests } from "../inflight";
import { rateOrGetCachedTweet, RateLimitExceededError } from "../rate-service";
import {
  extractClientIp,
  extractRequestRemoteAddress,
  GLOBAL_ANON_QUOTA_KEY,
  buildIpQuotaKey,
  getDayKey,
} from "../ratelimit";
import { fetchRepliesGracefully, type RepliesProvider } from "../replies";
import type { FetchedTweet, RepliesFetchResult } from "../types";
import { rateTweetWithVertex, type VertexRatingResult } from "../vertex";

const upstreamMockHandlers = vi.hoisted(() => ({
  fetchTweet: null as
    | ((tweetId: string, options?: { timeoutMs?: number }) => Promise<FetchedTweet>)
    | null,
  fetchReplies: null as
    | ((
        tweetId: string,
        provider?: RepliesProvider,
        limit?: number,
        options?: { timeoutMs?: number }
      ) => Promise<RepliesFetchResult>)
    | null,
  rateTweet: null as (() => Promise<VertexRatingResult>) | null,
}));

vi.mock("../fxtwitter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../fxtwitter")>();
  return {
    ...actual,
    fetchTweetFromFxTwitter: vi.fn(
      async (...args: Parameters<typeof actual.fetchTweetFromFxTwitter>) => {
        if (upstreamMockHandlers.fetchTweet) {
          return upstreamMockHandlers.fetchTweet(...args);
        }
        return actual.fetchTweetFromFxTwitter(...args);
      }
    ),
  };
});

vi.mock("../replies", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../replies")>();
  return {
    ...actual,
    fetchRepliesGracefully: vi.fn(
      async (...args: Parameters<typeof actual.fetchRepliesGracefully>) => {
        if (upstreamMockHandlers.fetchReplies) {
          return upstreamMockHandlers.fetchReplies(...args);
        }
        return actual.fetchRepliesGracefully(...args);
      }
    ),
  };
});

vi.mock("../vertex", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../vertex")>();
  return {
    ...actual,
    rateTweetWithVertex: vi.fn(
      async (...args: Parameters<typeof actual.rateTweetWithVertex>) => {
        if (upstreamMockHandlers.rateTweet) {
          return upstreamMockHandlers.rateTweet();
        }
        return actual.rateTweetWithVertex(...args);
      }
    ),
  };
});

const NOOP_REPLIES: RepliesProvider = {
  name: "noop",
  isConfigured: () => false,
  async fetchReplies() {
    return { source: "unavailable", reason: "mock", replies: [] };
  },
};

function makeFakeTweet(tweetId: string): FetchedTweet {
  return {
    tweet_id: tweetId,
    url: `https://x.com/tester/status/${tweetId}`,
    author_name: "Tester",
    author_handle: "tester",
    author_avatar: null,
    title: `Long article ${tweetId}`,
    content: "这是一篇硬核实测长文内容。".repeat(40),
    is_article: true,
    created_at: "2026-12-03T00:00:00Z",
    metrics: {
      likes: 120,
      bookmarks: 240,
      replies: 15,
      retweets: 20,
      views: 15000,
    },
  };
}

function makeFakeVertexResult(): VertexRatingResult {
  return {
    normalized: {
      grade: "S",
      total_score: 88,
      raw_total: 88,
      penalty_total: 0,
      penalties: [],
      breakdown: { content_45: 42, replies_35: 27, metrics_20: 19 },
      tags: ["硬核实测", "可复现"],
      verdict: "一手实测含金量很高。",
      reply_sentiment: "样本评论稀疏/未展开。",
      unique_value: "给出了完整参数与脚本。",
    },
    model: "gemini-4-hydrogen",
    usage: {
      prompt_tokens: 500,
      candidate_tokens: 120,
      thought_tokens: 80,
      est_cost_usd: 0.002,
      elapsed_ms: 42,
    },
  };
}

describe("P1-1: Atomic rate limiting, concurrency, single-flight, and global cap", () => {
  let storage: SqliteStorage | null = null;

  afterEach(async () => {
    clearInflightEntriesForTests();
    if (storage) {
      await storage.close();
      storage = null;
    }
  });

  it("serves cached articles completely free without consuming per-IP or global quota", async () => {
    storage = new SqliteStorage(":memory:");
    const now = new Date("2026-12-03T10:00:00Z");
    const dayKey = getDayKey(now);
    let upstreamCalls = 0;

    const deps = {
      fetchTweet: async (id: string) => {
        upstreamCalls += 1;
        return makeFakeTweet(id);
      },
      rateTweet: async () => makeFakeVertexResult(),
    };

    // First request misses cache and consumes 1 per-IP + 1 global
    const first = await rateOrGetCachedTweet({
      tweetId: "2126661354790785001",
      ip: "203.0.113.20",
      ownerToken: null,
      dailyLimit: 5,
      globalLimit: 100,
      now,
      storage,
      repliesProvider: NOOP_REPLIES,
      deps,
    });
    expect(first.cached).toBe(false);
    expect(first.quota.charged).toBe(true);
    expect(first.quota.remaining).toBe(4);
    expect(upstreamCalls).toBe(1);

    // Repeated cache hits from same IP and different IP consume 0 quota
    for (let i = 0; i < 10; i += 1) {
      const hit = await rateOrGetCachedTweet({
        tweetId: "2126661354790785001",
        ip: i % 2 === 0 ? "203.0.113.20" : "198.51.100.55",
        ownerToken: null,
        dailyLimit: 5,
        globalLimit: 100,
        now,
        storage,
        repliesProvider: NOOP_REPLIES,
        deps,
      });
      expect(hit.cached).toBe(true);
      expect(hit.quota.charged).toBe(false);
    }

    expect(upstreamCalls).toBe(1);
    expect(
      await storage.getDailyUsage(buildIpQuotaKey("203.0.113.20"), dayKey)
    ).toBe(1);
    expect(await storage.getDailyUsage(GLOBAL_ANON_QUOTA_KEY, dayKey)).toBe(1);
  });

  it("blocks concurrent 10 different tweet_ids from same IP at exact limit 5 with zero upstream leak", async () => {
    storage = new SqliteStorage(":memory:");
    const now = new Date("2026-12-03T10:00:00Z");
    let upstreamCalls = 0;

    const deps = {
      fetchTweet: async (id: string) => {
        upstreamCalls += 1;
        await new Promise((r) => setTimeout(r, 25));
        return makeFakeTweet(id);
      },
      rateTweet: async () => makeFakeVertexResult(),
    };

    const tweetIds = Array.from({ length: 10 }, (_, idx) =>
      String(2126661354790785100n + BigInt(idx))
    );

    const results = await Promise.allSettled(
      tweetIds.map((tweetId) =>
        rateOrGetCachedTweet({
          tweetId,
          ip: "203.0.113.30",
          ownerToken: null,
          dailyLimit: 5,
          globalLimit: 100,
          now,
          storage: storage!,
          repliesProvider: NOOP_REPLIES,
          deps,
        })
      )
    );

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");

    expect(fulfilled.length).toBe(5);
    expect(rejected.length).toBe(5);
    expect(upstreamCalls).toBe(5);
    for (const r of rejected) {
      expect(r.status === "rejected" && r.reason).toBeInstanceOf(
        RateLimitExceededError
      );
    }
  });

  it("coalesces concurrent requests for the same tweet_id into 1 upstream call and blocks exhausted IPs from piggybacking", async () => {
    storage = new SqliteStorage(":memory:");
    const now = new Date("2026-12-03T10:00:00Z");
    const dayKey = getDayKey(now);
    let upstreamCalls = 0;

    // Exhaust IP B (5/5)
    for (let i = 0; i < 5; i += 1) {
      storage.reserveDailyQuotaSync({
        ipQuotaKey: buildIpQuotaKey("198.51.100.77"),
        globalQuotaKey: GLOBAL_ANON_QUOTA_KEY,
        probeQuotaKey: `probe:exhausted-${i}`,
        dayKey,
        ipLimit: 5,
        globalLimit: 100,
        probeLimit: 15,
      });
    }

    let releaseUpstream!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseUpstream = resolve;
    });

    const deps = {
      fetchTweet: async (id: string) => {
        upstreamCalls += 1;
        await gate;
        return makeFakeTweet(id);
      },
      rateTweet: async () => makeFakeVertexResult(),
    };

    const targetId = "2126661354790785222";

    // IP A fires 4 concurrent requests for the SAME tweet_id
    const sameIpPromises = Array.from({ length: 4 }, () =>
      rateOrGetCachedTweet({
        tweetId: targetId,
        ip: "203.0.113.40",
        ownerToken: null,
        dailyLimit: 5,
        globalLimit: 100,
        now,
        storage: storage!,
        repliesProvider: NOOP_REPLIES,
        deps,
      })
    );

    // Wait a tick so IP A's single-flight task is active
    await new Promise((r) => setTimeout(r, 10));

    // Exhausted IP B attempts to piggyback on the uncached in-flight tweet_id
    const exhaustedAttempt = rateOrGetCachedTweet({
      tweetId: targetId,
      ip: "198.51.100.77",
      ownerToken: null,
      dailyLimit: 5,
      globalLimit: 100,
      now,
      storage,
      repliesProvider: NOOP_REPLIES,
      deps,
    });

    await expect(exhaustedAttempt).rejects.toBeInstanceOf(RateLimitExceededError);

    // Release upstream and verify IP A's 4 concurrent calls all succeeded with 1 upstream call and 1 quota charge
    releaseUpstream();
    const responses = await Promise.all(sameIpPromises);
    expect(responses).toHaveLength(4);
    expect(upstreamCalls).toBe(1);
    expect(
      await storage.getDailyUsage(buildIpQuotaKey("203.0.113.40"), dayKey)
    ).toBe(1);
  });

  it("enforces GLOBAL_DAILY_RATE_LIMIT across multiple distinct IPs without calling upstream after limit", async () => {
    storage = new SqliteStorage(":memory:");
    const now = new Date("2026-12-03T10:00:00Z");
    let upstreamCalls = 0;

    const deps = {
      fetchTweet: async (id: string) => {
        upstreamCalls += 1;
        return makeFakeTweet(id);
      },
      rateTweet: async () => makeFakeVertexResult(),
    };

    // 3 distinct IPs hit global limit of 3
    for (let i = 0; i < 3; i += 1) {
      await rateOrGetCachedTweet({
        tweetId: String(2126661354790785300n + BigInt(i)),
        ip: `203.0.113.${50 + i}`,
        ownerToken: null,
        dailyLimit: 5,
        globalLimit: 3,
        now,
        storage,
        repliesProvider: NOOP_REPLIES,
        deps,
      });
    }

    // 4th distinct IP is rejected by global cap before calling upstream
    await expect(
      rateOrGetCachedTweet({
        tweetId: "2126661354790785399",
        ip: "203.0.113.99",
        ownerToken: null,
        dailyLimit: 5,
        globalLimit: 3,
        now,
        storage,
        repliesProvider: NOOP_REPLIES,
        deps,
      })
    ).rejects.toMatchObject({
      code: "RATE_LIMIT_EXCEEDED",
      reason: "GLOBAL_LIMIT_EXCEEDED",
      statusCode: 429,
    });
    expect(upstreamCalls).toBe(3);

    // Owner bypass still works even after global anonymous cap is exhausted
    const ownerRes = await rateOrGetCachedTweet({
      tweetId: "2126661354790785400",
      ip: "203.0.113.99",
      ownerToken: "owner-secret-xyz",
      expectedOwnerToken: "owner-secret-xyz",
      dailyLimit: 5,
      globalLimit: 3,
      now,
      storage,
      repliesProvider: NOOP_REPLIES,
      deps,
    });
    expect(ownerRes.quota.bypassed).toBe(true);
    expect(upstreamCalls).toBe(4);
  });

  it("refunds rating quota on NOT_LONG_FORM while enforcing anti-probe cap, and keeps quota consumed on 404", async () => {
    storage = new SqliteStorage(":memory:");
    const now = new Date("2026-12-03T10:00:00Z");
    const dayKey = getDayKey(now);

    // 422 NotLongFormError refunds IP rating quota, but hits probeLimit (6)
    for (let i = 0; i < 6; i += 1) {
      await expect(
        rateOrGetCachedTweet({
          tweetId: String(2126661354790785500n + BigInt(i)),
          ip: "203.0.113.60",
          ownerToken: null,
          dailyLimit: 5,
          globalLimit: 100,
          probeLimit: 6,
          now,
          storage,
          repliesProvider: NOOP_REPLIES,
          deps: {
            fetchTweet: async () => {
              throw new NotLongFormError();
            },
            rateTweet: async () => makeFakeVertexResult(),
          },
        })
      ).rejects.toBeInstanceOf(NotLongFormError);
    }

    // Rating quota was refunded back to 0, but 7th attempt is blocked by anti-probe cap
    expect(
      await storage.getDailyUsage(buildIpQuotaKey("203.0.113.60"), dayKey)
    ).toBe(0);
    await expect(
      rateOrGetCachedTweet({
        tweetId: "2126661354790785599",
        ip: "203.0.113.60",
        ownerToken: null,
        dailyLimit: 5,
        globalLimit: 100,
        probeLimit: 6,
        now,
        storage,
        repliesProvider: NOOP_REPLIES,
        deps: {
          fetchTweet: async () => {
            throw new NotLongFormError();
          },
          rateTweet: async () => makeFakeVertexResult(),
        },
      })
    ).rejects.toMatchObject({
      code: "RATE_LIMIT_EXCEEDED",
      reason: "PROBE_LIMIT_EXCEEDED",
    });

    // 404 TweetNotFoundError does NOT refund rating quota
    await expect(
      rateOrGetCachedTweet({
        tweetId: "2126661354790785600",
        ip: "203.0.113.61",
        ownerToken: null,
        dailyLimit: 5,
        globalLimit: 100,
        probeLimit: 15,
        now,
        storage,
        repliesProvider: NOOP_REPLIES,
        deps: {
          fetchTweet: async () => {
            throw new TweetNotFoundError();
          },
          rateTweet: async () => makeFakeVertexResult(),
        },
      })
    ).rejects.toBeInstanceOf(TweetNotFoundError);
    expect(
      await storage.getDailyUsage(buildIpQuotaKey("203.0.113.61"), dayKey)
    ).toBe(1);
  });

  it("verifies free FxTwitter eligibility sequentially BEFORE calling paid replies provider or Vertex AI (0 paid calls on 422/404)", async () => {
    storage = new SqliteStorage(":memory:");
    const now = new Date("2026-12-03T10:00:00Z");

    const fetchRepliesMock = vi.fn(async () => ({
      source: "twitterapi.io" as const,
      replies: [],
    }));
    const paidRepliesProvider: RepliesProvider = {
      name: "mock-paid-replies",
      isConfigured: () => true,
      fetchReplies: fetchRepliesMock,
    };
    const rateTweetMock = vi.fn(async () => makeFakeVertexResult());

    // Case 1: 422 NotLongFormError thrown by FxTwitter
    await expect(
      rateOrGetCachedTweet({
        tweetId: "2126661354790785701",
        ip: "203.0.113.70",
        ownerToken: null,
        dailyLimit: 5,
        globalLimit: 100,
        globalHardLimit: 150,
        now,
        storage,
        repliesProvider: paidRepliesProvider,
        deps: {
          fetchTweet: async () => {
            throw new NotLongFormError();
          },
          rateTweet: rateTweetMock,
        },
      })
    ).rejects.toBeInstanceOf(NotLongFormError);
    expect(fetchRepliesMock).toHaveBeenCalledTimes(0);
    expect(rateTweetMock).toHaveBeenCalledTimes(0);

    // Case 2: Non-article long post (>500 chars, is_article=false) returned directly by fetchTweet
    await expect(
      rateOrGetCachedTweet({
        tweetId: "2126661354790785702",
        ip: "203.0.113.70",
        ownerToken: null,
        dailyLimit: 5,
        globalLimit: 100,
        globalHardLimit: 150,
        now,
        storage,
        repliesProvider: paidRepliesProvider,
        deps: {
          fetchTweet: async (id: string) => ({
            ...makeFakeTweet(id),
            is_article: false,
            content: "这是一篇超过五百字的蓝V长贴，包含详细实测数据但不是 X Article。".repeat(30),
          }),
          rateTweet: rateTweetMock,
        },
      })
    ).rejects.toBeInstanceOf(NotLongFormError);
    expect(fetchRepliesMock).toHaveBeenCalledTimes(0);
    expect(rateTweetMock).toHaveBeenCalledTimes(0);
    expect(
      await storage.getCachedRating("2126661354790785702", now.toISOString())
    ).toBeNull();

    // Case 3: 404 TweetNotFoundError
    await expect(
      rateOrGetCachedTweet({
        tweetId: "2126661354790785703",
        ip: "203.0.113.70",
        ownerToken: null,
        dailyLimit: 5,
        globalLimit: 100,
        globalHardLimit: 150,
        now,
        storage,
        repliesProvider: paidRepliesProvider,
        deps: {
          fetchTweet: async () => {
            throw new TweetNotFoundError();
          },
          rateTweet: rateTweetMock,
        },
      })
    ).rejects.toBeInstanceOf(TweetNotFoundError);
    expect(fetchRepliesMock).toHaveBeenCalledTimes(0);
    expect(rateTweetMock).toHaveBeenCalledTimes(0);

    // Case 4: Eligible long-form tweet invokes fetchTweet -> fetchReplies -> rateTweet strictly sequentially
    const order: string[] = [];
    const orderedRepliesProvider: RepliesProvider = {
      name: "ordered-replies",
      isConfigured: () => true,
      async fetchReplies() {
        order.push("replies:start");
        return { source: "twitterapi.io", replies: [] };
      },
    };
    await rateOrGetCachedTweet({
      tweetId: "2126661354790785704",
      ip: "203.0.113.70",
      ownerToken: null,
      dailyLimit: 5,
      globalLimit: 100,
      globalHardLimit: 150,
      now,
      storage,
      repliesProvider: orderedRepliesProvider,
      deps: {
        fetchTweet: async (id: string) => {
          order.push("fxtwitter:start");
          await new Promise((r) => setTimeout(r, 10));
          order.push("fxtwitter:end");
          return makeFakeTweet(id);
        },
        rateTweet: async () => {
          order.push("vertex:start");
          return makeFakeVertexResult();
        },
      },
    });
    expect(order).toEqual([
      "fxtwitter:start",
      "fxtwitter:end",
      "replies:start",
      "vertex:start",
    ]);
  });

  it("enforces non-refundable global_upstream_attempts hard limit across 422/404/5xx and returns 429 without calling upstream", async () => {
    storage = new SqliteStorage(":memory:");
    const now = new Date("2026-12-03T10:00:00Z");
    const dayKey = getDayKey(now);
    let upstreamCalls = 0;

    // Seed 1 cached rating first via owner bypass so we can confirm cache hits stay free later
    await rateOrGetCachedTweet({
      tweetId: "2126661354790785800",
      ip: "203.0.113.80",
      ownerToken: "owner-secret",
      expectedOwnerToken: "owner-secret",
      now,
      storage,
      repliesProvider: NOOP_REPLIES,
      deps: {
        fetchTweet: async (id) => makeFakeTweet(id),
        rateTweet: async () => makeFakeVertexResult(),
      },
    });
    expect(await storage.getGlobalUpstreamAttempts(dayKey)).toBe(0);

    // Trigger 422, 404, 502 from 3 distinct IPs with globalHardLimit = 3
    const failureErrors = [
      new NotLongFormError(),
      new TweetNotFoundError(),
      new UpstreamFetchError("upstream 502", 502),
    ];

    for (let i = 0; i < failureErrors.length; i += 1) {
      const errToThrow = failureErrors[i];
      await expect(
        rateOrGetCachedTweet({
          tweetId: String(2126661354790785801n + BigInt(i)),
          ip: `198.51.100.${10 + i}`,
          ownerToken: null,
          dailyLimit: 5,
          globalLimit: 100,
          globalHardLimit: 3,
          probeLimit: 15,
          now,
          storage,
          repliesProvider: NOOP_REPLIES,
          deps: {
            fetchTweet: async () => {
              upstreamCalls += 1;
              throw errToThrow;
            },
            rateTweet: async () => makeFakeVertexResult(),
          },
        })
      ).rejects.toThrow();
    }

    // Even though 422 and 502 refunded global_anon rating quota (leaving only 404 = 1),
    // global_upstream_attempts was NEVER refunded and equals 3
    expect(await storage.getDailyUsage(GLOBAL_ANON_QUOTA_KEY, dayKey)).toBe(1);
    expect(await storage.getGlobalUpstreamAttempts(dayKey)).toBe(3);
    expect(upstreamCalls).toBe(3);

    // 4th attempt from a brand-new IP is blocked with 429 GLOBAL_HARD_LIMIT_EXCEEDED
    await expect(
      rateOrGetCachedTweet({
        tweetId: "2126661354790785899",
        ip: "198.51.100.99",
        ownerToken: null,
        dailyLimit: 5,
        globalLimit: 100,
        globalHardLimit: 3,
        probeLimit: 15,
        now,
        storage,
        repliesProvider: NOOP_REPLIES,
        deps: {
          fetchTweet: async (id) => {
            upstreamCalls += 1;
            return makeFakeTweet(id);
          },
          rateTweet: async () => makeFakeVertexResult(),
        },
      })
    ).rejects.toMatchObject({
      code: "RATE_LIMIT_EXCEEDED",
      reason: "GLOBAL_HARD_LIMIT_EXCEEDED",
      statusCode: 429,
    });
    expect(upstreamCalls).toBe(3);

    // Cached article remains completely free even when hard limit is exhausted
    const cachedHit = await rateOrGetCachedTweet({
      tweetId: "2126661354790785800",
      ip: "198.51.100.99",
      ownerToken: null,
      dailyLimit: 5,
      globalLimit: 100,
      globalHardLimit: 3,
      now,
      storage,
      repliesProvider: NOOP_REPLIES,
      deps: {
        fetchTweet: async (id) => {
          upstreamCalls += 1;
          return makeFakeTweet(id);
        },
        rateTweet: async () => makeFakeVertexResult(),
      },
    });
    expect(cachedHit.cached).toBe(true);
    expect(upstreamCalls).toBe(3);
  });

  it("smoothly migrates an existing SQLite DB lacking global_daily_counters", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xwr-migrate-"));
    const dbPath = path.join(tmpDir, "legacy.db");
    try {
      const proc = process as unknown as {
        getBuiltinModule?: (id: string) => {
          DatabaseSync: new (p: string) => { exec(sql: string): void; close(): void };
        };
      };
      const sqlite = proc.getBuiltinModule!("node:sqlite");
      const legacy = new sqlite.DatabaseSync(dbPath);
      legacy.exec(`
        CREATE TABLE rate_limits (
          quota_key TEXT NOT NULL,
          day_key TEXT NOT NULL,
          used_count INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (quota_key, day_key)
        );
        INSERT INTO rate_limits (quota_key, day_key, used_count) VALUES ('global:anon', '2026-12-03', 2);
      `);
      legacy.close();

      storage = new SqliteStorage(dbPath);
      expect(await storage.getDailyUsage("global:anon", "2026-12-03")).toBe(2);
      expect(await storage.getGlobalUpstreamAttempts("2026-12-03")).toBe(0);

      const res = storage.reserveDailyQuotaSync({
        ipQuotaKey: buildIpQuotaKey("203.0.113.90"),
        globalQuotaKey: GLOBAL_ANON_QUOTA_KEY,
        probeQuotaKey: "probe:legacy-test",
        dayKey: "2026-12-03",
        ipLimit: 5,
        globalLimit: 100,
        globalHardLimit: 150,
        probeLimit: 15,
      });
      expect(res.allowed).toBe(true);
      expect(res.globalUpstreamAttempts).toBe(1);
      expect(await storage.getGlobalUpstreamAttempts("2026-12-03")).toBe(1);
    } finally {
      if (storage) {
        await storage.close();
        storage = null;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("extracts connection remoteAddress from req.ip or socket.remoteAddress in /api/rate context", () => {
    const reqWithIp = new Request("http://localhost:3000/api/rate", {
      method: "POST",
    }) as Request & { ip?: string };
    reqWithIp.ip = "::ffff:203.0.113.88";
    expect(extractRequestRemoteAddress(reqWithIp)).toBe("203.0.113.88");

    const reqWithSocket = new Request("http://localhost:3000/api/rate", {
      method: "POST",
    }) as Request & { socket?: { remoteAddress?: string } };
    reqWithSocket.socket = { remoteAddress: "2001:0db8:0000::1" };
    expect(extractRequestRemoteAddress(reqWithSocket)).toBe("2001:db8::1");

    const plainReq = new Request("http://localhost:3000/api/rate", {
      method: "POST",
    });
    expect(extractRequestRemoteAddress(plainReq)).toBeNull();
  });
});

describe("P2-1: HTTP redirect blocking & Vertex x-goog-api-key header auth", () => {
  it("enforces redirect: 'error' in proxyFetch and rejects 3xx responses", async () => {
    let capturedRedirect: unknown = null;
    const mockFetch = vi.fn(async (_url: unknown, init?: { redirect?: string }) => {
      capturedRedirect = init?.redirect;
      return { status: 302, ok: false } as unknown as Response;
    });

    await expect(
      proxyFetch("https://api.fxtwitter.com/i/status/2126661354790785099", {
        fetchImpl: mockFetch as never,
      })
    ).rejects.toBeInstanceOf(UpstreamRedirectBlockedError);
    expect(capturedRedirect).toBe("error");
  });

  it("sends Vertex API key in x-goog-api-key header and never in URL query string", async () => {
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> | undefined;
    let capturedRedirect: unknown;

    const fakeKey = "fake-vertex-key-for-unit-test-only";
    const mockFetch = vi.fn(
      async (
        url: unknown,
        init?: { headers?: Record<string, string>; redirect?: string }
      ) => {
        capturedUrl = String(url);
        capturedHeaders = init?.headers;
        capturedRedirect = init?.redirect;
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
                        grade: "A",
                        total_score: 80,
                        breakdown: { content_45: 36, replies_35: 26, metrics_20: 18 },
                        tags: ["实测"],
                        verdict: "质量不错。",
                        reply_sentiment: "样本评论稀疏/未展开。",
                        unique_value: "值得精读。",
                      }),
                    },
                  ],
                },
              },
            ],
            usageMetadata: {
              promptTokenCount: 100,
              candidatesTokenCount: 50,
              thoughtsTokenCount: 10,
            },
          }),
        } as unknown as Response;
      }
    );

    const tweet = makeFakeTweet("2126661354790785099");
    const result = await rateTweetWithVertex({
      tweet,
      metrics: {
        ...tweet.metrics,
        char_len: tweet.content.length,
        estimated_read_mins: 2,
        bookmark_to_like_ratio: 2,
        reply_to_like_ratio: 0.12,
        engagement_rate_pct: 2.6,
      },
      repliesResult: { source: "unavailable", reason: "mock", replies: [] },
      filteredReplies: {
        substantive_replies: [],
        water_reply_count: 0,
        author_self_reply_count: 0,
        substantive_reply_count: 0,
      },
      apiKey: fakeKey,
      projectId: "test-gcp-project-id",
      fetchImpl: mockFetch as never,
    });

    expect(result.normalized.grade).toBe("A");
    expect(capturedUrl).not.toContain("key=");
    expect(capturedUrl).not.toContain(fakeKey);
    expect(capturedHeaders?.["x-goog-api-key"]).toBe(fakeKey);
    expect(capturedRedirect).toBe("error");
  });
});

describe("P2-1 & P2-3: API routes enforce Origin, Content-Type, and fixed safe errors", () => {
  it("rejects forbidden Origin with 403 and no ACAO on POST and OPTIONS", async () => {
    const postReq = new Request("http://localhost:3000/api/rate", {
      method: "POST",
      headers: {
        Origin: "https://evil.example",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ tweet_id: "2126661354790785099" }),
    });
    const postRes = await ratePost(postReq);
    expect(postRes.status).toBe(403);
    expect(postRes.headers.get("access-control-allow-origin")).toBeNull();
    const postBody = (await postRes.json()) as Record<string, unknown>;
    expect(postBody.error).toBe("FORBIDDEN_ORIGIN");
    expect(typeof postBody.requestId).toBe("string");

    const optReq = new Request("http://localhost:3000/api/rate", {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example" },
    });
    const optRes = await rateOptions(optReq);
    expect(optRes.status).toBe(403);
    expect(optRes.headers.get("access-control-allow-origin")).toBeNull();

    const batchBadOrigin = await batchPost(
      new Request("http://localhost:3000/api/ratings/batch", {
        method: "POST",
        headers: {
          Origin: "https://evil.example",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ tweet_ids: [] }),
      })
    );
    expect(batchBadOrigin.status).toBe(403);
    expect(batchBadOrigin.headers.get("access-control-allow-origin")).toBeNull();

    const batchOptBad = await batchOptions(
      new Request("http://localhost:3000/api/ratings/batch", {
        method: "OPTIONS",
        headers: { Origin: "https://evil.example" },
      })
    );
    expect(batchOptBad.status).toBe(403);
  });

  it("rejects non-application/json Content-Type (e.g. text/plain) with 415 on POST /api/rate and /api/ratings/batch", async () => {
    const rateRes = await ratePost(
      new Request("http://localhost:3000/api/rate", {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: JSON.stringify({ tweet_id: "2126661354790785099" }),
      })
    );
    expect(rateRes.status).toBe(415);
    const rateJson = (await rateRes.json()) as Record<string, unknown>;
    expect(rateJson.error).toBe("UNSUPPORTED_MEDIA_TYPE");
    expect(typeof rateJson.requestId).toBe("string");

    const batchRes = await batchPost(
      new Request("http://localhost:3000/api/ratings/batch", {
        method: "POST",
        headers: { "Content-Type": "text/plain; charset=utf-8" },
        body: JSON.stringify({ tweet_ids: [] }),
      })
    );
    expect(batchRes.status).toBe(415);
    const batchJson = (await batchRes.json()) as Record<string, unknown>;
    expect(batchJson.error).toBe("UNSUPPORTED_MEDIA_TYPE");
    expect(typeof batchJson.requestId).toBe("string");

    // application/json; charset=UTF-8 is accepted
    const okBatchRes = await batchPost(
      new Request("http://localhost:3000/api/ratings/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=UTF-8" },
        body: JSON.stringify({ tweet_ids: [] }),
      })
    );
    expect(okBatchRes.status).toBe(200);
  });

  it("never leaks raw upstream error text, secrets, or stack traces in /api/rate error responses", async () => {
    const prevKey = process.env.VERTEX_API_KEY;
    const prevDb = (globalThis as { __xWorthReadDb?: unknown }).__xWorthReadDb;
    const prevTrust = process.env.TRUST_PROXY;

    const sensitiveLeak = "SUPER_SECRET_CRED_99999_STACK_TRACE_LEAK";
    const fakeStorage = {
      getCachedRating: async () => {
        throw new Error(`DB crash with secret ${sensitiveLeak} at /internal/path.ts:99`);
      },
      getRatingsBatch: async () => ({}),
      saveRating: async () => {},
      listLeaderboard: async () => ({
        items: [],
        total: 0,
        tags: [],
        stats: { total_rated: 0, s_count: 0, a_count: 0, b_count: 0, c_count: 0 },
      }),
      getDailyUsage: async () => 0,
      getGlobalUpstreamAttempts: async () => 0,
      incrementDailyUsage: async () => 1,
      reserveDailyQuota: async () => ({
        allowed: true,
        ipUsed: 1,
        ipLimit: 5,
        globalUsed: 1,
        globalLimit: 100,
        globalUpstreamAttempts: 1,
        globalHardLimit: 150,
        probeUsed: 1,
        probeLimit: 15,
      }),
      releaseDailyQuota: async () => {},
      close: async () => {},
    };

    const consoleErrSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      (globalThis as { __xWorthReadDb?: unknown }).__xWorthReadDb = fakeStorage;
      process.env.TRUST_PROXY = "false";

      const res = await ratePost(
        new Request("http://localhost:3000/api/rate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ tweet_id: "2126661354790785099" }),
        })
      );

      expect(res.status).toBe(500);
      const text = await res.text();
      expect(text).not.toContain(sensitiveLeak);
      expect(text).not.toContain("/internal/path.ts");

      const parsed = JSON.parse(text) as Record<string, unknown>;
      expect(parsed.error).toBe("INTERNAL_ERROR");
      expect(typeof parsed.requestId).toBe("string");

      // Server log must also NOT contain the sensitive raw message
      const loggedOutput = consoleErrSpy.mock.calls.map((c) => c.join(" ")).join("\n");
      expect(loggedOutput).not.toContain(sensitiveLeak);
      expect(loggedOutput).toContain(String(parsed.requestId));
    } finally {
      consoleErrSpy.mockRestore();
      (globalThis as { __xWorthReadDb?: unknown }).__xWorthReadDb = prevDb;
      if (prevKey === undefined) delete process.env.VERTEX_API_KEY;
      else process.env.VERTEX_API_KEY = prevKey;
      if (prevTrust === undefined) delete process.env.TRUST_PROXY;
      else process.env.TRUST_PROXY = prevTrust;
    }
  });
});

describe("P1-1: Production fail-closed when trusted client IP is unavailable", () => {
  const ENV_KEYS = [
    "NODE_ENV",
    "TRUST_PROXY",
    "TRUSTED_PROXY_HEADER",
    "TRUSTED_PROXY_HOPS",
    "TRUST_PROXY_HOPS",
    "OWNER_BYPASS_TOKEN",
    "DAILY_FREE_LIMIT",
    "GLOBAL_DAILY_RATE_LIMIT",
    "GLOBAL_DAILY_HARD_LIMIT",
  ] as const;

  let savedEnv: Record<string, string | undefined> = {};
  let prevDb: unknown;
  let storage: SqliteStorage | null = null;
  let consoleErrSpy: ReturnType<typeof vi.spyOn> | null = null;

  function setEnv(key: string, value: string | undefined): void {
    const env = process.env as Record<string, string | undefined>;
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }

  beforeEach(() => {
    savedEnv = {};
    const env = process.env as Record<string, string | undefined>;
    for (const key of ENV_KEYS) {
      savedEnv[key] = env[key];
    }

    prevDb = (globalThis as { __xWorthReadDb?: unknown }).__xWorthReadDb;
    storage = new SqliteStorage(":memory:");
    (globalThis as { __xWorthReadDb?: unknown }).__xWorthReadDb = storage;

    vi.mocked(fetchTweetFromFxTwitter).mockClear();
    vi.mocked(fetchRepliesGracefully).mockClear();
    vi.mocked(rateTweetWithVertex).mockClear();

    upstreamMockHandlers.fetchTweet = async (id: string) => makeFakeTweet(id);
    upstreamMockHandlers.fetchReplies = async () => ({
      source: "unavailable",
      reason: "mock",
      replies: [],
    });
    upstreamMockHandlers.rateTweet = async () => makeFakeVertexResult();

    consoleErrSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(async () => {
    clearInflightEntriesForTests();
    upstreamMockHandlers.fetchTweet = null;
    upstreamMockHandlers.fetchReplies = null;
    upstreamMockHandlers.rateTweet = null;

    if (consoleErrSpy) {
      consoleErrSpy.mockRestore();
      consoleErrSpy = null;
    }

    (globalThis as { __xWorthReadDb?: unknown }).__xWorthReadDb = prevDb;
    if (storage) {
      await storage.close();
      storage = null;
    }

    for (const key of ENV_KEYS) {
      setEnv(key, savedEnv[key]);
    }
  });

  it("extractClientIp returns null in production without fallback to 127.0.0.1 or other headers, and falls back to 127.0.0.1 in development", () => {
    const spoofedHeaders = new Headers({
      "cf-connecting-ip": "198.51.100.7",
      "x-real-ip": "198.51.100.8",
      "x-forwarded-for": "1.2.3.4, 203.0.113.99",
    });

    // Production + TRUSTED_PROXY_HEADER=none / unset / unsupported -> always null
    setEnv("NODE_ENV", "production");
    setEnv("TRUST_PROXY", "true");
    setEnv("TRUSTED_PROXY_HEADER", "none");
    expect(extractClientIp(spoofedHeaders)).toBeNull();
    expect(
      extractClientIp(spoofedHeaders, { remoteAddress: "192.0.2.5" })
    ).toBeNull();

    setEnv("TRUSTED_PROXY_HEADER", undefined);
    expect(extractClientIp(spoofedHeaders)).toBeNull();

    setEnv("TRUSTED_PROXY_HEADER", "x-unsupported-header");
    expect(extractClientIp(spoofedHeaders)).toBeNull();

    // Production + TRUST_PROXY=false -> always null even when header is configured
    setEnv("TRUST_PROXY", "false");
    setEnv("TRUSTED_PROXY_HEADER", "x-real-ip");
    expect(extractClientIp(spoofedHeaders)).toBeNull();

    // Production + configured single header missing or invalid -> null (never falls back to other headers / remoteAddress / 127.0.0.1)
    setEnv("TRUST_PROXY", "true");
    setEnv("TRUSTED_PROXY_HEADER", "x-real-ip");
    expect(
      extractClientIp(
        new Headers({
          "cf-connecting-ip": "198.51.100.7",
          "x-forwarded-for": "203.0.113.99",
        }),
        { remoteAddress: "192.0.2.10" }
      )
    ).toBeNull();
    expect(
      extractClientIp(new Headers({ "x-real-ip": "not-an-ip" }), {
        remoteAddress: "192.0.2.10",
      })
    ).toBeNull();
    expect(
      extractClientIp(new Headers({ "x-real-ip": "::ffff:203.0.113.42" }))
    ).toBe("203.0.113.42");

    // Production + x-forwarded-for shorter than TRUSTED_PROXY_HOPS -> null
    setEnv("TRUSTED_PROXY_HEADER", "x-forwarded-for");
    setEnv("TRUSTED_PROXY_HOPS", "2");
    expect(
      extractClientIp(new Headers({ "x-forwarded-for": "203.0.113.55" }), {
        remoteAddress: "192.0.2.10",
      })
    ).toBeNull();
    expect(
      extractClientIp(
        new Headers({ "x-forwarded-for": "203.0.113.55, 198.51.100.1" })
      )
    ).toBe("203.0.113.55");

    // Development mode without proxy headers still falls back to 127.0.0.1
    setEnv("NODE_ENV", "development");
    setEnv("TRUST_PROXY", "false");
    setEnv("TRUSTED_PROXY_HEADER", "none");
    expect(extractClientIp(new Headers())).toBe("127.0.0.1");
  });

  it("production TRUSTED_PROXY_HEADER=none fails closed with 503 for uncached anonymous requests while allowing cache hits and valid Owner requests", async () => {
    setEnv("NODE_ENV", "production");
    setEnv("TRUST_PROXY", "true");
    setEnv("TRUSTED_PROXY_HEADER", "none");
    setEnv("OWNER_BYPASS_TOKEN", "prod-owner-secret-token");

    const dayKey = getDayKey();
    const targetTweetId = "2126661354790786001";

    // 1. Uncached anonymous request (even with spoofed proxy headers & wrong owner token) -> 503 fail-closed, 0 upstream calls
    const anonMissRes = await ratePost(
      new Request("https://worthread.example.com/api/rate", {
        method: "POST",
        headers: {
          Origin: "https://worthread.example.com",
          "Content-Type": "application/json",
          "x-forwarded-for": "203.0.113.10",
          "x-real-ip": "203.0.113.11",
          "cf-connecting-ip": "203.0.113.12",
          "x-owner-token": "wrong-token",
        },
        body: JSON.stringify({ tweet_id: targetTweetId }),
      })
    );

    expect(anonMissRes.status).toBe(503);
    expect(anonMissRes.headers.get("access-control-allow-origin")).toBe(
      "https://worthread.example.com"
    );
    expect(anonMissRes.headers.get("vary")).toContain("Origin");

    const anonMissJson = (await anonMissRes.json()) as Record<string, unknown>;
    expect(anonMissJson.code).toBe(API_ERROR_CODES.CLIENT_IP_UNAVAILABLE);
    expect(anonMissJson.error).toBe(API_ERROR_CODES.CLIENT_IP_UNAVAILABLE);
    expect(anonMissJson.message).toBe(API_ERROR_MESSAGES.CLIENT_IP_UNAVAILABLE);
    expect(typeof anonMissJson.message).toBe("string");
    expect(/[\u4e00-\u9fff]/.test(String(anonMissJson.message))).toBe(true);
    expect(typeof anonMissJson.requestId).toBe("string");
    expect(String(anonMissJson.requestId).length).toBeGreaterThan(0);

    expect(fetchTweetFromFxTwitter).toHaveBeenCalledTimes(0);
    expect(fetchRepliesGracefully).toHaveBeenCalledTimes(0);
    expect(rateTweetWithVertex).toHaveBeenCalledTimes(0);
    expect(await storage!.getGlobalUpstreamAttempts(dayKey)).toBe(0);
    expect(await storage!.getDailyUsage(buildIpQuotaKey("127.0.0.1"), dayKey)).toBe(0);

    // 2. Invalid input still returns 400 before client IP check
    const badInputRes = await ratePost(
      new Request("https://worthread.example.com/api/rate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://evil.example/status/123" }),
      })
    );
    expect(badInputRes.status).toBe(400);

    // 3. Valid Owner token still succeeds (200) under TRUSTED_PROXY_HEADER=none and does NOT count toward global_upstream_attempts
    const ownerRes = await ratePost(
      new Request("https://worthread.example.com/api/rate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-owner-token": "prod-owner-secret-token",
        },
        body: JSON.stringify({ tweet_id: targetTweetId }),
      })
    );
    expect(ownerRes.status).toBe(200);
    const ownerJson = (await ownerRes.json()) as {
      cached: boolean;
      quota: { bypassed: boolean; charged: boolean };
    };
    expect(ownerJson.cached).toBe(false);
    expect(ownerJson.quota.bypassed).toBe(true);
    expect(ownerJson.quota.charged).toBe(false);
    expect(fetchTweetFromFxTwitter).toHaveBeenCalledTimes(1);
    expect(fetchRepliesGracefully).toHaveBeenCalledTimes(1);
    expect(rateTweetWithVertex).toHaveBeenCalledTimes(1);
    expect(await storage!.getGlobalUpstreamAttempts(dayKey)).toBe(0);

    // 4. Anonymous cache hit for the cached tweet still returns 200 (cached: true) with 0 additional upstream calls
    const anonHitRes = await ratePost(
      new Request("https://worthread.example.com/api/rate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tweet_id: targetTweetId }),
      })
    );
    expect(anonHitRes.status).toBe(200);
    const anonHitJson = (await anonHitRes.json()) as {
      cached: boolean;
      quota: { bypassed: boolean; charged: boolean; remaining: number | null };
    };
    expect(anonHitJson.cached).toBe(true);
    expect(anonHitJson.quota.bypassed).toBe(false);
    expect(anonHitJson.quota.charged).toBe(false);
    expect(anonHitJson.quota.remaining).toBeNull();
    expect(fetchTweetFromFxTwitter).toHaveBeenCalledTimes(1);
    expect(fetchRepliesGracefully).toHaveBeenCalledTimes(1);
    expect(rateTweetWithVertex).toHaveBeenCalledTimes(1);
  });

  it("production configured header missing/invalid or short XFF chain fails closed with 503 and 0 upstream calls", async () => {
    setEnv("NODE_ENV", "production");
    setEnv("TRUST_PROXY", "true");
    setEnv("TRUSTED_PROXY_HEADER", "x-real-ip");

    const dayKey = getDayKey();

    // Case A: x-real-ip missing (even though x-forwarded-for & cf-connecting-ip are present)
    const missingHeaderRes = await ratePost(
      new Request("https://worthread.example.com/api/rate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-forwarded-for": "203.0.113.10",
          "cf-connecting-ip": "203.0.113.11",
        },
        body: JSON.stringify({ tweet_id: "2126661354790786101" }),
      })
    );
    expect(missingHeaderRes.status).toBe(503);
    const missingBody = (await missingHeaderRes.json()) as Record<string, unknown>;
    expect(missingBody.code).toBe(API_ERROR_CODES.CLIENT_IP_UNAVAILABLE);
    expect(typeof missingBody.requestId).toBe("string");

    // Case B: x-real-ip present but invalid IP string
    const invalidHeaderRes = await ratePost(
      new Request("https://worthread.example.com/api/rate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-real-ip": "not-a-valid-ip",
        },
        body: JSON.stringify({ tweet_id: "2126661354790786102" }),
      })
    );
    expect(invalidHeaderRes.status).toBe(503);
    const invalidBody = (await invalidHeaderRes.json()) as Record<string, unknown>;
    expect(invalidBody.code).toBe(API_ERROR_CODES.CLIENT_IP_UNAVAILABLE);

    // Case C: TRUSTED_PROXY_HEADER=x-forwarded-for + TRUSTED_PROXY_HOPS=2 with only 1 hop
    setEnv("TRUSTED_PROXY_HEADER", "x-forwarded-for");
    setEnv("TRUSTED_PROXY_HOPS", "2");

    const shortXffRes = await ratePost(
      new Request("https://worthread.example.com/api/rate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-forwarded-for": "203.0.113.88",
        },
        body: JSON.stringify({ tweet_id: "2126661354790786103" }),
      })
    );
    expect(shortXffRes.status).toBe(503);
    const shortXffBody = (await shortXffRes.json()) as Record<string, unknown>;
    expect(shortXffBody.code).toBe(API_ERROR_CODES.CLIENT_IP_UNAVAILABLE);

    expect(fetchTweetFromFxTwitter).toHaveBeenCalledTimes(0);
    expect(fetchRepliesGracefully).toHaveBeenCalledTimes(0);
    expect(rateTweetWithVertex).toHaveBeenCalledTimes(0);
    expect(await storage!.getGlobalUpstreamAttempts(dayKey)).toBe(0);
  });

  it("production TRUSTED_PROXY_HEADER=x-real-ip isolates per-IP 5-rating buckets cleanly across distinct IPs", async () => {
    setEnv("NODE_ENV", "production");
    setEnv("TRUST_PROXY", "true");
    setEnv("TRUSTED_PROXY_HEADER", "x-real-ip");
    setEnv("DAILY_FREE_LIMIT", "5");
    setEnv("GLOBAL_DAILY_RATE_LIMIT", "100");
    setEnv("GLOBAL_DAILY_HARD_LIMIT", "150");

    const ipA = "203.0.113.101";
    const ipB = "198.51.100.202";
    const dayKey = getDayKey();

    // IP-A consumes all 5 daily free ratings
    for (let i = 0; i < 5; i += 1) {
      const res = await ratePost(
        new Request("https://worthread.example.com/api/rate", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-real-ip": ipA,
          },
          body: JSON.stringify({
            tweet_id: String(2126661354790786200n + BigInt(i)),
          }),
        })
      );
      expect(res.status).toBe(200);
      const json = (await res.json()) as { quota: { remaining: number } };
      expect(json.quota.remaining).toBe(4 - i);
    }

    // IP-A 6th uncached request is rejected with 429
    const ipASixth = await ratePost(
      new Request("https://worthread.example.com/api/rate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-real-ip": ipA,
        },
        body: JSON.stringify({ tweet_id: "2126661354790786299" }),
      })
    );
    expect(ipASixth.status).toBe(429);

    // IP-B has its own independent 5-rating bucket and succeeds 5 times
    for (let i = 0; i < 5; i += 1) {
      const res = await ratePost(
        new Request("https://worthread.example.com/api/rate", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-real-ip": ipB,
          },
          body: JSON.stringify({
            tweet_id: String(2126661354790786300n + BigInt(i)),
          }),
        })
      );
      expect(res.status).toBe(200);
      const json = (await res.json()) as { quota: { remaining: number } };
      expect(json.quota.remaining).toBe(4 - i);
    }

    // IP-B 6th uncached request is also rejected with 429
    const ipBSixth = await ratePost(
      new Request("https://worthread.example.com/api/rate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-real-ip": ipB,
        },
        body: JSON.stringify({ tweet_id: "2126661354790786399" }),
      })
    );
    expect(ipBSixth.status).toBe(429);

    expect(fetchTweetFromFxTwitter).toHaveBeenCalledTimes(10);
    expect(rateTweetWithVertex).toHaveBeenCalledTimes(10);
    expect(await storage!.getDailyUsage(buildIpQuotaKey(ipA), dayKey)).toBe(5);
    expect(await storage!.getDailyUsage(buildIpQuotaKey(ipB), dayKey)).toBe(5);
    expect(await storage!.getDailyUsage(buildIpQuotaKey("127.0.0.1"), dayKey)).toBe(0);
  });

  it("development mode without proxy headers still falls back to 127.0.0.1 for local debugging", async () => {
    setEnv("NODE_ENV", "development");
    setEnv("TRUST_PROXY", "false");
    setEnv("TRUSTED_PROXY_HEADER", "none");

    const dayKey = getDayKey();
    const res = await ratePost(
      new Request("http://localhost:3000/api/rate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tweet_id: "2126661354790786401" }),
      })
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      cached: boolean;
      quota: { bypassed: boolean; charged: boolean; remaining: number };
    };
    expect(json.cached).toBe(false);
    expect(json.quota.bypassed).toBe(false);
    expect(json.quota.charged).toBe(true);
    expect(json.quota.remaining).toBe(4);
    expect(await storage!.getDailyUsage(buildIpQuotaKey("127.0.0.1"), dayKey)).toBe(1);
    expect(fetchTweetFromFxTwitter).toHaveBeenCalledTimes(1);
    expect(rateTweetWithVertex).toHaveBeenCalledTimes(1);
  });

  it("production XFF with TRUSTED_PROXY_HOPS > 1 validates every rightmost trusted segment and rejects empty or invalid hops with 503", async () => {
    setEnv("NODE_ENV", "production");
    setEnv("TRUST_PROXY", "true");
    setEnv("TRUSTED_PROXY_HEADER", "x-forwarded-for");
    setEnv("TRUSTED_PROXY_HOPS", "2");

    const dayKey = getDayKey();

    // Unit-level verification of extractClientIp with hops=2
    const invalidChains = [
      "203.0.113.9, ",
      "203.0.113.9, not-an-ip",
      ", 198.51.100.1",
      "1.2.3.4, 203.0.113.9, ",
      "1.2.3.4, 203.0.113.9, invalid-hop",
    ];
    for (const chain of invalidChains) {
      expect(
        extractClientIp(new Headers({ "x-forwarded-for": chain }), {
          trustedProxyHeader: "x-forwarded-for",
          trustedProxyHops: 2,
        })
      ).toBeNull();
    }

    // Valid rightmost 2 hops succeed even with extra leftmost client-supplied prefix
    expect(
      extractClientIp(
        new Headers({ "x-forwarded-for": "1.2.3.4, 203.0.113.9, 198.51.100.1" }),
        {
          trustedProxyHeader: "x-forwarded-for",
          trustedProxyHops: 2,
        }
      )
    ).toBe("203.0.113.9");
    expect(
      extractClientIp(
        new Headers({
          "x-forwarded-for": "spoofed-prefix, 203.0.113.9, 198.51.100.1",
        }),
        {
          trustedProxyHeader: "x-forwarded-for",
          trustedProxyHops: 2,
        }
      )
    ).toBe("203.0.113.9");

    // Route-level fail-closed 503 on empty or invalid segments within rightmost trusted hops
    const badRouteChains = [
      "203.0.113.9, ",
      "203.0.113.9, not-an-ip",
      ", 198.51.100.1",
    ];
    for (let i = 0; i < badRouteChains.length; i += 1) {
      const badXff = badRouteChains[i];
      const res = await ratePost(
        new Request("https://worthread.example.com/api/rate", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-forwarded-for": badXff,
          },
          body: JSON.stringify({
            tweet_id: String(2126661354790786450n + BigInt(i)),
          }),
        })
      );
      expect(res.status).toBe(503);
      const body = (await res.json()) as {
        code?: string;
        error?: string;
        requestId?: string;
      };
      expect(body.code).toBe(API_ERROR_CODES.CLIENT_IP_UNAVAILABLE);
      expect(body.error).toBe(API_ERROR_CODES.CLIENT_IP_UNAVAILABLE);
      expect(body.requestId).toBeTruthy();
    }
    expect(fetchTweetFromFxTwitter).toHaveBeenCalledTimes(0);
    expect(fetchRepliesGracefully).toHaveBeenCalledTimes(0);
    expect(rateTweetWithVertex).toHaveBeenCalledTimes(0);
    expect(await storage!.getGlobalUpstreamAttempts(dayKey)).toBe(0);

    // Valid 2-hop chain passes and charges 203.0.113.9 bucket only
    const okRes = await ratePost(
      new Request("https://worthread.example.com/api/rate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-forwarded-for": "1.2.3.4, 203.0.113.9, 198.51.100.1",
        },
        body: JSON.stringify({ tweet_id: "2126661354790786459" }),
      })
    );
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as {
      cached: boolean;
      quota: { bypassed: boolean; charged: boolean; remaining: number };
    };
    expect(okBody.cached).toBe(false);
    expect(okBody.quota.bypassed).toBe(false);
    expect(okBody.quota.charged).toBe(true);
    expect(okBody.quota.remaining).toBe(4);
    expect(fetchTweetFromFxTwitter).toHaveBeenCalledTimes(1);
    expect(fetchRepliesGracefully).toHaveBeenCalledTimes(1);
    expect(rateTweetWithVertex).toHaveBeenCalledTimes(1);
    expect(await storage!.getDailyUsage(buildIpQuotaKey("203.0.113.9"), dayKey)).toBe(1);
    expect(await storage!.getDailyUsage(buildIpQuotaKey("1.2.3.4"), dayKey)).toBe(0);
    expect(await storage!.getDailyUsage(buildIpQuotaKey("198.51.100.1"), dayKey)).toBe(0);
    expect(await storage!.getDailyUsage(buildIpQuotaKey("127.0.0.1"), dayKey)).toBe(0);
  });

  it("/api/rate returns a clean HTTP 503 MODEL_UNAVAILABLE (not 500/504) and refunds quota when the 38s model call times out", async () => {
    setEnv("NODE_ENV", "production");
    setEnv("TRUST_PROXY", "true");
    setEnv("TRUSTED_PROXY_HEADER", "x-real-ip");
    setEnv("DAILY_FREE_LIMIT", "5");
    setEnv("GLOBAL_DAILY_RATE_LIMIT", "100");
    setEnv("GLOBAL_DAILY_HARD_LIMIT", "150");

    const ip = "203.0.113.150";
    const dayKey = getDayKey();

    // Exercise the real timeout path end-to-end: AbortSignal.timeout(38_000) fires
    // inside proxyFetch -> UpstreamTimeoutError -> VertexUnavailableError (503).
    const timeoutSpy = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms: number) => {
        const controller = new AbortController();
        setTimeout(
          () =>
            controller.abort(
              new DOMException("The operation was aborted due to timeout", "TimeoutError")
            ),
          5
        );
        void ms;
        return controller.signal;
      });
    const hangingFetch = vi.fn(
      (_url: unknown, init?: { signal?: AbortSignal }) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        })
    );

    upstreamMockHandlers.rateTweet = null;
    vi.mocked(rateTweetWithVertex).mockImplementationOnce(async (args) => {
      const actual = await vi.importActual<typeof import("../vertex")>("../vertex");
      return actual.rateTweetWithVertex({
        ...args,
        geminiApiKey: "test-route-timeout-key",
        fetchImpl: hangingFetch as never,
      });
    });

    try {
      const res = await ratePost(
        new Request("https://worthread.example.com/api/rate", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-real-ip": ip,
          },
          body: JSON.stringify({ tweet_id: "2126661354790786555" }),
        })
      );

      expect(res.status).toBe(503);
      const json = (await res.json()) as { error: string; message: string };
      expect(json.error).toBe("MODEL_UNAVAILABLE");
      expect(json.message).toBe("评分引擎当前繁忙或暂不可用，请稍后重试");
      expect(JSON.stringify(json)).not.toContain("test-route-timeout-key");
      expect(timeoutSpy).toHaveBeenCalledWith(38_000);
      expect(hangingFetch).toHaveBeenCalledTimes(1);

      // Refundable: per-IP and global rating quota rolled back to 0.
      expect(await storage!.getDailyUsage(buildIpQuotaKey(ip), dayKey)).toBe(0);
      expect(await storage!.getDailyUsage(GLOBAL_ANON_QUOTA_KEY, dayKey)).toBe(0);
    } finally {
      timeoutSpy.mockRestore();
    }
  });
});
