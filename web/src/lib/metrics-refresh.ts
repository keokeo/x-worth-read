import crypto from "node:crypto";
import { after } from "next/server";
import { getStorage, type StorageBackend } from "./db";
import { DatabaseTimeoutError, PipelineTimeoutError, withTimeout } from "./deadline";
import {
  fetchTweetFromFxTwitter,
  FXTWITTER_TIMEOUT_MS,
  NotLongFormError,
  TweetNotFoundError,
} from "./fxtwitter";
import {
  ClientIpUnavailableError,
  getDayKey,
  isOwnerBypass,
  normalizeIp,
} from "./ratelimit";
import type {
  FetchedTweet,
  MetricsRefreshApiResponse,
  RatingRecord,
} from "./types";
import { InvalidInputError, isValidTweetId } from "./validation";

export { ClientIpUnavailableError, DatabaseTimeoutError, PipelineTimeoutError };

/** 自动刷新阈值：距上次互动数更新超过 6 小时即视为待刷新。 */
export const METRICS_AUTO_REFRESH_TTL_MS = 6 * 60 * 60 * 1000;

/** 单次后台自动刷新最多处理的文章数，控制 FxTwitter 频率与 Serverless 预算。 */
export const METRICS_AUTO_REFRESH_MAX_ITEMS = 3;

/** 自动刷新并发上限。 */
export const METRICS_AUTO_REFRESH_CONCURRENCY = 2;

/** 单次后台自动刷新总时间预算（严格控制在 8s 内）。 */
export const METRICS_AUTO_REFRESH_BUDGET_MS = 8_000;

/** 自动刷新单篇 FxTwitter 拉取上限。 */
export const METRICS_AUTO_REFRESH_PER_ITEM_TIMEOUT_MS = 4_500;

/** 自动刷新单篇 DB 写入上限。 */
export const METRICS_AUTO_REFRESH_DB_WRITE_TIMEOUT_MS = 2_000;

/** 同一进程内两次后台自动刷新触发的最小间隔（避免高频请求重复扫描）。 */
export const METRICS_AUTO_REFRESH_TRIGGER_COOLDOWN_MS = 60_000;

/** 手动单篇刷新冷却期：15 分钟内直接返回库内数据，不触发 FxTwitter。 */
export const METRICS_MANUAL_COOLDOWN_MS = 15 * 60 * 1000;

/** 手动单篇刷新总预算。 */
export const METRICS_MANUAL_TIMEOUT_MS = 8_000;

/** 手动单篇刷新 DB 读写单次上限。 */
export const METRICS_MANUAL_DB_TIMEOUT_MS = 3_000;

/** 自动刷新遇 404/422 时的进程级退避时长（6 小时），防止删帖永久霸占队首。 */
const AUTO_REFRESH_PERMANENT_ERROR_BACKOFF_MS = 6 * 60 * 60 * 1000;

/** 自动刷新遇临时网络/超时错误时的退避时长（30 分钟）。 */
const AUTO_REFRESH_TRANSIENT_ERROR_BACKOFF_MS = 30 * 60 * 1000;

const MAX_BACKOFF_ENTRIES = 500;
const MIN_STAGE_REMAINING_MS = 500;

export const METRICS_GLOBAL_DAILY_QUOTA_KEY = "metrics:global_day";

export function getMetricsRefreshIpMinuteLimit(): number {
  const raw = Number(process.env.METRICS_REFRESH_IP_MINUTE_LIMIT ?? "6");
  if (!Number.isFinite(raw) || raw < 1) return 6;
  return Math.floor(raw);
}

export function getMetricsRefreshIpDailyLimit(): number {
  const raw = Number(process.env.METRICS_REFRESH_IP_DAILY_LIMIT ?? "30");
  if (!Number.isFinite(raw) || raw < 1) return 30;
  return Math.floor(raw);
}

export function getMetricsRefreshGlobalDailyLimit(): number {
  const raw = Number(process.env.METRICS_REFRESH_GLOBAL_DAILY_LIMIT ?? "500");
  if (!Number.isFinite(raw) || raw < 1) return 500;
  return Math.floor(raw);
}

