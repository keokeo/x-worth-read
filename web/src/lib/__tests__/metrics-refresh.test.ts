import fs from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as refreshRoutePost } from "@/app/api/metrics/refresh/route";
import { POST as batchPost } from "@/app/api/ratings/batch/route";
import { RatingCard, formatRelativeUpdatedTime } from "@/components/RatingCard";
import { computeScore, SCORING_VERSION } from "../../shared/scoring";
import {
  PostgresStorage,
  SqliteStorage,
  type PgClientLike,
  type PgPoolLike,
} from "../db";
import { TweetNotFoundError, UpstreamFetchError } from "../fxtwitter";
import {
  clearMetricsRefreshStateForTests,
  METRICS_AUTO_REFRESH_MAX_ITEMS,
  METRICS_AUTO_REFRESH_TTL_MS,
  METRICS_MANUAL_COOLDOWN_MS,
  MetricsRefreshRateLimitError,
  RatingNotFoundError,
  refreshSingleTweetMetrics,
  refreshStaleMetricsBatch,
  scheduleBackgroundMetricsRefresh,
} from "../metrics-refresh";
import { buildIpQuotaKey, ClientIpUnavailableError, GLOBAL_ANON_QUOTA_KEY } from "../ratelimit";
import type { FetchedTweet, RatingRecord } from "../types";
import { toWireRecord } from "../wire";
import {
  validateBatchRatingsResponse as v11ValidateBatch,
  validateRatingRecord as v11ValidateRecord,
} from "./fixtures/v11-client/security";

