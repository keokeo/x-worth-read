import type {
  FilteredRepliesResult,
  Layer1Metrics,
  RatingBreakdown,
  RatingGrade,
  RawTweetMetrics,
  ReplyItem,
} from "./types";

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function computeLayer1Metrics(
  content: string,
  raw: RawTweetMetrics
): Layer1Metrics {
  const charLen = content.trim().length;
  const estimatedReadMins = Math.max(1, Math.round(charLen / 550));
  const likes = Math.max(0, Math.floor(raw.likes || 0));
  const bookmarks = Math.max(0, Math.floor(raw.bookmarks || 0));
  const replies = Math.max(0, Math.floor(raw.replies || 0));
  const retweets = Math.max(0, Math.floor(raw.retweets || 0));
  const views = Math.max(0, Math.floor(raw.views || 0));

  const bookmarkToLikeRatio = likes > 0 ? round2(bookmarks / likes) : 0;
  const replyToLikeRatio = likes > 0 ? round2(replies / likes) : 0;
  const engagementRatePct =
    views > 0 ? round2(((likes + bookmarks + replies + retweets) / views) * 100) : 0;

  return {
    likes,
    bookmarks,
    replies,
    retweets,
    views,
    char_len: charLen,
    estimated_read_mins: estimatedReadMins,
    bookmark_to_like_ratio: bookmarkToLikeRatio,
    reply_to_like_ratio: replyToLikeRatio,
    engagement_rate_pct: engagementRatePct,
  };
}

/**
 * Water / mutual-praise / low-information reply patterns (Chinese & English).
 * Per SPEC.md: strips @mentions and filters <=4 char fluff or boilerplate replies.
 */
const WATER_REPLY_EXACT_OR_PHRASE =
  /^(?:666+|牛[啊呀逼逼了逼呀哇]?|太牛[了啦]?|好牛|真牛|强[啊呀了]?|太强[了啦]?|赞[啊呀了]?|点赞|已赞|收藏[了啦]?|已收藏|先收藏|收藏了慢慢看|收藏吃灰|收藏四连|一键三连|三连|mark[了啦]?|马住|码住|先码|持续关注|已关注|关注了|互关|求回关|回关|互粉|我也要学|学到了|受教了|涨知识了?|非常有帮助|很有帮助|很有启发|太有用了?|干货满满|全是干货|感谢分享|谢谢分享|谢分享|多谢分享|好文|好文章|顶[一个]?|支持[一下]?|求资料|求带|求拉群|滴滴|已私|安排|厉害[了啦]?|绝了|yyds|great\s+post|nice\s+post|good\s+post|awesome\s+post|bookmarked|saved|thanks\s+for\s+sharing|thank\s+you\s+for\s+sharing|thanks|thank\s+you|thx|ty|following|followed|nice|awesome|amazing|fire|gold|helpful|valuable|love\s+this|well\s+said|spot\s+on|100%)[!！。.,，~～\s]*$/i;

const WATER_MUTUAL_PRAISE_SUBSTR =
  /(?:求回关|互关互粉|收藏四连|感谢大佬分享|持续关注大佬|已关注求回关)/i;