export function buildMetricsIpMinuteQuotaKey(ip: string): string {
  const normalized = normalizeIp(ip) ?? "127.0.0.1";
  const digest = crypto
    .createHash("sha256")
    .update(`metrics_min::${normalized}`, "utf8")
    .digest("hex");
  return `metrics:ip_min:${digest}`;
}

export function buildMetricsIpDailyQuotaKey(ip: string): string {
  const normalized = normalizeIp(ip) ?? "127.0.0.1";
  const digest = crypto
    .createHash("sha256")
    .update(`metrics_day::${normalized}`, "utf8")
    .digest("hex");
  return `metrics:ip_day:${digest}`;
}

function getMinuteKey(now: Date): string {
  return now.toISOString().slice(0, 16);
}

export class RatingNotFoundError extends Error {
  readonly code = "RATING_NOT_FOUND";
  readonly statusCode = 404;

  constructor(message = "该文章尚未收录至好文榜，无法刷新热度") {
    super(message);
    this.name = "RatingNotFoundError";
  }
}

export type MetricsRateLimitScope = "IP_MINUTE" | "IP_DAILY" | "GLOBAL_DAILY";

export class MetricsRefreshRateLimitError extends Error {
  readonly code = "METRICS_REFRESH_RATE_LIMITED";
  readonly statusCode = 429;
  readonly limit: number;
  readonly scope: MetricsRateLimitScope;

  constructor(limit: number, scope: MetricsRateLimitScope) {
    const message =
      scope === "GLOBAL_DAILY"
        ? "全站今日手动刷新热度已达安全上限，请稍后再试"
        : scope === "IP_DAILY"
          ? `今日手动刷新热度次数已达上限（${limit} 次/天），请明日再试`
          : `操作过于频繁（每分钟最多刷新 ${limit} 次），请稍后再试`;
    super(message);
    this.name = "MetricsRefreshRateLimitError";
    this.limit = limit;
    this.scope = scope;
  }
}

export type FetchTweetMetricsFn = (
  tweetId: string,
  options?: { timeoutMs?: number }
) => Promise<FetchedTweet>;

export interface AutoMetricsRefreshResult {
  attempted: number;
  updated: number;
  failed: number;
  timedOut: boolean;
  refreshedIds: string[];
}

interface MetricsRefreshState {
  batchInflight: Promise<AutoMetricsRefreshResult> | null;
  tweetInflight: Map<string, Promise<RatingRecord | null>>;
  backoffUntil: Map<string, number>;
  lastAutoTriggerAt: number;
}

const globalForMetricsRefresh = globalThis as unknown as {
  __xWorthReadMetricsRefresh?: MetricsRefreshState;
};

function getState(): MetricsRefreshState {
  if (!globalForMetricsRefresh.__xWorthReadMetricsRefresh) {
    globalForMetricsRefresh.__xWorthReadMetricsRefresh = {
      batchInflight: null,
      tweetInflight: new Map(),
      backoffUntil: new Map(),
      lastAutoTriggerAt: 0,
    };
  }
  return globalForMetricsRefresh.__xWorthReadMetricsRefresh;
}

export function clearMetricsRefreshStateForTests(): void {
  const state = getState();
  state.batchInflight = null;
  state.tweetInflight.clear();
  state.backoffUntil.clear();
  state.lastAutoTriggerAt = 0;
}

function recordBackoff(tweetId: string, nowMs: number, durationMs: number): void {
  const state = getState();
  if (state.backoffUntil.size >= MAX_BACKOFF_ENTRIES) {
    for (const [key, until] of state.backoffUntil.entries()) {
      if (until <= nowMs) {
        state.backoffUntil.delete(key);
      }
    }
    if (state.backoffUntil.size >= MAX_BACKOFF_ENTRIES) {
      const oldestKey = state.backoffUntil.keys().next().value;
      if (oldestKey) state.backoffUntil.delete(oldestKey);
    }
  }
  state.backoffUntil.set(tweetId, nowMs + durationMs);
}

/**
 * Per-tweet single-flight refresh: concurrent auto/manual refreshes for the same
 * tweetId share one FxTwitter fetch + one atomic DB metrics update.
 */
