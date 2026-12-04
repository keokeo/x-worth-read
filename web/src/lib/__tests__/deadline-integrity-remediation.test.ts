import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildPgPoolConfig,
  computeLeaderboardResponse,
  PG_CONNECT_TIMEOUT_MS,
  PG_QUERY_TIMEOUT_MS,
  PG_STATEMENT_TIMEOUT_MS,
  PostgresStorage,
  SqliteStorage,
  type PgClientLike,
  type PgPoolLike,
  type StorageBackend,
} from "../db";
import { DatabaseTimeoutError, PipelineTimeoutError } from "../deadline";
import { NotLongFormError, TweetNotFoundError } from "../fxtwitter";
import { clearInflightEntriesForTests } from "../inflight";
import {
  isPersistableRating,
  ModelOutputInvalidError,
  normalizeAndClampModelRating,
} from "../layer1";
import {
  DB_FINALIZE_RESERVE_MS,
  DB_WRITE_TIMEOUT_MS,
  QUOTA_REFUND_TIMEOUT_MS,
  RATE_PIPELINE_BUDGET_MS,
  rateOrGetCachedTweet,
  shouldRefundReservedQuota,
} from "../rate-service";
import { buildIpQuotaKey, GLOBAL_ANON_QUOTA_KEY, getDayKey } from "../ratelimit";
import type { RepliesProvider } from "../replies";
import type { FetchedTweet, RatingRecord, RepliesFetchResult } from "../types";
import {
  MIN_MODEL_ATTEMPT_MS,
  MODEL_CALL_TIMEOUT_MS,
  rateTweetWithVertex,
  VertexUnavailableError,
  type VertexRatingResult,
} from "../vertex";

const PLATFORM_MAX_DURATION_MS = 60_000;

const VALID_MODEL_JSON = {
  grade: "A",
  total_score: 82,
  breakdown: { content_45: 38, replies_35: 27, metrics_20: 17 },
  tags: ["实战复盘", "出海"],
  verdict: "一手复盘数据扎实，值得精读。",
  reply_sentiment: "样本评论稀疏/未展开。",
  unique_value: "给出完整的渠道转化漏斗数据。",
};

function makeTweet(tweetId: string): FetchedTweet {
  return {
    tweet_id: tweetId,
    url: `https://x.com/tester/status/${tweetId}`,
    author_name: "Tester",
    author_handle: "tester",
    author_avatar: null,
    title: "硬核长文",
    content: "这是一篇包含真实压测数据与复现命令的长文。".repeat(25),
    is_article: true,
    created_at: "2026-12-03T00:00:00Z",
    metrics: { likes: 150, bookmarks: 320, replies: 18, retweets: 25, views: 20000 },
  };
}

function makeVertexResult(): VertexRatingResult {
  return {
    normalized: normalizeAndClampModelRating(VALID_MODEL_JSON),
    model: "gemini-4-hydrogen",
    usage: {
      prompt_tokens: 1,
      candidate_tokens: 1,
      thought_tokens: 0,
      est_cost_usd: 0,
      elapsed_ms: 1,
    },
  };
}

function modelResponse(text: string, status = 200): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => ({
      candidates: [{ content: { parts: [{ text }] } }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
    }),
  } as unknown as Response;
}

const NOOP_REPLIES: RepliesProvider = {
  name: "noop",
  isConfigured: () => false,
  async fetchReplies(): Promise<RepliesFetchResult> {
    return { source: "unavailable", reason: "mock", replies: [] };
  },
};

