import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PG_STATEMENT_TIMEOUT_MS,
  PostgresStorage,
  SqliteStorage,
  type PgClientLike,
  type PgPoolLike,
  type QuotaReservationParams,
  type QuotaReservationResult,
  type StorageCallOptions,
} from "../db";
import { DatabaseTimeoutError } from "../deadline";
import { clearInflightEntriesForTests } from "../inflight";
import { normalizeAndClampModelRating } from "../layer1";
import {
  DB_READ_TIMEOUT_MS,
  QUOTA_REFUND_TIMEOUT_MS,
  RATE_PIPELINE_BUDGET_MS,
  rateOrGetCachedTweet,
} from "../rate-service";
import { buildIpQuotaKey, GLOBAL_ANON_QUOTA_KEY, getDayKey } from "../ratelimit";
import type { RepliesProvider } from "../replies";
import type { FetchedTweet, RepliesFetchResult } from "../types";
import type { VertexRatingResult } from "../vertex";

const now = new Date("2026-12-03T10:00:00Z");
const dayKey = getDayKey(now);

const NOOP_REPLIES: RepliesProvider = {
  name: "noop",
  isConfigured: () => false,
  async fetchReplies(): Promise<RepliesFetchResult> {
    return { source: "unavailable", reason: "mock", replies: [] };
  },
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
    normalized: normalizeAndClampModelRating({
      grade: "A",
      total_score: 82,
      breakdown: { content_45: 38, replies_35: 27, metrics_20: 17 },
      tags: ["实战复盘"],
      verdict: "一手复盘数据扎实，值得精读。",
      reply_sentiment: "样本评论稀疏/未展开。",
      unique_value: "给出完整的渠道转化漏斗数据。",
    }),
    model: "gemini-4-hydrogen",
    usage: { prompt_tokens: 1, candidate_tokens: 1, thought_tokens: 0, est_cost_usd: 0, elapsed_ms: 1 },
  };
}

const never = <T>() => new Promise<T>(() => undefined);

function reservationParams(id: string | undefined, ip = "ip-key"): QuotaReservationParams {
  return {
    reservationId: id,
    ipQuotaKey: ip,
    globalQuotaKey: GLOBAL_ANON_QUOTA_KEY,
    probeQuotaKey: `probe:${ip}`,
    dayKey,
    ipLimit: 5,
    globalLimit: 100,
    probeLimit: 15,
  };
}

/**
 * SQLite storage forced onto the async (Postgres-like) reservation path, with
 * a controllable reserveDailyQuota so the test can simulate "the DB committed
 * but the JS side stopped waiting".
 */
function asyncSqlite(
  reserve: (
    inner: SqliteStorage,
    params: QuotaReservationParams,
    options?: StorageCallOptions
  ) => Promise<QuotaReservationResult>
) {
  const inner = new SqliteStorage(":memory:");
  const calls: Array<{ params: QuotaReservationParams; options?: StorageCallOptions }> = [];
  const releases: Array<Parameters<SqliteStorage["releaseDailyQuota"]>> = [];
  const realRelease = inner.releaseDailyQuota.bind(inner);
  Object.assign(inner, {
    reserveDailyQuotaSync: undefined,
    reserveDailyQuota: (params: QuotaReservationParams, options?: StorageCallOptions) => {
      calls.push({ params, options });
      return reserve(inner, params, options);
    },
    releaseDailyQuota: (...args: Parameters<SqliteStorage["releaseDailyQuota"]>) => {
      releases.push(args);
      return realRelease(...args);
    },
  });
  return { storage: inner, calls, releases };
}

/** Clock that jumps forward once the cache lookup ran, leaving `leftMs` of budget. */
function clockLeaving(storage: SqliteStorage, leftMs: number) {
  let fake = 1_000_000;
  const realGet = storage.getCachedRating.bind(storage);
  storage.getCachedRating = async (...args) => {
    fake += RATE_PIPELINE_BUDGET_MS - leftMs;
    return realGet(...args);
  };
  return () => fake;
}

const IP = "203.0.113.77";
const ipKey = buildIpQuotaKey(IP);

function rate(storage: SqliteStorage, clock?: () => number, tweetId = "2126661354790789901") {
  return rateOrGetCachedTweet({
    tweetId,
    ip: IP,
    ownerToken: null,
    dailyLimit: 5,
    globalLimit: 100,
    probeLimit: 15,
    now,
    storage,
    repliesProvider: NOOP_REPLIES,
    clock,
    deps: { fetchTweet: async () => makeTweet(tweetId), rateTweet: async () => makeVertexResult() },
  });
}

