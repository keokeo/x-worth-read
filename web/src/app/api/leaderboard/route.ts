import {
  createFixedErrorPayload,
  createRequestId,
  logSafeApiError,
} from "@/lib/api-error";
import { corsJson, corsOptions, guardApiRequest } from "@/lib/cors";
import { getStorage, type LeaderboardQuery } from "@/lib/db";
import { scheduleBackgroundMetricsRefresh } from "@/lib/metrics-refresh";
import { toWireRecord } from "@/lib/wire";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const ALLOWED_VIEWS = new Set(["good", "avoid", "all", "S", "A", "B", "C"]);
const ALLOWED_SORTS = new Set(["score", "latest", "bookmarks"]);

export async function OPTIONS(request: Request) {
  return corsOptions(request);
}

export async function GET(request: Request) {
  const requestId = createRequestId();

  const guardError = guardApiRequest(request, requestId, {
    requireJsonContentType: false,
  });
  if (guardError) {
    return guardError;
  }

  const { searchParams } = new URL(request.url);
  const rawView = searchParams.get("view") ?? "all";
  const rawSort = searchParams.get("sort") ?? "score";
  const rawTag = searchParams.get("tag") ?? undefined;
  const rawLimit = Number(searchParams.get("limit") ?? "30");
  const rawOffset = Number(searchParams.get("offset") ?? "0");

  const query: LeaderboardQuery = {
    view: ALLOWED_VIEWS.has(rawView)
      ? (rawView as LeaderboardQuery["view"])
      : "all",
    sort: ALLOWED_SORTS.has(rawSort)
      ? (rawSort as LeaderboardQuery["sort"])
      : "score",
    tag: rawTag ? rawTag.trim().slice(0, 32) : undefined,
    limit: Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, rawLimit)) : 30,
    offset: Number.isFinite(rawOffset) ? Math.max(0, rawOffset) : 0,
  };

  try {
    const storage = getStorage();
    const data = await storage.listLeaderboard(query);
    scheduleBackgroundMetricsRefresh({
      storage,
      totalRated: data.stats.total_rated,
    });
    return corsJson(
      request,
      { ...data, items: data.items.map(toWireRecord) },
      { status: 200 }
    );
  } catch {
    logSafeApiError({
      requestId,
      route: "/api/leaderboard",
      service: "storage",
      code: "INTERNAL_ERROR",
      status: 500,
    });
    return corsJson(
      request,
      createFixedErrorPayload({
        code: "INTERNAL_ERROR",
        message: "读取榜单数据失败，请稍后重试",
        requestId,
      }),
      { status: 500 }
    );
  }
}
