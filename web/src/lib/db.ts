import fs from "node:fs";
import path from "node:path";
import { DatabaseTimeoutError, withTimeout } from "./deadline";
import { isPersistableRating } from "./layer1";
import {
  sanitizeExternalArticleMeta,
  type ExternalArticleMeta,
} from "../shared/external-article";
import {
  LEGACY_V11_REPLY_FIELDS,
  mergeUpdatedMetrics,
  normalizePenalties,
  resolveRecordScore,
  SCORING_VERSION,
  toLegacyBreakdown,
  type RatingPenalty,
} from "../shared/scoring";
import type {
  Layer1Metrics,
  LeaderboardResponse,
  ModelUsage,
  RatingGrade,
  RatingRecord,
  RawTweetMetrics,
} from "./types";

export interface LeaderboardQuery {
  view?: "good" | "avoid" | "all" | RatingGrade;
  tag?: string;
  sort?: "score" | "latest" | "bookmarks";
  limit?: number;
  offset?: number;
  /**
   * @deprecated Retained for backwards-compatible caller signatures; public
   * leaderboard rows are no longer hidden after `expires_at` (TTL only governs
   * `/api/rate` re-rating cache hits).
   */
  nowIso?: string;
}

/** Optional per-call bound for write paths (the caller passes its remaining budget). */
export interface StorageCallOptions {
  timeoutMs?: number;
}

export interface QuotaReservationParams {
  ipQuotaKey: string;
  globalQuotaKey: string;
  probeQuotaKey: string;
  dayKey: string;
  ipLimit: number;
  globalLimit: number;
  probeLimit: number;
  globalHardLimit?: number;
  /**
   * Unique id of THIS reservation. When given, the reservation is recorded in
   * `quota_reservations` inside the same transaction, so a later
   * `releaseDailyQuota({ reservationId })` can idempotently confirm & refund it
   * even if the caller stopped waiting before the COMMIT outcome was known.
   */
  reservationId?: string;
}

export interface QuotaReleaseParams {
  ipQuotaKey: string;
  globalQuotaKey: string;
  dayKey: string;
  /** See QuotaReservationParams.reservationId. Omitted → legacy unconditional decrement. */
  reservationId?: string;
}

export type QuotaDenyReason =
  | "IP_LIMIT_EXCEEDED"
  | "GLOBAL_LIMIT_EXCEEDED"
  | "GLOBAL_HARD_LIMIT_EXCEEDED"
  | "PROBE_LIMIT_EXCEEDED";

export interface QuotaReservationResult {
  allowed: boolean;
  reason?: QuotaDenyReason;
  ipUsed: number;
  ipLimit: number;
  globalUsed: number;
  globalLimit: number;
  globalUpstreamAttempts: number;
  globalHardLimit: number;
  probeUsed: number;
  probeLimit: number;
}

export interface RateLimitBucketParams {
  quotaKey: string;
  bucketKey: string;
  limit: number;
}

export interface RateLimitBucketResult {
  allowed: boolean;
  used: number;
  limit: number;
}

export interface StorageBackend {
  getCachedRating(tweetId: string, nowIso?: string): Promise<RatingRecord | null>;
  getRatingById(tweetId: string): Promise<RatingRecord | null>;
  getRatingsBatch(tweetIds: string[], nowIso?: string): Promise<Record<string, RatingRecord>>;
  saveRating(record: RatingRecord, options?: StorageCallOptions): Promise<void>;
  updateRatingMetrics(
    tweetId: string,
    updatedMetrics: RawTweetMetrics,
    updatedAtIso: string,
    options?: StorageCallOptions
  ): Promise<RatingRecord | null>;
  listStaleMetricsTweetIds(staleBeforeIso: string, limit: number): Promise<string[]>;
  listLeaderboard(query?: LeaderboardQuery): Promise<LeaderboardResponse>;
  getDailyUsage(quotaKey: string, dayKey: string): Promise<number>;
  getGlobalUpstreamAttempts(dayKey: string): Promise<number>;
  incrementDailyUsage(quotaKey: string, dayKey: string): Promise<number>;
  consumeRateLimitBucket(
    params: RateLimitBucketParams,
    options?: StorageCallOptions
  ): Promise<RateLimitBucketResult>;
  reserveDailyQuota(
    params: QuotaReservationParams,
    options?: StorageCallOptions
  ): Promise<QuotaReservationResult>;
  reserveDailyQuotaSync?(params: QuotaReservationParams): QuotaReservationResult;
  /**
   * Refunds one per-IP + global slot. With `reservationId` it is idempotent:
   * unknown id (reservation never committed) → no-op (and a tombstone prevents a
   * late COMMIT of that reservation); 'reserved' → decrement once and mark
   * 'released'; 'released' → no-op.
   */
  releaseDailyQuota(params: QuotaReleaseParams, options?: StorageCallOptions): Promise<void>;
  close(): Promise<void>;
}

const DEFAULT_GLOBAL_DAILY_HARD_LIMIT = 150;
const DEFAULT_LEADERBOARD_CACHE_TTL_MS = 15_000;

function resolveLeaderboardCacheTtl(raw?: number): number {
  const pick = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(Math.floor(v), 300_000) : null;
  return (
    pick(raw) ??
    pick(process.env.LEADERBOARD_CACHE_TTL_MS ? Number(process.env.LEADERBOARD_CACHE_TTL_MS) : undefined) ??
    DEFAULT_LEADERBOARD_CACHE_TTL_MS
  );
}

function resolveGlobalHardLimit(raw?: number): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 1) {
    return Math.floor(raw);
  }
  const envVal = Number(process.env.GLOBAL_DAILY_HARD_LIMIT ?? String(DEFAULT_GLOBAL_DAILY_HARD_LIMIT));
  if (Number.isFinite(envVal) && envVal >= 1) {
    return Math.floor(envVal);
  }
  return DEFAULT_GLOBAL_DAILY_HARD_LIMIT;
}

interface RatingRow {
  tweet_id: string;
  url: string;
  author_name: string;
  author_handle: string;
  author_avatar: string | null;
  title: string;
  is_article: number | boolean;
  char_len: number;
  estimated_read_mins: number;
  metrics_json: string;
  grade: string;
  total_score: number;
  content_45: number;
  replies_35: number;
  metrics_20: number;
  tags_json: string;
  verdict: string;
  unique_value: string;
  model: string;
  usage_json: string | null;
  /** v1.1 新增可空列；旧行为 NULL / 缺失（列尚未迁移时 SELECT * 不含该键）。 */
  penalties_json?: string | null;
  /** v1.2 新增可空列：NULL / 缺失 = v1 旧口径；2 = 当前口径（见 ratingWriteValues）。 */
  scoring_version?: number | string | null;
  /** v1.2 新增可空列：正文三个子维度 JSON；旧行为 NULL。 */
  content_parts_json?: string | null;
  reply_sentiment?: string | null;
  rated_at: string;
  expires_at: string;
  /** v1.2.3+ 新增可空列：互动数最近刷新时间；旧行为 NULL（读出时回退为 rated_at）。 */
  metrics_updated_at?: string | null;
  /** 外链长文提纯深读元数据 JSON（可空，回滚安全）。 */
  external_article_json?: string | null;
}

