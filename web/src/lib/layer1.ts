/**
 * Layer 1 确定性计算 + 模型输出校验（Web 后端入口）。
 * 评分规则的唯一实现位于 `../shared/scoring`（与扩展 BYOK 共用），这里只做
 * 后端专属的错误类型适配与持久化守卫，避免两份逻辑漂移。
 */
import {
  normalizeModelRating,
  resolveRecordScore,
  SCORING_VERSION,
  type NormalizedModelRating,
} from "../shared/scoring";

export {
  computeLayer1Metrics,
  gradeFromScore,
  truncateContentForModel,
} from "../shared/scoring";
export type { NormalizedModelRating } from "../shared/scoring";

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

/**
 * Strictly validates the model JSON with the SAME contract as the extension BYOK
 * pipeline (both call `normalizeModelRating` in shared/scoring):
 * - required fields missing / invalid → ModelOutputInvalidError (never fabricates C/0);
 * - optional `penalties` are deterministically clamped (see normalizePenalties);
 * - total_score / grade are recomputed: clamp(raw_total + penalty_total, 0, 100).
 */
export function normalizeAndClampModelRating(raw: unknown): NormalizedModelRating {
  return normalizeModelRating(raw, () => new ModelOutputInvalidError());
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
  scoring_version?: unknown;
  grade?: unknown;
  total_score?: unknown;
  breakdown?: unknown;
  penalties?: unknown;
  penalty_total?: unknown;
  tags?: unknown;
  verdict?: unknown;
  unique_value?: unknown;
}): boolean {
  if (!record || typeof record !== "object") return false;
  if (record.is_article !== true) return false;
  // Only current-scale records are persisted / served (legacy rows are converted
  // on read first): total_score === clamp(content + penalty_total, 0, 100),
  // grade derived from it, raw_total > 0 (rejects degenerate default C/0).
  if (record.scoring_version !== SCORING_VERSION) return false;
  const score = resolveRecordScore(record);
  if (!score || score.raw_total <= 0) return false;
  if (!Array.isArray(record.tags) || record.tags.length === 0) return false;
  if (!record.tags.every((t) => typeof t === "string" && t.trim().length > 0)) {
    return false;
  }
  for (const text of [record.verdict, record.unique_value]) {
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
