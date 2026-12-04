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
  ModelOutputInvalidError,
  PipelineTimeoutError,
  rateOrGetCachedTweet,
  RateLimitExceededError,
} from "@/lib/rate-service";
import {
  extractClientIp,
  extractRequestRemoteAddress,
} from "@/lib/ratelimit";
import { InvalidInputError, parseTweetId } from "@/lib/validation";
import { VertexConfigError, VertexUnavailableError } from "@/lib/vertex";
import { toWireRecord } from "@/lib/wire";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const FIXED_ERROR_MESSAGES = {
  INVALID_JSON: "请求体必须是合法 JSON",
  INVALID_INPUT: "请提供有效的 x.com 或 twitter.com 帖子链接或 Tweet ID",
  NOT_LONG_FORM: "仅支持 X 长文（X Article），普通推文与长贴不参与避雷评级",
  TWEET_NOT_FOUND: "未找到该 X 帖子，可能已删除或为私密账号内容",
  UPSTREAM_FETCH_ERROR: "抓取 X 原文失败，请稍后重试",
  MODEL_UNAVAILABLE: "评分引擎当前繁忙或暂不可用，请稍后重试",
  MODEL_INVALID_OUTPUT: "评分引擎返回结果不完整，本次未扣除额度，请稍后重试",
  UPSTREAM_TIMEOUT: "评级服务响应超时，本次未扣除额度，请稍后重试",
  DB_TIMEOUT: "数据存储响应超时，本次未扣除额度，请稍后重试",
  VERTEX_NOT_CONFIGURED: "评分服务尚未完成配置",
  INTERNAL_ERROR: "评级服务发生未知错误，请稍后重试",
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

  const rawInput = body.tweet_id ?? body.url;
  const forceRefresh = body.force === true;

  let tweetId: string;
  try {
    tweetId = parseTweetId(rawInput);
  } catch (err) {
    return corsJson(
      request,
      createFixedErrorPayload({
        code: "INVALID_INPUT",
        message:
          err instanceof InvalidInputError
            ? FIXED_ERROR_MESSAGES.INVALID_INPUT
            : FIXED_ERROR_MESSAGES.INVALID_INPUT,
        requestId,
      }),
      { status: 400 }
    );
  }

  // Anonymous rate limiting relies solely on normalized trusted client IP;
  // client-controlled x-device-id is intentionally ignored.
  const ownerToken = request.headers.get("x-owner-token");
  const remoteAddress = extractRequestRemoteAddress(request);
  const ip = extractClientIp(request.headers, { remoteAddress });

  try {
    const result = await rateOrGetCachedTweet({
      tweetId,
      ip,
      ownerToken,
      forceRefresh,
    });
    return corsJson(
      request,
      { ...result, rating: toWireRecord(result.rating) },
      { status: 200 }
    );
  } catch (err) {
    if (err instanceof ClientIpUnavailableError) {
      logSafeApiError({
        requestId,
        route: "/api/rate",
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
    if (err instanceof RateLimitExceededError) {
      const rateLimitMsg =
        err.reason === "GLOBAL_HARD_LIMIT_EXCEEDED"
          ? "全站今日上游调用已达安全上限，请明日再试（已缓存文章仍可无限免费查看）"
          : err.reason === "GLOBAL_LIMIT_EXCEEDED"
            ? "全站今日免费新评总额度已用完，请明日再试（已缓存文章仍可无限免费查看）"
            : err.reason === "PROBE_LIMIT_EXCEEDED"
              ? "今日未缓存请求次数已达上限，请明日再试（已缓存文章仍可无限免费查看）"
              : `今日免费新评额度（${err.limit} 篇/天）已用完，已缓存文章仍可无限免费查看`;
      return corsJson(
        request,
        createFixedErrorPayload({
          code: err.code,
          message: rateLimitMsg,
          requestId,
          limit: err.limit,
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
    if (err instanceof UpstreamFetchError) {
      logSafeApiError({
        requestId,
        route: "/api/rate",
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
    if (err instanceof VertexUnavailableError) {
      logSafeApiError({
        requestId,
        route: "/api/rate",
        service: "vertex",
        code: err.code,
        status: err.upstreamStatus ?? err.statusCode,
      });
      return corsJson(
        request,
        createFixedErrorPayload({
          code: err.code,
          message: FIXED_ERROR_MESSAGES.MODEL_UNAVAILABLE,
          requestId,
        }),
        { status: err.statusCode }
      );
    }
    if (
      err instanceof ModelOutputInvalidError ||
      err instanceof PipelineTimeoutError ||
      err instanceof DatabaseTimeoutError
    ) {
      // Refundable, bounded failures: incomplete model JSON (502) or a stage /
      // storage call that ran out of the shared deadline (503). Never 500/504.
      logSafeApiError({
        requestId,
        route: "/api/rate",
        service:
          err instanceof ModelOutputInvalidError
            ? "vertex"
            : err instanceof DatabaseTimeoutError
              ? "storage"
              : "pipeline",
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
    if (err instanceof VertexConfigError) {
      logSafeApiError({
        requestId,
        route: "/api/rate",
        service: "vertex",
        code: err.code,
        status: err.statusCode,
      });
      return corsJson(
        request,
        createFixedErrorPayload({
          code: err.code,
          message: FIXED_ERROR_MESSAGES.VERTEX_NOT_CONFIGURED,
          requestId,
        }),
        { status: err.statusCode }
      );
    }

    logSafeApiError({
      requestId,
      route: "/api/rate",
      service: "rate-service",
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