function makeRecord(
  tweetId: string,
  overrides: Partial<RatingRecord> = {}
): RatingRecord {
  const score = computeScore({
    parts: { evidence: 34, density: 30, honesty: 21 },
  });
  return {
    tweet_id: tweetId,
    url: `https://x.com/tester/status/${tweetId}`,
    author_name: "Tester",
    author_handle: "tester",
    author_avatar: null,
    title: `测试长文 ${tweetId.slice(-4)}`,
    is_article: true,
    char_len: 3300,
    estimated_read_mins: 6,
    metrics: {
      likes: 100,
      bookmarks: 50,
      replies: 10,
      retweets: 20,
      views: 5000,
      char_len: 3300,
      estimated_read_mins: 6,
      bookmark_to_like_ratio: 0.5,
      reply_to_like_ratio: 0.1,
      engagement_rate_pct: 3.6,
    },
    scoring_version: SCORING_VERSION,
    grade: score.grade,
    total_score: score.total_score,
    breakdown: score.breakdown,
    penalties: [],
    penalty_total: 0,
    tags: ["实战", "架构"],
    verdict: "一手硬核拆解，值得精读",
    unique_value: "给出完整参数与避坑复盘",
    model: "gemini-4-hydrogen",
    usage: null,
    rated_at: "2026-12-01T00:00:00.000Z",
    expires_at: "2026-12-31T00:00:00.000Z",
    metrics_updated_at: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeFetchedTweet(
  tweetId: string,
  metrics: Partial<FetchedTweet["metrics"]> = {}
): FetchedTweet {
  return {
    tweet_id: tweetId,
    url: `https://x.com/tester/status/${tweetId}`,
    author_name: "Tester",
    author_handle: "tester",
    author_avatar: null,
    title: `测试长文 ${tweetId.slice(-4)}`,
    content: "正文".repeat(1200),
    is_article: true,
    created_at: "2026-12-01T00:00:00.000Z",
    metrics: {
      likes: 420,
      bookmarks: 315,
      replies: 21,
      retweets: 84,
      views: 21000,
      ...metrics,
    },
  };
}

describe("DB layer: metrics_updated_at migration, atomic updateRatingMetrics, and listStaleMetricsTweetIds", () => {
  let storage: SqliteStorage;

  beforeEach(() => {
    clearMetricsRefreshStateForTests();
    storage = new SqliteStorage(":memory:");
  });

  afterEach(async () => {
    clearMetricsRefreshStateForTests();
    await storage.close();
  });

  const rawDb = () =>
    (
      storage as unknown as {
        db: {
          exec(sql: string): void;
          prepare(sql: string): {
            get(...a: unknown[]): unknown;
            all(...a: unknown[]): unknown[];
            run(...a: unknown[]): unknown;
          };
        };
      }
    ).db;

  it("updateRatingMetrics atomically updates ONLY metrics_json and metrics_updated_at without touching scores, penalties, char_len, rated_at, or expires_at", async () => {
    const tweetId = "2126661354790799001";
    const initial = makeRecord(tweetId, {
      rated_at: "2026-11-01T00:00:00.000Z",
      expires_at: "2026-12-01T00:00:00.000Z", // expired for /api/rate cache, still on public leaderboard
      metrics_updated_at: "2026-11-01T00:00:00.000Z",
    });
    await storage.saveRating(initial);

    const beforeRow = rawDb()
      .prepare(`SELECT * FROM ratings WHERE tweet_id = ?`)
      .get(tweetId) as Record<string, unknown>;

    const refreshedAt = "2026-12-07T12:00:00.000Z";
    const updated = await storage.updateRatingMetrics(
      tweetId,
      { likes: 500, bookmarks: 250, replies: 50, retweets: 100, views: 10000 },
      refreshedAt
    );

    expect(updated).not.toBeNull();
    expect(updated!.metrics).toEqual({
      likes: 500,
      bookmarks: 250,
      replies: 50,
      retweets: 100,
      views: 10000,
      char_len: 3300,
      estimated_read_mins: 6,
      bookmark_to_like_ratio: 0.5,
      reply_to_like_ratio: 0.1,
      engagement_rate_pct: 9,
    });
    expect(updated!.metrics_updated_at).toBe(refreshedAt);

    const afterRow = rawDb()
      .prepare(`SELECT * FROM ratings WHERE tweet_id = ?`)
      .get(tweetId) as Record<string, unknown>;

    // Only metrics_json and metrics_updated_at may change.
    for (const key of Object.keys(beforeRow)) {
      if (key === "metrics_json" || key === "metrics_updated_at") {
        expect(afterRow[key], key).not.toEqual(beforeRow[key]);
      } else {
        expect(afterRow[key], `immutable column ${key}`).toEqual(beforeRow[key]);
      }
    }
    expect(afterRow.total_score).toBe(initial.total_score);
    expect(afterRow.grade).toBe(initial.grade);
    expect(afterRow.scoring_version).toBe(SCORING_VERSION);
    expect(afterRow.rated_at).toBe(initial.rated_at);
    expect(afterRow.expires_at).toBe(initial.expires_at);
    expect(afterRow.is_article).toBe(1);
    expect(afterRow.char_len).toBe(3300);
    expect(afterRow.estimated_read_mins).toBe(6);
  });

  it("migrates legacy SQLite tables lacking metrics_updated_at and falls back to rated_at when NULL", async () => {
    const tmpDir = fs.mkdtempSync(path.join(process.cwd(), ".tmp-metrics-mig-"));
    const dbFile = path.join(tmpDir, "legacy.db");
    try {
      const proc = process as unknown as {
        getBuiltinModule: (id: string) => {
          DatabaseSync: new (p: string) => {
            exec(sql: string): void;
            prepare(sql: string): { run(...a: unknown[]): unknown };
            close(): void;
          };
        };
      };
      const raw = new (proc.getBuiltinModule("node:sqlite").DatabaseSync)(dbFile);
      raw.exec(`
        CREATE TABLE ratings (
          tweet_id TEXT PRIMARY KEY,
          url TEXT NOT NULL,
          author_name TEXT NOT NULL,
          author_handle TEXT NOT NULL,
          author_avatar TEXT,
          title TEXT NOT NULL,
          is_article INTEGER NOT NULL,
          char_len INTEGER NOT NULL,
          estimated_read_mins INTEGER NOT NULL,
          metrics_json TEXT NOT NULL,
          grade TEXT NOT NULL,
          total_score INTEGER NOT NULL,
          content_45 INTEGER NOT NULL,
          replies_35 INTEGER NOT NULL,
          metrics_20 INTEGER NOT NULL,
          tags_json TEXT NOT NULL,
          verdict TEXT NOT NULL,
          reply_sentiment TEXT NOT NULL,
          unique_value TEXT NOT NULL,
          replies_source TEXT NOT NULL,
          replies_notice TEXT,
          water_reply_count INTEGER NOT NULL DEFAULT 0,
          substantive_reply_count INTEGER NOT NULL DEFAULT 0,
          model TEXT NOT NULL,
          usage_json TEXT,
          rated_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          penalties_json TEXT,
          scoring_version INTEGER,
          content_parts_json TEXT
        );
      `);
      raw
        .prepare(
          `INSERT INTO ratings (tweet_id, url, author_name, author_handle, author_avatar, title, is_article,
            char_len, estimated_read_mins, metrics_json, grade, total_score, content_45, replies_35, metrics_20,
            tags_json, verdict, reply_sentiment, unique_value, replies_source, replies_notice, water_reply_count,
            substantive_reply_count, model, usage_json, rated_at, expires_at, penalties_json, scoring_version, content_parts_json)
           VALUES ('2126661354790799010', 'https://x.com/legacy/status/2126661354790799010', 'Legacy', 'legacy', NULL,
            '旧表长文', 1, 2500, 5, '{"likes":10,"bookmarks":5,"replies":1,"retweets":2,"views":500,"char_len":2500,"estimated_read_mins":5,"bookmark_to_like_ratio":0.5,"reply_to_like_ratio":0.1,"engagement_rate_pct":3.6}',
            'S', 85, 45, 35, 5, '["旧库"]', '旧判词', 'v1.2 起改为纯正文评分，不再评估评论区与互动', '旧干货',
            'unavailable', NULL, 0, 0, 'gemini-4-hydrogen', NULL, '2026-12-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z',
            '[]', 2, '{"evidence":34,"density":30,"honesty":21}')`
        )
        .run();
      raw.close();

      const migrated = new SqliteStorage(dbFile);
      try {
        const loaded = await migrated.getRatingById("2126661354790799010");
        expect(loaded).not.toBeNull();
        expect(loaded!.metrics_updated_at).toBe("2026-12-01T00:00:00.000Z");

        const staleIds = await migrated.listStaleMetricsTweetIds("2026-12-07T00:00:00.000Z", 5);
        expect(staleIds).toEqual(["2126661354790799010"]);
      } finally {
        await migrated.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("listStaleMetricsTweetIds orders by COALESCE(metrics_updated_at, rated_at) ASC and skips non-articles & fresh rows", async () => {
    await storage.saveRating(
      makeRecord("2126661354790799101", {
        rated_at: "2026-12-07T02:00:00.000Z",
        metrics_updated_at: "2026-12-07T02:00:00.000Z",
      })
    );
    await storage.saveRating(
      makeRecord("2126661354790799102", {
        rated_at: "2026-12-07T01:00:00.000Z",
        metrics_updated_at: "2026-12-07T01:00:00.000Z",
      })
    );
    await storage.saveRating(
      makeRecord("2126661354790799103", {
        rated_at: "2026-12-07T10:00:00.000Z",
        metrics_updated_at: "2026-12-07T10:00:00.000Z", // fresh
      })
    );
    await storage.saveRating(
      makeRecord("2126661354790799104", {
        is_article: false,
        rated_at: "2026-12-01T00:00:00.000Z",
        metrics_updated_at: "2026-12-01T00:00:00.000Z",
      })
    );
    // Simulate legacy row with NULL metrics_updated_at (oldest by rated_at)
    await storage.saveRating(
      makeRecord("2126661354790799105", {
        rated_at: "2026-12-06T20:00:00.000Z",
      })
    );
    rawDb()
      .prepare(`UPDATE ratings SET metrics_updated_at = NULL WHERE tweet_id = ?`)
      .run("2126661354790799105");

    const staleBefore = "2026-12-07T06:00:00.000Z";
    const ids = await storage.listStaleMetricsTweetIds(staleBefore, 10);
    expect(ids).toEqual([
      "2126661354790799105",
      "2126661354790799102",
      "2126661354790799101",
    ]);

    expect(await storage.listStaleMetricsTweetIds(staleBefore, 2)).toEqual([
      "2126661354790799105",
      "2126661354790799102",
    ]);
  });

  it("PostgresStorage aligns schema migration, atomic FOR UPDATE metrics update, snapshot invalidation, and stale query", async () => {
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    const tweetId = "2126661354790799201";
    const storedRow = {
      tweet_id: tweetId,
      url: `https://x.com/pg/status/${tweetId}`,
      author_name: "PG",
      author_handle: "pg",
      author_avatar: null,
      title: "PG 测试长文",
      is_article: true,
      char_len: 2200,
      estimated_read_mins: 4,
      metrics_json: JSON.stringify(makeRecord(tweetId).metrics),
      grade: "S",
      total_score: 85,
      content_45: 45,
      replies_35: 35,
      metrics_20: 5,
      tags_json: JSON.stringify(["架构"]),
      verdict: "好文",
      reply_sentiment: "v1.2 起改为纯正文评分，不再评估评论区与互动",
      unique_value: "干货",
      replies_source: "unavailable",
      replies_notice: null,
      water_reply_count: 0,
      substantive_reply_count: 0,
      model: "gemini-4-hydrogen",
      usage_json: null,
      rated_at: "2026-12-01T00:00:00.000Z",
      expires_at: "2026-12-31T00:00:00.000Z",
      penalties_json: "[]",
      scoring_version: 2,
      content_parts_json: JSON.stringify({ evidence: 34, density: 30, honesty: 21 }),
      metrics_updated_at: null as string | null,
    };

    const runQuery = async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      if (sql.includes("UPDATE ratings SET metrics_json = $1, metrics_updated_at = $2")) {
        storedRow.metrics_json = String(params?.[0]);
        storedRow.metrics_updated_at = String(params?.[1]);
        return { rows: [] };
      }
      if (sql.includes("SELECT * FROM ratings")) {
        return { rows: [{ ...storedRow }] };
      }
      return { rows: [] };
    };

    const fakePool: PgPoolLike = {
      query: runQuery as PgPoolLike["query"],
      connect: async (): Promise<PgClientLike> => ({
        query: runQuery as PgClientLike["query"],
        release: () => undefined,
      }),
      end: async () => undefined,
    };

    const pg = new PostgresStorage("postgres://fake/db", {
      poolFactory: () => fakePool,
      leaderboardCacheTtlMs: 60_000,
    });

    // Warm leaderboard snapshot
    const board1 = await pg.listLeaderboard();
    expect(board1.items[0].metrics.likes).toBe(100);
    expect(board1.items[0].metrics_updated_at).toBe("2026-12-01T00:00:00.000Z");

    // Verify schema init includes ADD COLUMN IF NOT EXISTS metrics_updated_at TEXT
    expect(
      queries.some((q) =>
        q.sql.includes("ALTER TABLE ratings ADD COLUMN IF NOT EXISTS metrics_updated_at TEXT")
      )
    ).toBe(true);

    // Update metrics via PostgresStorage
    const updated = await pg.updateRatingMetrics(
      tweetId,
      { likes: 888, bookmarks: 444, replies: 22, retweets: 33, views: 12000 },
      "2026-12-07T12:00:00.000Z"
    );
    expect(updated?.metrics.likes).toBe(888);
    expect(updated?.metrics.char_len).toBe(3300); // preserved from existing metrics_json
    expect(updated?.total_score).toBe(85);

    const updateQuery = queries.find((q) => q.sql.includes("UPDATE ratings SET"));
    expect(updateQuery?.sql).toBe(
      "UPDATE ratings SET metrics_json = $1, metrics_updated_at = $2 WHERE tweet_id = $3 AND is_article = TRUE"
    );

    // Leaderboard snapshot must have been invalidated
    const board2 = await pg.listLeaderboard();
    expect(board2.items[0].metrics.likes).toBe(888);
    expect(board2.items[0].metrics_updated_at).toBe("2026-12-07T12:00:00.000Z");

    // Stale query SQL alignment
    const stale = await pg.listStaleMetricsTweetIds("2026-12-07T06:00:00.000Z", 3);
    expect(stale).toEqual([tweetId]);
    expect(
      queries.some(
        (q) =>
          q.sql.includes("COALESCE(metrics_updated_at, rated_at) <= $1") &&
          q.sql.includes("ORDER BY COALESCE(metrics_updated_at, rated_at) ASC")
      )
    ).toBe(true);
  });
});

describe("Auto background refresh: 6h threshold, max 3 items, concurrency <= 2, single-flight, and silent degradation", () => {
  let storage: SqliteStorage;

  beforeEach(() => {
    clearMetricsRefreshStateForTests();
    storage = new SqliteStorage(":memory:");
  });

  afterEach(async () => {
    clearMetricsRefreshStateForTests();
    await storage.close();
  });

  it("refreshes only >6h stale records, caps at 3 oldest per batch, respects concurrency <= 2, and leaves scores intact", async () => {
    const nowMs = Date.parse("2026-12-07T12:00:00.000Z");
    const isoOffset = (hoursAgo: number) =>
      new Date(nowMs - hoursAgo * 60 * 60 * 1000).toISOString();

    // 5 stale rows (>6h) + 1 fresh row (5.5h ago)
    const staleSpecs = [
      ["2126661354790799301", 24], // oldest #1
      ["2126661354790799302", 18], // oldest #2
      ["2126661354790799303", 12], // oldest #3
      ["2126661354790799304", 9], // stale #4 (must NOT be refreshed in this batch)
      ["2126661354790799305", 7], // stale #5 (must NOT be refreshed in this batch)
    ] as const;

    for (const [id, hoursAgo] of staleSpecs) {
      await storage.saveRating(
        makeRecord(id, {
          rated_at: isoOffset(hoursAgo),
          metrics_updated_at: isoOffset(hoursAgo),
        })
      );
    }
    // Fresh row: 5.5 hours ago (< 6h threshold)
    await storage.saveRating(
      makeRecord("2126661354790799306", {
        rated_at: isoOffset(5.5),
        metrics_updated_at: isoOffset(5.5),
      })
    );

    let inFlight = 0;
    let peakConcurrency = 0;
    const fetchedIds: string[] = [];

    const fetchTweet = vi.fn(async (tweetId: string) => {
      inFlight += 1;
      peakConcurrency = Math.max(peakConcurrency, inFlight);
      fetchedIds.push(tweetId);
      await new Promise((r) => setTimeout(r, 20));
      inFlight -= 1;
      return makeFetchedTweet(tweetId, { likes: 999, bookmarks: 555, views: 33333 });
    });

    // Launch 4 concurrent auto-refresh calls -> single-flight must run only ONCE
    const results = await Promise.all([
      refreshStaleMetricsBatch({ storage, fetchTweet, clock: () => nowMs }),
      refreshStaleMetricsBatch({ storage, fetchTweet, clock: () => nowMs }),
      refreshStaleMetricsBatch({ storage, fetchTweet, clock: () => nowMs }),
      refreshStaleMetricsBatch({ storage, fetchTweet, clock: () => nowMs }),
    ]);

    expect(METRICS_AUTO_REFRESH_TTL_MS).toBe(6 * 60 * 60 * 1000);
    expect(METRICS_AUTO_REFRESH_MAX_ITEMS).toBe(3);
    expect(fetchTweet).toHaveBeenCalledTimes(3);
    expect(peakConcurrency).toBeLessThanOrEqual(2);
    expect(fetchedIds.sort()).toEqual([
      "2126661354790799301",
      "2126661354790799302",
      "2126661354790799303",
    ]);
    for (const r of results) {
      expect(r.attempted).toBe(3);
      expect(r.updated).toBe(3);
      expect(r.failed).toBe(0);
    }

    // Updated rows have new metrics & timestamp, unchanged score
    const r1 = await storage.getRatingById("2126661354790799301");
    expect(r1!.metrics.likes).toBe(999);
    expect(r1!.metrics.bookmarks).toBe(555);
    expect(r1!.metrics.views).toBe(33333);
    expect(r1!.metrics_updated_at).toBe("2026-12-07T12:00:00.000Z");
    expect(r1!.total_score).toBe(85);

    // 4th stale row and fresh row were untouched
    const r4 = await storage.getRatingById("2126661354790799304");
    const r6 = await storage.getRatingById("2126661354790799306");
    expect(r4!.metrics.likes).toBe(100);
    expect(r6!.metrics.likes).toBe(100);
  });

  it("silently degrades on FxTwitter 404/502/timeout and backs off failed tweets so other articles still refresh", async () => {
    const nowMs = Date.parse("2026-12-07T12:00:00.000Z");
    const oldIso = "2026-12-06T00:00:00.000Z";
    await storage.saveRating(makeRecord("2126661354790799401", { rated_at: oldIso, metrics_updated_at: oldIso }));
    await storage.saveRating(makeRecord("2126661354790799402", { rated_at: oldIso, metrics_updated_at: oldIso }));
    await storage.saveRating(makeRecord("2126661354790799403", { rated_at: oldIso, metrics_updated_at: oldIso }));

    const fetchTweet = vi.fn(async (tweetId: string) => {
      if (tweetId === "2126661354790799401") throw new TweetNotFoundError();
      if (tweetId === "2126661354790799402") throw new UpstreamFetchError("boom", 502);
      return makeFetchedTweet(tweetId, { likes: 777, bookmarks: 222, views: 8888 });
    });

    const res1 = await refreshStaleMetricsBatch({
      storage,
      fetchTweet,
      clock: () => nowMs,
    });
    expect(res1.attempted).toBe(3);
    expect(res1.updated).toBe(1);
    expect(res1.failed).toBe(2);
    expect(res1.refreshedIds).toEqual(["2126661354790799403"]);

    // Subsequent batch immediately after skips the backed-off failed tweets (0 wasted FxTwitter calls)
    const res2 = await refreshStaleMetricsBatch({
      storage,
      fetchTweet,
      clock: () => nowMs + 60_000,
    });
    expect(res2.attempted).toBe(0);
    expect(fetchTweet).toHaveBeenCalledTimes(3);
  });

  it("scheduleBackgroundMetricsRefresh schedules via after() non-blockingly and obeys trigger cooldown", async () => {
    const scheduled: Array<() => void | Promise<void>> = [];
    const nowMs = Date.parse("2026-12-07T12:00:00.000Z");
    await storage.saveRating(
      makeRecord("2126661354790799501", {
        rated_at: "2026-12-06T00:00:00.000Z",
        metrics_updated_at: "2026-12-06T00:00:00.000Z",
      })
    );
    const fetchTweet = vi.fn(async (id: string) =>
      makeFetchedTweet(id, { likes: 321, bookmarks: 123, views: 6543 })
    );

    const first = scheduleBackgroundMetricsRefresh({
      storage,
      fetchTweet,
      totalRated: 1,
      clock: () => nowMs,
      scheduleAfter: (fn) => scheduled.push(fn),
    });
    // Second call within cooldown window is throttled
    const second = scheduleBackgroundMetricsRefresh({
      storage,
      fetchTweet,
      totalRated: 1,
      clock: () => nowMs + 5_000,
      scheduleAfter: (fn) => scheduled.push(fn),
    });

    expect(first).toBe(true);
    expect(second).toBe(false);
    expect(scheduled).toHaveLength(1);
    expect(fetchTweet).not.toHaveBeenCalled(); // non-blocking until after() runs

    await scheduled[0]();
    expect(fetchTweet).toHaveBeenCalledTimes(1);
    const updated = await storage.getRatingById("2126661354790799501");
    expect(updated!.metrics.likes).toBe(321);
  });
});

describe("Manual single-article refresh: 15m cooldown, single-flight, fail-closed IP, rate limits, and route handler", () => {
  let storage: SqliteStorage;
  let prevDb: unknown;

  beforeEach(() => {
    clearMetricsRefreshStateForTests();
    prevDb = (globalThis as { __xWorthReadDb?: unknown }).__xWorthReadDb;
    storage = new SqliteStorage(":memory:");
    (globalThis as { __xWorthReadDb?: unknown }).__xWorthReadDb = storage;
  });

  afterEach(async () => {
    clearMetricsRefreshStateForTests();
    (globalThis as { __xWorthReadDb?: unknown }).__xWorthReadDb = prevDb;
    await storage.close();
  });

  it("enforces 15-minute per-article cooldown (refreshed: false, 0 FxTwitter calls) and refreshes cleanly once expired", async () => {
    expect(METRICS_MANUAL_COOLDOWN_MS).toBe(15 * 60 * 1000);
    const tweetId = "2126661354790799601";
    const baseMs = Date.parse("2026-12-07T12:00:00.000Z");
    await storage.saveRating(
      makeRecord(tweetId, {
        rated_at: new Date(baseMs).toISOString(),
        metrics_updated_at: new Date(baseMs).toISOString(),
      })
    );

    const fetchTweet = vi.fn(async (id: string) =>
      makeFetchedTweet(id, { likes: 600, bookmarks: 300, views: 15000 })
    );

    // 5 minutes later -> inside 15m cooldown
    const coolRes = await refreshSingleTweetMetrics({
      tweetId,
      ip: "203.0.113.10",
      ownerToken: null,
      storage,
      fetchTweet,
      clock: () => baseMs + 5 * 60 * 1000,
    });
    expect(coolRes.refreshed).toBe(false);
    expect(coolRes.reason).toBe("cooldown");
    expect(coolRes.cooldown_remaining_sec).toBe(600);
    expect(coolRes.metrics.likes).toBe(100);
    expect(fetchTweet).not.toHaveBeenCalled();

    // 15 minutes + 1s later -> allowed, fetches FxTwitter and persists
    const freshTimeMs = baseMs + 15 * 60 * 1000 + 1_000;
    const okRes = await refreshSingleTweetMetrics({
      tweetId,
      ip: "203.0.113.10",
      ownerToken: null,
      storage,
      fetchTweet,
      clock: () => freshTimeMs,
    });
    expect(okRes.refreshed).toBe(true);
    expect(okRes.metrics.likes).toBe(600);
    expect(okRes.metrics.bookmarks).toBe(300);
    expect(okRes.metrics.views).toBe(15000);
    expect(okRes.metrics_updated_at).toBe(new Date(freshTimeMs).toISOString());
    expect(fetchTweet).toHaveBeenCalledTimes(1);

    // Never consumes /api/rate's daily AI rating quota
    const dayKey = "2026-12-07";
    expect(await storage.getDailyUsage(buildIpQuotaKey("203.0.113.10"), dayKey)).toBe(0);
    expect(await storage.getDailyUsage(GLOBAL_ANON_QUOTA_KEY, dayKey)).toBe(0);
  });

  it("deduplicates concurrent manual refreshes on the same tweetId via single-flight", async () => {
    const tweetId = "2126661354790799602";
    const nowMs = Date.parse("2026-12-07T12:00:00.000Z");
    await storage.saveRating(
      makeRecord(tweetId, {
        rated_at: "2026-12-06T00:00:00.000Z",
        metrics_updated_at: "2026-12-06T00:00:00.000Z",
      })
    );

    const fetchTweet = vi.fn(async (id: string) => {
      await new Promise((r) => setTimeout(r, 30));
      return makeFetchedTweet(id, { likes: 456, bookmarks: 234, views: 9876 });
    });

    const results = await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        refreshSingleTweetMetrics({
          tweetId,
          ip: `203.0.113.${20 + i}`,
          ownerToken: null,
          storage,
          fetchTweet,
          clock: () => nowMs,
        })
      )
    );

    expect(fetchTweet).toHaveBeenCalledTimes(1);
    for (const r of results) {
      expect(r.refreshed).toBe(true);
      expect(r.metrics.likes).toBe(456);
    }
  });

  it("enforces fail-closed IP check, per-IP/global rate limits, owner bypass, and rejects unrated tweets", async () => {
    const nowMs = Date.parse("2026-12-07T12:00:00.000Z");
    const oldIso = "2026-12-06T00:00:00.000Z";
    const ids = [
      "2126661354790799701",
      "2126661354790799702",
      "2126661354790799703",
      "2126661354790799704",
    ];
    for (const id of ids) {
      await storage.saveRating(
        makeRecord(id, { rated_at: oldIso, metrics_updated_at: oldIso })
      );
    }
    const fetchTweet = vi.fn(async (id: string) => makeFetchedTweet(id));

    // Missing IP for anonymous caller fails closed with ClientIpUnavailableError (503)
    await expect(
      refreshSingleTweetMetrics({
        tweetId: ids[0],
        ip: null,
        ownerToken: null,
        storage,
        fetchTweet,
        clock: () => nowMs,
      })
    ).rejects.toBeInstanceOf(ClientIpUnavailableError);
    expect(fetchTweet).not.toHaveBeenCalled();

    // Unrated tweet returns 404 RatingNotFoundError without calling FxTwitter
    await expect(
      refreshSingleTweetMetrics({
        tweetId: "2126661354790799999",
        ip: "203.0.113.55",
        ownerToken: null,
        storage,
        fetchTweet,
        clock: () => nowMs,
      })
    ).rejects.toBeInstanceOf(RatingNotFoundError);
    expect(fetchTweet).not.toHaveBeenCalled();

    // Per-IP minute cap = 2: first 2 succeed, 3rd rejected with 429
    await refreshSingleTweetMetrics({
      tweetId: ids[0],
      ip: "203.0.113.55",
      ownerToken: null,
      storage,
      fetchTweet,
      clock: () => nowMs,
      ipMinuteLimit: 2,
      ipDailyLimit: 10,
      globalDailyLimit: 100,
    });
    await refreshSingleTweetMetrics({
      tweetId: ids[1],
      ip: "::ffff:203.0.113.55", // same normalized IP bucket
      ownerToken: null,
      storage,
      fetchTweet,
      clock: () => nowMs,
      ipMinuteLimit: 2,
      ipDailyLimit: 10,
      globalDailyLimit: 100,
    });
    await expect(
      refreshSingleTweetMetrics({
        tweetId: ids[2],
        ip: "203.0.113.55",
        ownerToken: null,
        storage,
        fetchTweet,
        clock: () => nowMs,
        ipMinuteLimit: 2,
        ipDailyLimit: 10,
        globalDailyLimit: 100,
      })
    ).rejects.toBeInstanceOf(MetricsRefreshRateLimitError);
    expect(fetchTweet).toHaveBeenCalledTimes(2);

    // Owner token bypasses rate limit and missing IP
    const ownerRes = await refreshSingleTweetMetrics({
      tweetId: ids[3],
      ip: null,
      ownerToken: "secret-owner",
      expectedOwnerToken: "secret-owner",
      storage,
      fetchTweet,
      clock: () => nowMs,
      ipMinuteLimit: 1,
    });
    expect(ownerRes.refreshed).toBe(true);
    expect(fetchTweet).toHaveBeenCalledTimes(3);
  });

  it("POST /api/metrics/refresh validates Content-Type, JSON, strict tweetId regex, and serves cooldown response", async () => {
    const badMedia = await refreshRoutePost(
      new Request("http://localhost:3000/api/metrics/refresh", {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: "{}",
      })
    );
    expect(badMedia.status).toBe(415);

    const badTweetId = await refreshRoutePost(
      new Request("http://localhost:3000/api/metrics/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tweetId: "https://x.com/foo/status/123" }),
      })
    );
    expect(badTweetId.status).toBe(400);

    const notFound = await refreshRoutePost(
      new Request("http://localhost:3000/api/metrics/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tweetId: "2126661354790799888" }),
      })
    );
    expect(notFound.status).toBe(404);

    // Freshly updated record returns 200 with refreshed: false (cooldown) without network call
    const tweetId = "2126661354790799889";
    const nowIso = new Date().toISOString();
    await storage.saveRating(
      makeRecord(tweetId, { rated_at: nowIso, metrics_updated_at: nowIso })
    );

    const coolRes = await refreshRoutePost(
      new Request("http://localhost:3000/api/metrics/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tweetId }),
      })
    );
    expect(coolRes.status).toBe(200);
    const coolJson = await coolRes.json();
    expect(coolJson.refreshed).toBe(false);
    expect(coolJson.reason).toBe("cooldown");
    expect(coolJson.tweet_id).toBe(tweetId);
  });
});

