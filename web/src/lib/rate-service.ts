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
  EXTERNAL_ENRICH_TWEET_MAX_CHARS,
  type ExternalArticleMeta,
} from "../shared/external-article";
import {
  isGenericArticleTitle,
  pickBetterTitle,
  SCORING_VERSION,
  stripStandaloneUrls,
} from "../shared/scoring";
import {
  EXTERNAL_FETCH_TIMEOUT_MS,
  fetchAndExtractExternalArticle,
  type ExternalArticleExtractionOutcome,
  type ExternalArticleFetchOptions,
} from "./external-article";
import type { FetchedTweet, RateApiResponse, RatingRecord } from "./types";
import {
  MIN_MODEL_ATTEMPT_MS,
  MODEL_CALL_TIMEOUT_MS,
  rateTweetWithVertex,
  type VertexRatingResult,
} from "./vertex";

export const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Absolute wall-clock budget for one /api/rate request (Vercel maxDuration = 60s).
 * `deadlineMs = requestStartedAt + RATE_PIPELINE_BUDGET_MS` is computed ONCE and
 * threaded through every stage: cache read, quota reservation, FxTwitter,
 * model call (all attempts + backoffs) and the final DB write.
 */
export const RATE_PIPELINE_BUDGET_MS = 50_000;

/**
 * Time kept free at the end of the pipeline for the DB write of the finished
 * rating (or, on failure, the quota refund). Upstream stages (FxTwitter, model)
 * must finish by `deadlineMs - DB_FINALIZE_RESERVE_MS`.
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
  extractExternalArticle?: (
    url: string,
    options?: ExternalArticleFetchOptions
  ) => Promise<ExternalArticleExtractionOutcome>;
  rateTweet?: (params: {
    tweet: FetchedTweet;
    timeoutBudgetMs?: number;
    /** Absolute upstream deadline (pipeline deadline minus DB finalize reserve). */
    deadlineMs?: number;
    clock?: () => number;
  }) => Promise<VertexRatingResult>;
}

