export const TWEET_ID_REGEX = /^\d{15,22}$/;

const ALLOWED_HOSTS = new Set([
  "x.com",
  "www.x.com",
  "mobile.x.com",
  "twitter.com",
  "www.twitter.com",
  "mobile.twitter.com",
]);

const STATUS_PATH_REGEX =
  /^\/(?:[A-Za-z0-9_]{1,30}|i\/web|i)\/status(?:es)?\/(\d{15,22})(?:\/[A-Za-z0-9_/-]*)?$/i;

export class InvalidInputError extends Error {
  readonly code = "INVALID_INPUT";
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = "InvalidInputError";
  }
}

export function isValidTweetId(value: unknown): value is string {
  return typeof value === "string" && TWEET_ID_REGEX.test(value);
}

/**
 * Strictly parses a raw Tweet ID or an X/Twitter status URL.
 * Blocks SSRF hosts, non-http(s) protocols, credentials in URL, and path traversal.
 */
export function parseTweetId(rawInput: unknown): string {
  if (typeof rawInput !== "string") {
    throw new InvalidInputError("请提供有效的 X 帖子链接或 Tweet ID");
  }

  const trimmed = rawInput.trim();
  if (!trimmed || trimmed.length > 512) {
    throw new InvalidInputError("输入为空或长度异常");
  }

  if (/[\r\n\t\0\s]/.test(trimmed)) {
    throw new InvalidInputError("链接或 Tweet ID 不能包含空白或控制字符");
  }

  if (TWEET_ID_REGEX.test(trimmed)) {
    return trimmed;
  }

  if (/^\d+$/.test(trimmed)) {
    throw new InvalidInputError("Tweet ID 位数不合法（需为 15–22 位纯数字）");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new InvalidInputError("无法解析链接，请粘贴完整的 x.com 或 twitter.com 帖子链接");
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new InvalidInputError("仅支持 http 或 https 协议的 X 链接");
  }

  if (parsed.username || parsed.password) {
    throw new InvalidInputError("不允许包含认证信息的链接");
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_HOSTS.has(host)) {
    throw new InvalidInputError("仅允许 x.com 或 twitter.com 域名链接");
  }

  const rawPath = parsed.pathname;
  if (
    rawPath.includes("..") ||
    /%2e/i.test(rawPath) ||
    /%2f/i.test(rawPath) ||
    rawPath.includes("\\")
  ) {
    throw new InvalidInputError("链接路径包含非法字符");
  }

  const match = rawPath.match(STATUS_PATH_REGEX);
  if (!match || !isValidTweetId(match[1])) {
    throw new InvalidInputError("未能从链接中提取有效的 status Tweet ID");
  }

  return match[1];
}

/**
 * Sanitizes an array of tweet IDs for batch lookup.
 * Drops invalid IDs silently and caps length at maxCount.
 */
export function sanitizeTweetIdBatch(rawIds: unknown, maxCount = 50): string[] {
  if (!Array.isArray(rawIds)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of rawIds) {
    if (out.length >= maxCount) break;
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (TWEET_ID_REGEX.test(trimmed) && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}
