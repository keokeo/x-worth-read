// FROZEN TEST FIXTURE — verbatim copy from git 8573453 (the v1.1.0 extension that is
// already installed in users' browsers). Only import paths were rewired. DO NOT EDIT:
// it is the contract every v1.2 API response must still satisfy.
// eslint-disable
import {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_SETTINGS,
  type ByokSecrets,
  type ClearQueueMode,
  type ExtensionSettings,
  type FeedArticleCandidate,
  type Layer1Metrics,
  type QueueItem,
  type QueueItemKind,
  type QueueItemStatus,
  type QueueStoreState,
  type RatingBreakdown,
  type RatingGrade,
  type RatingRecord,
  type RuntimeRequest,
  type SettingsUpdatedBroadcast,
} from "./types";
import { computeScore, normalizePenalties } from "./scoring";

const TWEET_ID_REGEX = /^\d{15,22}$/;
const GEMINI_MODEL_REGEX = /^[a-zA-Z0-9._-]{1,64}$/;
export const MAX_BATCH_TWEET_IDS = 50;
export const MAX_QUEUE_ITEMS = 100;
export const MAX_DISMISSED_IDS = 200;
export const MAX_ENQUEUE_BATCH = 50;

const VALID_GRADES = new Set<RatingGrade>(["S", "A", "B", "C"]);
const VALID_QUEUE_KINDS = new Set<QueueItemKind>(["article"]);
const VALID_QUEUE_STATUSES = new Set<QueueItemStatus>(["pending", "rated"]);
const VALID_CLEAR_MODES = new Set<ClearQueueMode>(["rated", "all"]);
const VALID_REPLIES_SOURCES = new Set<"twitterapi.io" | "unavailable">([
  "twitterapi.io",
  "unavailable",
]);
const VALID_HOSTNAME_REGEX =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|(?:\d{1,3}\.){3}\d{1,3})$/i;
const VALID_HANDLE_REGEX = /^[A-Za-z0-9_]{1,40}$/;
const CONTROL_CHAR_REGEX = /[\u0000-\u001F\u007F]/g;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

function isBoundedString(
  value: unknown,
  maxLength: number,
  allowEmpty = true
): value is string {
  if (typeof value !== "string") return false;
  if (!allowEmpty && value.trim().length === 0) return false;
  return value.length <= maxLength;
}

/**
 * Strictly validates and normalizes a backend origin URL.
 * Allowed:
 * - https://<valid-host>[:port] (without credentials, path, query, or hash)
 * - http://localhost[:port] or http://127.0.0.1[:port] (exact dev loopback only)
 * Rejected:
 * - javascript:, data:, file:, non-loopback http://, prefix-spoofed http://localhost.evil.com,
 *   embedded username/password credentials, control chars, or non-root paths.
 */
export function sanitizeBackendOrigin(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256 || /[\s\r\n\t\0]/.test(trimmed)) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.username !== "" || parsed.password !== "") {
    return null;
  }

  if (parsed.search !== "" || parsed.hash !== "") {
    return null;
  }

  if (parsed.pathname !== "/" && !/^\/+$/.test(parsed.pathname)) {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  if (!host || !VALID_HOSTNAME_REGEX.test(host)) {
    return null;
  }

  if (parsed.protocol === "https:") {
    return parsed.origin;
  }

  if (parsed.protocol === "http:") {
    if (host === "localhost" || host === "127.0.0.1") {
      return parsed.origin;
    }
    return null;
  }

  return null;
}

export function resolveBackendOrigin(
  raw: unknown,
  fallback = DEFAULT_SETTINGS.apiBaseUrl
): string {
  return sanitizeBackendOrigin(raw) ?? fallback;
}

/**
 * Constructs a safe URL under a sanitized backend origin and re-verifies
 * protocol and origin invariants before navigation or fetch.
 */
