import { randomUUID } from "node:crypto";
import {
  getStorage,
  type QuotaDenyReason,
  type QuotaReservationResult,
  type StorageBackend,
} from "./db";
import { DatabaseTimeoutError, PipelineTimeoutError, withTimeout } from "./deadline";
import {
  fetchTweetFromFxTwitter,
  FXTWITTER_TIMEOUT_MS,
  NotLongFormError,
  TweetNotFoundError,
} from "./fxtwitter";
import { getInflightEntry, registerInflightTask } from "./inflight";
import {
  assertPersistableRating,
  computeLayer1Metrics,
  filterWaterReplies,
  isPersistableRating,
  ModelOutputInvalidError,
} from "./layer1";
import {
  buildIpQuotaKey,
  buildProbeQuotaKey,
  ClientIpUnavailableError,
  getDailyFreeLimit,
  getDailyProbeLimit,
  getDayKey,
  getGlobalDailyHardLimit,
  getGlobalDailyRateLimit,
  GLOBAL_ANON_QUOTA_KEY,
  isOwnerBypass,
  normalizeIp,
  readQuotaSnapshot,
} from "./ratelimit";

export { ClientIpUnavailableError, DatabaseTimeoutError, ModelOutputInvalidError, PipelineTimeoutError };
import {
  fetchRepliesGracefully,
  getDefaultRepliesProvider,
  REPLIES_TIMEOUT_MS,
  type RepliesProvider,
} from "./replies";
import type {
  FetchedTweet,
  FilteredRepliesResult,
  Layer1Metrics,
  RateApiResponse,
  RatingRecord,
  RepliesFetchResult,
} from "./types";
import {
  MODEL_CALL_TIMEOUT_MS,
  rateTweetWithVertex,
  type VertexRatingResult,
} from "./vertex";

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Absolute wall-clock budget for one /api/rate request (Vercel maxDuration = 60s).
 * `deadlineMs = requestStartedAt + RATE_PIPELINE_BUDGET_MS` is computed ONCE and
 * threaded through every stage: cache read, quota reservation, FxTwitter,
 * Replies, model call (all attempts + backoffs) and the final DB write.
 */
export const RATE_PIPELINE_BUDGET_MS = 50_000;

/**
 * Time kept free at the end of the pipeline for the DB write of the finished
 * rating (or, on failure, the quota refund). Upstream stages (FxTwitter, Replies,
 * model) must finish by `deadlineMs - DB_FINALIZE_RESERVE_MS`.
 */
export const DB_FINALIZE_RESERVE_MS = 6_000;

/** Upper bound for saving the finished rating (also capped by the deadline). */
export const DB_WRITE_TIMEOUT_MS = 4_000;

/** Upper bound for a single storage read / quota reservation on the hot path. */
export const DB_READ_TIMEOUT_MS = 5_000;

/**
 * Hard bound for the per-IP / global quota refund after a failure. Since every
 * other stage ends by `deadlineMs` (50s), the refund always completes by ~54s,
 * leaving headroom before the platform's 60s kill.
 */
export const QUOTA_REFUND_TIMEOUT_MS = 4_000;

/** Below this much time left, an upstream stage is not even started. */
export const MIN_STAGE_TIME_MS = 1_000;

export class RateLimitExceededError extends Error {
  readonly code = "RATE_LIMIT_EXCEEDED";
  readonly statusCode = 429;
  readonly limit: number;
  readonly reason: QuotaDenyReason;

  constructor(limit: number, reason: QuotaDenyReason = "IP_LIMIT_EXCEEDED") {
    const message =
      reason === "GLOBAL_HARD_LIMIT_EXCEEDED"
        ? "全站今日上游调用已达安全上限，请明日再试（已缓存文章仍可无限免费查看）"
        : reason === "GLOBAL_LIMIT_EXCEEDED"
          ? "全站今日免费新评总额度已用完，请明日再试（已缓存文章仍可无限免费查看）"
          : reason === "PROBE_LIMIT_EXCEEDED"
            ? "今日未缓存请求次数已达上限，请明日再试（已缓存文章仍可无限免费查看）"
            : `今日免费新评额度（${limit} 篇/天）已用完，已缓存文章仍可无限免费查看`;
    super(message);
    this.name = "RateLimitExceededError";
    this.limit = limit;
    this.reason = reason;
  }
}

