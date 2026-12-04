import { proxyFetch, type ProxyFetchOptions } from "./http";
import type { FetchedTweet } from "./types";
import { isValidTweetId, InvalidInputError } from "./validation";

export class TweetNotFoundError extends Error {
  readonly code = "TWEET_NOT_FOUND";
  readonly statusCode = 404;

  constructor(message = "未找到该 X 帖子，可能已删除或为私密账号内容") {
    super(message);
    this.name = "TweetNotFoundError";
  }
}

export class NotLongFormError extends Error {
  readonly code = "NOT_LONG_FORM";
  readonly statusCode = 422;

  constructor(message = "仅支持 X 长文（X Article），普通推文与长贴不参与避雷评级") {
    super(message);
    this.name = "NotLongFormError";
  }
}

export class UpstreamFetchError extends Error {
  readonly code = "UPSTREAM_FETCH_ERROR";
  readonly statusCode = 502;
  readonly upstreamStatus?: number;

  constructor(
    message = "抓取 X 原文失败，请稍后重试",
    upstreamStatus?: number
  ) {
    super(message);
    this.name = "UpstreamFetchError";
    this.upstreamStatus = upstreamStatus;
  }
}

interface FxTwitterBlock {
  text?: string;
}

interface FxTwitterPayload {
  code?: number;
  message?: string;
  tweet?: {
    id?: string;
    url?: string;
    text?: string;
    created_at?: string;
    likes?: number;
    bookmarks?: number;
    replies?: number;
    retweets?: number;
    views?: number;
    author?: {
      name?: string;
      screen_name?: string;
      avatar_url?: string;
    };
    article?: {
      title?: string;
      preview_text?: string;
      content?: {
        blocks?: FxTwitterBlock[];
      };
    };
  };
}

function resolveStageTimeout(requested: number | undefined, cap: number): number {
  if (typeof requested !== "number" || !Number.isFinite(requested)) return cap;
  return Math.max(1, Math.min(cap, Math.floor(requested)));
}

function toSafeCount(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

function deriveTitleFromText(text: string): string {
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return "无标题 X 长文";
  return firstLine.length > 90 ? `${firstLine.slice(0, 87)}...` : firstLine;
}

/** Hard cap for the FxTwitter fetch; callers may pass a smaller remaining budget. */
export const FXTWITTER_TIMEOUT_MS = 18_000;

export async function fetchTweetFromFxTwitter(
  tweetId: string,
  options: { timeoutMs?: number; fetchImpl?: ProxyFetchOptions["fetchImpl"] } = {}
): Promise<FetchedTweet> {
  if (!isValidTweetId(tweetId)) {
    throw new InvalidInputError("Tweet ID 格式不合法");
  }

  const endpoint = `https://api.fxtwitter.com/i/status/${tweetId}`;
  let response: Response;
  try {
    response = await proxyFetch(endpoint, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": "X-WorthRead/1.0 (+https://x.com/KeoKeoZ)",
      },
      timeoutMs: resolveStageTimeout(options.timeoutMs, FXTWITTER_TIMEOUT_MS),
      fetchImpl: options.fetchImpl,
    });
  } catch {
    throw new UpstreamFetchError("抓取 X 原文失败，请稍后重试");
  }

  if (response.status === 404) {
    throw new TweetNotFoundError();
  }

  if (!response.ok) {
    throw new UpstreamFetchError("抓取 X 原文失败，请稍后重试", response.status);
  }

  let data: FxTwitterPayload;
  try {
    data = (await response.json()) as FxTwitterPayload;
  } catch {
    throw new UpstreamFetchError("抓取 X 原文失败，请稍后重试");
  }

  if (!data.tweet) {
    throw new TweetNotFoundError();
  }

  const tweet = data.tweet;
  const blocks = tweet.article?.content?.blocks;
  const hasArticleBlocks = Array.isArray(blocks) && blocks.length > 0;
  const articleBody = hasArticleBlocks
    ? blocks
        .map((block) => (typeof block?.text === "string" ? block.text.trim() : ""))
        .filter((line) => line.length > 0)
        .join("\n")
    : "";
  const articleTitle = (tweet.article?.title || "").trim();
  const articlePreview = (tweet.article?.preview_text || "").trim();

  // Strictly require primary tweet.article (never treat Blue-V long posts,
  // note_tweet/raw_text, or tweets quoting an article via tweet.quote as X Articles).
  const isArticle = Boolean(
    tweet.article &&
      (articleBody.length > 0 || articleTitle.length > 0 || articlePreview.length > 0)
  );
  if (!isArticle) {
    throw new NotLongFormError();
  }

  const fallbackText = (tweet.text || "").trim();
  const content = (
    articleBody ||
    articlePreview ||
    fallbackText ||
    articleTitle
  ).trim();

  const authorHandle = (tweet.author?.screen_name || "unknown").trim();
  const authorName = (tweet.author?.name || authorHandle).trim();
  const title = (tweet.article?.title || "").trim() || deriveTitleFromText(content);

  return {
    tweet_id: tweetId,
    url: `https://x.com/${authorHandle}/status/${tweetId}`,
    author_name: authorName,
    author_handle: authorHandle,
    author_avatar: tweet.author?.avatar_url || null,
    title,
    content,
    is_article: isArticle,
    created_at: tweet.created_at || null,
    metrics: {
      likes: toSafeCount(tweet.likes),
      bookmarks: toSafeCount(tweet.bookmarks),
      replies: toSafeCount(tweet.replies),
      retweets: toSafeCount(tweet.retweets),
      views: toSafeCount(tweet.views),
    },
  };
}
