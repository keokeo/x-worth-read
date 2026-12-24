import type {
  ExternalArticleMeta,
  ExternalArticleStatus,
} from "../shared/external-article";
import type {
  Layer1Metrics,
  LegacyRatingBreakdown,
  LEGACY_V11_REPLY_FIELDS,
  RatingBreakdown,
  RatingGrade,
  RatingPenalty,
  ScoringVersion,
} from "../shared/scoring";

export type {
  ExternalArticleMeta,
  ExternalArticleStatus,
} from "../shared/external-article";
export type {
  Layer1Metrics,
  PenaltyType,
  RatingBreakdown,
  RatingGrade,
  RatingPenalty,
} from "../shared/scoring";

export interface RawTweetMetrics {
  likes: number;
  bookmarks: number;
  replies: number;
  retweets: number;
  views: number;
}

export interface FetchedTweet {
  tweet_id: string;
  url: string;
  author_name: string;
  author_handle: string;
  author_avatar: string | null;
  title: string;
  content: string;
  is_article: boolean;
  /** 推文文本/实体/卡片中提取到的去重外部文章候选链接（已过滤 X 域名与媒体直链）。 */
  external_urls?: string[];
  /** 深读外链正文后的提纯元数据（已提纯或降级状态）。 */
  external_article?: ExternalArticleMeta | null;
  created_at: string | null;
  metrics: RawTweetMetrics;
}

export interface ModelUsage {
  prompt_tokens: number;
  candidate_tokens: number;
  thought_tokens: number;
  est_cost_usd: number;
  elapsed_ms: number;
}

export interface RatingRecord {
  tweet_id: string;
  url: string;
  author_name: string;
  author_handle: string;
  author_avatar: string | null;
  title: string;
  is_article: boolean;
  char_len: number;
  estimated_read_mins: number;
  metrics: Layer1Metrics;
  /** 评分口径；旧口径记录读取时已确定性换算，内存中的记录一律为当前口径。 */
  scoring_version: ScoringVersion;
  grade: RatingGrade;
  total_score: number;
  breakdown: RatingBreakdown;
  /** v1.1 毒点扣分项（已确定性钳位）。旧缓存记录读取时平滑回退为 `[]`。 */
  penalties: RatingPenalty[];
  /** clamp(sum(penalties.points), -30, 0)；始终由 penalties 派生，旧记录为 0。 */
  penalty_total: number;
  tags: string[];
  verdict: string;
  unique_value: string;
  model: string;
  usage: ModelUsage | null;
  rated_at: string;
  expires_at: string;
  /** 互动数最近一次刷新时间（ISO）；历史未刷新记录回退为 rated_at。 */
  metrics_updated_at?: string | null;
  /** 外链长文提纯深读元数据（若推文含外链文章，记录提纯结果或降级原因）。 */
  external_article?: ExternalArticleMeta | null;
}

export interface MetricsRefreshApiResponse {
  tweet_id: string;
  refreshed: boolean;
  reason?: "cooldown" | "deduped";
  cooldown_remaining_sec?: number;
  metrics: Layer1Metrics;
  metrics_updated_at: string;
}

/**
 * API 对外记录 = 当前口径记录 + v1.1 客户端严格校验所需的旧字段
 * （breakdown.content_45 / replies_35 / metrics_20 之和恰等于 content，
 * 评论字段为固定说明文案）。只在 API 出口由 `toWireRecord` 生成。
 */
export type WireRatingRecord = Omit<RatingRecord, "breakdown"> & {
  breakdown: RatingBreakdown & LegacyRatingBreakdown;
} & typeof LEGACY_V11_REPLY_FIELDS;

export interface QuotaInfo {
  bypassed: boolean;
  limit: number;
  remaining: number | null;
  charged: boolean;
}

export interface RateApiResponse<R = RatingRecord> {
  cached: boolean;
  rating: R;
  quota: QuotaInfo;
}

export interface LeaderboardResponse<R = RatingRecord> {
  items: R[];
  total: number;
  tags: Array<{ tag: string; count: number }>;
  stats: {
    total_rated: number;
    s_count: number;
    a_count: number;
    b_count: number;
    c_count: number;
  };
}