export function buildSafeBackendUrl(
  originRaw: unknown,
  pathname = "/"
): string | null {
  const origin = sanitizeBackendOrigin(originRaw);
  if (!origin) return null;

  if (typeof pathname !== "string" || !pathname.startsWith("/") || pathname.startsWith("//")) {
    return null;
  }

  let target: URL;
  try {
    target = new URL(pathname, origin);
  } catch {
    return null;
  }

  if (target.origin !== origin) {
    return null;
  }

  const host = target.hostname.toLowerCase();
  const safeProtocol =
    target.protocol === "https:" ||
    (target.protocol === "http:" && (host === "localhost" || host === "127.0.0.1"));
  if (!safeProtocol) {
    return null;
  }

  return target.toString();
}

function sanitizeTagArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (out.length >= 30) break;
    if (typeof item !== "string") continue;
    const trimmed = item.trim().slice(0, 40);
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

/**
 * Produces a strictly sanitized ExtensionSettings object containing ZERO credential fields.
 */
export function sanitizeExtensionSettings(raw: unknown): ExtensionSettings {
  const src = isPlainObject(raw) ? raw : {};
  return {
    apiBaseUrl: resolveBackendOrigin(src.apiBaseUrl, DEFAULT_SETTINGS.apiBaseUrl),
    followedTags: sanitizeTagArray(src.followedTags),
    blockedTags: sanitizeTagArray(src.blockedTags),
    autoCollectFromFeed:
      typeof src.autoCollectFromFeed === "boolean"
        ? src.autoCollectFromFeed
        : DEFAULT_SETTINGS.autoCollectFromFeed,
  };
}

/**
 * Strictly validates a Gemini model name to prevent URL path injection.
 * Empty string defaults to DEFAULT_GEMINI_MODEL; invalid non-empty values return null.
 */
export function sanitizeGeminiModel(raw: unknown): string | null {
  if (raw === undefined || raw === null) return DEFAULT_GEMINI_MODEL;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return DEFAULT_GEMINI_MODEL;
  if (!GEMINI_MODEL_REGEX.test(trimmed)) return null;
  return trimmed;
}

export function resolveGeminiModel(raw: unknown): string {
  return sanitizeGeminiModel(raw) ?? DEFAULT_GEMINI_MODEL;
}

function sanitizeSecretString(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\u0000-\u001F\u007F]/g, "").trim().slice(0, 512);
}

/**
 * Sanitizes BYOK local-only secrets object.
 */
export function sanitizeByokSecrets(raw: unknown): ByokSecrets {
  const src = isPlainObject(raw) ? raw : {};
  return {
    geminiApiKey: sanitizeSecretString(src.geminiApiKey),
    geminiModel: resolveGeminiModel(src.geminiModel),
    twitterApiIoKey: sanitizeSecretString(src.twitterApiIoKey),
  };
}

/**
 * Redacts any provided secret values or common API key header/query patterns from text.
 */
