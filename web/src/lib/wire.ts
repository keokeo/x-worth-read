import { LEGACY_V11_REPLY_FIELDS, toLegacyBreakdown } from "../shared/scoring";
import type { RatingRecord, WireRatingRecord } from "./types";

/**
 * API 出口唯一的序列化：在当前口径记录上补齐 v1.1 扩展严格对账所需的旧字段。
 * 已安装的 v1.1 插件按 `clamp(c45 + r35 + m20 + penalty_total, 0, 100)` 重算，
 * 拆分保证其与新口径 `clamp(content + penalty_total, 0, 100)` 完全相等，
 * 因此 total_score / grade 两代客户端一致；v1.2 客户端按 scoring_version 读新字段。
 */
export function toWireRecord(record: RatingRecord): WireRatingRecord {
  return {
    ...record,
    breakdown: { ...record.breakdown, ...toLegacyBreakdown(record.breakdown) },
    ...LEGACY_V11_REPLY_FIELDS,
  };
}