afterEach(() => {
  clearInflightEntriesForTests();
  vi.restoreAllMocks();
});

describe("FINAL-3: reservation outcome unknown after a JS-side timeout", () => {
  it("reserve COMMITs in the DB but the JS wait times out → finally confirms by reservationId and refunds exactly once", async () => {
    const { storage, calls, releases } = asyncSqlite(async (inner, params) => {
      SqliteStorage.prototype.reserveDailyQuotaSync.call(inner, params); // COMMIT happened…
      return never<QuotaReservationResult>(); // …but the result never reaches JS in time
    });
    const clock = clockLeaving(storage, 60);

    await expect(rate(storage, clock)).rejects.toBeInstanceOf(DatabaseTimeoutError);

    // DB operation received the REAL remaining budget, not a fixed 5s.
    expect(calls).toHaveLength(1);
    expect(calls[0].options?.timeoutMs).toBeLessThanOrEqual(60);
    expect(calls[0].options?.timeoutMs).toBeGreaterThan(0);
    const reservationId = calls[0].params.reservationId;
    expect(reservationId).toMatch(/^[0-9a-f-]{36}$/);

    // Refund carried the same reservationId with its own bounded timeout.
    expect(releases).toHaveLength(1);
    expect(releases[0][0].reservationId).toBe(reservationId);
    expect(releases[0][1]?.timeoutMs).toBe(QUOTA_REFUND_TIMEOUT_MS);

    expect(await storage.getDailyUsage(ipKey, dayKey)).toBe(0);
    expect(await storage.getDailyUsage(GLOBAL_ANON_QUOTA_KEY, dayKey)).toBe(0);

    // A repeated refund for the same reservation is a no-op.
    await storage.releaseDailyQuota({ reservationId, ipQuotaKey: ipKey, globalQuotaKey: GLOBAL_ANON_QUOTA_KEY, dayKey });
    expect(await storage.getDailyUsage(ipKey, dayKey)).toBe(0);
    await storage.close();
  });

  it("reserve never committed → refund is a no-op (no wrongful decrement) and a late COMMIT is blocked", async () => {
    let lateParams: QuotaReservationParams | null = null;
    const { storage } = asyncSqlite(async (_inner, params) => {
      lateParams = params;
      return never<QuotaReservationResult>();
    });
    // Another request legitimately consumed 1 slot for the same IP.
    SqliteStorage.prototype.reserveDailyQuotaSync.call(storage, reservationParams("other-request", ipKey));
    const clock = clockLeaving(storage, 60);

    await expect(rate(storage, clock)).rejects.toBeInstanceOf(DatabaseTimeoutError);
    expect(await storage.getDailyUsage(ipKey, dayKey)).toBe(1); // untouched
    expect(await storage.getDailyUsage(GLOBAL_ANON_QUOTA_KEY, dayKey)).toBe(1);

    // The abandoned reservation tries to commit late: the tombstone rejects it.
    expect(() => SqliteStorage.prototype.reserveDailyQuotaSync.call(storage, lateParams!)).toThrow();
    expect(await storage.getDailyUsage(ipKey, dayKey)).toBe(1);
    await storage.close();
  });

  it("SQLite: repeated releases of one reservation refund only once; legacy (no id) release still works", async () => {
    const storage = new SqliteStorage(":memory:");
    storage.reserveDailyQuotaSync(reservationParams("r-1"));
    storage.reserveDailyQuotaSync(reservationParams("r-2"));
    expect(await storage.getDailyUsage("ip-key", dayKey)).toBe(2);
    const release = (id?: string) =>
      storage.releaseDailyQuota({ reservationId: id, ipQuotaKey: "ip-key", globalQuotaKey: GLOBAL_ANON_QUOTA_KEY, dayKey });
    await release("r-1");
    await release("r-1");
    await release("r-1");
    expect(await storage.getDailyUsage("ip-key", dayKey)).toBe(1);
    expect(await storage.getDailyUsage(GLOBAL_ANON_QUOTA_KEY, dayKey)).toBe(1);
    await release("unknown-id");
    expect(await storage.getDailyUsage("ip-key", dayKey)).toBe(1);
    await release(undefined); // legacy unconditional
    expect(await storage.getDailyUsage("ip-key", dayKey)).toBe(0);
    await storage.close();
  });

  it("successful rating never triggers a refund and keeps the slot charged", async () => {
    const { storage, releases } = asyncSqlite(async (inner, params) =>
      SqliteStorage.prototype.reserveDailyQuotaSync.call(inner, params)
    );
    const res = await rate(storage);
    expect(res.quota.charged).toBe(true);
    expect(releases).toHaveLength(0);
    expect(await storage.getDailyUsage(ipKey, dayKey)).toBe(1);
    await storage.close();
  });

  it("reserve budget is capped at DB_READ_TIMEOUT_MS when plenty of time is left", async () => {
    const { storage, calls } = asyncSqlite(async (inner, params) =>
      SqliteStorage.prototype.reserveDailyQuotaSync.call(inner, params)
    );
    await rate(storage);
    expect(calls[0].options?.timeoutMs).toBe(DB_READ_TIMEOUT_MS);
    await storage.close();
  });
});

