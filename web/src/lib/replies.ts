import { proxyFetch } from "./http";
import type { RepliesFetchResult, ReplyItem } from "./types";
import { isValidTweetId } from "./validation";

export interface RepliesProvider {
  readonly name: string;
  isConfigured(): boolean;
  fetchReplies(
    tweetId: string,
    limit?: number,
    options?: { timeoutMs?: number }
  ): Promise<RepliesFetchResult>;
}

/** Hard cap for the replies provider; callers may pass a smaller remaining budget. */
export const REPLIES_TIMEOUT_MS = 10_000;

function resolveRepliesTimeout(requested: number | undefined): number {
  if (typeof requested !== "number" || !Number.isFinite(requested)) {
    return REPLIES_TIMEOUT_MS;
  }
  return Math.max(1, Math.min(REPLIES_TIMEOUT_MS, Math.floor(requested)));
}

interface TwitterApiIoReply {
  id?: string;
  text?: string;
  likeCount?: number;
  likes?: number;
  author?: {
    userName?: string;
    screen_name?: string;
  };
}

interface TwitterApiIoResponse {
  tweets?: TwitterApiIoReply[];
  replies?: TwitterApiIoReply[];
  data?: TwitterApiIoReply[];
}

export class TwitterApiIoRepliesProvider implements RepliesProvider {
  readonly name = "twitterapi.io";
  private readonly apiKey: string;

  constructor(apiKey?: string) {
    this.apiKey = (apiKey ?? process.env.TWITTERAPI_IO_KEY ?? "").trim();
  }

  isConfigured(): boolean {
    return this.apiKey.length > 0;
  }

  async fetchReplies(
    tweetId: string,
    limit = 20,
    options: { timeoutMs?: number } = {}
  ): Promise<RepliesFetchResult> {
    if (!isValidTweetId(tweetId)) {
      return {
        source: "unavailable",
        reason: "无效的 Tweet ID，跳过评论抓取",
        replies: [],
      };
    }

    if (!this.isConfigured()) {
      return {
        source: "unavailable",
        reason: "未配置评论数据源（TWITTERAPI_IO_KEY 缺失），已按中性保守分降级处理",
        replies: [],
      };
    }

    const endpoint = `https://api.twitterapi.io/twitter/tweet/replies?tweetId=${encodeURIComponent(
      tweetId
    )}`;

    try {
      const response = await proxyFetch(endpoint, {
        method: "GET",
        headers: {
          Accept: "application/json",
          "X-API-Key": this.apiKey,
        },
        timeoutMs: resolveRepliesTimeout(options.timeoutMs),
      });

      if (!response.ok) {
        return {
          source: "unavailable",
          reason: `评论数据源返回 HTTP ${response.status}，已自动降级为中性保守评分`,
          replies: [],
        };
      }

      const payload = (await response.json()) as TwitterApiIoResponse;
      const rawList = payload.tweets ?? payload.replies ?? payload.data ?? [];
      if (!Array.isArray(rawList)) {
        return {
          source: "unavailable",
          reason: "评论数据源返回格式异常，已自动降级为中性保守评分",
          replies: [],
        };
      }

      const normalized: ReplyItem[] = rawList
        .map((item, idx) => ({
          id: String(item.id || `${tweetId}-r-${idx}`),
          author_handle: String(
            item.author?.userName || item.author?.screen_name || "unknown"
          ).trim(),
          text: String(item.text || "").trim(),
          likes: Number.isFinite(Number(item.likeCount ?? item.likes))
            ? Math.max(0, Math.floor(Number(item.likeCount ?? item.likes)))
            : 0,
        }))
        .filter((item) => item.text.length > 0)
        .sort((a, b) => b.likes - a.likes)
        .slice(0, Math.max(1, limit));

      return {
        source: "twitterapi.io",
        replies: normalized,
      };
    } catch {
      return {
        source: "unavailable",
        reason: "评论数据源请求超时或连接失败，已自动降级为中性保守评分",
        replies: [],
      };
    }
  }
}

export function getDefaultRepliesProvider(): RepliesProvider {
  return new TwitterApiIoRepliesProvider();
}

export async function fetchRepliesGracefully(
  tweetId: string,
  provider: RepliesProvider = getDefaultRepliesProvider(),
  limit = 20,
  options: { timeoutMs?: number } = {}
): Promise<RepliesFetchResult> {
  const timeoutMs = resolveRepliesTimeout(options.timeoutMs);
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    // Bounded even if a custom provider ignores options.timeoutMs.
    return await Promise.race([
      provider.fetchReplies(tweetId, limit, { timeoutMs }),
      new Promise<RepliesFetchResult>((resolve) => {
        timer = setTimeout(
          () =>
            resolve({
              source: "unavailable",
              reason: "评论数据源请求超时或连接失败，已自动降级为中性保守评分",
              replies: [],
            }),
          timeoutMs
        );
      }),
    ]);
  } catch {
    return {
      source: "unavailable",
      reason: "评论抓取异常，已自动降级为中性保守评分",
      replies: [],
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