function runSingleFlightTweetRefresh(params: {
  tweetId: string;
  storage: StorageBackend;
  fetchTweet: FetchTweetMetricsFn;
  clock: () => number;
  fetchTimeoutMs: number;
  dbWriteTimeoutMs: number;
}): { joined: boolean; promise: Promise<RatingRecord | null> } {
  const state = getState();
  const existing = state.tweetInflight.get(params.tweetId);
  if (existing) {
    return { joined: true, promise: existing };
  }

  const promise = (async (): Promise<RatingRecord | null> => {
    const fetchTimeout = Math.max(1, Math.min(FXTWITTER_TIMEOUT_MS, Math.floor(params.fetchTimeoutMs)));
    const fetched = await withTimeout(
      params.fetchTweet(params.tweetId, { timeoutMs: fetchTimeout }),
      fetchTimeout,
      () => new PipelineTimeoutError("fxtwitter")
    );
    const updatedAtIso = new Date(params.clock()).toISOString();
    const dbTimeout = Math.max(1, Math.floor(params.dbWriteTimeoutMs));
    const updated = await withTimeout(
      params.storage.updateRatingMetrics(params.tweetId, fetched.metrics, updatedAtIso, {
        timeoutMs: dbTimeout,
      }),
      dbTimeout,
      () => new DatabaseTimeoutError("updateRatingMetrics")
    );
    if (updated) {
      state.backoffUntil.delete(params.tweetId);
    }
    return updated;
  })().finally(() => {
    if (state.tweetInflight.get(params.tweetId) === promise) {
      state.tweetInflight.delete(params.tweetId);
    }
  });

  state.tweetInflight.set(params.tweetId, promise);
  return { joined: false, promise };
}

/**
 * 后台准实时自动刷新：
 * - 找出超过 6 小时未刷新互动数的合法 X Article（最多 3 篇，按最久未更新优先）；
 * - 并发上限 2、总预算严格限时 8s、使用进程级单飞锁防并发风暴；
 * - 任一环节超时/删帖/报错一律静默降级，绝不抛错、绝不改评分。
 */