export function redactSecretsFromText(text: string, secrets: string[] = []): string {
  let out = text
    .replace(/([?&](?:key|api_key|token|secret)=)[^&\s"']+/gi, "$1[REDACTED]")
    .replace(
      /((?:x-goog-api-key|x-api-key|x-owner-token|authorization)\s*[:=]\s*)[^\s,"';]+/gi,
      "$1[REDACTED]"
    );
  for (const secret of secrets) {
    const trimmed = secret.trim();
    if (trimmed.length >= 4) {
      out = out.split(trimmed).join("[REDACTED]");
    }
  }
  return out;
}

/**
 * Strictly constructs the canonical X status URL from a validated 15-22 digit tweetId.
 * Never trusts raw DOM href strings.
 */
export function buildCanonicalTweetUrl(tweetId: unknown): string | null {
  if (typeof tweetId !== "string" || !TWEET_ID_REGEX.test(tweetId)) {
    return null;
  }
  return `https://x.com/i/web/status/${tweetId}`;
}

function isAllowedXStatusUrl(rawUrl: unknown, tweetId: string): boolean {
  if (typeof rawUrl !== "string" || rawUrl.length > 256) return false;
  if (/[\r\n\t\0]/.test(rawUrl)) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username !== "" || parsed.password !== "") return false;
  const host = parsed.hostname.toLowerCase();
  if (host !== "x.com" && host !== "twitter.com") return false;
  const match = parsed.pathname.match(
    /^\/(?:[A-Za-z0-9_]{1,30}|i\/web|i)\/status(?:es)?\/(\d{15,22})\/?$/i
  );
  return Boolean(match && match[1] === tweetId);
}

function sanitizeDisplayText(raw: string, maxLen: number): string {
  return raw
    .replace(CONTROL_CHAR_REGEX, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function isNullableMetricCount(value: unknown): value is number | null {
  if (value === null) return true;
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 1e10
  );
}

const FEED_CANDIDATE_KEYS = new Set([
  "tweetId",
  "kind",
  "authorName",
  "authorHandle",
  "titleOrExcerpt",
  "likes",
  "bookmarks",
  "url",
]);

/**
 * Validates and sanitizes an incoming feed article candidate before enqueueing.
 * Rejects invalid tweetId, non-x.com URLs, invalid kind, oversized strings,
 * control/null bytes, or unexpected fields.
 */
export function sanitizeFeedArticleCandidate(
  raw: unknown
): FeedArticleCandidate | null {
  if (!isPlainObject(raw)) return null;
  if (!hasOnlyAllowedKeys(raw, FEED_CANDIDATE_KEYS)) return null;

  if (typeof raw.tweetId !== "string" || !TWEET_ID_REGEX.test(raw.tweetId)) {
    return null;
  }
  const canonicalUrl = buildCanonicalTweetUrl(raw.tweetId);
  if (!canonicalUrl) return null;

  if (
    typeof raw.kind !== "string" ||
    !VALID_QUEUE_KINDS.has(raw.kind as QueueItemKind)
  ) {
    return null;
  }

  if (
    typeof raw.authorName !== "string" ||
    raw.authorName.length > 120 ||
    raw.authorName.includes("\0")
  ) {
    return null;
  }
  if (
    typeof raw.authorHandle !== "string" ||
    raw.authorHandle.length > 60 ||
    raw.authorHandle.includes("\0")
  ) {
    return null;
  }
  const normalizedHandle = raw.authorHandle.trim().replace(/^@+/, "");
  if (normalizedHandle !== "" && !VALID_HANDLE_REGEX.test(normalizedHandle)) {
    return null;
  }

  if (
    typeof raw.titleOrExcerpt !== "string" ||
    raw.titleOrExcerpt.length > 300 ||
    raw.titleOrExcerpt.includes("\0")
  ) {
    return null;
  }

  if (
    !isNullableMetricCount(raw.likes) ||
    !isNullableMetricCount(raw.bookmarks)
  ) {
    return null;
  }

  if (!isAllowedXStatusUrl(raw.url, raw.tweetId)) {
    return null;
  }

  const authorName =
    sanitizeDisplayText(raw.authorName, 80) ||
    (normalizedHandle ? `@${normalizedHandle}` : "X 用户");
  const titleOrExcerpt =
    sanitizeDisplayText(raw.titleOrExcerpt, 160) || "X 长文";

  return {
    tweetId: raw.tweetId,
    kind: raw.kind as QueueItemKind,
    authorName,
    authorHandle: normalizedHandle,
    titleOrExcerpt,
    likes: raw.likes,
    bookmarks: raw.bookmarks,
    url: canonicalUrl,
  };
}

const STORED_QUEUE_ITEM_KEYS = new Set([
  "tweetId",
  "kind",
  "authorName",
  "authorHandle",
  "titleOrExcerpt",
  "likes",
  "bookmarks",
  "url",
  "discoveredAt",
  "status",
  "rating",
]);

export function sanitizeStoredQueueItem(raw: unknown): QueueItem | null {
  if (!isPlainObject(raw)) return null;
  if (!hasOnlyAllowedKeys(raw, STORED_QUEUE_ITEM_KEYS)) return null;

  const candidate = sanitizeFeedArticleCandidate({
    tweetId: raw.tweetId,
    kind: raw.kind,
    authorName: raw.authorName,
    authorHandle: raw.authorHandle,
    titleOrExcerpt: raw.titleOrExcerpt,
    likes: raw.likes,
    bookmarks: raw.bookmarks,
    url: raw.url,
  });
  if (!candidate) return null;

  if (
    typeof raw.status !== "string" ||
    !VALID_QUEUE_STATUSES.has(raw.status as QueueItemStatus)
  ) {
    return null;
  }

  if (
    typeof raw.discoveredAt !== "string" ||
    raw.discoveredAt.length === 0 ||
    raw.discoveredAt.length > 64 ||
    Number.isNaN(Date.parse(raw.discoveredAt))
  ) {
    return null;
  }

  if (raw.status === "rated") {
    const validatedRating = validateRatingRecord(raw.rating);
    if (!validatedRating || validatedRating.tweet_id !== candidate.tweetId) {
      return null;
    }
    return {
      ...candidate,
      discoveredAt: raw.discoveredAt,
      status: "rated",
      rating: validatedRating,
    };
  }

  return {
    ...candidate,
    discoveredAt: raw.discoveredAt,
    status: "pending",
  };
}

export function sanitizeStoredQueueState(raw: unknown): QueueStoreState {
  if (!isPlainObject(raw)) {
    return { items: [], dismissedIds: [] };
  }

  const items: QueueItem[] = [];
  const seenItemIds = new Set<string>();
  if (Array.isArray(raw.items)) {
    for (const entry of raw.items) {
      const clean = sanitizeStoredQueueItem(entry);
      if (!clean || seenItemIds.has(clean.tweetId)) continue;
      seenItemIds.add(clean.tweetId);
      items.push(clean);
      if (items.length >= MAX_QUEUE_ITEMS) break;
    }
  }

  const dismissedIds: string[] = [];
  const seenDismissed = new Set<string>();
  if (Array.isArray(raw.dismissedIds)) {
    for (const id of raw.dismissedIds) {
      if (typeof id !== "string" || !TWEET_ID_REGEX.test(id)) continue;
      if (seenDismissed.has(id)) continue;
      seenDismissed.add(id);
      dismissedIds.push(id);
    }
  }

  return {
    items,
    dismissedIds: dismissedIds.slice(-MAX_DISMISSED_IDS),
  };
}

function isSafeHttpUrl(raw: unknown): raw is string {
  if (!isBoundedString(raw, 512, false)) return false;
  try {
    const parsed = new URL(raw);
    return (
      (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      parsed.username === "" &&
      parsed.password === ""
    );
  } catch {
    return false;
  }
}

function validateMetrics(raw: unknown): Layer1Metrics | null {
  if (!isPlainObject(raw)) return null;
  if (
    !isFiniteInRange(raw.likes, 0, 1e10) ||
    !isFiniteInRange(raw.bookmarks, 0, 1e10) ||
    !isFiniteInRange(raw.replies, 0, 1e10) ||
    !isFiniteInRange(raw.retweets, 0, 1e10) ||
    !isFiniteInRange(raw.views, 0, 1e12) ||
    !isFiniteInRange(raw.char_len, 0, 1e7) ||
    !isFiniteInRange(raw.estimated_read_mins, 0, 1000) ||
    !isFiniteInRange(raw.bookmark_to_like_ratio, 0, 10000) ||
    !isFiniteInRange(raw.reply_to_like_ratio, 0, 10000) ||
    !isFiniteInRange(raw.engagement_rate_pct, 0, 10000)
  ) {
    return null;
  }
  return {
    likes: raw.likes,
    bookmarks: raw.bookmarks,
    replies: raw.replies,
    retweets: raw.retweets,
    views: raw.views,
    char_len: raw.char_len,
    estimated_read_mins: raw.estimated_read_mins,
    bookmark_to_like_ratio: raw.bookmark_to_like_ratio,
    reply_to_like_ratio: raw.reply_to_like_ratio,
    engagement_rate_pct: raw.engagement_rate_pct,
  };
}

function validateBreakdown(raw: unknown): RatingBreakdown | null {
  if (!isPlainObject(raw)) return null;
  if (
    !isFiniteInRange(raw.content_45, 0, 45) ||
    !isFiniteInRange(raw.replies_35, 0, 35) ||
    !isFiniteInRange(raw.metrics_20, 0, 20)
  ) {
    return null;
  }
  return {
    content_45: raw.content_45,
    replies_35: raw.replies_35,
    metrics_20: raw.metrics_20,
  };
}

/**
 * Runtime schema validation for a backend RatingRecord.
 * Returns a cleanly cloned object on success, or null if any field violates schema.
 */
export function validateRatingRecord(raw: unknown): RatingRecord | null {
  if (!isPlainObject(raw)) return null;

  if (typeof raw.tweet_id !== "string" || !TWEET_ID_REGEX.test(raw.tweet_id)) {
    return null;
  }
  if (!isSafeHttpUrl(raw.url)) {
    return null;
  }
  if (
    !isBoundedString(raw.author_name, 200, false) ||
    !isBoundedString(raw.author_handle, 100, false)
  ) {
    return null;
  }
  if (raw.author_avatar !== null && !isSafeHttpUrl(raw.author_avatar)) {
    return null;
  }
  if (!isBoundedString(raw.title, 500, false)) {
    return null;
  }
  if (typeof raw.is_article !== "boolean") {
    return null;
  }
  if (
    !isFiniteInRange(raw.char_len, 0, 1e7) ||
    !isFiniteInRange(raw.estimated_read_mins, 0, 1000)
  ) {
    return null;
  }

  const metrics = validateMetrics(raw.metrics);
  if (!metrics) return null;

  if (typeof raw.grade !== "string" || !VALID_GRADES.has(raw.grade as RatingGrade)) {
    return null;
  }
  if (!isFiniteInRange(raw.total_score, 0, 100)) {
    return null;
  }

  const breakdown = validateBreakdown(raw.breakdown);
  if (!breakdown) return null;

  if (!Array.isArray(raw.tags) || raw.tags.length > 12) {
    return null;
  }
  const tags: string[] = [];
  for (const t of raw.tags) {
    if (!isBoundedString(t, 60, false)) return null;
    tags.push(t.trim());
  }

  if (
    !isBoundedString(raw.verdict, 500, false) ||
    !isBoundedString(raw.reply_sentiment, 500, false) ||
    !isBoundedString(raw.unique_value, 500, false)
  ) {
    return null;
  }

  if (
    typeof raw.replies_source !== "string" ||
    !VALID_REPLIES_SOURCES.has(raw.replies_source as "twitterapi.io" | "unavailable")
  ) {
    return null;
  }
  if (raw.replies_notice !== null && !isBoundedString(raw.replies_notice, 300, true)) {
    return null;
  }

  if (
    !isFiniteInRange(raw.water_reply_count, 0, 1e6) ||
    !isFiniteInRange(raw.substantive_reply_count, 0, 1e6)
  ) {
    return null;
  }

  if (
    !isBoundedString(raw.model, 120, false) ||
    !isBoundedString(raw.rated_at, 80, false) ||
    !isBoundedString(raw.expires_at, 80, false)
  ) {
    return null;
  }

  // v1.1 records (either key present): penalties are re-clamped with the shared
  // rules and total/grade/penalty_total must equal computeScore's derivation —
  // a mismatch (forged score, or sanitizing changed/dropped points) rejects the
  // record outright rather than silently rewriting it. Text-only sanitizing
  // (label/reason truncation) keeps the score, so it passes. Legacy v1.0
  // records (neither key) keep their historical total/grade and the output
  // carries neither key either, so re-validating after a message hop or a queue
  // write-back stays on this legacy path (idempotent). Readers use `?? []` / `?? 0`.
  let penaltyFields: Pick<RatingRecord, "penalties" | "penalty_total"> = {};
  let scoredBreakdown = breakdown;
  if (Object.hasOwn(raw, "penalties") || Object.hasOwn(raw, "penalty_total")) {
    const penalties = normalizePenalties(raw.penalties);
    const score = computeScore(breakdown, penalties);
    if (
      raw.total_score !== score.total_score ||
      raw.grade !== score.grade ||
      (Object.hasOwn(raw, "penalty_total") && raw.penalty_total !== score.penalty_total)
    ) {
      return null;
    }
    penaltyFields = { penalties, penalty_total: score.penalty_total };
    scoredBreakdown = score.breakdown;
  }

  return {
    tweet_id: raw.tweet_id,
    url: raw.url,
    author_name: raw.author_name,
    author_handle: raw.author_handle,
    author_avatar: raw.author_avatar,
    title: raw.title,
    is_article: raw.is_article,
    char_len: raw.char_len,
    estimated_read_mins: raw.estimated_read_mins,
    metrics,
    grade: raw.grade as RatingGrade,
    total_score: raw.total_score,
    breakdown: scoredBreakdown,
    ...penaltyFields,
    tags,
    verdict: raw.verdict,
    reply_sentiment: raw.reply_sentiment,
    unique_value: raw.unique_value,
    replies_source: raw.replies_source as "twitterapi.io" | "unavailable",
    replies_notice: raw.replies_notice,
    water_reply_count: raw.water_reply_count,
    substantive_reply_count: raw.substantive_reply_count,
    model: raw.model,
    rated_at: raw.rated_at,
    expires_at: raw.expires_at,
  };
}

export function validateBatchRatingsResponse(
  raw: unknown
): Record<string, RatingRecord> | null {
  if (!isPlainObject(raw) || !isPlainObject(raw.ratings)) {
    return null;
  }
  const out: Record<string, RatingRecord> = {};
  for (const [id, item] of Object.entries(raw.ratings)) {
    if (!TWEET_ID_REGEX.test(id)) continue;
    const validated = validateRatingRecord(item);
    if (validated && validated.tweet_id === id) {
      out[id] = validated;
    }
  }
  return out;
}

export interface ValidatedRateResponse {
  cached: boolean;
  rating: RatingRecord;
  quota?: { remaining: number | null; limit: number; bypassed: boolean };
}

export function validateRateApiResponse(
  raw: unknown,
  expectedTweetId?: string
): ValidatedRateResponse | null {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.cached !== "boolean") return null;

  const rating = validateRatingRecord(raw.rating);
  if (!rating) return null;

  if (expectedTweetId !== undefined && rating.tweet_id !== expectedTweetId) {
    return null;
  }

  let quota: ValidatedRateResponse["quota"];
  if (raw.quota !== undefined) {
    if (!isPlainObject(raw.quota)) return null;
    if (
      typeof raw.quota.bypassed !== "boolean" ||
      !isFiniteInRange(raw.quota.limit, 1, 100000) ||
      (raw.quota.remaining !== null && !isFiniteInRange(raw.quota.remaining, 0, 100000))
    ) {
      return null;
    }
    quota = {
      bypassed: raw.quota.bypassed,
      limit: raw.quota.limit,
      remaining: raw.quota.remaining,
    };
  }

  return {
    cached: raw.cached,
    rating,
    quota,
  };
}

function hasOnlyAllowedKeys(
  obj: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>
): boolean {
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) return false;
  }
  return true;
}

const GET_SETTINGS_KEYS = new Set(["type"]);
const RATE_TWEET_KEYS = new Set(["type", "tweetId"]);
const BATCH_RATINGS_KEYS = new Set(["type", "tweetIds"]);
const ENQUEUE_FEED_ARTICLES_KEYS = new Set(["type", "items", "manual"]);
const GET_QUEUE_KEYS = new Set(["type"]);
const DISMISS_QUEUE_ITEM_KEYS = new Set(["type", "tweetId"]);
const REMOVE_QUEUE_ITEM_KEYS = new Set(["type", "tweetId"]);
const CLEAR_QUEUE_KEYS = new Set(["type", "mode"]);
const SAVE_BYOK_SECRETS_KEYS = new Set([
  "type",
  "geminiApiKey",
  "geminiModel",
  "twitterApiIoKey",
]);
const CLEAR_BYOK_SECRETS_KEYS = new Set(["type"]);
/** Hard cap on a raw secret field before any processing (oversized => reject). */
const MAX_RAW_BYOK_SECRET_INPUT = 4096;
/** Max length of a cleaned API key (matches sanitizeByokSecrets' storage cap). */
export const MAX_BYOK_SECRET_LENGTH = 512;

/**
 * Cleans one BYOK secret field of a SAVE_BYOK_SECRETS payload: must be a
 * string, control characters are stripped and whitespace trimmed; anything
 * oversized is rejected (null) instead of being silently truncated into a
 * broken key. The value itself is never echoed anywhere.
 */
function cleanByokSecretInput(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > MAX_RAW_BYOK_SECRET_INPUT) return null;
  const cleaned = raw.replace(CONTROL_CHAR_REGEX, "").trim();
  return cleaned.length <= MAX_BYOK_SECRET_LENGTH ? cleaned : null;
}