function parseStoredExternalArticle(raw: unknown): ExternalArticleMeta | null {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw !== "string") return null;
  try {
    return sanitizeExternalArticleMeta(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * 旧记录（NULL / 缺列）平滑回退为 `[]`；有值时再走一遍同一套确定性钳位（幂等），
 * 被篡改的 JSON 结构无法注入非法毒点。JSON 语法损坏则抛错 → 该行不被公开服务。
 */
export function parseStoredPenalties(raw: unknown): RatingPenalty[] {
  if (raw === null || raw === undefined || raw === "") return [];
  if (typeof raw !== "string") throw new Error("invalid penalties_json");
  return normalizePenalties(JSON.parse(raw));
}

/** 写库前再钳位一次（幂等），永远写合法 JSON 数组（无毒点写 "[]"，与旧行 NULL 区分）。 */
function serializePenalties(record: Pick<RatingRecord, "penalties">): string {
  return JSON.stringify(normalizePenalties(record.penalties));
}

/**
 * 读出时确定性换算到当前口径，绝不改库里的原始数据：
 * - v2 行（scoring_version = 2）：content = content_45 + replies_35 + metrics_20（写入时的
 *   兼容拆分），子维度取 content_parts_json，总分 / 等级须与新公式一致；
 * - v1 旧行（NULL）：先按旧公式对账，再 content = round(content_45 × 100 / 45)、丢弃
 *   评论与互动分，按新公式重算总分与等级（好文榜按换算后的分排序）。
 * 对账失败 / 未知口径 → 抛错，该行不被公开服务。
 */
function rowToRecord(row: RatingRow): RatingRecord {
  const penalties = parseStoredPenalties(row.penalties_json);
  // A pre-v1.2 instance (rolling deploy / rollback) that re-rates a tweet upserts
  // v1 columns but leaves scoring_version untouched. Only rows that also carry
  // the fixed v1.2 reply notice (old code always writes model text there) are
  // read as current-scale; anything else is v1 data and gets converted.
  const isLegacy =
    row.scoring_version === null ||
    row.scoring_version === undefined ||
    row.reply_sentiment !== LEGACY_V11_REPLY_FIELDS.reply_sentiment;
  const c45 = Number(row.content_45);
  const r35 = Number(row.replies_35);
  const m20 = Number(row.metrics_20);
  const score = resolveRecordScore({
    scoring_version: isLegacy ? undefined : Number(row.scoring_version),
    grade: row.grade,
    total_score: Number(row.total_score),
    breakdown: isLegacy
      ? { content_45: c45, replies_35: r35, metrics_20: m20 }
      : {
          content: c45 + r35 + m20,
          parts: row.content_parts_json ? (JSON.parse(row.content_parts_json) as unknown) : null,
        },
    penalties,
  });
  if (!score) throw new Error("inconsistent rating row");
  return {
    tweet_id: row.tweet_id,
    url: row.url,
    author_name: row.author_name,
    author_handle: row.author_handle,
    author_avatar: row.author_avatar ?? null,
    title: row.title,
    is_article: Boolean(row.is_article),
    char_len: Number(row.char_len),
    estimated_read_mins: Number(row.estimated_read_mins),
    metrics: JSON.parse(row.metrics_json) as Layer1Metrics,
    scoring_version: SCORING_VERSION,
    grade: score.grade,
    total_score: score.total_score,
    breakdown: score.breakdown,
    penalties,
    penalty_total: score.penalty_total,
    tags: JSON.parse(row.tags_json) as string[],
    verdict: row.verdict,
    unique_value: row.unique_value,
    model: row.model,
    usage: row.usage_json ? (JSON.parse(row.usage_json) as ModelUsage) : null,
    rated_at: row.rated_at,
    expires_at: row.expires_at,
    metrics_updated_at: row.metrics_updated_at ?? row.rated_at,
    ...(() => {
      const ext = parseStoredExternalArticle(row.external_article_json);
      return ext ? { external_article: ext } : {};
    })(),
  };
}

/** ratings 表写入列（顺序即参数顺序；SQLite 与 Postgres 共用一份 upsert）。 */
const RATING_WRITE_COLUMNS = [
  "tweet_id", "url", "author_name", "author_handle", "author_avatar",
  "title", "is_article", "char_len", "estimated_read_mins", "metrics_json",
  "grade", "total_score", "content_45", "replies_35", "metrics_20",
  "tags_json", "verdict", "reply_sentiment", "unique_value",
  "replies_source", "replies_notice", "water_reply_count", "substantive_reply_count",
  "model", "usage_json", "rated_at", "expires_at", "penalties_json", "scoring_version",
  "content_parts_json", "metrics_updated_at", "external_article_json",
] as const;

function buildRatingUpsertSql(placeholder: (index: number) => string): string {
  const cols = RATING_WRITE_COLUMNS;
  return `INSERT INTO ratings (${cols.join(", ")})
    VALUES (${cols.map((_, i) => placeholder(i)).join(", ")})
    ON CONFLICT(tweet_id) DO UPDATE SET
    ${cols.slice(1).map((c) => `${c} = excluded.${c}`).join(", ")}`;
}

/**
 * 当前口径记录 → 行参数。旧的 NOT NULL 列保持回滚安全：content_45 / replies_35 /
 * metrics_20 存兼容拆分（和恰等于 content），评论列存固定说明，
 * 因此回滚到 v1.1 后端时这些行仍能按旧公式对账、总分一致。
 */
function ratingWriteValues(record: RatingRecord, isArticle: boolean | number): unknown[] {
  const legacy = toLegacyBreakdown(record.breakdown);
  const replies = LEGACY_V11_REPLY_FIELDS;
  return [
    record.tweet_id, record.url, record.author_name, record.author_handle, record.author_avatar,
    record.title, isArticle, record.char_len, record.estimated_read_mins, JSON.stringify(record.metrics),
    record.grade, record.total_score, legacy.content_45, legacy.replies_35, legacy.metrics_20,
    JSON.stringify(record.tags), record.verdict, replies.reply_sentiment, record.unique_value,
    replies.replies_source, replies.replies_notice, replies.water_reply_count, replies.substantive_reply_count,
    record.model, record.usage ? JSON.stringify(record.usage) : null, record.rated_at, record.expires_at,
    serializePenalties(record), SCORING_VERSION,
    record.breakdown.parts ? JSON.stringify(record.breakdown.parts) : null,
    record.metrics_updated_at ?? record.rated_at,
    record.external_article
      ? JSON.stringify(sanitizeExternalArticleMeta(record.external_article))
      : null,
  ];
}

/** Public read guard: hides non-X-Article legacy rows and incomplete/default C-0 rows. */
function isPubliclyServable(record: RatingRecord): boolean {
  return record.is_article === true && isPersistableRating(record);
}

function safeRowsToRecords(
  rows: RatingRow[],
  options: { requireFreshAt?: string } = {}
): RatingRecord[] {
  const out: RatingRecord[] = [];
  for (const row of rows) {
    try {
      const record = rowToRecord(row);
      if (!isPubliclyServable(record)) continue;
      if (options.requireFreshAt && record.expires_at <= options.requireFreshAt) continue;
      out.push(record);
    } catch {
      // Corrupted JSON columns are never served.
    }
  }
  return out;
}

export function computeLeaderboardResponse(
  rawRecords: RatingRecord[],
  query: LeaderboardQuery = {}
): LeaderboardResponse {
  // Defence in depth: non-X-Article rows and incomplete/default C-0 rows never
  // reach the public leaderboard items, totals, tag cloud or stats, while valid
  // historical articles remain visible beyond their /api/rate cache TTL.
  const allRecords = rawRecords.filter((r) => isPubliclyServable(r));
  const stats = {
    total_rated: allRecords.length,
    s_count: 0,
    a_count: 0,
    b_count: 0,
    c_count: 0,
  };
  const tagCounts = new Map<string, number>();

  for (const r of allRecords) {
    if (r.grade === "S") stats.s_count += 1;
    else if (r.grade === "A") stats.a_count += 1;
    else if (r.grade === "B") stats.b_count += 1;
    else stats.c_count += 1;

    for (const tag of r.tags) {
      tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
    }
  }

  const view = query.view ?? "all";
  let filtered = allRecords.filter((r) => {
    if (view === "good") return r.grade === "S" || r.grade === "A";
    if (view === "avoid") return r.grade === "B" || r.grade === "C";
    if (view === "S" || view === "A" || view === "B" || view === "C") {
      return r.grade === view;
    }
    return true;
  });

  if (query.tag && query.tag.trim().length > 0) {
    const needle = query.tag.trim().toLowerCase();
    filtered = filtered.filter((r) =>
      r.tags.some((t) => t.toLowerCase() === needle)
    );
  }

  const sort = query.sort ?? "score";
  filtered.sort((a, b) => {
    if (sort === "latest") {
      return b.rated_at.localeCompare(a.rated_at);
    }
    if (sort === "bookmarks") {
      return b.metrics.bookmarks - a.metrics.bookmarks || b.total_score - a.total_score;
    }
    return b.total_score - a.total_score || b.rated_at.localeCompare(a.rated_at);
  });

  const offset = Math.max(0, query.offset ?? 0);
  const limit = Math.min(100, Math.max(1, query.limit ?? 30));
  const items = filtered.slice(offset, offset + limit);

  const tags = Array.from(tagCounts.entries())
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
    .slice(0, 20);

  return {
    items,
    total: filtered.length,
    tags,
    stats,
  };
}

interface SqliteStatement {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): unknown;
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

function openNativeSqlite(dbPath: string): SqliteDatabase {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const proc = process as unknown as {
    getBuiltinModule?: (id: string) => unknown;
  };
  const sqlite = proc.getBuiltinModule?.("node:sqlite") as
    | { DatabaseSync: new (p: string) => SqliteDatabase }
    | undefined;
  if (!sqlite?.DatabaseSync) {
    throw new Error("Current Node runtime does not expose node:sqlite");
  }
  return new sqlite.DatabaseSync(dbPath);
}

export class SqliteStorage implements StorageBackend {
  private readonly db: SqliteDatabase;
  readonly dbPath: string;

  constructor(dbPath?: string) {
    this.dbPath =
      dbPath ||
      process.env.SQLITE_DB_PATH ||
      path.join(process.cwd(), "data", "worthread.db");
    this.db = openNativeSqlite(this.dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS ratings (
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
        content_parts_json TEXT,
        metrics_updated_at TEXT,
        external_article_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_ratings_grade_score ON ratings (grade, total_score DESC);
      CREATE INDEX IF NOT EXISTS idx_ratings_rated_at ON ratings (rated_at DESC);
      CREATE TABLE IF NOT EXISTS rate_limits (
        quota_key TEXT NOT NULL,
        day_key TEXT NOT NULL,
        used_count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (quota_key, day_key)
      );
      CREATE TABLE IF NOT EXISTS global_daily_counters (
        day_key TEXT PRIMARY KEY,
        global_upstream_attempts INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS quota_reservations (
        reservation_id TEXT PRIMARY KEY,
        ip_hash TEXT NOT NULL,
        day_key TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    this.ensureGlobalDailyCountersSchema();
    this.ensureRatingsNullableColumns();
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS idx_ratings_metrics_updated_at ON ratings (metrics_updated_at ASC);`
    );
  }

  /** SQLite 无 ADD COLUMN IF NOT EXISTS：先查表结构，缺列才加（幂等、只加可空列）。 */
  private ensureRatingsNullableColumns(): void {
    const cols = this.db.prepare(`PRAGMA table_info(ratings)`).all() as Array<{ name?: string }>;
    for (const [name, type] of [
      ["penalties_json", "TEXT"],
      ["scoring_version", "INTEGER"],
      ["content_parts_json", "TEXT"],
      ["metrics_updated_at", "TEXT"],
      ["external_article_json", "TEXT"],
    ] as const) {
      if (!cols.some((c) => c.name === name)) {
        this.db.exec(`ALTER TABLE ratings ADD COLUMN ${name} ${type};`);
      }
    }
  }

  private ensureGlobalDailyCountersSchema(): void {
    const cols = this.db
      .prepare(`PRAGMA table_info(global_daily_counters)`)
      .all() as Array<{ name?: string }>;
    const hasAttemptsCol = cols.some((c) => c.name === "global_upstream_attempts");
    if (!hasAttemptsCol) {
      this.db.exec(
        `ALTER TABLE global_daily_counters ADD COLUMN global_upstream_attempts INTEGER NOT NULL DEFAULT 0;`
      );
    }
  }

  async getCachedRating(
    tweetId: string,
    nowIso = new Date().toISOString()
  ): Promise<RatingRecord | null> {
    const stmt = this.db.prepare(
      `SELECT * FROM ratings WHERE tweet_id = ? AND expires_at > ? AND is_article = 1 LIMIT 1`
    );
    const row = stmt.get(tweetId, nowIso) as RatingRow | undefined;
    return row ? safeRowsToRecords([row], { requireFreshAt: nowIso })[0] ?? null : null;
  }

  async getRatingById(tweetId: string): Promise<RatingRecord | null> {
    const stmt = this.db.prepare(
      `SELECT * FROM ratings WHERE tweet_id = ? AND is_article = 1 LIMIT 1`
    );
    const row = stmt.get(tweetId) as RatingRow | undefined;
    return row ? safeRowsToRecords([row])[0] ?? null : null;
  }

  async getRatingsBatch(
    tweetIds: string[],
    _nowIso?: string
  ): Promise<Record<string, RatingRecord>> {
    if (tweetIds.length === 0) return {};
    const placeholders = tweetIds.map(() => "?").join(", ");
    const stmt = this.db.prepare(
      `SELECT * FROM ratings WHERE tweet_id IN (${placeholders}) AND is_article = 1`
    );
    const rows = stmt.all(...tweetIds) as RatingRow[];
    const map: Record<string, RatingRecord> = {};
    for (const record of safeRowsToRecords(rows)) {
      map[record.tweet_id] = record;
    }
    return map;
  }

  async saveRating(record: RatingRecord, _options?: StorageCallOptions): Promise<void> {
    this.db
      .prepare(buildRatingUpsertSql(() => "?"))
      .run(...ratingWriteValues(record, record.is_article ? 1 : 0));
  }

  /**
   * 原子仅更新公开互动数（metrics_json）与 metrics_updated_at，严禁改动任何评分、
   * 毒点、判词、正文长度、rated_at、expires_at 等列。
   */
  async updateRatingMetrics(
    tweetId: string,
    updatedMetrics: RawTweetMetrics,
    updatedAtIso: string,
    _options?: StorageCallOptions
  ): Promise<RatingRecord | null> {
    const selectStmt = this.db.prepare(
      `SELECT * FROM ratings WHERE tweet_id = ? AND is_article = 1 LIMIT 1`
    );
    const updateStmt = this.db.prepare(
      `UPDATE ratings SET metrics_json = ?, metrics_updated_at = ? WHERE tweet_id = ? AND is_article = 1`
    );

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = selectStmt.get(tweetId) as RatingRow | undefined;
      const existing = row ? safeRowsToRecords([row])[0] ?? null : null;
      if (!existing) {
        this.db.exec("ROLLBACK");
        return null;
      }
      const merged = mergeUpdatedMetrics(existing.metrics, updatedMetrics);
      updateStmt.run(JSON.stringify(merged), updatedAtIso, tweetId);
      this.db.exec("COMMIT");
      return {
        ...existing,
        metrics: merged,
        metrics_updated_at: updatedAtIso,
      };
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore secondary rollback failure
      }
      throw err;
    }
  }

  async listStaleMetricsTweetIds(staleBeforeIso: string, limit: number): Promise<string[]> {
    const safeLimit = Number.isFinite(limit) ? Math.min(50, Math.max(0, Math.floor(limit))) : 0;
    if (safeLimit === 0) return [];
    const fetchLimit = Math.min(100, Math.max(safeLimit * 3, safeLimit));
    const stmt = this.db.prepare(`
      SELECT * FROM ratings
      WHERE is_article = 1
        AND COALESCE(metrics_updated_at, rated_at) <= ?
      ORDER BY COALESCE(metrics_updated_at, rated_at) ASC, tweet_id ASC
      LIMIT ?
    `);
    const rows = stmt.all(staleBeforeIso, fetchLimit) as RatingRow[];
    return safeRowsToRecords(rows)
      .slice(0, safeLimit)
      .map((record) => record.tweet_id);
  }

  async listLeaderboard(query: LeaderboardQuery = {}): Promise<LeaderboardResponse> {
    const stmt = this.db.prepare(
      `SELECT * FROM ratings WHERE is_article = 1 ORDER BY total_score DESC, rated_at DESC`
    );
    const rows = stmt.all() as RatingRow[];
    return computeLeaderboardResponse(safeRowsToRecords(rows), query);
  }

  async getDailyUsage(quotaKey: string, dayKey: string): Promise<number> {
    const stmt = this.db.prepare(
      `SELECT used_count FROM rate_limits WHERE quota_key = ? AND day_key = ? LIMIT 1`
    );
    const row = stmt.get(quotaKey, dayKey) as { used_count: number } | undefined;
    return row ? Number(row.used_count) : 0;
  }

  async getGlobalUpstreamAttempts(dayKey: string): Promise<number> {
    const stmt = this.db.prepare(
      `SELECT global_upstream_attempts FROM global_daily_counters WHERE day_key = ? LIMIT 1`
    );
    const row = stmt.get(dayKey) as { global_upstream_attempts: number } | undefined;
    return row ? Number(row.global_upstream_attempts) : 0;
  }

  async incrementDailyUsage(quotaKey: string, dayKey: string): Promise<number> {
    const stmt = this.db.prepare(`
      INSERT INTO rate_limits (quota_key, day_key, used_count)
      VALUES (?, ?, 1)
      ON CONFLICT(quota_key, day_key) DO UPDATE SET used_count = used_count + 1
    `);
    stmt.run(quotaKey, dayKey);
    return this.getDailyUsage(quotaKey, dayKey);
  }

  async consumeRateLimitBucket(
    params: RateLimitBucketParams,
    _options?: StorageCallOptions
  ): Promise<RateLimitBucketResult> {
    const limit = Math.max(1, Math.floor(params.limit));
    const selectStmt = this.db.prepare(
      `SELECT used_count FROM rate_limits WHERE quota_key = ? AND day_key = ? LIMIT 1`
    );
    const upsertStmt = this.db.prepare(`
      INSERT INTO rate_limits (quota_key, day_key, used_count)
      VALUES (?, ?, 1)
      ON CONFLICT(quota_key, day_key) DO UPDATE SET used_count = used_count + 1
    `);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = selectStmt.get(params.quotaKey, params.bucketKey) as
        | { used_count: number }
        | undefined;
      const used = row ? Number(row.used_count) : 0;
      if (used >= limit) {
        this.db.exec("ROLLBACK");
        return { allowed: false, used, limit };
      }
      upsertStmt.run(params.quotaKey, params.bucketKey);
      this.db.exec("COMMIT");
      return { allowed: true, used: used + 1, limit };
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore secondary rollback failure
      }
      throw err;
    }
  }

  /**
   * Atomically checks and reserves per-IP, global anonymous, per-IP anti-probe,
   * and non-refundable global upstream attempt hard cap inside a single SQLite
   * BEGIN IMMEDIATE transaction.
   * Synchronous execution eliminates intra-process event-loop TOCTOU races, while
   * BEGIN IMMEDIATE serializes cross-process writers safely.
   */
  reserveDailyQuotaSync(params: QuotaReservationParams): QuotaReservationResult {
    const globalHardLimit = resolveGlobalHardLimit(params.globalHardLimit);
    const selectStmt = this.db.prepare(
      `SELECT used_count FROM rate_limits WHERE quota_key = ? AND day_key = ? LIMIT 1`
    );
    const selectGlobalAttemptsStmt = this.db.prepare(
      `SELECT global_upstream_attempts FROM global_daily_counters WHERE day_key = ? LIMIT 1`
    );
    const upsertStmt = this.db.prepare(`
      INSERT INTO rate_limits (quota_key, day_key, used_count)
      VALUES (?, ?, 1)
      ON CONFLICT(quota_key, day_key) DO UPDATE SET used_count = used_count + 1
    `);
    const upsertGlobalAttemptsStmt = this.db.prepare(`
      INSERT INTO global_daily_counters (day_key, global_upstream_attempts)
      VALUES (?, 1)
      ON CONFLICT(day_key) DO UPDATE SET global_upstream_attempts = global_upstream_attempts + 1
    `);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const ipRow = selectStmt.get(params.ipQuotaKey, params.dayKey) as
        | { used_count: number }
        | undefined;
      const globalRow = selectStmt.get(params.globalQuotaKey, params.dayKey) as
        | { used_count: number }
        | undefined;
      const probeRow = selectStmt.get(params.probeQuotaKey, params.dayKey) as
        | { used_count: number }
        | undefined;
      const hardRow = selectGlobalAttemptsStmt.get(params.dayKey) as
        | { global_upstream_attempts: number }
        | undefined;

      const ipUsed = ipRow ? Number(ipRow.used_count) : 0;
      const globalUsed = globalRow ? Number(globalRow.used_count) : 0;
      const probeUsed = probeRow ? Number(probeRow.used_count) : 0;
      const globalUpstreamAttempts = hardRow
        ? Number(hardRow.global_upstream_attempts)
        : 0;

      if (globalUpstreamAttempts >= globalHardLimit) {
        this.db.exec("ROLLBACK");
        return {
          allowed: false,
          reason: "GLOBAL_HARD_LIMIT_EXCEEDED",
          ipUsed,
          ipLimit: params.ipLimit,
          globalUsed,
          globalLimit: params.globalLimit,
          globalUpstreamAttempts,
          globalHardLimit,
          probeUsed,
          probeLimit: params.probeLimit,
        };
      }

      if (probeUsed >= params.probeLimit) {
        this.db.exec("ROLLBACK");
        return {
          allowed: false,
          reason: "PROBE_LIMIT_EXCEEDED",
          ipUsed,
          ipLimit: params.ipLimit,
          globalUsed,
          globalLimit: params.globalLimit,
          globalUpstreamAttempts,
          globalHardLimit,
          probeUsed,
          probeLimit: params.probeLimit,
        };
      }

      if (ipUsed >= params.ipLimit) {
        this.db.exec("ROLLBACK");
        return {
          allowed: false,
          reason: "IP_LIMIT_EXCEEDED",
          ipUsed,
          ipLimit: params.ipLimit,
          globalUsed,
          globalLimit: params.globalLimit,
          globalUpstreamAttempts,
          globalHardLimit,
          probeUsed,
          probeLimit: params.probeLimit,
        };
      }

      if (globalUsed >= params.globalLimit) {
        this.db.exec("ROLLBACK");
        return {
          allowed: false,
          reason: "GLOBAL_LIMIT_EXCEEDED",
          ipUsed,
          ipLimit: params.ipLimit,
          globalUsed,
          globalLimit: params.globalLimit,
          globalUpstreamAttempts,
          globalHardLimit,
          probeUsed,
          probeLimit: params.probeLimit,
        };
      }

      if (params.reservationId) {
        // Throws on a duplicate / tombstoned id → whole reservation rolls back.
        this.db
          .prepare(
            `INSERT INTO quota_reservations (reservation_id, ip_hash, day_key, status, created_at)
             VALUES (?, ?, ?, 'reserved', ?)`
          )
          .run(params.reservationId, params.ipQuotaKey, params.dayKey, new Date().toISOString());
      }
      upsertStmt.run(params.ipQuotaKey, params.dayKey);
      upsertStmt.run(params.globalQuotaKey, params.dayKey);
      upsertStmt.run(params.probeQuotaKey, params.dayKey);
      upsertGlobalAttemptsStmt.run(params.dayKey);
      this.db.exec("COMMIT");

      return {
        allowed: true,
        ipUsed: ipUsed + 1,
        ipLimit: params.ipLimit,
        globalUsed: globalUsed + 1,
        globalLimit: params.globalLimit,
        globalUpstreamAttempts: globalUpstreamAttempts + 1,
        globalHardLimit,
        probeUsed: probeUsed + 1,
        probeLimit: params.probeLimit,
      };
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore secondary rollback failure
      }
      throw err;
    }
  }

  async reserveDailyQuota(
    params: QuotaReservationParams,
    _options?: StorageCallOptions
  ): Promise<QuotaReservationResult> {
    return this.reserveDailyQuotaSync(params);
  }

  /**
   * Releases a previously reserved per-IP and global quota slot (floored at 0).
   * Intentionally does NOT release probeQuotaKey so repeated 422/5xx probing
   * remains bounded per IP per day.
   */
  async releaseDailyQuota(
    params: QuotaReleaseParams,
    _options?: StorageCallOptions
  ): Promise<void> {
    const decStmt = this.db.prepare(`
      UPDATE rate_limits
      SET used_count = CASE WHEN used_count > 0 THEN used_count - 1 ELSE 0 END
      WHERE quota_key = ? AND day_key = ?
    `);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (params.reservationId) {
        const row = this.db
          .prepare(`SELECT status FROM quota_reservations WHERE reservation_id = ? LIMIT 1`)
          .get(params.reservationId) as { status?: string } | undefined;
        if (!row) {
          // Never committed: leave a tombstone so it can never commit later.
          this.db
            .prepare(
              `INSERT INTO quota_reservations (reservation_id, ip_hash, day_key, status, created_at)
               VALUES (?, ?, ?, 'released', ?)`
            )
            .run(params.reservationId, params.ipQuotaKey, params.dayKey, new Date().toISOString());
          this.db.exec("COMMIT");
          return;
        }
        if (row.status !== "reserved") {
          this.db.exec("COMMIT");
          return;
        }
        this.db
          .prepare(`UPDATE quota_reservations SET status = 'released' WHERE reservation_id = ?`)
          .run(params.reservationId);
      }
      decStmt.run(params.ipQuotaKey, params.dayKey);
      decStmt.run(params.globalQuotaKey, params.dayKey);
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore secondary rollback failure
      }
      throw err;
    }
  }

  async close(): Promise<void> {
    this.db.close();
  }
}

const PG_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS ratings (
    tweet_id TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    author_name TEXT NOT NULL,
    author_handle TEXT NOT NULL,
    author_avatar TEXT,
    title TEXT NOT NULL,
    is_article BOOLEAN NOT NULL,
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
    content_parts_json TEXT,
    metrics_updated_at TEXT,
    external_article_json TEXT
  );
  ALTER TABLE ratings ADD COLUMN IF NOT EXISTS penalties_json TEXT;
  ALTER TABLE ratings ADD COLUMN IF NOT EXISTS scoring_version INTEGER;
  ALTER TABLE ratings ADD COLUMN IF NOT EXISTS content_parts_json TEXT;
  ALTER TABLE ratings ADD COLUMN IF NOT EXISTS metrics_updated_at TEXT;
  ALTER TABLE ratings ADD COLUMN IF NOT EXISTS external_article_json TEXT;
  CREATE INDEX IF NOT EXISTS idx_ratings_expires_at ON ratings (expires_at);
  CREATE INDEX IF NOT EXISTS idx_ratings_metrics_updated_at ON ratings (metrics_updated_at ASC);
  CREATE TABLE IF NOT EXISTS rate_limits (
    quota_key TEXT NOT NULL,
    day_key TEXT NOT NULL,
    used_count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (quota_key, day_key)
  );
  CREATE TABLE IF NOT EXISTS global_daily_counters (
    day_key TEXT PRIMARY KEY,
    global_upstream_attempts INTEGER NOT NULL DEFAULT 0
  );
  ALTER TABLE global_daily_counters
    ADD COLUMN IF NOT EXISTS global_upstream_attempts INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE IF NOT EXISTS quota_reservations (
    reservation_id TEXT PRIMARY KEY,
    ip_hash TEXT NOT NULL,
    day_key TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
`;

/** Neon / Postgres connection & query bounds (keep well under the 60s function limit). */
export const PG_CONNECT_TIMEOUT_MS = 5_000;
export const PG_QUERY_TIMEOUT_MS = 5_000;
export const PG_STATEMENT_TIMEOUT_MS = 5_000;
export const PG_IDLE_IN_TRANSACTION_TIMEOUT_MS = 10_000;
export const PG_INIT_TIMEOUT_MS = 8_000;

/** Minimal structural types so tests can inject a fake pg Pool. */
export interface PgQueryResultLike<R> {
  rows: R[];
}
export interface PgClientLike {
  query<R = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ): Promise<PgQueryResultLike<R>>;
  release(destroy?: boolean | Error): void;
}
export interface PgPoolLike {
  query<R = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ): Promise<PgQueryResultLike<R>>;
  connect(): Promise<PgClientLike>;
  end(): Promise<void>;
}
export interface PgPoolConfig {
  connectionString: string;
  connectionTimeoutMillis: number;
  query_timeout: number;
  statement_timeout: number;
  idle_in_transaction_session_timeout: number;
  max: number;
}
export type PgPoolFactory = (config: PgPoolConfig) => PgPoolLike | Promise<PgPoolLike>;

export function buildPgPoolConfig(connectionString: string): PgPoolConfig {
  return {
    connectionString,
    // Driver-level bounds: TCP/TLS connect, client-side query wait, and a
    // server-side statement_timeout so a stuck Neon statement is cancelled too.
    connectionTimeoutMillis: PG_CONNECT_TIMEOUT_MS,
    query_timeout: PG_QUERY_TIMEOUT_MS,
    statement_timeout: PG_STATEMENT_TIMEOUT_MS,
    idle_in_transaction_session_timeout: PG_IDLE_IN_TRANSACTION_TIMEOUT_MS,
    max: 5,
  };
}

const defaultPgPoolFactory: PgPoolFactory = async (config) => {
  const { Pool } = await import("pg");
  return new Pool(config) as unknown as PgPoolLike;
};

export class PostgresStorage implements StorageBackend {
  private poolPromise: Promise<PgPoolLike> | null = null;
  private initPromise: Promise<void> | null = null;
  private readonly poolFactory: PgPoolFactory;
  private readonly queryTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly leaderboardCacheTtlMs: number;
  /**
   * Hot-path snapshot of the publicly servable rows (already parsed & guarded).
   * The public leaderboard is the most-hit read and used to cost a full table
   * scan + JSON.parse of every row per request; now one Neon round trip serves
   * every request for `leaderboardCacheTtlMs`, concurrent misses share one query
   * (single-flight), and a local saveRating invalidates it.
   */
  private leaderboardSnapshot: { at: number; records: RatingRecord[] } | null = null;
  private leaderboardInflight: Promise<RatingRecord[]> | null = null;
  private leaderboardGeneration = 0;

  constructor(
    private readonly connectionString: string,
    options: {
      poolFactory?: PgPoolFactory;
      queryTimeoutMs?: number;
      connectTimeoutMs?: number;
      /** 0 disables the snapshot. Default: env LEADERBOARD_CACHE_TTL_MS or 15s. */
      leaderboardCacheTtlMs?: number;
    } = {}
  ) {
    this.poolFactory = options.poolFactory ?? defaultPgPoolFactory;
    this.queryTimeoutMs = options.queryTimeoutMs ?? PG_QUERY_TIMEOUT_MS;
    this.connectTimeoutMs = options.connectTimeoutMs ?? PG_CONNECT_TIMEOUT_MS;
    this.leaderboardCacheTtlMs = resolveLeaderboardCacheTtl(options.leaderboardCacheTtlMs);
  }

  private invalidateLeaderboardSnapshot(): void {
    this.leaderboardGeneration += 1;
    this.leaderboardSnapshot = null;
    this.leaderboardInflight = null;
  }

  private async loadLeaderboardRecords(): Promise<RatingRecord[]> {
    const ttl = this.leaderboardCacheTtlMs;
    const snap = this.leaderboardSnapshot;
    if (ttl > 0 && snap && Date.now() - snap.at < ttl) return snap.records;
    if (ttl > 0 && this.leaderboardInflight) return this.leaderboardInflight;

    const generation = this.leaderboardGeneration;
    const fetchRows = (async () => {
      // Historical non-X-Article rows are filtered in SQL; valid X Articles remain
      // visible on the public leaderboard permanently beyond their /api/rate TTL.
      const res = await this.q<RatingRow>(
        "listLeaderboard",
        `SELECT * FROM ratings WHERE is_article = TRUE ORDER BY total_score DESC, rated_at DESC`
      );
      return safeRowsToRecords(res.rows);
    })();
    if (ttl <= 0) return fetchRows;

    const inflight = fetchRows
      .then((records) => {
        // A save that landed while we were reading must not be masked by a stale snapshot.
        if (generation === this.leaderboardGeneration) {
          this.leaderboardSnapshot = { at: Date.now(), records };
        }
        return records;
      })
      .finally(() => {
        if (this.leaderboardInflight === inflight) this.leaderboardInflight = null;
      });
    this.leaderboardInflight = inflight;
    return inflight;
  }

  private bound<T>(op: string, promise: Promise<T>, timeoutMs?: number): Promise<T> {
    const ms =
      typeof timeoutMs === "number" && Number.isFinite(timeoutMs)
        ? Math.max(0, Math.min(this.queryTimeoutMs, timeoutMs))
        : this.queryTimeoutMs;
    return withTimeout(promise, ms, () => new DatabaseTimeoutError(op));
  }

  private async getPool(): Promise<PgPoolLike> {
    if (!this.poolPromise) {
      this.poolPromise = Promise.resolve(
        this.poolFactory(buildPgPoolConfig(this.connectionString))
      );
    }
    const pool = await this.poolPromise;
    if (!this.initPromise) {
      this.initPromise = withTimeout(
        pool.query(PG_SCHEMA_SQL).then(() => undefined),
        PG_INIT_TIMEOUT_MS,
        () => new DatabaseTimeoutError("init")
      ).catch((err: unknown) => {
        // Allow a later request to retry schema init after a slow/failed attempt.
        this.initPromise = null;
        throw err;
      });
    }
    await this.initPromise;
    return pool;
  }

  /** Single bounded query through the pool (connect + execute + driver timeouts). */
  private async q<R>(
    op: string,
    sql: string,
    params: unknown[] = [],
    timeoutMs?: number
  ): Promise<PgQueryResultLike<R>> {
    const pool = await withTimeout(
      this.getPool(),
      PG_INIT_TIMEOUT_MS,
      () => new DatabaseTimeoutError(`${op}:pool`)
    );
    return this.bound(op, pool.query<R>(sql, params), timeoutMs);
  }

  /**
   * Runs `fn` inside a transaction on a dedicated client. Connect, every
   * statement and the overall transaction are bounded by the caller's remaining
   * budget (`timeoutMs`, capped at the query bound); the server is told the same
   * budget via `SET LOCAL statement_timeout`, so a statement cannot keep running
   * long after the caller gave up. Once the transaction has failed / timed out no
   * further statement is issued on the client, the client is destroyed (never
   * returned to the pool mid-transaction) and Postgres rolls back anything not
   * yet committed.
   */
  private async tx<T>(
    op: string,
    fn: (query: <R>(sql: string, params?: unknown[]) => Promise<PgQueryResultLike<R>>) => Promise<T>,
    timeoutMs?: number
  ): Promise<T> {
    const hasBudget = typeof timeoutMs === "number" && Number.isFinite(timeoutMs);
    if (hasBudget && (timeoutMs as number) <= 0) {
      throw new DatabaseTimeoutError(op);
    }
    const startedAt = Date.now();
    const budgetMs = hasBudget
      ? Math.min(this.queryTimeoutMs, Math.floor(timeoutMs as number))
      : this.queryTimeoutMs;
    const left = () => Math.max(0, budgetMs - (Date.now() - startedAt));
    const pool = await withTimeout(
      this.getPool(),
      Math.min(PG_INIT_TIMEOUT_MS, hasBudget ? left() : PG_INIT_TIMEOUT_MS),
      () => new DatabaseTimeoutError(`${op}:pool`)
    );
    const client = await withTimeout(
      pool.connect(),
      Math.min(this.connectTimeoutMs, hasBudget ? left() : this.connectTimeoutMs),
      () => new DatabaseTimeoutError(`${op}:connect`)
    );
    let aborted = false;
    const query = <R>(sql: string, params: unknown[] = []) => {
      if (aborted) {
        // Never let a late continuation of `fn` run statements after ROLLBACK.
        return Promise.reject(new DatabaseTimeoutError(`${op}:aborted`));
      }
      return this.bound(op, client.query<R>(sql, params), left());
    };
    let failed = false;
    try {
      return await this.bound(
        op,
        (async () => {
          await query("BEGIN");
          // Server-side bound = remaining budget (1..remainingMs). Integer literal:
          // SET does not accept bind parameters.
          const statementTimeoutMs = Math.max(1, Math.min(PG_STATEMENT_TIMEOUT_MS, left()));
          await query(`SET LOCAL statement_timeout = ${statementTimeoutMs}`);
          return fn(query);
        })(),
        left()
      );
    } catch (err) {
      failed = true;
      aborted = true;
      await withTimeout(
        client.query("ROLLBACK"),
        1_000,
        () => new DatabaseTimeoutError(`${op}:rollback`)
      ).catch(() => undefined);
      throw err;
    } finally {
      aborted = true;
      client.release(failed ? true : undefined);
    }
  }

  async getCachedRating(
    tweetId: string,
    nowIso = new Date().toISOString()
  ): Promise<RatingRecord | null> {
    const res = await this.q<RatingRow>(
      "getCachedRating",
      `SELECT * FROM ratings WHERE tweet_id = $1 AND expires_at > $2 AND is_article = TRUE LIMIT 1`,
      [tweetId, nowIso]
    );
    return res.rows[0]
      ? safeRowsToRecords([res.rows[0]], { requireFreshAt: nowIso })[0] ?? null
      : null;
  }

  async getRatingById(tweetId: string): Promise<RatingRecord | null> {
    const res = await this.q<RatingRow>(
      "getRatingById",
      `SELECT * FROM ratings WHERE tweet_id = $1 AND is_article = TRUE LIMIT 1`,
      [tweetId]
    );
    return res.rows[0] ? safeRowsToRecords([res.rows[0]])[0] ?? null : null;
  }

  async getRatingsBatch(
    tweetIds: string[],
    _nowIso?: string
  ): Promise<Record<string, RatingRecord>> {
    if (tweetIds.length === 0) return {};
    const res = await this.q<RatingRow>(
      "getRatingsBatch",
      `SELECT * FROM ratings WHERE tweet_id = ANY($1::text[]) AND is_article = TRUE`,
      [tweetIds]
    );
    const map: Record<string, RatingRecord> = {};
    for (const record of safeRowsToRecords(res.rows)) {
      map[record.tweet_id] = record;
    }
    return map;
  }

  async saveRating(record: RatingRecord, options: StorageCallOptions = {}): Promise<void> {
    // Runs in a transaction so the caller's remaining budget is also enforced
    // server-side (SET LOCAL statement_timeout).
    await this.tx(
      "saveRating",
      async (query) => {
        await query(
          buildRatingUpsertSql((i) => `$${i + 1}`),
          ratingWriteValues(record, record.is_article)
        );
        await query("COMMIT");
      },
      options.timeoutMs
    );
    this.invalidateLeaderboardSnapshot();
  }

  async updateRatingMetrics(
    tweetId: string,
    updatedMetrics: RawTweetMetrics,
    updatedAtIso: string,
    options: StorageCallOptions = {}
  ): Promise<RatingRecord | null> {
    const updated = await this.tx<RatingRecord | null>(
      "updateRatingMetrics",
      async (query) => {
        const res = await query<RatingRow>(
          `SELECT * FROM ratings WHERE tweet_id = $1 AND is_article = TRUE LIMIT 1 FOR UPDATE`,
          [tweetId]
        );
        const existing = res.rows[0] ? safeRowsToRecords([res.rows[0]])[0] ?? null : null;
        if (!existing) {
          await query("ROLLBACK");
          return null;
        }
        const merged = mergeUpdatedMetrics(existing.metrics, updatedMetrics);
        await query(
          `UPDATE ratings SET metrics_json = $1, metrics_updated_at = $2 WHERE tweet_id = $3 AND is_article = TRUE`,
          [JSON.stringify(merged), updatedAtIso, tweetId]
        );
        await query("COMMIT");
        return {
          ...existing,
          metrics: merged,
          metrics_updated_at: updatedAtIso,
        };
      },
      options.timeoutMs
    );
    if (updated) {
      this.invalidateLeaderboardSnapshot();
    }
    return updated;
  }

  async listStaleMetricsTweetIds(staleBeforeIso: string, limit: number): Promise<string[]> {
    const safeLimit = Number.isFinite(limit) ? Math.min(50, Math.max(0, Math.floor(limit))) : 0;
    if (safeLimit === 0) return [];
    const fetchLimit = Math.min(100, Math.max(safeLimit * 3, safeLimit));
    const res = await this.q<RatingRow>(
      "listStaleMetricsTweetIds",
      `
      SELECT * FROM ratings
      WHERE is_article = TRUE
        AND COALESCE(metrics_updated_at, rated_at) <= $1
      ORDER BY COALESCE(metrics_updated_at, rated_at) ASC, tweet_id ASC
      LIMIT $2
      `,
      [staleBeforeIso, fetchLimit]
    );
    return safeRowsToRecords(res.rows)
      .slice(0, safeLimit)
      .map((record) => record.tweet_id);
  }

  async listLeaderboard(query: LeaderboardQuery = {}): Promise<LeaderboardResponse> {
    const records = await this.loadLeaderboardRecords();
    return computeLeaderboardResponse(records, query);
  }

  async getDailyUsage(quotaKey: string, dayKey: string): Promise<number> {
    const res = await this.q<{ used_count: number }>(
      "getDailyUsage",
      `SELECT used_count FROM rate_limits WHERE quota_key = $1 AND day_key = $2 LIMIT 1`,
      [quotaKey, dayKey]
    );
    return res.rows[0] ? Number(res.rows[0].used_count) : 0;
  }

  async getGlobalUpstreamAttempts(dayKey: string): Promise<number> {
    const res = await this.q<{ global_upstream_attempts: number }>(
      "getGlobalUpstreamAttempts",
      `SELECT global_upstream_attempts FROM global_daily_counters WHERE day_key = $1 LIMIT 1`,
      [dayKey]
    );
    return res.rows[0] ? Number(res.rows[0].global_upstream_attempts) : 0;
  }

  async incrementDailyUsage(quotaKey: string, dayKey: string): Promise<number> {
    const res = await this.q<{ used_count: number }>(
      "incrementDailyUsage",
      `
      INSERT INTO rate_limits (quota_key, day_key, used_count)
      VALUES ($1, $2, 1)
      ON CONFLICT(quota_key, day_key) DO UPDATE SET used_count = rate_limits.used_count + 1
      RETURNING used_count
      `,
      [quotaKey, dayKey]
    );
    return Number(res.rows[0]?.used_count ?? 1);
  }

  async consumeRateLimitBucket(
    params: RateLimitBucketParams,
    options: StorageCallOptions = {}
  ): Promise<RateLimitBucketResult> {
    const limit = Math.max(1, Math.floor(params.limit));
    return this.tx(
      "consumeRateLimitBucket",
      async (query) => {
        await query(
          `INSERT INTO rate_limits (quota_key, day_key, used_count) VALUES ($1, $2, 0) ON CONFLICT (quota_key, day_key) DO NOTHING`,
          [params.quotaKey, params.bucketKey]
        );
        const locked = await query<{ used_count: number }>(
          `SELECT used_count FROM rate_limits WHERE quota_key = $1 AND day_key = $2 FOR UPDATE`,
          [params.quotaKey, params.bucketKey]
        );
        const used = Number(locked.rows[0]?.used_count ?? 0);
        if (used >= limit) {
          await query("ROLLBACK");
          return { allowed: false, used, limit };
        }
        await query(
          `UPDATE rate_limits SET used_count = used_count + 1 WHERE quota_key = $1 AND day_key = $2`,
          [params.quotaKey, params.bucketKey]
        );
        await query("COMMIT");
        return { allowed: true, used: used + 1, limit };
      },
      options.timeoutMs
    );
  }

  async reserveDailyQuota(
    params: QuotaReservationParams,
    options: StorageCallOptions = {}
  ): Promise<QuotaReservationResult> {
    const globalHardLimit = resolveGlobalHardLimit(params.globalHardLimit);
    return this.tx("reserveDailyQuota", async (query) => {
      if (params.reservationId) {
        // First statement: claims the id. A tombstone left by a refund that ran
        // before this transaction committed makes this fail (unique violation),
        // so a reservation whose outcome the caller already gave up on can
        // never commit afterwards.
        await query(
          `INSERT INTO quota_reservations (reservation_id, ip_hash, day_key, status) VALUES ($1, $2, $3, 'reserved')`,
          [params.reservationId, params.ipQuotaKey, params.dayKey]
        );
      }
      await query(
        `INSERT INTO global_daily_counters (day_key, global_upstream_attempts) VALUES ($1, 0) ON CONFLICT (day_key) DO NOTHING`,
        [params.dayKey]
      );
      const lockedHard = await query<{ global_upstream_attempts: number }>(
        `SELECT global_upstream_attempts FROM global_daily_counters WHERE day_key = $1 FOR UPDATE`,
        [params.dayKey]
      );
      const globalUpstreamAttempts = Number(
        lockedHard.rows[0]?.global_upstream_attempts ?? 0
      );

      const keys = [params.ipQuotaKey, params.globalQuotaKey, params.probeQuotaKey].sort();
      for (const k of keys) {
        await query(
          `INSERT INTO rate_limits (quota_key, day_key, used_count) VALUES ($1, $2, 0) ON CONFLICT (quota_key, day_key) DO NOTHING`,
          [k, params.dayKey]
        );
      }

      const locked = await query<{ quota_key: string; used_count: number }>(
        `SELECT quota_key, used_count FROM rate_limits WHERE day_key = $1 AND quota_key = ANY($2::text[]) ORDER BY quota_key ASC FOR UPDATE`,
        [params.dayKey, keys]
      );
      const usageMap = new Map<string, number>();
      for (const row of locked.rows) {
        usageMap.set(row.quota_key, Number(row.used_count));
      }

      const ipUsed = usageMap.get(params.ipQuotaKey) ?? 0;
      const globalUsed = usageMap.get(params.globalQuotaKey) ?? 0;
      const probeUsed = usageMap.get(params.probeQuotaKey) ?? 0;
      const base = {
        ipUsed,
        ipLimit: params.ipLimit,
        globalUsed,
        globalLimit: params.globalLimit,
        globalUpstreamAttempts,
        globalHardLimit,
        probeUsed,
        probeLimit: params.probeLimit,
      };

      let denyReason: QuotaDenyReason | null = null;
      if (globalUpstreamAttempts >= globalHardLimit) {
        denyReason = "GLOBAL_HARD_LIMIT_EXCEEDED";
      } else if (probeUsed >= params.probeLimit) {
        denyReason = "PROBE_LIMIT_EXCEEDED";
      } else if (ipUsed >= params.ipLimit) {
        denyReason = "IP_LIMIT_EXCEEDED";
      } else if (globalUsed >= params.globalLimit) {
        denyReason = "GLOBAL_LIMIT_EXCEEDED";
      }
      if (denyReason) {
        await query("ROLLBACK");
        return { allowed: false, reason: denyReason, ...base };
      }

      await query(
        `UPDATE rate_limits SET used_count = used_count + 1 WHERE day_key = $1 AND quota_key = ANY($2::text[])`,
        [params.dayKey, keys]
      );
      await query(
        `UPDATE global_daily_counters SET global_upstream_attempts = global_upstream_attempts + 1 WHERE day_key = $1`,
        [params.dayKey]
      );
      await query("COMMIT");

      return {
        allowed: true,
        ipUsed: ipUsed + 1,
        ipLimit: params.ipLimit,
        globalUsed: globalUsed + 1,
        globalLimit: params.globalLimit,
        globalUpstreamAttempts: globalUpstreamAttempts + 1,
        globalHardLimit,
        probeUsed: probeUsed + 1,
        probeLimit: params.probeLimit,
      };
    }, options.timeoutMs);
  }

  async releaseDailyQuota(
    params: QuotaReleaseParams,
    options: StorageCallOptions = {}
  ): Promise<void> {
    await this.tx(
      "releaseDailyQuota",
      async (query) => {
        if (params.reservationId) {
          // Tombstone-or-lock: if the reservation never committed, this INSERT
          // wins and blocks any late COMMIT of it (no decrement needed). If the
          // reserving transaction is still open, this waits for its outcome.
          const tomb = await query<{ reservation_id: string }>(
            `INSERT INTO quota_reservations (reservation_id, ip_hash, day_key, status)
             VALUES ($1, $2, $3, 'released')
             ON CONFLICT (reservation_id) DO NOTHING
             RETURNING reservation_id`,
            [params.reservationId, params.ipQuotaKey, params.dayKey]
          );
          if (tomb.rows.length > 0) {
            await query("COMMIT");
            return;
          }
          const locked = await query<{ status: string }>(
            `SELECT status FROM quota_reservations WHERE reservation_id = $1 FOR UPDATE`,
            [params.reservationId]
          );
          if (locked.rows[0]?.status !== "reserved") {
            await query("COMMIT");
            return;
          }
          await query(
            `UPDATE quota_reservations SET status = 'released' WHERE reservation_id = $1`,
            [params.reservationId]
          );
        }
        await query(
          `
          UPDATE rate_limits
          SET used_count = GREATEST(0, used_count - 1)
          WHERE day_key = $1 AND quota_key = ANY($2::text[])
          `,
          [params.dayKey, [params.ipQuotaKey, params.globalQuotaKey]]
        );
        await query("COMMIT");
      },
      options.timeoutMs
    );
  }

  async close(): Promise<void> {
    if (this.poolPromise) {
      const pool = await this.poolPromise;
      await pool.end();
    }
  }
}

const globalForDb = globalThis as unknown as {
  __xWorthReadDb?: StorageBackend;
};

export function getStorage(): StorageBackend {
  if (!globalForDb.__xWorthReadDb) {
    const databaseUrl = (process.env.DATABASE_URL || "").trim();
    if (databaseUrl.startsWith("postgres://") || databaseUrl.startsWith("postgresql://")) {
      globalForDb.__xWorthReadDb = new PostgresStorage(databaseUrl);
    } else {
      globalForDb.__xWorthReadDb = new SqliteStorage();
    }
  }
  return globalForDb.__xWorthReadDb;
}