function buildEnrichedExternalContent(
  tweet: FetchedTweet,
  outcome: Extract<ExternalArticleExtractionOutcome, { ok: true }>
): string {
  const parts: string[] = [];
  const tweetIntro = stripStandaloneUrls(tweet.content);
  if (tweetIntro.length > 0) {
    parts.push(`【原推文导语】\n${tweetIntro}`);
  }

  const headerLines = [
    `【外链文章正文（来源：${outcome.meta.domain}${
      outcome.meta.site ? ` · ${outcome.meta.site}` : ""
    }）】`,
  ];
  if (outcome.meta.title) {
    headerLines.push(`标题：${outcome.meta.title}`);
  }
  if (outcome.meta.published_at) {
    headerLines.push(`发布时间：${outcome.meta.published_at}`);
  }
  if (outcome.meta.word_count > 0) {
    headerLines.push(`词数：约 ${outcome.meta.word_count} 词`);
  }

  parts.push(`${headerLines.join("\n")}\n\n${outcome.budgetedMarkdown}`);
  return parts.join("\n\n");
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
  const fetchTweet = params.deps?.fetchTweet ?? fetchTweetFromFxTwitter;
  const extractExternalArticle =
    params.deps?.extractExternalArticle ?? fetchAndExtractExternalArticle;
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
  // Strictly sequence free FxTwitter eligibility verification BEFORE calling the
  // paid model so 404 / short-post 422 never incur paid costs.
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
      const externalUrls = Array.isArray(tweet.external_urls)
        ? tweet.external_urls
        : [];
      const hasExternalUrls = externalUrls.length > 0;
      if (!tweet.is_article && !hasExternalUrls) {
        throw new NotLongFormError();
      }

      // Optional external-article deep reading (SSRF-safe + fail-open to tweet text).
      // Triggered when a tweet contains an external blog/article link and either is
      // not an X Article or has short body text (< 1,500 chars).
      let tweetForModel: FetchedTweet = tweet;
      let externalArticleMeta: ExternalArticleMeta | null = null;
      let effectiveIsArticle = tweet.is_article;

      const shouldReadExternal =
        hasExternalUrls &&
        (!tweet.is_article ||
          tweet.content.trim().length < EXTERNAL_ENRICH_TWEET_MAX_CHARS);

      if (shouldReadExternal) {
        const primaryUrl = externalUrls[0];
        const extBudgetMs = Math.min(
          EXTERNAL_FETCH_TIMEOUT_MS,
          remainingUntil(upstreamDeadlineMs) - MIN_MODEL_ATTEMPT_MS - 1_000
        );

        let domain = "unknown";
        try {
          domain = new URL(primaryUrl).hostname.toLowerCase();
        } catch {
          domain = "unknown";
        }

        if (extBudgetMs < 500) {
          externalArticleMeta = {
            status: "timeout",
            url: primaryUrl,
            domain,
            title: null,
            site: null,
            authors: [],
            published_at: null,
            word_count: 0,
            is_article: false,
            char_len: 0,
            truncated: false,
            reason: "insufficient_pipeline_budget",
          };
        } else {
          let outcome: ExternalArticleExtractionOutcome;
          try {
            outcome = await withTimeout(
              extractExternalArticle(primaryUrl, {
                timeoutMs: extBudgetMs,
                clock,
              }),
              extBudgetMs + 250,
              () => new PipelineTimeoutError("external_article")
            );
          } catch {
            outcome = {
              ok: false,
              meta: {
                status: "timeout",
                url: primaryUrl,
                domain,
                title: null,
                site: null,
                authors: [],
                published_at: null,
                word_count: 0,
                is_article: false,
                char_len: 0,
                truncated: false,
                reason: "extract_timeout",
              },
            };
          }

          externalArticleMeta = outcome.meta;
          if (outcome.ok) {
            const enrichedContent = buildEnrichedExternalContent(tweet, outcome);
            const enrichedTitle =
              !tweet.is_article || isGenericArticleTitle(tweet.title)
                ? pickBetterTitle(outcome.meta.title, tweet.title)
                : tweet.title;
            tweetForModel = {
              ...tweet,
              is_article: true,
              title: enrichedTitle,
              content: enrichedContent,
              external_article: outcome.meta,
            };
            effectiveIsArticle = true;
          } else {
            // Fail-open to original tweet text with degraded external_article status.
            tweetForModel = {
              ...tweet,
              external_article: outcome.meta,
            };
          }
        }
      }

      // Display metadata only (read time, public counts) — never passed to the model.
      const metrics = computeLayer1Metrics(tweetForModel.content, tweetForModel.metrics);

      // Model (incl. retries/backoffs): capped by the same absolute upstream deadline.
      const modelBudgetMs = Math.min(
        MODEL_CALL_TIMEOUT_MS,
        remainingUntil(upstreamDeadlineMs)
      );
      const vertexResult = await withTimeout(
        rateTweet({
          tweet: tweetForModel,
          timeoutBudgetMs: modelBudgetMs,
          deadlineMs: upstreamDeadlineMs,
          clock,
        }),
        Math.max(0, remainingUntil(upstreamDeadlineMs)),
        () => new PipelineTimeoutError("model")
      );

      const now = params.now ?? new Date();
      const expires = new Date(now.getTime() + CACHE_TTL_MS);

      const record: RatingRecord = {
        tweet_id: tweetForModel.tweet_id,
        url: tweetForModel.url,
        author_name: tweetForModel.author_name,
        author_handle: tweetForModel.author_handle,
        author_avatar: tweetForModel.author_avatar,
        title: tweetForModel.title,
        is_article: effectiveIsArticle,
        char_len: metrics.char_len,
        estimated_read_mins: metrics.estimated_read_mins,
        metrics,
        scoring_version: SCORING_VERSION,
        grade: vertexResult.normalized.grade,
        total_score: vertexResult.normalized.total_score,
        breakdown: vertexResult.normalized.breakdown,
        penalties: vertexResult.normalized.penalties,
        penalty_total: vertexResult.normalized.penalty_total,
        tags: vertexResult.normalized.tags,
        verdict: vertexResult.normalized.verdict,
        unique_value: vertexResult.normalized.unique_value,
        model: vertexResult.model,
        usage: vertexResult.usage,
        rated_at: now.toISOString(),
        expires_at: expires.toISOString(),
        ...(externalArticleMeta ? { external_article: externalArticleMeta } : {}),
      };

      // If this was a non-X-Article tweet whose external link failed/degraded,
      // validate score completeness and return fail-open WITHOUT caching a
      // transient degradation or polluting the public long-form leaderboard.
      if (!effectiveIsArticle) {
        assertPersistableRating({ ...record, is_article: true });
        return record;
      }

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