export interface RateTweetDependencies {
  fetchTweet?: (
    tweetId: string,
    options?: { timeoutMs?: number }
  ) => Promise<FetchedTweet>;
  rateTweet?: (params: {
    tweet: FetchedTweet;
    metrics: Layer1Metrics;
    repliesResult: RepliesFetchResult;
    filteredReplies: FilteredRepliesResult;
    timeoutBudgetMs?: number;
    /** Absolute upstream deadline (pipeline deadline minus DB finalize reserve). */
    deadlineMs?: number;
    clock?: () => number;
  }) => Promise<VertexRatingResult>;
}

/**
 * Quota refund policy after atomic pre-reservation:
 * - TweetNotFoundError (404): keep per-IP & global quota consumed (no refund) so
 *   brute-force scanning of nonexistent Tweet IDs stops after the 5/day IP cap.
 * - NotLongFormError (422, non-X-Article tweets / Blue-V long posts),
 *   ModelOutputInvalidError (502, incomplete model JSON),
 *   PipelineTimeoutError / DatabaseTimeoutError (503) & unexpected upstream/model
 *   5xx errors: refund the per-IP & global rating quota so users are not
 *   penalized for non-article posts, broken model output or transient outages, while
 *   the separate per-IP anti-probe counter (DAILY_PROBE_LIMIT, default 15/day) is
 *   NEVER refunded, capping total uncached upstream probing per IP per day.
 */
export function shouldRefundReservedQuota(err: unknown): boolean {
  if (err instanceof TweetNotFoundError) {
    return false;
  }
  if (
    err instanceof NotLongFormError ||
    err instanceof ModelOutputInvalidError ||
    err instanceof PipelineTimeoutError ||
    err instanceof DatabaseTimeoutError
  ) {
    return true;
  }
  return true;
}

