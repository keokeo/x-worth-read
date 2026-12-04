import type {
  Layer1Metrics,
  RatingBreakdown,
  RatingGrade,
  RatingPenalty,
} from "../shared/scoring";

export type {
  Layer1Metrics,
  PenaltyType,
  RatingBreakdown,
  RatingGrade,
  RatingPenalty,
} from "../shared/scoring";

export type RepliesSource = "twitterapi.io" | "unavailable";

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
  created_at: string | null;
  metrics: RawTweetMetrics;
}

export interface ReplyItem {
  id: string;
  author_handle: string;
  text: string;
  likes: number;
}

export interface RepliesFetchResult {
  source: RepliesSource;
  reason?: string;
  replies: ReplyItem[];
}

export interface FilteredRepliesResult {
  substantive_replies: ReplyItem[];
  water_reply_count: number;
  author_self_reply_count: number;
  substantive_reply_count: number;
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
  grade: RatingGrade;
  total_score: number;
  breakdown: RatingBreakdown;
  /**
   * v1.1 毒点扣分项（已确定性钳位）。旧缓存记录读取时平滑回退为 `[]`。
   */
  penalties: RatingPenalty[];
  /** clamp(sum(penalties.points), -30, 0)；始终由 penalties 派生，旧记录为 0。 */
  penalty_total: number;
  tags: string[];
  verdict: string;
  reply_sentiment: string;
  unique_value: string;
  replies_source: RepliesSource;
  replies_notice: string | null;
  water_reply_count: number;
  substantive_reply_count: number;
  model: string;
  usage: ModelUsage | null;
  rated_at: string;
  expires_at: string;
}

export interface QuotaInfo {
  bypassed: boolean;
  limit: number;
  remaining: number | null;
  charged: boolean;
}

export interface RateApiResponse {
  cached: boolean;
  rating: RatingRecord;
  quota: QuotaInfo;
}

export interface BatchRatingsResponse {
  ratings: Record<string, RatingRecord>;
}

export interface LeaderboardResponse {
  items: RatingRecord[];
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