// ---------------------------------------------------------------------------
// Postgres: remaining-deadline statement_timeout + reservation SQL contract
// ---------------------------------------------------------------------------

interface SimRow {
  status: string;
}

/** Minimal fake Pool that simulates the quota_reservations table. */
function simulatedPool(opts: { hang?: (sql: string) => boolean } = {}) {
  const queries: string[] = [];
  const reservations = new Map<string, SimRow>();
  const counters = new Map<string, number>();
  let txReservations: Array<[string, SimRow]> = [];
  let txCounterDelta = 0;
  const releases: Array<boolean | Error | undefined> = [];
  const neverP = new Promise<never>(() => undefined);
  const exec = (sql: string, params: unknown[] = []) => {
    queries.push(sql.replace(/\s+/g, " ").trim());
    if (opts.hang?.(sql)) return neverP;
    const rows: unknown[] = [];
    if (sql === "BEGIN") {
      txReservations = [];
      txCounterDelta = 0;
    } else if (sql === "COMMIT") {
      for (const [k, v] of txReservations) reservations.set(k, v);
      counters.set("ip", (counters.get("ip") ?? 0) + txCounterDelta);
      txReservations = [];
      txCounterDelta = 0;
    } else if (sql === "ROLLBACK") {
      txReservations = [];
      txCounterDelta = 0;
    } else if (sql.includes("INSERT INTO quota_reservations")) {
      const id = String(params[0]);
      const status = sql.includes("'released'") ? "released" : "reserved";
      if (reservations.has(id) || txReservations.some(([k]) => k === id)) {
        if (!sql.includes("ON CONFLICT")) return Promise.reject(new Error("duplicate key"));
      } else {
        txReservations.push([id, { status }]);
        rows.push({ reservation_id: id });
      }
    } else if (sql.includes("SELECT status FROM quota_reservations")) {
      const row = reservations.get(String(params[0]));
      if (row) rows.push({ status: row.status });
    } else if (sql.includes("UPDATE quota_reservations SET status = 'released'")) {
      const id = String(params[0]);
      txReservations.push([id, { status: "released" }]);
    } else if (sql.includes("UPDATE rate_limits SET used_count = used_count + 1")) {
      txCounterDelta += 1;
    } else if (sql.includes("GREATEST(0, used_count - 1)")) {
      txCounterDelta -= 1;
    }
    return Promise.resolve({ rows: rows as never[] });
  };
  const client: PgClientLike = {
    query: exec as PgClientLike["query"],
    release: (d) => {
      releases.push(d);
    },
  };
  const pool: PgPoolLike = {
    query: exec as PgPoolLike["query"],
    connect: async () => client,
    end: async () => undefined,
  };
  return { pool, queries, reservations, counters, releases };
}

