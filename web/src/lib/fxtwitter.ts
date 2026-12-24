import { extractExternalArticleUrls } from "../shared/external-article";
import { resolveFxArticleTitle } from "../shared/scoring";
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

interface FxTwitterFacet {
  type?: string;
  replacement?: string;
  original?: string;
  display?: string;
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
    external?: {
      url?: string;
      display_url?: string;
    };
    card?: {
      url?: string;
    };
    raw_text?: {
      text?: string;
      facets?: FxTwitterFacet[];
    };
    entities?: {
      urls?: Array<{
        expanded_url?: string;
        url?: string;
      }>;
    };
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
        entityMap?: unknown;
      };
    };
  };
}

function collectEntityUrls(tweet: NonNullable<FxTwitterPayload["tweet"]>): string[] {
  const urls: string[] = [];
  if (typeof tweet.external?.url === "string") urls.push(tweet.external.url);
  if (typeof tweet.card?.url === "string") urls.push(tweet.card.url);

  const facets = tweet.raw_text?.facets;
  if (Array.isArray(facets)) {
    for (const facet of facets) {
      if (typeof facet?.replacement === "string") urls.push(facet.replacement);
      if (typeof facet?.original === "string") urls.push(facet.original);
    }
  }

  const entityUrls = tweet.entities?.urls;
  if (Array.isArray(entityUrls)) {
    for (const item of entityUrls) {
      if (typeof item?.expanded_url === "string") urls.push(item.expanded_url);
      if (typeof item?.url === "string") urls.push(item.url);
    }
  }

  const entityMap = tweet.article?.content?.entityMap;
  if (entityMap && typeof entityMap === "object") {
    const entries = Array.isArray(entityMap)
      ? entityMap
      : Object.values(entityMap as Record<string, unknown>);
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as { value?: { data?: { url?: unknown } }; data?: { url?: unknown } };
      const maybeUrl = rec.value?.data?.url ?? rec.data?.url;
      if (typeof maybeUrl === "string") urls.push(maybeUrl);
    }
  }

  return urls;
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

  const fallbackText = (tweet.text || "").trim();
  const externalUrls = extractExternalArticleUrls({
    urls: collectEntityUrls(tweet),
    text: fallbackText,
    blocks: hasArticleBlocks ? blocks : undefined,
  });

  // Strictly require primary tweet.article OR an eligible external article link
  // (never treat plain Blue-V long posts or tweets merely quoting an X Article
  // without an external article link as eligible).
  const isArticle = Boolean(
    tweet.article &&
      (articleBody.length > 0 || articleTitle.length > 0 || articlePreview.length > 0)
  );
  if (!isArticle && externalUrls.length === 0) {
    throw new NotLongFormError();
  }

  const content = (
    articleBody ||
    articlePreview ||
    fallbackText ||
    articleTitle
  ).trim();

  const authorHandle = (tweet.author?.screen_name || "unknown").trim();
  const authorName = (tweet.author?.name || authorHandle).trim();
  const title = isArticle
    ? resolveFxArticleTitle(tweet.article, content)
    : resolveFxArticleTitle(null, fallbackText);

  return {
    tweet_id: tweetId,
    url: `https://x.com/${authorHandle}/status/${tweetId}`,
    author_name: authorName,
    author_handle: authorHandle,
    author_avatar: tweet.author?.avatar_url || null,
    title,
    content,
    is_article: isArticle,
    ...(externalUrls.length > 0 ? { external_urls: externalUrls } : {}),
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