/**
 * Only this extension's own popup page may save / clear the BYOK key:
 * - no `sender.tab` (content scripts always carry one),
 * - a non-empty runtime id and `sender.id === runtimeId` (not another extension),
 * - `sender.url` present and exactly `chrome-extension://<runtimeId>/popup.html`
 *   (query / hash ignored), plus a matching `sender.origin` when reported.
 * Anything missing or malformed is rejected (fail closed).
 */
export function isTrustedExtensionPageSender(
  sender: unknown,
  runtimeId: unknown
): boolean {
  if (typeof runtimeId !== "string" || !/^[a-p]{32}$/.test(runtimeId)) return false;
  if (!isPlainObject(sender)) return false;
  if (sender.tab !== undefined && sender.tab !== null) return false;
  if (sender.id !== runtimeId) return false;
  const expectedOrigin = `chrome-extension://${runtimeId}`;
  if (typeof sender.url !== "string" || !sender.url.startsWith(`${expectedOrigin}/`)) {
    return false;
  }
  if (sender.origin !== undefined && sender.origin !== expectedOrigin) return false;
  let parsed: URL;
  try {
    parsed = new URL(sender.url);
  } catch {
    return false;
  }
  return (
    parsed.protocol === "chrome-extension:" &&
    parsed.host === runtimeId &&
    parsed.username === "" &&
    parsed.password === "" &&
    parsed.pathname === "/popup.html"
  );
}