export async function rateOrGetCachedTweet(params: {
  tweetId: string;
  ip: string | null;
  ownerToken: string | null;
  expectedOwnerToken?: string;
  forceRefresh?: boolean;
  dailyLimit?: number;
  globalLimit?: number;
  globalHardLimit?: number;
  probeLimit?: number;
  now?: Date;
  storage?: StorageBackend;
  repliesProvider?: RepliesProvider;
  deps?: RateTweetDependencies;
  /** Injectable monotonic clock for tests; defaults to Date.now. */
  clock?: () => number;
}): Promise<RateApiResponse> {
  const clock = params.clock ?? Date.now;
  const requestStartedAt = clock();
  // One absolute deadline for the entire request; upstream stages must leave the
  // DB finalize / refund reserve untouched.
  const deadlineMs = requestStartedAt + RATE_PIPELINE_BUDGET_MS;
  const upstreamDeadlineMs = deadlineMs - DB_FINALIZE_RESERVE_MS;
  const remainingUntil = (deadline: number) => deadline - clock();
  const boundedDb = <T>(op: string, promise: Promise<T>, cap = DB_READ_TIMEOUT_MS) =>
    withTimeout(
      promise,
      Math.min(cap, Math.max(0, remainingUntil(deadlineMs))),
      () => new DatabaseTimeoutError(op)
    );
  const storage = params.storage ?? getStorage();
  const repliesProvider = params.repliesProvider ?? getDefaultRepliesProvider();
  const fetchTweet = params.deps?.fetchTweet ?? fetchTweetFromFxTwitter;
  const rateTweet = params.deps?.rateTweet ?? rateTweetWithVertex;

  const ipLimit = params.dailyLimit ?? getDailyFreeLimit();
  const globalLimit = params.globalLimit ?? getGlobalDailyRateLimit();
  const globalHardLimit = params.globalHardLimit ?? getGlobalDailyHardLimit();
  const probeLimit = params.probeLimit ?? getDailyProbeLimit(ipLimit);
  const nowDate = params.now ?? new Date();
  const dayKey = getDayKey(nowDate);

  const isOwner = isOwnerBypass(params.ownerToken, params.expectedOwnerToken);
  const allowForce = Boolean(params.forceRefresh && isOwner);
  const normalizedIp = normalizeIp(params.ip);

  // 1. Cache hits are ALWAYS completely free and never touch per-IP or global quota,
  //    even when client IP is unavailable (e.g. production without trusted proxy header).
  if (!allowForce) {
    const cached = await boundedDb(
      "getCachedRating",
      storage.getCachedRating(params.tweetId, nowDate.toISOString())
    );
    // Legacy incomplete/default C-0 rows and historical non-X-Article rows are never served.
    if (cached && cached.is_article === true && isPersistableRating(cached)) {
      const snapshot = await boundedDb("readQuotaSnapshot", readQuotaSnapshot({
        storage,
        ip: normalizedIp,
        ownerToken: params.ownerToken,
        expectedOwnerToken: params.expectedOwnerToken,
        dailyLimit: ipLimit,
        now: nowDate,
      }));
      return {
        cached: true,
        rating: cached,
        quota: {
          ...snapshot.quota,
          charged: false,
        },
      };
    }
  }

  // 2. Fail closed for uncached anonymous requests when no valid normalized client IP
  //    is available (e.g. production with TRUSTED_PROXY_HEADER=none or missing/invalid header).
  //    Must reject BEFORE touching inflight, quota counters, or any upstream service.
  if (!isOwner && !normalizedIp) {
    throw new ClientIpUnavailableError();
  }

  const ipQuotaKey = !isOwner ? buildIpQuotaKey(normalizedIp!) : "";
  const probeQuotaKey = !isOwner ? buildProbeQuotaKey(normalizedIp!) : "";

  // Helper to verify whether a joining caller is permitted to await an existing
  // uncached single-flight request without allowing exhausted anonymous IPs to bypass quota.
  const ensureCanJoinInflight = async (initiatorQuotaKey: string | null) => {
    if (isOwner) {
      return {
        bypassed: true,
        limit: ipLimit,
        remaining: null as number | null,
        charged: false,
      };
    }

    const ipUsed = await boundedDb(
      "getDailyUsage",
      storage.getDailyUsage(ipQuotaKey, dayKey)
    );
    if (initiatorQuotaKey !== ipQuotaKey) {
      const [globalUsed, probeUsed, globalUpstreamAttempts] = await boundedDb(
        "getDailyUsage",
        Promise.all([
          storage.getDailyUsage(GLOBAL_ANON_QUOTA_KEY, dayKey),
          storage.getDailyUsage(probeQuotaKey, dayKey),
          storage.getGlobalUpstreamAttempts(dayKey),
        ])
      );
      if (globalUpstreamAttempts >= globalHardLimit) {
        throw new RateLimitExceededError(
          globalHardLimit,
          "GLOBAL_HARD_LIMIT_EXCEEDED"
        );
      }
      if (probeUsed >= probeLimit) {
        throw new RateLimitExceededError(probeLimit, "PROBE_LIMIT_EXCEEDED");
      }
      if (ipUsed >= ipLimit) {
        throw new RateLimitExceededError(ipLimit, "IP_LIMIT_EXCEEDED");
      }
      if (globalUsed >= globalLimit) {
        throw new RateLimitExceededError(globalLimit, "GLOBAL_LIMIT_EXCEEDED");
      }
    }

    return {
      bypassed: false,
      limit: ipLimit,
      remaining: Math.max(0, ipLimit - ipUsed),
      charged: false,
    };
  };

  // 2. Check existing in-flight single-flight entry before reserving a new slot.
  const existingBefore = !allowForce ? getInflightEntry(params.tweetId) : undefined;
  if (existingBefore) {
    const joinQuota = await ensureCanJoinInflight(existingBefore.initiatorQuotaKey);
    const rating = await withTimeout(
      existingBefore.promise,
      Math.max(0, remainingUntil(deadlineMs)),
      () => new PipelineTimeoutError("inflight")
    );
    return {
      cached: false,
      rating,
      quota: joinQuota,
    };
  }

  // 3. Atomically pre-reserve quota BEFORE calling any upstream service.
  // For SqliteStorage we invoke reserveDailyQuotaSync so there is zero async gap
  // between checking inflight, reserving quota, and registering the inflight entry.
  // Unique per request: lets a refund confirm (idempotently) whether THIS
  // reservation was committed, even if we stopped waiting before the COMMIT.
  const reservationId = randomUUID();
  const reservationParams = {
    reservationId,
    ipQuotaKey,
    globalQuotaKey: GLOBAL_ANON_QUOTA_KEY,
    probeQuotaKey,
    dayKey,
    ipLimit,
    globalLimit,
    globalHardLimit,
    probeLimit,
  };

  let reservation: QuotaReservationResult | null = null;
  let reserved = false;

  // Bounded, idempotent quota rollback keyed by this request's reservationId:
  // always finishes within QUOTA_REFUND_TIMEOUT_MS (< DB_FINALIZE_RESERVE_MS) so a
  // slow DB can never push the response past the platform deadline, and refunds
  // at most once even if called for a reservation whose outcome was unknown.
  const refundReservedQuota = () =>
    withTimeout(
      storage.releaseDailyQuota(
        {
          reservationId,
          ipQuotaKey,
          globalQuotaKey: GLOBAL_ANON_QUOTA_KEY,
          dayKey,
        },
        { timeoutMs: QUOTA_REFUND_TIMEOUT_MS }
      ),
      QUOTA_REFUND_TIMEOUT_MS,
      () => new DatabaseTimeoutError("releaseDailyQuota")
    ).catch(() => undefined);

  if (!isOwner) {
    if (storage.reserveDailyQuotaSync) {
      reservation = storage.reserveDailyQuotaSync(reservationParams);
    } else {
      // The DB operation itself gets the remaining budget (statement_timeout),
      // not just the JS-side wait.
      const reserveBudgetMs = Math.min(
        DB_READ_TIMEOUT_MS,
        Math.max(0, remainingUntil(deadlineMs))
      );
      try {
        reservation = await withTimeout(
          storage.reserveDailyQuota(reservationParams, { timeoutMs: reserveBudgetMs }),
          reserveBudgetMs,
          () => new DatabaseTimeoutError("reserveDailyQuota")
        );
      } catch (err) {
        // Outcome unknown (timeout / connection loss may race the COMMIT):
        // confirm-and-refund by reservationId. No-op if it never committed.
        await refundReservedQuota();
        throw err;
      }
    }

    if (!reservation.allowed) {
      const reason = reservation.reason ?? "IP_LIMIT_EXCEEDED";
      const limitForError =
        reason === "GLOBAL_HARD_LIMIT_EXCEEDED"
          ? globalHardLimit
          : reason === "GLOBAL_LIMIT_EXCEEDED"
            ? globalLimit
            : reason === "PROBE_LIMIT_EXCEEDED"
              ? probeLimit
              : ipLimit;
      throw new RateLimitExceededError(limitForError, reason);
    }
    reserved = true;
  }

  // 4. Re-check inflight synchronously (handles async Postgres reservation race).
  const existingAfter = !allowForce ? getInflightEntry(params.tweetId) : undefined;
  if (existingAfter) {
    if (reserved) {
      await refundReservedQuota();
    }
    const ipUsed = isOwner
      ? 0
      : await boundedDb("getDailyUsage", storage.getDailyUsage(ipQuotaKey, dayKey));
    const rating = await withTimeout(
      existingAfter.promise,
      Math.max(0, remainingUntil(deadlineMs)),
      () => new PipelineTimeoutError("inflight")
    );
    return {
      cached: false,
      rating,
      quota: isOwner
        ? { bypassed: true, limit: ipLimit, remaining: null, charged: false }
        : {
            bypassed: false,
            limit: ipLimit,
            remaining: Math.max(0, ipLimit - ipUsed),
            charged: false,
          },
    };
  }

  // 5. Register single-flight upstream task synchronously (no await before this).
  // Strictly sequence free FxTwitter eligibility verification BEFORE calling any
  // paid replies provider or Vertex AI so 404 / short-post 422 never incur paid costs.
  const entry = registerInflightTask(
    params.tweetId,
    isOwner ? null : ipQuotaKey,
    async () => {
      const requireUpstreamTime = (stage: string): number => {
        const left = remainingUntil(upstreamDeadlineMs);
        if (left < MIN_STAGE_TIME_MS) {
          throw new PipelineTimeoutError(stage);
        }
        return left;
      };

      // FxTwitter: bounded by min(18s, time left before the upstream deadline).
      const fxBudgetMs = Math.min(FXTWITTER_TIMEOUT_MS, requireUpstreamTime("fxtwitter"));
      const tweet = await withTimeout(
        fetchTweet(params.tweetId, { timeoutMs: fxBudgetMs }),
        fxBudgetMs,
        () => new PipelineTimeoutError("fxtwitter")
      );
      if (!tweet.is_article) {
        throw new NotLongFormError();
      }

      // Replies: bounded by min(10s, time left); degrades gracefully (never fails
      // the request) and is skipped entirely when the budget is already gone.
      const repliesLeftMs = remainingUntil(upstreamDeadlineMs);
      const repliesResult: RepliesFetchResult =
        repliesLeftMs >= MIN_STAGE_TIME_MS
          ? await fetchRepliesGracefully(params.tweetId, repliesProvider, 20, {
              timeoutMs: Math.min(REPLIES_TIMEOUT_MS, repliesLeftMs),
            })
          : {
              source: "unavailable",
              reason: "评论数据源请求超时或连接失败，已自动降级为中性保守评分",
              replies: [],
            };

      const metrics = computeLayer1Metrics(tweet.content, tweet.metrics);
      const filteredReplies = filterWaterReplies(
        repliesResult.replies,
        tweet.author_handle
      );

      // Model (incl. retries/backoffs): capped by the same absolute upstream deadline.
      const modelBudgetMs = Math.min(
        MODEL_CALL_TIMEOUT_MS,
        remainingUntil(upstreamDeadlineMs)
      );
      const vertexResult = await withTimeout(
        rateTweet({
          tweet,
          metrics,
          repliesResult,
          filteredReplies,
          timeoutBudgetMs: modelBudgetMs,
          deadlineMs: upstreamDeadlineMs,
          clock,
        }),
        Math.max(0, remainingUntil(upstreamDeadlineMs)),
        () => new PipelineTimeoutError("model")
      );

      const now = new Date();
      const expires = new Date(now.getTime() + CACHE_TTL_MS);

      const record: RatingRecord = {
        tweet_id: tweet.tweet_id,
        url: tweet.url,
        author_name: tweet.author_name,
        author_handle: tweet.author_handle,
        author_avatar: tweet.author_avatar,
        title: tweet.title,
        is_article: tweet.is_article,
        char_len: metrics.char_len,
        estimated_read_mins: metrics.estimated_read_mins,
        metrics,
        grade: vertexResult.normalized.grade,
        total_score: vertexResult.normalized.total_score,
        breakdown: vertexResult.normalized.breakdown,
        penalties: vertexResult.normalized.penalties,
        penalty_total: vertexResult.normalized.penalty_total,
        tags: vertexResult.normalized.tags,
        verdict: vertexResult.normalized.verdict,
        reply_sentiment: vertexResult.normalized.reply_sentiment,
        unique_value: vertexResult.normalized.unique_value,
        replies_source: repliesResult.source,
        replies_notice: repliesResult.reason ?? null,
        water_reply_count: filteredReplies.water_reply_count,
        substantive_reply_count: filteredReplies.substantive_reply_count,
        model: vertexResult.model,
        usage: vertexResult.usage,
        rated_at: now.toISOString(),
        expires_at: expires.toISOString(),
      };

      // Persistence guard (second line of defence after strict model-output
      // validation): incomplete / default C-0 ratings never reach the DB, the
      // cache or the public leaderboard.
      assertPersistableRating(record);

      // DB write: bounded by min(4s, time left before the absolute deadline).
      const writeBudgetMs = Math.min(DB_WRITE_TIMEOUT_MS, remainingUntil(deadlineMs));
      if (writeBudgetMs <= 0) {
        throw new PipelineTimeoutError("saveRating");
      }
      await withTimeout(
        storage.saveRating(record, { timeoutMs: writeBudgetMs }),
        writeBudgetMs,
        () => new DatabaseTimeoutError("saveRating")
      );
      return record;
    }
  );

  try {
    const rating = await entry.promise;
    return {
      cached: false,
      rating,
      quota: isOwner
        ? {
            bypassed: true,
            limit: ipLimit,
            remaining: null,
            charged: false,
          }
        : {
            bypassed: false,
            limit: ipLimit,
            remaining: Math.max(0, ipLimit - (reservation?.ipUsed ?? 1)),
            charged: true,
          },
    };
  } catch (err) {
    if (reserved && shouldRefundReservedQuota(err)) {
      await refundReservedQuota();
    }
    throw err;
  }
}