describe("FINAL-3: Postgres operations honour the remaining deadline and the reservation contract", () => {
  it("every transaction sets SET LOCAL statement_timeout from the caller's remaining budget (1..remainingMs)", async () => {
    const sim = simulatedPool();
    const pg = new PostgresStorage("postgres://x", { poolFactory: () => sim.pool });
    await pg.reserveDailyQuota(reservationParams("pg-1"), { timeoutMs: 1_234 });
    await pg.releaseDailyQuota(
      { reservationId: "pg-1", ipQuotaKey: "ip-key", globalQuotaKey: GLOBAL_ANON_QUOTA_KEY, dayKey },
      { timeoutMs: 777 }
    );
    const sets = sim.queries.filter((q) => q.startsWith("SET LOCAL statement_timeout"));
    expect(sets).toHaveLength(2);
    const values = sets.map((q) => Number(q.split("=")[1]));
    expect(values[0]).toBeGreaterThanOrEqual(1);
    expect(values[0]).toBeLessThanOrEqual(1_234);
    expect(values[1]).toBeGreaterThanOrEqual(1);
    expect(values[1]).toBeLessThanOrEqual(777);
    // Without an explicit budget it falls back to the driver-level bound.
    await pg.saveRating({
      tweet_id: "1",
      breakdown: { content_45: 1, replies_35: 1, metrics_20: 1 },
      metrics: {},
      tags: [],
    } as never);
    const last = sim.queries.filter((q) => q.startsWith("SET LOCAL statement_timeout")).pop()!;
    expect(Number(last.split("=")[1])).toBeLessThanOrEqual(PG_STATEMENT_TIMEOUT_MS);
  });

  it("an exhausted budget fails fast without touching the database", async () => {
    const sim = simulatedPool();
    const pg = new PostgresStorage("postgres://x", { poolFactory: () => sim.pool });
    await expect(pg.reserveDailyQuota(reservationParams("pg-0"), { timeoutMs: 0 })).rejects.toBeInstanceOf(
      DatabaseTimeoutError
    );
    expect(sim.queries.some((q) => q.includes("quota_reservations"))).toBe(false);
  });

  it("reserve writes the reservation row inside the same transaction, before COMMIT", async () => {
    const sim = simulatedPool();
    const pg = new PostgresStorage("postgres://x", { poolFactory: () => sim.pool });
    await pg.reserveDailyQuota(reservationParams("pg-2"), { timeoutMs: 2_000 });
    const begin = sim.queries.lastIndexOf("BEGIN");
    const insert = sim.queries.findIndex((q, i) => i > begin && q.includes("INSERT INTO quota_reservations"));
    const commit = sim.queries.findIndex((q, i) => i > begin && q === "COMMIT");
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(insert).toBeGreaterThan(begin);
    expect(commit).toBeGreaterThan(insert);
    expect(sim.reservations.get("pg-2")).toEqual({ status: "reserved" });
    expect(sim.counters.get("ip")).toBe(1);
  });

  it("committed reservation → release decrements once and marks it released; repeats are no-ops", async () => {
    const sim = simulatedPool();
    const pg = new PostgresStorage("postgres://x", { poolFactory: () => sim.pool });
    await pg.reserveDailyQuota(reservationParams("pg-3"), { timeoutMs: 2_000 });
    const release = () =>
      pg.releaseDailyQuota(
        { reservationId: "pg-3", ipQuotaKey: "ip-key", globalQuotaKey: GLOBAL_ANON_QUOTA_KEY, dayKey },
        { timeoutMs: QUOTA_REFUND_TIMEOUT_MS }
      );
    await release();
    await release();
    await release();
    expect(sim.counters.get("ip")).toBe(0);
    expect(sim.reservations.get("pg-3")).toEqual({ status: "released" });
    expect(sim.queries.filter((q) => q.includes("GREATEST(0, used_count - 1)"))).toHaveLength(1);
  });

  it("uncommitted reservation → release leaves a tombstone, never decrements, and a late reserve with the id fails", async () => {
    const sim = simulatedPool();
    const pg = new PostgresStorage("postgres://x", { poolFactory: () => sim.pool });
    await pg.releaseDailyQuota(
      { reservationId: "pg-4", ipQuotaKey: "ip-key", globalQuotaKey: GLOBAL_ANON_QUOTA_KEY, dayKey },
      { timeoutMs: QUOTA_REFUND_TIMEOUT_MS }
    );
    expect(sim.queries.some((q) => q.includes("GREATEST"))).toBe(false);
    expect(sim.reservations.get("pg-4")).toEqual({ status: "released" });
    await expect(pg.reserveDailyQuota(reservationParams("pg-4"), { timeoutMs: 2_000 })).rejects.toThrow();
    expect(sim.counters.get("ip") ?? 0).toBe(0);
  });

  it("after a timeout no further statement is issued on the aborted client; it is destroyed", async () => {
    const sim = simulatedPool({ hang: (sql) => sql.includes("FOR UPDATE") && sql.includes("global_daily_counters") });
    const pg = new PostgresStorage("postgres://x", { poolFactory: () => sim.pool });
    await expect(pg.reserveDailyQuota(reservationParams("pg-5"), { timeoutMs: 30 })).rejects.toBeInstanceOf(
      DatabaseTimeoutError
    );
    expect(sim.queries).toContain("ROLLBACK");
    expect(sim.queries.some((q) => q.startsWith("UPDATE rate_limits SET used_count = used_count + 1"))).toBe(false);
    expect(sim.releases).toEqual([true]);
  });
});