const SETTINGS_UPDATED_KEYS = new Set(["type", "hasByokKey"]);

/**
 * Validates a background -> content broadcast. Only the exact shape
 * `{ type: "SETTINGS_UPDATED", hasByokKey: boolean }` is accepted.
 */
export function validateSettingsUpdatedBroadcast(
  raw: unknown
): SettingsUpdatedBroadcast | null {
  if (!isPlainObject(raw)) return null;
  if (raw.type !== "SETTINGS_UPDATED") return null;
  if (!hasOnlyAllowedKeys(raw, SETTINGS_UPDATED_KEYS)) return null;
  if (typeof raw.hasByokKey !== "boolean") return null;
  return { type: "SETTINGS_UPDATED", hasByokKey: raw.hasByokKey };
}

/**
 * Runtime allowlist validation for chrome.runtime.onMessage payloads.
 * Rejects non-objects, unknown message types, unexpected extra fields,
 * invalid tweetId formats, non-array or oversized batches, and
 * malformed queue items.
 */
export function validateRuntimeRequest(raw: unknown): RuntimeRequest | null {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.type !== "string") return null;

  if (raw.type === "GET_SETTINGS") {
    if (!hasOnlyAllowedKeys(raw, GET_SETTINGS_KEYS)) return null;
    return { type: "GET_SETTINGS" };
  }

  if (raw.type === "RATE_TWEET") {
    if (!hasOnlyAllowedKeys(raw, RATE_TWEET_KEYS)) return null;
    if (typeof raw.tweetId !== "string" || !TWEET_ID_REGEX.test(raw.tweetId)) {
      return null;
    }
    return { type: "RATE_TWEET", tweetId: raw.tweetId };
  }

  if (raw.type === "BATCH_RATINGS") {
    if (!hasOnlyAllowedKeys(raw, BATCH_RATINGS_KEYS)) return null;
    if (!Array.isArray(raw.tweetIds) || raw.tweetIds.length > MAX_BATCH_TWEET_IDS) {
      return null;
    }
    const cleanIds: string[] = [];
    for (const item of raw.tweetIds) {
      if (typeof item !== "string" || !TWEET_ID_REGEX.test(item)) {
        return null;
      }
      cleanIds.push(item);
    }
    return { type: "BATCH_RATINGS", tweetIds: cleanIds };
  }

  if (raw.type === "ENQUEUE_FEED_ARTICLES") {
    if (!hasOnlyAllowedKeys(raw, ENQUEUE_FEED_ARTICLES_KEYS)) return null;
    if (!Array.isArray(raw.items) || raw.items.length > MAX_ENQUEUE_BATCH) {
      return null;
    }
    if (raw.manual !== undefined && typeof raw.manual !== "boolean") {
      return null;
    }
    const cleanItems: FeedArticleCandidate[] = [];
    for (const item of raw.items) {
      const sanitized = sanitizeFeedArticleCandidate(item);
      if (!sanitized) return null;
      cleanItems.push(sanitized);
    }
    return {
      type: "ENQUEUE_FEED_ARTICLES",
      items: cleanItems,
      ...(raw.manual !== undefined ? { manual: raw.manual } : {}),
    };
  }

  if (raw.type === "GET_QUEUE") {
    if (!hasOnlyAllowedKeys(raw, GET_QUEUE_KEYS)) return null;
    return { type: "GET_QUEUE" };
  }

  if (raw.type === "DISMISS_QUEUE_ITEM") {
    if (!hasOnlyAllowedKeys(raw, DISMISS_QUEUE_ITEM_KEYS)) return null;
    if (typeof raw.tweetId !== "string" || !TWEET_ID_REGEX.test(raw.tweetId)) {
      return null;
    }
    return { type: "DISMISS_QUEUE_ITEM", tweetId: raw.tweetId };
  }

  if (raw.type === "REMOVE_QUEUE_ITEM") {
    if (!hasOnlyAllowedKeys(raw, REMOVE_QUEUE_ITEM_KEYS)) return null;
    if (typeof raw.tweetId !== "string" || !TWEET_ID_REGEX.test(raw.tweetId)) {
      return null;
    }
    return { type: "REMOVE_QUEUE_ITEM", tweetId: raw.tweetId };
  }

  if (raw.type === "CLEAR_QUEUE") {
    if (!hasOnlyAllowedKeys(raw, CLEAR_QUEUE_KEYS)) return null;
    if (
      typeof raw.mode !== "string" ||
      !VALID_CLEAR_MODES.has(raw.mode as ClearQueueMode)
    ) {
      return null;
    }
    return { type: "CLEAR_QUEUE", mode: raw.mode as ClearQueueMode };
  }

  if (raw.type === "SAVE_BYOK_SECRETS") {
    if (!hasOnlyAllowedKeys(raw, SAVE_BYOK_SECRETS_KEYS)) return null;
    const geminiApiKey = cleanByokSecretInput(raw.geminiApiKey);
    const twitterApiIoKey = cleanByokSecretInput(raw.twitterApiIoKey);
    if (geminiApiKey === null || twitterApiIoKey === null) return null;
    if (typeof raw.geminiModel !== "string" || raw.geminiModel.length > 256) return null;
    const geminiModel = sanitizeGeminiModel(raw.geminiModel);
    if (!geminiModel) return null;
    return { type: "SAVE_BYOK_SECRETS", geminiApiKey, geminiModel, twitterApiIoKey };
  }

  if (raw.type === "CLEAR_BYOK_SECRETS") {
    if (!hasOnlyAllowedKeys(raw, CLEAR_BYOK_SECRETS_KEYS)) return null;
    return { type: "CLEAR_BYOK_SECRETS" };
  }

  return null;
}