export function stripMentionsAndNoise(text: string): string {
  return text
    .replace(/@[A-Za-z0-9_]+/g, " ")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/[\p{Emoji_Presentation}\p{Extended_Pictographic}]/gu, " ")
    .replace(/[！!？?。.,，、~～\-_=+()（）【】\[\]<>《》"'“”‘’·•:;：；/\\|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isWaterReply(text: string): boolean {
  const stripped = stripMentionsAndNoise(text);
  if (!stripped) return true;

  // Compact length ignoring spaces: <= 4 characters after stripping @mentions & punctuation
  const compact = stripped.replace(/\s+/g, "");
  if (compact.length <= 4) {
    return true;
  }

  if (WATER_REPLY_EXACT_OR_PHRASE.test(stripped)) {
    return true;
  }

  if (compact.length <= 16 && WATER_MUTUAL_PRAISE_SUBSTR.test(compact)) {
    return true;
  }

  return false;
}

export function filterWaterReplies(
  replies: ReplyItem[],
  authorHandle: string
): FilteredRepliesResult {
  const normalizedAuthor = authorHandle.trim().toLowerCase();
  const substantive: ReplyItem[] = [];
  let waterCount = 0;
  let authorSelfCount = 0;

  for (const reply of replies) {
    if (
      normalizedAuthor &&
      reply.author_handle.trim().toLowerCase() === normalizedAuthor
    ) {
      authorSelfCount += 1;
      continue;
    }

    if (isWaterReply(reply.text)) {
      waterCount += 1;
      continue;
    }

    substantive.push(reply);
  }

  return {
    substantive_replies: substantive,
    water_reply_count: waterCount,
    author_self_reply_count: authorSelfCount,
    substantive_reply_count: substantive.length,
  };
}

/**
 * Truncates >6000 char texts as head 3000 + mid 1500 + tail 1500 to cap cost (~$0.014/article).
 */
export function truncateContentForModel(text: string): {
  text: string;
  truncated: boolean;
} {
  const trimmed = text.trim();
  if (trimmed.length <= 6000) {
    return { text: trimmed, truncated: false };
  }

  const head = trimmed.slice(0, 3000);
  const midStart = Math.max(3000, Math.floor((trimmed.length - 1500) / 2));
  const mid = trimmed.slice(midStart, midStart + 1500);
  const tail = trimmed.slice(-1500);

  return {
    text: `${head}\n\n[...中段截取...]\n\n${mid}\n\n[...后段截取...]\n\n${tail}`,
    truncated: true,
  };
}

export function gradeFromScore(totalScore: number): RatingGrade {
  if (totalScore >= 85) return "S";
  if (totalScore >= 75) return "A";
  if (totalScore >= 60) return "B";
  return "C";
}

/**
 * Thrown when the model returns an incomplete / malformed rating JSON (e.g. `{}`).
 * HTTP 502, refundable: the per-IP & global quota reserved for the request are
 * rolled back, and nothing is written to the cache or the public leaderboard.
 */
export class ModelOutputInvalidError extends Error {
  readonly code = "MODEL_INVALID_OUTPUT";
  readonly statusCode = 502;

  constructor(message = "评分引擎返回字段缺失或格式无效，请稍后重试") {
    super(message);
    this.name = "ModelOutputInvalidError";
  }
}

export interface NormalizedModelRating {
  grade: RatingGrade;
  total_score: number;
  breakdown: RatingBreakdown;
  tags: string[];
  verdict: string;
  reply_sentiment: string;
  unique_value: string;
}

const VALID_GRADES = new Set<RatingGrade>(["S", "A", "B", "C"]);
const MAX_MODEL_TAGS = 12;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteInRange(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= min &&
    value <= max
  );
}

function requireText(value: unknown, maxLen: number): string {
  if (typeof value !== "string") throw new ModelOutputInvalidError();
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new ModelOutputInvalidError();
  return trimmed.slice(0, maxLen);
}

/**
 * Strictly validates the model JSON with the SAME contract as the extension BYOK
 * pipeline (`validateAndNormalizeByokModelOutput`):
 * - required: grade (S/A/B/C), total_score (0-100 number), breakdown with
 *   content_45 (0-45), replies_35 (0-35), metrics_20 (0-20) finite numbers,
 *   non-empty tags array of non-empty strings, non-empty verdict /
 *   reply_sentiment / unique_value strings;
 * - the authoritative total is the sum of the validated breakdown and the grade
 *   is derived from it (a forged "S" / 999 can never surface);
 * - NEVER fabricates defaults: `{}` or any missing/invalid field throws
 *   ModelOutputInvalidError instead of producing a C/0 record.
 */