function makeRecord(overrides: Partial<RatingRecord> = {}): RatingRecord {
  const tweetId = overrides.tweet_id ?? "2126661354790789001";
  return {
    tweet_id: tweetId,
    url: `https://x.com/tester/status/${tweetId}`,
    author_name: "Tester",
    author_handle: "tester",
    author_avatar: null,
    title: "标题",
    is_article: true,
    char_len: 3000,
    estimated_read_mins: 6,
    metrics: {
      likes: 10,
      bookmarks: 20,
      replies: 3,
      retweets: 1,
      views: 1000,
      char_len: 3000,
      estimated_read_mins: 6,
      bookmark_to_like_ratio: 2,
      reply_to_like_ratio: 0.3,
      engagement_rate_pct: 3.4,
    },
    grade: "A",
    total_score: 82,
    breakdown: { content_45: 38, replies_35: 27, metrics_20: 17 },
    penalties: [],
    penalty_total: 0,
    tags: ["实战"],
    verdict: "值得读",
    reply_sentiment: "评论正面",
    unique_value: "有数据",
    replies_source: "unavailable",
    replies_notice: null,
    water_reply_count: 0,
    substantive_reply_count: 0,
    model: "gemini-4-hydrogen",
    usage: null,
    rated_at: "2026-12-03T10:00:00.000Z",
    expires_at: "2026-12-04T10:00:00.000Z",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// BLOCK 5: strict model output validation, persistence guard, public expiry
// ---------------------------------------------------------------------------

describe("BLOCK-5: model output never degrades to a default C/0 rating", () => {
  it("normalizeAndClampModelRating({}) and every missing / invalid required field throws", () => {
    expect(() => normalizeAndClampModelRating({})).toThrow(ModelOutputInvalidError);
    expect(() => normalizeAndClampModelRating(null)).toThrow(ModelOutputInvalidError);
    expect(() => normalizeAndClampModelRating([])).toThrow(ModelOutputInvalidError);
    expect(() => normalizeAndClampModelRating("C")).toThrow(ModelOutputInvalidError);

    const requiredKeys = Object.keys(VALID_MODEL_JSON) as Array<keyof typeof VALID_MODEL_JSON>;
    for (const key of requiredKeys) {
      const missing: Record<string, unknown> = { ...VALID_MODEL_JSON };
      delete missing[key];
      expect(() => normalizeAndClampModelRating(missing), `missing ${key}`).toThrow(
        ModelOutputInvalidError
      );
    }

    const invalidVariants: Array<Record<string, unknown>> = [
      { grade: "D" },
      { grade: 85 },
      { total_score: "82" },
      { total_score: -1 },
      { total_score: Number.POSITIVE_INFINITY },
      { breakdown: {} },
      { breakdown: { content_45: 38, replies_35: 27 } },
      { breakdown: { content_45: 38, replies_35: 27, metrics_20: 21 } },
      { tags: [] },
      { tags: "实战" },
      { tags: ["ok", ""] },
      { tags: ["ok", 3] },
      { verdict: "" },
      { verdict: "   " },
      { reply_sentiment: 1 },
      { unique_value: null },
    ];
    for (const variant of invalidVariants) {
      expect(
        () => normalizeAndClampModelRating({ ...VALID_MODEL_JSON, ...variant }),
        JSON.stringify(variant)
      ).toThrow(ModelOutputInvalidError);
    }

    const err = new ModelOutputInvalidError();
    expect(err.statusCode).toBe(502);
    expect(err.code).toBe("MODEL_INVALID_OUTPUT");

    // Valid output: total & grade derived from the validated breakdown.
    expect(
      normalizeAndClampModelRating({ ...VALID_MODEL_JSON, grade: "S", total_score: 99 })
    ).toMatchObject({ grade: "A", total_score: 82 });
  });

  it("isPersistableRating rejects default C/0, inconsistent totals/grades and legacy fabricated placeholders", () => {
    expect(isPersistableRating(makeRecord())).toBe(true);
    expect(
      isPersistableRating(
        makeRecord({
          grade: "C",
          total_score: 0,
          breakdown: { content_45: 0, replies_35: 0, metrics_20: 0 },
        })
      )
    ).toBe(false);
    expect(isPersistableRating(makeRecord({ is_article: false }))).toBe(false);
    expect(isPersistableRating(makeRecord({ total_score: 90 }))).toBe(false);
    expect(isPersistableRating(makeRecord({ grade: "S" }))).toBe(false);
    expect(isPersistableRating(makeRecord({ tags: [] }))).toBe(false);
    expect(
      isPersistableRating(makeRecord({ verdict: "已完成综合评级，请结合分项分决定是否精读。" }))
    ).toBe(false);
    expect(isPersistableRating(makeRecord({ unique_value: "" }))).toBe(false);
  });

  it("shouldRefundReservedQuota treats invalid model output and deadline/DB timeouts as refundable (404 is not)", () => {
    expect(shouldRefundReservedQuota(new ModelOutputInvalidError())).toBe(true);
    expect(shouldRefundReservedQuota(new PipelineTimeoutError("model"))).toBe(true);
    expect(shouldRefundReservedQuota(new DatabaseTimeoutError("saveRating"))).toBe(true);
    expect(shouldRefundReservedQuota(new NotLongFormError())).toBe(true);
    expect(shouldRefundReservedQuota(new VertexUnavailableError())).toBe(true);
    expect(shouldRefundReservedQuota(new TweetNotFoundError())).toBe(false);
  });

  describe("rate-service with a model that returns `{}` or partial JSON", () => {
    let storage: SqliteStorage | null = null;
    afterEach(async () => {
      clearInflightEntriesForTests();
      vi.restoreAllMocks();
      if (storage) {
        await storage.close();
        storage = null;
      }
    });

    for (const [label, text] of [
      ["empty object {}", "{}"],
      [
        "missing verdict / tags",
        JSON.stringify({
          grade: "C",
          total_score: 0,
          breakdown: { content_45: 0, replies_35: 0, metrics_20: 0 },
        }),
      ],
      ["non-JSON text", "抱歉，我无法评分"],
    ] as const) {
      it(`refunds IP + global quota and never writes the DB (${label})`, async () => {
        storage = new SqliteStorage(":memory:");
        const saveSpy = vi.spyOn(storage, "saveRating");
        const now = new Date("2026-12-03T10:00:00Z");
        const dayKey = getDayKey(now);
        const ip = "203.0.113.201";
        const tweetId = "2126661354790789101";
        const modelFetch = vi.fn(async () => modelResponse(text));

        const err = await rateOrGetCachedTweet({
          tweetId,
          ip,
          ownerToken: null,
          dailyLimit: 5,
          globalLimit: 100,
          probeLimit: 15,
          now,
          storage,
          repliesProvider: NOOP_REPLIES,
          deps: {
            fetchTweet: async () => makeTweet(tweetId),
            rateTweet: (args) =>
              rateTweetWithVertex({
                ...args,
                geminiApiKey: "test-invalid-output-key",
                fetchImpl: modelFetch as never,
              }),
          },
        }).catch((e: unknown) => e);

        expect(err).toBeInstanceOf(ModelOutputInvalidError);
        expect((err as ModelOutputInvalidError).statusCode).toBe(502);
        // Invalid output is never retried (no extra paid calls).
        expect(modelFetch).toHaveBeenCalledTimes(1);
        expect(saveSpy).not.toHaveBeenCalled();
        expect(await storage.getCachedRating(tweetId, now.toISOString())).toBeNull();
        expect(await storage.getDailyUsage(buildIpQuotaKey(ip), dayKey)).toBe(0);
        expect(await storage.getDailyUsage(GLOBAL_ANON_QUOTA_KEY, dayKey)).toBe(0);
        const board = await storage.listLeaderboard({ nowIso: now.toISOString() });
        expect(board.total).toBe(0);
        expect(board.stats.c_count).toBe(0);
      });
    }

    it("the pre-write guard blocks a degenerate C/0 rating even if a custom model step returns it", async () => {
      storage = new SqliteStorage(":memory:");
      const saveSpy = vi.spyOn(storage, "saveRating");
      const now = new Date("2026-12-03T10:00:00Z");
      const ip = "203.0.113.202";
      const tweetId = "2126661354790789102";
      const err = await rateOrGetCachedTweet({
        tweetId,
        ip,
        ownerToken: null,
        dailyLimit: 5,
        globalLimit: 100,
        probeLimit: 15,
        now,
        storage,
        repliesProvider: NOOP_REPLIES,
        deps: {
          fetchTweet: async () => makeTweet(tweetId),
          rateTweet: async () => ({
            ...makeVertexResult(),
            normalized: {
              grade: "C",
              total_score: 0,
              raw_total: 0,
              penalty_total: 0,
              penalties: [],
              breakdown: { content_45: 0, replies_35: 0, metrics_20: 0 },
              tags: ["X 长文"],
              verdict: "已完成综合评级，请结合分项分决定是否精读。",
              reply_sentiment: "样本评论稀疏/未展开，按中性保守分处理。",
              unique_value: "建议先扫目录与关键数据段落再决定是否通读。",
            },
          }),
        },
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ModelOutputInvalidError);
      expect(saveSpy).not.toHaveBeenCalled();
      const dayKey = getDayKey(now);
      expect(await storage.getDailyUsage(buildIpQuotaKey(ip), dayKey)).toBe(0);
      expect(await storage.getDailyUsage(GLOBAL_ANON_QUOTA_KEY, dayKey)).toBe(0);
    });
  });

  describe("/api/rate route end-to-end with `{}` model output", () => {
    const savedEnv: Record<string, string | undefined> = {};
    const envKeys = [
      "NODE_ENV",
      "TRUST_PROXY",
      "TRUSTED_PROXY_HEADER",
      "DAILY_FREE_LIMIT",
      "GLOBAL_DAILY_RATE_LIMIT",
      "GLOBAL_DAILY_HARD_LIMIT",
      "GEMINI_API_KEY",
      "VERTEX_API_KEY",
    ];
    let storage: SqliteStorage | null = null;
    let prevDb: unknown;

    beforeEach(() => {
      for (const k of envKeys) savedEnv[k] = process.env[k];
      prevDb = (globalThis as { __xWorthReadDb?: unknown }).__xWorthReadDb;
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      clearInflightEntriesForTests();
      (globalThis as { __xWorthReadDb?: unknown }).__xWorthReadDb = prevDb;
      for (const k of envKeys) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
      if (storage) {
        await storage.close();
        storage = null;
      }
    });

    it("returns 502 MODEL_INVALID_OUTPUT, refunds IP & global quota, writes nothing", async () => {
      const env = process.env as Record<string, string | undefined>;
      env.NODE_ENV = "production";
      env.TRUST_PROXY = "true";
      env.TRUSTED_PROXY_HEADER = "x-real-ip";
      env.DAILY_FREE_LIMIT = "5";
      env.GLOBAL_DAILY_RATE_LIMIT = "100";
      env.GLOBAL_DAILY_HARD_LIMIT = "150";
      env.GEMINI_API_KEY = "test-route-empty-json-key";
      delete env.VERTEX_API_KEY;

      storage = new SqliteStorage(":memory:");
      const saveSpy = vi.spyOn(storage, "saveRating");
      (globalThis as { __xWorthReadDb?: unknown }).__xWorthReadDb = storage;

      const fx = await import("../fxtwitter");
      vi.spyOn(fx, "fetchTweetFromFxTwitter").mockImplementation(async (id: string) =>
        makeTweet(id)
      );
      // Every outbound fetch (model) answers with an empty JSON object.
      const http = await import("../http");
      vi.spyOn(http, "proxyFetch").mockImplementation(async () => modelResponse("{}"));
      const consoleErr = vi.spyOn(console, "error").mockImplementation(() => {});

      const { POST } = await import("../../app/api/rate/route");
      const ip = "203.0.113.210";
      const res = await POST(
        new Request("https://worthread.example.com/api/rate", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-real-ip": ip },
          body: JSON.stringify({ tweet_id: "2126661354790789110" }),
        })
      );

      expect(res.status).toBe(502);
      const json = (await res.json()) as { error: string; message: string };
      expect(json.error).toBe("MODEL_INVALID_OUTPUT");
      expect(JSON.stringify(json)).not.toContain("test-route-empty-json-key");
      expect(saveSpy).not.toHaveBeenCalled();
      const dayKey = getDayKey();
      expect(await storage.getDailyUsage(buildIpQuotaKey(ip), dayKey)).toBe(0);
      expect(await storage.getDailyUsage(GLOBAL_ANON_QUOTA_KEY, dayKey)).toBe(0);
      expect(consoleErr).toHaveBeenCalled();
    });
  });

  it("SQLite & in-memory leaderboard never expose expired or legacy C/0 rows (items, totals, stats)", async () => {
    const storage = new SqliteStorage(":memory:");
    try {
      const nowIso = "2026-12-03T12:00:00.000Z";
      await storage.saveRating(makeRecord({ tweet_id: "2126661354790789201" }));
      await storage.saveRating(
        makeRecord({
          tweet_id: "2126661354790789202",
          grade: "S",
          total_score: 90,
          breakdown: { content_45: 44, replies_35: 28, metrics_20: 18 },
          expires_at: "2026-12-03T11:59:59.000Z", // expired
        })
      );
      await storage.saveRating(
        makeRecord({
          tweet_id: "2126661354790789203",
          grade: "C",
          total_score: 0,
          breakdown: { content_45: 0, replies_35: 0, metrics_20: 0 },
          verdict: "已完成综合评级，请结合分项分决定是否精读。",
        })
      );
      await storage.saveRating(
        makeRecord({
          tweet_id: "2126661354790789209",
          is_article: false, // historical Blue-V long post row
        })
      );

      const board = await storage.listLeaderboard({ nowIso });
      expect(board.items.map((r) => r.tweet_id)).toEqual(["2126661354790789201"]);
      expect(board.total).toBe(1);
      expect(board.stats).toEqual({ total_rated: 1, s_count: 0, a_count: 1, b_count: 0, c_count: 0 });

      // Legacy C/0 rows and historical non-X-Article rows are never served as cache hits / batch hits either.
      expect(await storage.getCachedRating("2126661354790789203", nowIso)).toBeNull();
      expect(await storage.getCachedRating("2126661354790789209", nowIso)).toBeNull();
      expect(
        Object.keys(
          await storage.getRatingsBatch(
            [
              "2126661354790789201",
              "2126661354790789202",
              "2126661354790789203",
              "2126661354790789209",
            ],
            nowIso
          )
        )
      ).toEqual(["2126661354790789201"]);

      // Pure compute guard (used by both backends) also drops expired and non-X-Article rows.
      const computed = computeLeaderboardResponse(
        [
          makeRecord({ tweet_id: "2126661354790789204" }),
          makeRecord({ tweet_id: "2126661354790789205", expires_at: nowIso }),
          makeRecord({ tweet_id: "2126661354790789206", is_article: false }),
        ],
        { nowIso }
      );
      expect(computed.items.map((r) => r.tweet_id)).toEqual(["2126661354790789204"]);
      expect(computed.stats.total_rated).toBe(1);
    } finally {
      await storage.close();
    }
  });
});

// ---------------------------------------------------------------------------
// BLOCK 3: Postgres (Neon) bounded connection / query / transaction
// ---------------------------------------------------------------------------

interface FakePoolOptions {
  hangQuery?: (sql: string) => boolean;
  hangConnect?: boolean;
  hangClientQuery?: (sql: string) => boolean;
  rows?: (sql: string, params?: unknown[]) => unknown[];
}

function createFakePool(opts: FakePoolOptions = {}) {
  const queries: Array<{ sql: string; params?: unknown[] }> = [];
  const releases: Array<boolean | Error | undefined> = [];
  const never = new Promise<never>(() => undefined);
  const run = (sql: string, params?: unknown[]) => {
    queries.push({ sql, params });
    return Promise.resolve({ rows: (opts.rows?.(sql, params) ?? []) as never[] });
  };
  const client: PgClientLike = {
    query: ((sql: string, params?: unknown[]) => {
      if (opts.hangClientQuery?.(sql)) {
        queries.push({ sql, params });
        return never;
      }
      return run(sql, params);
    }) as PgClientLike["query"],
    release: (destroy?: boolean | Error) => {
      releases.push(destroy);
    },
  };
  const pool: PgPoolLike = {
    query: ((sql: string, params?: unknown[]) => {
      if (opts.hangQuery?.(sql)) {
        queries.push({ sql, params });
        return never;
      }
      return run(sql, params);
    }) as PgPoolLike["query"],
    connect: () => (opts.hangConnect ? never : Promise.resolve(client)),
    end: async () => undefined,
  };
  return { pool, queries, releases };
}

describe("BLOCK-3: Neon Postgres connection / query / refund are bounded", () => {
  it("configures driver-level connect, query and statement timeouts on the pg Pool", async () => {
    const cfg = buildPgPoolConfig("postgres://u:p@example.invalid/db");
    expect(cfg.connectionTimeoutMillis).toBe(PG_CONNECT_TIMEOUT_MS);
    expect(cfg.query_timeout).toBe(PG_QUERY_TIMEOUT_MS);
    expect(cfg.statement_timeout).toBe(PG_STATEMENT_TIMEOUT_MS);
    expect(cfg.idle_in_transaction_session_timeout).toBeGreaterThan(0);
    expect(PG_CONNECT_TIMEOUT_MS + PG_QUERY_TIMEOUT_MS).toBeLessThan(PLATFORM_MAX_DURATION_MS);

    const factory = vi.fn(() => createFakePool().pool);
    const pg = new PostgresStorage("postgres://u:p@example.invalid/db", {
      poolFactory: factory,
    });
    await pg.getDailyUsage("k", "2026-12-03");
    expect(factory).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionTimeoutMillis: PG_CONNECT_TIMEOUT_MS,
        query_timeout: PG_QUERY_TIMEOUT_MS,
        statement_timeout: PG_STATEMENT_TIMEOUT_MS,
      })
    );
  });

  it("a hung pool.query rejects with DatabaseTimeoutError within the query bound", async () => {
    const { pool } = createFakePool({
      hangQuery: (sql) => sql.trim().startsWith("SELECT used_count"),
    });
    const pg = new PostgresStorage("postgres://x", {
      poolFactory: () => pool,
      queryTimeoutMs: 40,
    });
    const started = Date.now();
    await expect(pg.getDailyUsage("k", "d")).rejects.toBeInstanceOf(DatabaseTimeoutError);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("a hung connect() in reserveDailyQuota / releaseDailyQuota rejects within the connect bound", async () => {
    const { pool } = createFakePool({ hangConnect: true });
    const pg = new PostgresStorage("postgres://x", {
      poolFactory: () => pool,
      connectTimeoutMs: 40,
      queryTimeoutMs: 40,
    });
    await expect(
      pg.reserveDailyQuota({
        ipQuotaKey: "ip",
        globalQuotaKey: "g",
        probeQuotaKey: "p",
        dayKey: "d",
        ipLimit: 5,
        globalLimit: 100,
        probeLimit: 15,
      })
    ).rejects.toBeInstanceOf(DatabaseTimeoutError);
    await expect(
      pg.releaseDailyQuota({ ipQuotaKey: "ip", globalQuotaKey: "g", dayKey: "d" })
    ).rejects.toBeInstanceOf(DatabaseTimeoutError);
  });

  it("a hung refund UPDATE is bounded, rolls back, and destroys the client instead of reusing it", async () => {
    const { pool, queries, releases } = createFakePool({
      hangClientQuery: (sql) => sql.includes("GREATEST"),
    });
    const pg = new PostgresStorage("postgres://x", {
      poolFactory: () => pool,
      queryTimeoutMs: 5_000,
    });
    const started = Date.now();
    await expect(
      pg.releaseDailyQuota(
        { ipQuotaKey: "ip", globalQuotaKey: "g", dayKey: "d" },
        { timeoutMs: 30 }
      )
    ).rejects.toBeInstanceOf(DatabaseTimeoutError);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(queries.some((q) => q.sql === "ROLLBACK")).toBe(true);
    expect(releases).toEqual([true]);
  });

  it("saveRating honours the caller's remaining budget", async () => {
    const { pool } = createFakePool({
      hangQuery: (sql) => sql.includes("INSERT INTO ratings"),
      hangClientQuery: (sql) => sql.includes("INSERT INTO ratings"),
    });
    const pg = new PostgresStorage("postgres://x", { poolFactory: () => pool });
    const started = Date.now();
    await expect(pg.saveRating(makeRecord(), { timeoutMs: 30 })).rejects.toBeInstanceOf(
      DatabaseTimeoutError
    );
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("Postgres public leaderboard SQL filters `expires_at > $1` and drops expired rows even if returned", async () => {
    const nowIso = "2026-12-03T12:00:00.000Z";
    const toRow = (r: RatingRecord) => ({
      tweet_id: r.tweet_id,
      url: r.url,
      author_name: r.author_name,
      author_handle: r.author_handle,
      author_avatar: r.author_avatar,
      title: r.title,
      is_article: r.is_article,
      char_len: r.char_len,
      estimated_read_mins: r.estimated_read_mins,
      metrics_json: JSON.stringify(r.metrics),
      grade: r.grade,
      total_score: r.total_score,
      content_45: r.breakdown.content_45,
      replies_35: r.breakdown.replies_35,
      metrics_20: r.breakdown.metrics_20,
      tags_json: JSON.stringify(r.tags),
      verdict: r.verdict,
      reply_sentiment: r.reply_sentiment,
      unique_value: r.unique_value,
      replies_source: r.replies_source,
      replies_notice: r.replies_notice,
      water_reply_count: r.water_reply_count,
      substantive_reply_count: r.substantive_reply_count,
      model: r.model,
      usage_json: null,
      rated_at: r.rated_at,
      expires_at: r.expires_at,
    });
    const { pool, queries } = createFakePool({
      rows: (sql) =>
        sql.includes("FROM ratings")
          ? [
              toRow(makeRecord({ tweet_id: "2126661354790789301" })),
              // A misbehaving / stale replica returning an expired row anyway:
              toRow(
                makeRecord({
                  tweet_id: "2126661354790789302",
                  expires_at: "2026-12-02T00:00:00.000Z",
                })
              ),
            ]
          : [],
    });
    const pg = new PostgresStorage("postgres://x", { poolFactory: () => pool });
    const board = await pg.listLeaderboard({ nowIso });

    const boardQuery = queries.find((q) => q.sql.includes("FROM ratings"));
    expect(boardQuery?.sql).toMatch(/WHERE\s+expires_at\s*>\s*\$1/);
    expect(boardQuery?.params).toEqual([nowIso]);
    expect(board.items.map((r) => r.tweet_id)).toEqual(["2126661354790789301"]);
    expect(board.stats.total_rated).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// BLOCK 3: one absolute deadline across FxTwitter, Replies, model, DB, refund
// ---------------------------------------------------------------------------

describe("BLOCK-3: absolute pipeline deadline across every stage", () => {
  let storage: SqliteStorage | null = null;
  const now = new Date("2026-12-03T10:00:00Z");
  const dayKey = getDayKey(now);

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    clearInflightEntriesForTests();
    if (storage) {
      await storage.close();
      storage = null;
    }
  });

  function baseParams(tweetId: string, ip: string) {
    return {
      tweetId,
      ip,
      ownerToken: null,
      dailyLimit: 5,
      globalLimit: 100,
      probeLimit: 15,
      now,
    };
  }

  it("passes the same absolute deadline (start + 50s - DB reserve) to every upstream stage", async () => {
    storage = new SqliteStorage(":memory:");
    let fakeNow = 5_000_000;
    const seen: Record<string, number | undefined> = {};
    const replies: RepliesProvider = {
      name: "spy",
      isConfigured: () => true,
      async fetchReplies(_id, _limit, options) {
        seen.repliesTimeout = options?.timeoutMs;
        fakeNow += 4_000;
        return { source: "unavailable", reason: "mock", replies: [] };
      },
    };
    const tweetId = "2126661354790789401";
    await rateOrGetCachedTweet({
      ...baseParams(tweetId, "203.0.113.220"),
      storage,
      repliesProvider: replies,
      clock: () => fakeNow,
      deps: {
        fetchTweet: async (_id, options) => {
          seen.fxTimeout = options?.timeoutMs;
          fakeNow += 30_000;
          return makeTweet(tweetId);
        },
        rateTweet: async (args) => {
          seen.modelDeadline = args.deadlineMs;
          seen.modelBudget = args.timeoutBudgetMs;
          return makeVertexResult();
        },
      },
    });

    const upstreamDeadline = 5_000_000 + RATE_PIPELINE_BUDGET_MS - DB_FINALIZE_RESERVE_MS;
    expect(seen.fxTimeout).toBe(18_000);
    // Replies: min(10s, upstreamDeadline - (start + 30s)) = 10s
    expect(seen.repliesTimeout).toBe(10_000);
    expect(seen.modelDeadline).toBe(upstreamDeadline);
    // Model: upstream deadline minus the 34s already spent = 10s (< 38s cap)
    expect(seen.modelBudget).toBe(upstreamDeadline - (5_000_000 + 34_000));
    expect(seen.modelBudget).toBeLessThan(MODEL_CALL_TIMEOUT_MS);
  });

  it("skips Replies and fails the model step cleanly (refundable 503) when FxTwitter used up the budget", async () => {
    storage = new SqliteStorage(":memory:");
    let fakeNow = 7_000_000;
    const repliesSpy = vi.fn();
    const rateSpy = vi.fn();
    const err = await rateOrGetCachedTweet({
      ...baseParams("2126661354790789402", "203.0.113.221"),
      storage,
      repliesProvider: {
        name: "spy",
        isConfigured: () => true,
        fetchReplies: repliesSpy,
      },
      clock: () => fakeNow,
      deps: {
        fetchTweet: async () => {
          fakeNow += RATE_PIPELINE_BUDGET_MS - DB_FINALIZE_RESERVE_MS - 500;
          return makeTweet("2126661354790789402");
        },
        rateTweet: (args) => {
          rateSpy(args);
          return rateTweetWithVertex({
            ...args,
            geminiApiKey: "test-deadline-key",
            fetchImpl: (async () => modelResponse(JSON.stringify(VALID_MODEL_JSON))) as never,
          });
        },
      },
    }).catch((e: unknown) => e);

    expect(repliesSpy).not.toHaveBeenCalled();
    expect(err).toBeInstanceOf(VertexUnavailableError);
    expect((err as VertexUnavailableError).statusCode).toBe(503);
    expect(await storage.getDailyUsage(buildIpQuotaKey("203.0.113.221"), dayKey)).toBe(0);
    expect(await storage.getDailyUsage(GLOBAL_ANON_QUOTA_KEY, dayKey)).toBe(0);
  });

  type HangCase = {
    name: string;
    setup: (s: SqliteStorage) => {
      fetchTweet?: () => Promise<FetchedTweet>;
      replies?: RepliesProvider;
      rateTweet?: () => Promise<VertexRatingResult>;
    };
    expectError: new (...args: never[]) => Error;
    expectRefund: boolean;
  };

  const never = <T,>() => new Promise<T>(() => undefined);

  const cases: HangCase[] = [
    {
      name: "FxTwitter hangs",
      setup: () => ({ fetchTweet: () => never<FetchedTweet>() }),
      expectError: PipelineTimeoutError,
      expectRefund: true,
    },
    {
      name: "model hangs (ignores its own timeout)",
      setup: () => ({ rateTweet: () => never<VertexRatingResult>() }),
      expectError: PipelineTimeoutError,
      expectRefund: true,
    },
    {
      name: "DB write hangs",
      setup: (s) => {
        vi.spyOn(s, "saveRating").mockImplementation(() => never<void>());
        return {};
      },
      expectError: DatabaseTimeoutError,
      expectRefund: true,
    },
    {
      name: "DB write hangs AND the refund hangs",
      setup: (s) => {
        vi.spyOn(s, "saveRating").mockImplementation(() => never<void>());
        vi.spyOn(s, "releaseDailyQuota").mockImplementation(() => never<void>());
        return {};
      },
      expectError: DatabaseTimeoutError,
      expectRefund: false,
    },
  ];

  for (const c of cases) {
    it(`${c.name}: returns a clean 5xx error well before the 60s platform limit`, async () => {
      vi.useFakeTimers({ now: 10_000_000, toFake: ["setTimeout", "clearTimeout", "Date"] });
      storage = new SqliteStorage(":memory:");
      const overrides = c.setup(storage);
      const tweetId = "2126661354790789450";
      const ip = "203.0.113.230";
      const startedAt = Date.now();
      let endedAt = 0;

      const pending = rateOrGetCachedTweet({
        ...baseParams(tweetId, ip),
        storage,
        repliesProvider:
          overrides.replies ??
          ({
            name: "hang",
            isConfigured: () => true,
            fetchReplies: () => never<RepliesFetchResult>(),
          } satisfies RepliesProvider),
        deps: {
          fetchTweet: overrides.fetchTweet ?? (async () => makeTweet(tweetId)),
          rateTweet: overrides.rateTweet ?? (async () => makeVertexResult()),
        },
      }).then(
        () => {
          endedAt = Date.now();
          return null;
        },
        (e: unknown) => {
          endedAt = Date.now();
          return e;
        }
      );

      await vi.advanceTimersByTimeAsync(PLATFORM_MAX_DURATION_MS);
      const err = await pending;

      expect(err).toBeInstanceOf(c.expectError);
      expect((err as { statusCode?: number }).statusCode).toBe(503);
      const elapsed = endedAt - startedAt;
      expect(elapsed).toBeGreaterThan(0);
      expect(elapsed).toBeLessThanOrEqual(RATE_PIPELINE_BUDGET_MS + QUOTA_REFUND_TIMEOUT_MS);
      expect(elapsed).toBeLessThan(PLATFORM_MAX_DURATION_MS);

      vi.restoreAllMocks();
      const used = await storage.getDailyUsage(buildIpQuotaKey(ip), dayKey);
      expect(used).toBe(c.expectRefund ? 0 : 1);
    });
  }

  it("Replies hang degrades to 'unavailable' after its bound and the rating still completes in budget", async () => {
    vi.useFakeTimers({ now: 20_000_000, toFake: ["setTimeout", "clearTimeout", "Date"] });
    storage = new SqliteStorage(":memory:");
    const tweetId = "2126661354790789460";
    const seenSources: string[] = [];
    const startedAt = Date.now();
    let endedAt = 0;
    const pending = rateOrGetCachedTweet({
      ...baseParams(tweetId, "203.0.113.231"),
      storage,
      repliesProvider: {
        name: "hang",
        isConfigured: () => true,
        fetchReplies: () => never<RepliesFetchResult>(),
      },
      deps: {
        fetchTweet: async () => makeTweet(tweetId),
        rateTweet: async (args) => {
          seenSources.push(args.repliesResult.source);
          return makeVertexResult();
        },
      },
    }).then((r) => {
      endedAt = Date.now();
      return r;
    });
    await vi.advanceTimersByTimeAsync(PLATFORM_MAX_DURATION_MS);
    const result = await pending;
    expect(result.rating.grade).toBe("A");
    expect(seenSources).toEqual(["unavailable"]);
    expect(endedAt - startedAt).toBeLessThanOrEqual(10_000 + DB_WRITE_TIMEOUT_MS);
  });
});

// ---------------------------------------------------------------------------
// BLOCK 3: vertex retries never exceed the remaining budget
// ---------------------------------------------------------------------------

describe("BLOCK-3: vertex retry loop is capped by the absolute deadline", () => {
  const savedTimeout = AbortSignal.timeout;
  afterEach(() => {
    vi.restoreAllMocks();
    AbortSignal.timeout = savedTimeout;
  });

  function setup(deadlineOffsetMs: number, stepPerCallMs: number, statuses: number[]) {
    let fakeNow = 1_000_000;
    const requested: Array<{ at: number; ms: number }> = [];
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      requested.push({ at: fakeNow, ms });
      return new AbortController().signal;
    });
    const sleeps: number[] = [];
    let call = 0;
    const fetchImpl = vi.fn(async () => {
      fakeNow += stepPerCallMs;
      const status = statuses[Math.min(call, statuses.length - 1)];
      call += 1;
      return status === 200
        ? modelResponse(JSON.stringify(VALID_MODEL_JSON))
        : ({ status, ok: false, json: async () => ({}) } as unknown as Response);
    });
    const deadlineMs = fakeNow + deadlineOffsetMs;
    const run = () =>
      rateTweetWithVertex({
        tweet: makeTweet("2126661354790789501"),
        metrics: {
          likes: 1,
          bookmarks: 1,
          replies: 0,
          retweets: 0,
          views: 10,
          char_len: 500,
          estimated_read_mins: 1,
          bookmark_to_like_ratio: 1,
          reply_to_like_ratio: 0,
          engagement_rate_pct: 20,
        },
        repliesResult: { source: "unavailable", reason: "mock", replies: [] },
        filteredReplies: {
          substantive_replies: [],
          water_reply_count: 0,
          author_self_reply_count: 0,
          substantive_reply_count: 0,
        },
        geminiApiKey: "test-retry-key",
        fetchImpl: fetchImpl as never,
        timeoutBudgetMs: deadlineOffsetMs,
        deadlineMs,
        clock: () => fakeNow,
        sleepImpl: async (ms) => {
          sleeps.push(ms);
          fakeNow += ms;
        },
      });
    return { run, requested, sleeps, fetchImpl, deadlineMs, now: () => fakeNow };
  }

  it("never forces a 1s/3s attempt past the deadline: stops with 503 when remaining < minimum window", async () => {
    // 4.5s left after the first 503 -> backoff 2s + min 3s window does not fit.
    const ctx = setup(10_000, 5_500, [503, 200]);
    const err = await ctx.run().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VertexUnavailableError);
    expect((err as VertexUnavailableError).statusCode).toBe(503);
    expect(ctx.fetchImpl).toHaveBeenCalledTimes(1);
    expect(ctx.sleeps).toEqual([]);
    expect(ctx.now()).toBeLessThanOrEqual(ctx.deadlineMs);
  });

  it("every attempt timeout and backoff fits inside the remaining budget", async () => {
    const ctx = setup(20_000, 4_000, [503, 503, 200]);
    const result = await ctx.run();
    expect(result.normalized.grade).toBe("A");
    expect(ctx.fetchImpl).toHaveBeenCalledTimes(3);
    expect(ctx.sleeps).toEqual([2_000, 5_000]);
    for (const r of ctx.requested) {
      expect(r.ms).toBeGreaterThanOrEqual(MIN_MODEL_ATTEMPT_MS);
      expect(r.ms).toBeLessThanOrEqual(ctx.deadlineMs - r.at);
      expect(r.ms).toBeLessThanOrEqual(MODEL_CALL_TIMEOUT_MS);
    }
    expect(ctx.now()).toBeLessThanOrEqual(ctx.deadlineMs);
  });

  it("does not start a final attempt when the backoff would leave < MIN_MODEL_ATTEMPT_MS", async () => {
    // After attempt 2 (t=+4s+2s+4s=10s) only 2s remain -> no 5s backoff, no 3rd call.
    const ctx = setup(12_000, 4_000, [503, 503, 200]);
    const err = await ctx.run().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VertexUnavailableError);
    expect(ctx.fetchImpl).toHaveBeenCalledTimes(2);
    expect(ctx.sleeps).toEqual([2_000]);
    for (const r of ctx.requested) {
      expect(r.ms).toBeLessThanOrEqual(ctx.deadlineMs - r.at);
    }
    expect(ctx.now()).toBeLessThanOrEqual(ctx.deadlineMs);
  });
});

// ---------------------------------------------------------------------------
// BLOCK 4: .gitignore coverage (validated in a throwaway temp repo)
// ---------------------------------------------------------------------------

describe("BLOCK-4: .gitignore ignores secrets/build/db sidecars and keeps .env.example", () => {
  it("matches every required path and re-includes the redacted templates", () => {
    const projectRoot = path.resolve(__dirname, "../../../..");
    const hadGitBefore = fs.existsSync(path.join(projectRoot, ".git"));
    const gitignore = fs.readFileSync(path.join(projectRoot, ".gitignore"), "utf8");
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "xwr-gitignore-"));
    try {
      fs.writeFileSync(path.join(tmp, ".gitignore"), gitignore);
      execFileSync("git", ["init", "-q"], { cwd: tmp });
      const check = (p: string): boolean => {
        try {
          execFileSync("git", ["check-ignore", "-q", "--no-index", p], { cwd: tmp });
          return true;
        } catch {
          return false;
        }
      };

      const mustIgnore = [
        "web/tsconfig.tsbuildinfo",
        "extension/tsconfig.tsbuildinfo",
        "tsconfig.tsbuildinfo",
        ".envrc",
        ".envrc.local",
        "web/.envrc",
        "web/.envrc.private",
        ".env",
        ".env.local",
        "web/.env.local",
        "web/.env.production",
        "worthread.sqlite-wal",
        "worthread.sqlite-shm",
        "worthread.sqlite3-wal",
        "worthread.sqlite3-shm",
        "worthread.sqlite-journal",
        "worthread.sqlite3-journal",
        "tmp/worthread.db-wal",
        "tmp/worthread.db-shm",
        "tmp/worthread.db-journal",
        "web/worthread.db",
        "web/data/worthread.db",
        "x-worth-read-extension-v1.0.0.zip",
      ];
      const mustKeep = [
        ".env.example",
        "web/.env.example",
        "extension/.env.example",
        "web/src/lib/db.ts",
        "extension/manifest.json",
      ];
      for (const p of mustIgnore) expect(check(p), `should ignore ${p}`).toBe(true);
      for (const p of mustKeep) expect(check(p), `should keep ${p}`).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    // The temp repo is cleaned up and never alters projectRoot/.git state.
    expect(fs.existsSync(tmp)).toBe(false);
    expect(fs.existsSync(path.join(projectRoot, ".git"))).toBe(hadGitBefore);
  });
});
