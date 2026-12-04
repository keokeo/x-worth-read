import {
  createFixedErrorPayload,
  createRequestId,
  logSafeApiError,
} from "@/lib/api-error";
import { corsJson, corsOptions, guardApiRequest } from "@/lib/cors";
import { getStorage } from "@/lib/db";
import { sanitizeTweetIdBatch } from "@/lib/validation";
import { toWireRecord } from "@/lib/wire";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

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
        message: "请求体必须是合法 JSON",
        requestId,
      }),
      { status: 400 }
    );
  }

  const tweetIds = sanitizeTweetIdBatch(body.tweet_ids, 50);
  if (tweetIds.length === 0) {
    return corsJson(request, { ratings: {} }, { status: 200 });
  }

  try {
    const storage = getStorage();
    const ratings = await storage.getRatingsBatch(tweetIds);
    const wire = Object.fromEntries(
      Object.entries(ratings).map(([id, record]) => [id, toWireRecord(record)])
    );
    return corsJson(request, { ratings: wire }, { status: 200 });
  } catch {
    logSafeApiError({
      requestId,
      route: "/api/ratings/batch",
      service: "storage",
      code: "INTERNAL_ERROR",
      status: 500,
    });
    return corsJson(
      request,
      createFixedErrorPayload({
        code: "INTERNAL_ERROR",
        message: "批量查询缓存失败，请稍后重试",
        requestId,
      }),
      { status: 500 }
    );
  }
}