describe("Security redlines, wire compatibility, and UI rendering", () => {
  it("metrics-refresh.ts never imports vertex/AI scoring or references twitterapi.io", () => {
    const src = fs.readFileSync(
      path.join(process.cwd(), "src/lib/metrics-refresh.ts"),
      "utf8"
    );
    expect(src.toLowerCase()).not.toContain("twitterapi");
    expect(src).not.toContain("./vertex");
    expect(src).not.toContain("rateTweetWithVertex");
    expect(src).not.toContain("rate-service");
  });

  it("wire records with metrics_updated_at remain 100% compatible with frozen v1.1 extension validator and /api/ratings/batch", async () => {
    const storage = new SqliteStorage(":memory:");
    const prevDb = (globalThis as { __xWorthReadDb?: unknown }).__xWorthReadDb;
    (globalThis as { __xWorthReadDb?: unknown }).__xWorthReadDb = storage;
    try {
      const tweetId = "2126661354790799901";
      await storage.saveRating(makeRecord(tweetId));
      await storage.updateRatingMetrics(
        tweetId,
        { likes: 777, bookmarks: 333, replies: 19, retweets: 45, views: 18000 },
        "2026-12-07T12:30:00.000Z"
      );

      const batchRes = await batchPost(
        new Request("http://localhost:3000/api/ratings/batch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ tweet_ids: [tweetId] }),
        })
      );
      expect(batchRes.status).toBe(200);
      const batchJson = await batchRes.json();
      expect(batchJson.ratings[tweetId].metrics_updated_at).toBe("2026-12-07T12:30:00.000Z");
      expect(batchJson.ratings[tweetId].metrics.likes).toBe(777);

      const v11Batch = v11ValidateBatch(batchJson);
      expect(v11Batch?.[tweetId]).not.toBeNull();
      expect(v11Batch?.[tweetId]?.total_score).toBe(85);
      expect(v11Batch?.[tweetId]?.metrics.likes).toBe(777);

      const wire = JSON.parse(
        JSON.stringify(toWireRecord((await storage.getRatingById(tweetId))!))
      );
      expect(v11ValidateRecord(wire)?.total_score).toBe(85);
    } finally {
      (globalThis as { __xWorthReadDb?: unknown }).__xWorthReadDb = prevDb;
      await storage.close();
    }
  });

  it("RatingCard displays metrics freshness, fallback to rated_at, views, and refresh button", () => {
    const nowMs = Date.parse("2026-12-07T12:00:00.000Z");
    expect(formatRelativeUpdatedTime("2026-12-07T11:59:30.000Z", nowMs)).toBe("刚刚");
    expect(formatRelativeUpdatedTime("2026-12-07T11:42:00.000Z", nowMs)).toBe("18 分钟前");
    expect(formatRelativeUpdatedTime("2026-12-07T09:00:00.000Z", nowMs)).toBe("3 小时前");
    expect(formatRelativeUpdatedTime("2026-12-05T12:00:00.000Z", nowMs)).toBe("2 天前");

    const recWithoutUpdatedAt = makeRecord("2126661354790799902", {
      metrics_updated_at: undefined,
    });
    const html = renderToStaticMarkup(createElement(RatingCard, { rating: recWithoutUpdatedAt }));
    expect(html).toContain("热度更新于");
    expect(html).toContain("刷新热度");
    expect(html).toContain("览");
    expect(html).toContain("5,000");
  });
});