export async function refreshStaleMetricsBatch(
  options: {
    storage?: StorageBackend;
    fetchTweet?: FetchTweetMetricsFn;
    clock?: () => number;
    ttlMs?: number;
    maxItems?: number;
    concurrency?: number;
    budgetMs?: number;
    perItemTimeoutMs?: number;
    dbWriteTimeoutMs?: number;
  } = {}
): Promise<AutoMetricsRefreshResult> {
  const state = getState();
  if (state.batchInflight) {
    return state.batchInflight;
  }

  const storage = options.storage ?? getStorage();
  const fetchTweet = options.fetchTweet ?? fetchTweetFromFxTwitter;
  const clock = options.clock ?? Date.now;
  const ttlMs = options.ttlMs ?? METRICS_AUTO_REFRESH_TTL_MS;
  const maxItems = Math.max(
    1,
    Math.min(10, Math.floor(options.maxItems ?? METRICS_AUTO_REFRESH_MAX_ITEMS))
  );
  const concurrency = Math.max(
    1,
    Math.min(maxItems, Math.floor(options.concurrency ?? METRICS_AUTO_REFRESH_CONCURRENCY))
  );
  const budgetMs = Math.max(500, Math.floor(options.budgetMs ?? METRICS_AUTO_REFRESH_BUDGET_MS));
  const perItemTimeoutMs = Math.max(
    200,
    Math.floor(options.perItemTimeoutMs ?? METRICS_AUTO_REFRESH_PER_ITEM_TIMEOUT_MS)
  );
  const dbWriteTimeoutMs = Math.max(
    200,
    Math.floor(options.dbWriteTimeoutMs ?? METRICS_AUTO_REFRESH_DB_WRITE_TIMEOUT_MS)
  );

  const run = (async (): Promise<AutoMetricsRefreshResult> => {
    const startedAt = clock();
    const deadlineMs = startedAt + budgetMs;
    const remaining = () => deadlineMs - clock();
    const staleBeforeIso = new Date(startedAt - ttlMs).toISOString();

    let rawIds: string[];
    try {
      const listBudget = Math.min(2_500, remaining());
      if (listBudget < MIN_STAGE_REMAINING_MS) {
        return { attempted: 0, updated: 0, failed: 0, timedOut: true, refreshedIds: [] };
      }
      rawIds = await withTimeout(
        storage.listStaleMetricsTweetIds(staleBeforeIso, Math.min(20, maxItems * 3)),
        listBudget,
        () => new DatabaseTimeoutError("listStaleMetricsTweetIds")
      );
    } catch {
      return { attempted: 0, updated: 0, failed: 0, timedOut: remaining() <= 0, refreshedIds: [] };
    }

    const nowMs = clock();
    const candidates = rawIds
      .filter((id) => {
        const until = state.backoffUntil.get(id);
        if (until !== undefined && until > nowMs) return false;
        if (until !== undefined) state.backoffUntil.delete(id);
        return true;
      })
      .slice(0, maxItems);

    if (candidates.length === 0) {
      return { attempted: 0, updated: 0, failed: 0, timedOut: false, refreshedIds: [] };
    }

    let cursor = 0;
    let attempted = 0;
    let updated = 0;
    let failed = 0;
    let timedOut = false;
    const refreshedIds: string[] = [];

    const worker = async (): Promise<void> => {
      while (true) {
        const idx = cursor;
        if (idx >= candidates.length) return;
        cursor += 1;

        const left = remaining();
        if (left < MIN_STAGE_REMAINING_MS) {
          timedOut = true;
          return;
        }

        const tweetId = candidates[idx];
        attempted += 1;
        const fetchBudget = Math.min(perItemTimeoutMs, Math.max(MIN_STAGE_REMAINING_MS, left - 400));
        const dbBudget = Math.min(dbWriteTimeoutMs, Math.max(300, left));

        try {
          const { promise } = runSingleFlightTweetRefresh({
            tweetId,
            storage,
            fetchTweet,
            clock,
            fetchTimeoutMs: fetchBudget,
            dbWriteTimeoutMs: dbBudget,
          });
          const result = await withTimeout(
            promise,
            Math.max(1, remaining()),
            () => new PipelineTimeoutError("metrics-auto-refresh")
          );
          if (result) {
            updated += 1;
            refreshedIds.push(tweetId);
          } else {
            failed += 1;
            recordBackoff(tweetId, clock(), AUTO_REFRESH_PERMANENT_ERROR_BACKOFF_MS);
          }
        } catch (err) {
          failed += 1;
          if (err instanceof PipelineTimeoutError || remaining() <= 0) {
            timedOut = true;
          }
          const backoffMs =
            err instanceof TweetNotFoundError || err instanceof NotLongFormError
              ? AUTO_REFRESH_PERMANENT_ERROR_BACKOFF_MS
              : AUTO_REFRESH_TRANSIENT_ERROR_BACKOFF_MS;
          recordBackoff(tweetId, clock(), backoffMs);
        }
      }
    };

    const workerCount = Math.min(concurrency, candidates.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    return {
      attempted,
      updated,
      failed,
      timedOut,
      refreshedIds,
    };
  })()
    .catch(() => ({
      attempted: 0,
      updated: 0,
      failed: 0,
      timedOut: false,
      refreshedIds: [],
    }))
    .finally(() => {
      if (state.batchInflight === run) {
        state.batchInflight = null;
      }
    });

  state.batchInflight = run;
  return run;
}

/**
 * 在榜单响应返回后，通过 Next.js `after()` 非阻塞触发后台自动刷新（Vercel Serverless
 * 会通过 waitUntil 保活直到刷新完成，绝不阻塞首屏或 API 响应）。
 */
export function scheduleBackgroundMetricsRefresh(
  options: {
    storage?: StorageBackend;
    fetchTweet?: FetchTweetMetricsFn;
    totalRated?: number;
    clock?: () => number;
    triggerCooldownMs?: number;
    scheduleAfter?: (task: () => void | Promise<void>) => void;
  } = {}
): boolean {
  if (process.env.METRICS_AUTO_REFRESH_ENABLED === "false") {
    return false;
  }
  if (typeof options.totalRated === "number" && options.totalRated <= 0) {
    return false;
  }

  const state = getState();
  if (state.batchInflight) {
    return false;
  }

  const clock = options.clock ?? Date.now;
  const nowMs = clock();
  const cooldownMs = options.triggerCooldownMs ?? METRICS_AUTO_REFRESH_TRIGGER_COOLDOWN_MS;
  if (state.lastAutoTriggerAt > 0 && nowMs - state.lastAutoTriggerAt < cooldownMs) {
    return false;
  }

  const scheduler = options.scheduleAfter ?? after;
  try {
    state.lastAutoTriggerAt = nowMs;
    scheduler(async () => {
      await refreshStaleMetricsBatch({
        storage: options.storage,
        fetchTweet: options.fetchTweet,
        clock,
      });
    });
    return true;
  } catch {
    // Called outside a Next.js request scope (e.g., direct route handler unit tests).
    state.lastAutoTriggerAt = 0;
    return false;
  }
}

/**
 * 单篇手动刷新热度：
 * 1. 严格校验 Tweet ID；
 * 2. 复用现有 fail-closed IP 提取与 owner bypass；
 * 3. 仅允许刷新库内已收录的合法 X Article；
 * 4. 15 分钟冷却期内直接返回当前库内数据 + `refreshed: false`（不打 FxTwitter、不扣限流额度）；
 * 5. 超过冷却期时，执行单飞去重 + 每 IP 分钟/日限流 + 全站日限流，然后调免费 FxTwitter 刷新互动数。
 */
export async function refreshSingleTweetMetrics(params: {
  tweetId: string;
  ip: string | null;
  ownerToken: string | null;
  expectedOwnerToken?: string;
  storage?: StorageBackend;
  fetchTweet?: FetchTweetMetricsFn;
  clock?: () => number;
  cooldownMs?: number;
  timeoutMs?: number;
  ipMinuteLimit?: number;
  ipDailyLimit?: number;
  globalDailyLimit?: number;
}): Promise<MetricsRefreshApiResponse> {
  if (!isValidTweetId(params.tweetId)) {
    throw new InvalidInputError("Tweet ID 格式不合法");
  }

  const clock = params.clock ?? Date.now;
  const startedAt = clock();
  const totalBudgetMs = Math.max(1_000, Math.floor(params.timeoutMs ?? METRICS_MANUAL_TIMEOUT_MS));
  const deadlineMs = startedAt + totalBudgetMs;
  const remaining = () => deadlineMs - clock();

  const storage = params.storage ?? getStorage();
  const fetchTweet = params.fetchTweet ?? fetchTweetFromFxTwitter;
  const cooldownMs = Math.max(0, Math.floor(params.cooldownMs ?? METRICS_MANUAL_COOLDOWN_MS));

  const isOwner = isOwnerBypass(params.ownerToken, params.expectedOwnerToken);
  const normalizedIp = normalizeIp(params.ip);

  // Fail closed when production client IP is unavailable for anonymous callers.
  if (!isOwner && !normalizedIp) {
    throw new ClientIpUnavailableError();
  }

  const boundedDb = <T>(op: string, promise: Promise<T>): Promise<T> =>
    withTimeout(
      promise,
      Math.min(METRICS_MANUAL_DB_TIMEOUT_MS, Math.max(0, remaining())),
      () => new DatabaseTimeoutError(op)
    );

  const existing = await boundedDb("getRatingById", storage.getRatingById(params.tweetId));
  if (!existing) {
    throw new RatingNotFoundError();
  }

  const lastUpdatedIso = existing.metrics_updated_at ?? existing.rated_at;
  const lastUpdatedMs = Date.parse(lastUpdatedIso);
  const nowMs = clock();
  const elapsedMs = Number.isFinite(lastUpdatedMs) ? nowMs - lastUpdatedMs : Number.POSITIVE_INFINITY;

  if (cooldownMs > 0 && elapsedMs >= 0 && elapsedMs < cooldownMs) {
    return {
      tweet_id: existing.tweet_id,
      refreshed: false,
      reason: "cooldown",
      cooldown_remaining_sec: Math.max(1, Math.ceil((cooldownMs - elapsedMs) / 1000)),
      metrics: existing.metrics,
      metrics_updated_at: lastUpdatedIso,
    };
  }

  // Join an already in-flight refresh for the same tweet without extra FxTwitter calls.
  const state = getState();
  const inflightBefore = state.tweetInflight.get(params.tweetId);
  if (inflightBefore) {
    const joinedRecord = await withTimeout(
      inflightBefore,
      Math.max(1, remaining()),
      () => new PipelineTimeoutError("metrics-refresh-inflight")
    );
    const resolved = joinedRecord ?? existing;
    return {
      tweet_id: resolved.tweet_id,
      refreshed: Boolean(joinedRecord),
      reason: "deduped",
      metrics: resolved.metrics,
      metrics_updated_at: resolved.metrics_updated_at ?? resolved.rated_at,
    };
  }

  // Enforce per-IP minute/daily + global daily limits for anonymous callers before FxTwitter I/O.
  if (!isOwner) {
    const nowDate = new Date(clock());
    const dayKey = getDayKey(nowDate);
    const minuteKey = getMinuteKey(nowDate);
    const ipMinuteLimit = params.ipMinuteLimit ?? getMetricsRefreshIpMinuteLimit();
    const ipDailyLimit = params.ipDailyLimit ?? getMetricsRefreshIpDailyLimit();
    const globalDailyLimit = params.globalDailyLimit ?? getMetricsRefreshGlobalDailyLimit();

    const ipMinRes = await boundedDb(
      "consumeRateLimitBucket:ip_min",
      storage.consumeRateLimitBucket(
        {
          quotaKey: buildMetricsIpMinuteQuotaKey(normalizedIp!),
          bucketKey: minuteKey,
          limit: ipMinuteLimit,
        },
        { timeoutMs: Math.min(METRICS_MANUAL_DB_TIMEOUT_MS, Math.max(1, remaining())) }
      )
    );
    if (!ipMinRes.allowed) {
      throw new MetricsRefreshRateLimitError(ipMinuteLimit, "IP_MINUTE");
    }

    const ipDayRes = await boundedDb(
      "consumeRateLimitBucket:ip_day",
      storage.consumeRateLimitBucket(
        {
          quotaKey: buildMetricsIpDailyQuotaKey(normalizedIp!),
          bucketKey: dayKey,
          limit: ipDailyLimit,
        },
        { timeoutMs: Math.min(METRICS_MANUAL_DB_TIMEOUT_MS, Math.max(1, remaining())) }
      )
    );
    if (!ipDayRes.allowed) {
      throw new MetricsRefreshRateLimitError(ipDailyLimit, "IP_DAILY");
    }

    const globalDayRes = await boundedDb(
      "consumeRateLimitBucket:global_day",
      storage.consumeRateLimitBucket(
        {
          quotaKey: METRICS_GLOBAL_DAILY_QUOTA_KEY,
          bucketKey: dayKey,
          limit: globalDailyLimit,
        },
        { timeoutMs: Math.min(METRICS_MANUAL_DB_TIMEOUT_MS, Math.max(1, remaining())) }
      )
    );
    if (!globalDayRes.allowed) {
      throw new MetricsRefreshRateLimitError(globalDailyLimit, "GLOBAL_DAILY");
    }
  }

  const leftForUpstream = remaining();
  if (leftForUpstream < MIN_STAGE_REMAINING_MS) {
    throw new PipelineTimeoutError("fxtwitter");
  }

  const { joined, promise } = runSingleFlightTweetRefresh({
    tweetId: params.tweetId,
    storage,
    fetchTweet,
    clock,
    fetchTimeoutMs: Math.max(MIN_STAGE_REMAINING_MS, leftForUpstream - 1_500),
    dbWriteTimeoutMs: Math.min(METRICS_MANUAL_DB_TIMEOUT_MS, Math.max(500, leftForUpstream)),
  });

  const updated = await withTimeout(
    promise,
    Math.max(1, remaining()),
    () => new PipelineTimeoutError("metrics-refresh")
  );
  if (!updated) {
    throw new RatingNotFoundError();
  }

  return {
    tweet_id: updated.tweet_id,
    refreshed: true,
    ...(joined ? { reason: "deduped" as const } : {}),
    metrics: updated.metrics,
    metrics_updated_at: updated.metrics_updated_at ?? updated.rated_at,
  };
}
