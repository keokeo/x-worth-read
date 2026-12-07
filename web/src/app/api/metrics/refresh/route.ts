import {
  API_ERROR_MESSAGES,
  createFixedErrorPayload,
  createRequestId,
  logSafeApiError,
} from "@/lib/api-error";
import { corsJson, corsOptions, guardApiRequest } from "@/lib/cors";
import {
  NotLongFormError,
  TweetNotFoundError,
  UpstreamFetchError,
} from "@/lib/fxtwitter";
import {
  ClientIpUnavailableError,
  DatabaseTimeoutError,
  MetricsRefreshRateLimitError,
  PipelineTimeoutError,
  RatingNotFoundError,
  refreshSingleTweetMetrics,
} from "@/lib/metrics-refresh";
import {
  extractClientIp,
  extractRequestRemoteAddress,
} from "@/lib/ratelimit";
import { InvalidInputError, isValidTweetId } from "@/lib/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const FIXED_ERROR_MESSAGES = {
  INVALID_JSON: "请求体必须是合法 JSON",
  INVALID_INPUT: "请提供合法的 15–22 位纯数字 Tweet ID",
  RATING_NOT_FOUND: "该文章尚未收录至好文榜，无法刷新热度",
  TWEET_NOT_FOUND: "原帖可能已删除或设为私密，暂无法刷新热度",
  NOT_LONG_FORM: "原帖当前不再是可读取的 X 长文，暂无法刷新热度",
  UPSTREAM_FETCH_ERROR: "拉取最新互动数失败，请稍后重试",
  UPSTREAM_TIMEOUT: "拉取最新互动数超时，请稍后重试",
  DB_TIMEOUT: "数据存储响应超时，请稍后重试",
  INTERNAL_ERROR: "刷新热度失败，请稍后重试",
} as const;

export async function OPTIONS(request: Request) {
  return corsOptions(request);
}

export async function POST(request: Request) {
  const requestId = createRequestId();

  const guardError = guardApiRequest(request, requestId, {
    requireJsonContentType: true,
  });
  if (guardError) {
    return guardError;
  }

  let body: Record<string, unknown>;
  try {
    const parsed = (await request.json()) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Body must be object");
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return corsJson(
      request,
      createFixedErrorPayload({
        code: "INVALID_JSON",
        message: FIXED_ERROR_MESSAGES.INVALID_JSON,
        requestId,
      }),
      { status: 400 }
    );
  }

  const rawTweetId = body.tweetId;
  if (!isValidTweetId(rawTweetId)) {
    return corsJson(
      request,
      createFixedErrorPayload({
        code: "INVALID_INPUT",
        message: FIXED_ERROR_MESSAGES.INVALID_INPUT,
        requestId,
      }),
      { status: 400 }
    );
  }

  const ownerToken = request.headers.get("x-owner-token");
  const remoteAddress = extractRequestRemoteAddress(request);
  const ip = extractClientIp(request.headers, { remoteAddress });

  try {
    const result = await refreshSingleTweetMetrics({
      tweetId: rawTweetId,
      ip,
      ownerToken,
    });
    return corsJson(request, result, { status: 200 });
  } catch (err) {
    if (err instanceof InvalidInputError) {
      return corsJson(
        request,
        createFixedErrorPayload({
          code: err.code,
          message: FIXED_ERROR_MESSAGES.INVALID_INPUT,
          requestId,
        }),
        { status: err.statusCode }
      );
    }
    if (err instanceof ClientIpUnavailableError) {
      logSafeApiError({
        requestId,
        route: "/api/metrics/refresh",
        service: "ratelimit",
        code: err.code,
        status: err.statusCode,
      });
      return corsJson(
        request,
        createFixedErrorPayload({
          code: err.code,
          message: API_ERROR_MESSAGES.CLIENT_IP_UNAVAILABLE,
          requestId,
        }),
        { status: err.statusCode }
      );
    }
    if (err instanceof MetricsRefreshRateLimitError) {
      return corsJson(
        request,
        createFixedErrorPayload({
          code: err.code,
          message: err.message,
          requestId,
          limit: err.limit,
        }),
        { status: err.statusCode }
      );
    }
    if (err instanceof RatingNotFoundError) {
      return corsJson(
        request,
        createFixedErrorPayload({
          code: err.code,
          message: FIXED_ERROR_MESSAGES.RATING_NOT_FOUND,
          requestId,
        }),
        { status: err.statusCode }
      );
    }
    if (err instanceof TweetNotFoundError) {
      return corsJson(
        request,
        createFixedErrorPayload({
          code: err.code,
          message: FIXED_ERROR_MESSAGES.TWEET_NOT_FOUND,
          requestId,
        }),
        { status: err.statusCode }
      );
    }
    if (err instanceof NotLongFormError) {
      return corsJson(
        request,
        createFixedErrorPayload({
          code: err.code,
          message: FIXED_ERROR_MESSAGES.NOT_LONG_FORM,
          requestId,
        }),
        { status: err.statusCode }
      );
    }
    if (err instanceof UpstreamFetchError) {
      logSafeApiError({
        requestId,
        route: "/api/metrics/refresh",
        service: "fxtwitter",
        code: err.code,
        status: err.upstreamStatus ?? err.statusCode,
      });
      return corsJson(
        request,
        createFixedErrorPayload({
          code: err.code,
          message: FIXED_ERROR_MESSAGES.UPSTREAM_FETCH_ERROR,
          requestId,
        }),
        { status: err.statusCode }
      );
    }
    if (err instanceof PipelineTimeoutError || err instanceof DatabaseTimeoutError) {
      logSafeApiError({
        requestId,
        route: "/api/metrics/refresh",
        service: err instanceof DatabaseTimeoutError ? "storage" : "fxtwitter",
        code: err.code,
        status: err.statusCode,
      });
      return corsJson(
        request,
        createFixedErrorPayload({
          code: err.code,
          message: FIXED_ERROR_MESSAGES[err.code],
          requestId,
        }),
        { status: err.statusCode }
      );
    }

    logSafeApiError({
      requestId,
      route: "/api/metrics/refresh",
      service: "metrics-refresh",
      code: "INTERNAL_ERROR",
      status: 500,
    });
    return corsJson(
      request,
      createFixedErrorPayload({
        code: "INTERNAL_ERROR",
        message: FIXED_ERROR_MESSAGES.INTERNAL_ERROR,
        requestId,
      }),
      { status: 500 }
    );
  }
}