export function normalizeAndClampModelRating(
  raw: unknown,
  options: { repliesUnavailable?: boolean } = {}
): NormalizedModelRating {
  if (!isPlainObject(raw)) throw new ModelOutputInvalidError();

  if (typeof raw.grade !== "string" || !VALID_GRADES.has(raw.grade as RatingGrade)) {
    throw new ModelOutputInvalidError();
  }
  if (!isFiniteInRange(raw.total_score, 0, 100)) {
    throw new ModelOutputInvalidError();
  }
  if (!isPlainObject(raw.breakdown)) throw new ModelOutputInvalidError();
  const rawBreakdown = raw.breakdown;
  if (
    !isFiniteInRange(rawBreakdown.content_45, 0, 45) ||
    !isFiniteInRange(rawBreakdown.replies_35, 0, 35) ||
    !isFiniteInRange(rawBreakdown.metrics_20, 0, 20)
  ) {
    throw new ModelOutputInvalidError();
  }

  const content45 = Math.round(rawBreakdown.content_45);
  const replies35 = Math.round(rawBreakdown.replies_35);
  const metrics20 = Math.round(rawBreakdown.metrics_20);
  const totalScore = content45 + replies35 + metrics20;
  const grade = gradeFromScore(totalScore);

  if (!Array.isArray(raw.tags) || raw.tags.length === 0 || raw.tags.length > MAX_MODEL_TAGS) {
    throw new ModelOutputInvalidError();
  }
  const tags: string[] = [];
  for (const t of raw.tags) {
    if (typeof t !== "string" || t.trim().length === 0) {
      throw new ModelOutputInvalidError();
    }
    if (tags.length < 4) tags.push(t.trim().slice(0, 18));
  }

  const verdict = requireText(raw.verdict, 90);
  let replySentiment = requireText(raw.reply_sentiment, 90);
  const uniqueValue = requireText(raw.unique_value, 90);

  if (
    options.repliesUnavailable &&
    !/(未配置|未展开|稀疏|降级|缺失|暂无)/.test(replySentiment)
  ) {
    replySentiment = `评论源未配置，按保守分处理（${replySentiment.slice(0, 55)}）`;
  }

  return {
    grade,
    total_score: totalScore,
    breakdown: {
      content_45: content45,
      replies_35: replies35,
      metrics_20: metrics20,
    },
    tags,
    verdict,
    reply_sentiment: replySentiment,
    unique_value: uniqueValue,
  };
}

/** Placeholder texts the legacy (pre-fix) normalizer fabricated for empty model output. */
const LEGACY_FABRICATED_TEXTS = new Set([
  "已完成综合评级，请结合分项分决定是否精读。",
  "建议先扫目录与关键数据段落再决定是否通读。",
]);

/**
 * Persistence guard (second line of defence before any DB / cache / leaderboard
 * write): the record must carry a self-consistent, complete model rating.
 * Rejects degenerate default C/0 ratings and legacy fabricated placeholder text.
 */
export function isPersistableRating(record: {
  is_article?: unknown;
  grade?: unknown;
  total_score?: unknown;
  breakdown?: unknown;
  tags?: unknown;
  verdict?: unknown;
  reply_sentiment?: unknown;
  unique_value?: unknown;
}): boolean {
  if (!record || typeof record !== "object") return false;
  if (record.is_article !== true) return false;
  if (typeof record.grade !== "string" || !VALID_GRADES.has(record.grade as RatingGrade)) {
    return false;
  }
  if (!isPlainObject(record.breakdown)) return false;
  const b = record.breakdown;
  const isInt = (v: unknown, max: number): v is number =>
    typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max;
  if (!isInt(b.content_45, 45) || !isInt(b.replies_35, 35) || !isInt(b.metrics_20, 20)) {
    return false;
  }
  const sum = b.content_45 + b.replies_35 + b.metrics_20;
  if (record.total_score !== sum) return false;
  if (sum <= 0) return false; // degenerate default C/0
  if (gradeFromScore(sum) !== record.grade) return false;
  if (!Array.isArray(record.tags) || record.tags.length === 0) return false;
  if (!record.tags.every((t) => typeof t === "string" && t.trim().length > 0)) {
    return false;
  }
  for (const text of [record.verdict, record.reply_sentiment, record.unique_value]) {
    if (typeof text !== "string" || text.trim().length === 0) return false;
    if (LEGACY_FABRICATED_TEXTS.has(text.trim())) return false;
  }
  return true;
}

export function assertPersistableRating<T extends Parameters<typeof isPersistableRating>[0]>(
  record: T
): T {
  if (!isPersistableRating(record)) {
    throw new ModelOutputInvalidError();
  }
  return record;
}
