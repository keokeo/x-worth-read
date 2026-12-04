// FROZEN TEST FIXTURE — verbatim copy from git 8573453 (the v1.1.0 extension that is
// already installed in users' browsers). Only import paths were rewired. DO NOT EDIT:
// it is the contract every v1.2 API response must still satisfy.
// eslint-disable
import type {
  Layer1Metrics,
  RatingBreakdown,
  RatingGrade,
  RatingPenalty,
} from "./scoring";

export type {
  Layer1Metrics,
  PenaltyType,
  RatingBreakdown,
  RatingGrade,
  RatingPenalty,
} from "./scoring";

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
   * v1.1 毒点扣分项（validateRatingRecord 重新钳位并与总分/等级严格对账）。
   * v1.0 旧记录不含此键（也不补写），读取方一律按 `penalties ?? []` 处理，
   * 保证旧记录经任意次消息传递 / 队列写回后再次校验仍幂等通过。
   */
  penalties?: RatingPenalty[];
  /** 由 penalties 在本地派生；v1.0 旧记录不含此键，读取方按 `penalty_total ?? 0`。 */
  penalty_total?: number;
  tags: string[];
  verdict: string;
  reply_sentiment: string;
  unique_value: string;
  replies_source: "twitterapi.io" | "unavailable";
  replies_notice: string | null;
  water_reply_count: number;
  substantive_reply_count: number;
  model: string;
  rated_at: string;
  expires_at: string;
}

export interface ExtensionSettings {
  apiBaseUrl: string;
  followedTags: string[];
  blockedTags: string[];
  autoCollectFromFeed: boolean;
}

export interface ContentExtensionSettings extends ExtensionSettings {
  hasByokKey: boolean;
}

export interface ByokSecrets {
  geminiApiKey: string;
  geminiModel: string;
  twitterApiIoKey: string;
}

export const DEFAULT_GEMINI_MODEL = "gemini-2.5-flash";

export const DEFAULT_SETTINGS: ExtensionSettings = {
  apiBaseUrl: "https://x-worth-read.vercel.app",
  followedTags: [],
  blockedTags: [],
  autoCollectFromFeed: true,
};

export interface VisibleDomMetrics {
  likes: number | null;
  bookmarks: number | null;
  replies: number | null;
  bookmarkToLikeRatio: number | null;
}

export type QueueItemKind = "article";
export type QueueItemStatus = "pending" | "rated";
export type ClearQueueMode = "rated" | "all";

export interface FeedArticleCandidate {
  tweetId: string;
  kind: QueueItemKind;
  authorName: string;
  authorHandle: string;
  titleOrExcerpt: string;
  likes: number | null;
  bookmarks: number | null;
  url: string;
}

export interface QueueItem {
  tweetId: string;
  kind: QueueItemKind;
  authorName: string;
  authorHandle: string;
  titleOrExcerpt: string;
  likes: number | null;
  bookmarks: number | null;
  url: string;
  discoveredAt: string;
  status: QueueItemStatus;
  rating?: RatingRecord;
}

export interface QueueStoreState {
  items: QueueItem[];
  dismissedIds: string[];
}

export interface QueueSummary {
  total: number;
  pending: number;
  rated: number;
}

export type RuntimeRequest =
  | { type: "GET_SETTINGS" }
  | { type: "BATCH_RATINGS"; tweetIds: string[] }
  | { type: "RATE_TWEET"; tweetId: string }
  | {
      type: "ENQUEUE_FEED_ARTICLES";
      items: FeedArticleCandidate[];
      manual?: boolean;
    }
  | { type: "GET_QUEUE" }
  | { type: "DISMISS_QUEUE_ITEM"; tweetId: string }
  | { type: "REMOVE_QUEUE_ITEM"; tweetId: string }
  | { type: "CLEAR_QUEUE"; mode: ClearQueueMode }
  /**
   * Popup -> background ONLY (trusted extension page): the Service Worker
   * validates, persists an in-flight transition record and writes the BYOK key
   * to chrome.storage.local inside one serialized critical section.
   */
  | {
      type: "SAVE_BYOK_SECRETS";
      geminiApiKey: string;
      geminiModel: string;
      twitterApiIoKey: string;
    }
  /** Popup -> background ONLY: remove the BYOK key inside the same critical section. */
  | { type: "CLEAR_BYOK_SECRETS" };

/** Kind of BYOK key change a transition record protects. */
export type ByokTransitionOp = "save" | "clear";
/**
 * `in_flight`: the Service Worker started the storage write and has not seen it
 * settle yet. `uncertain`: the write failed / could not be confirmed, so the
 * real key state is not (yet) known. Both block public batch lookups.
 */
export type ByokTransitionState = "in_flight" | "uncertain";

/** Persisted in chrome.storage.local (TRUSTED_CONTEXTS) under BYOK_TRANSITIONS_KEY. */
export interface ByokTransitionRecord {
  id: string;
  op: ByokTransitionOp;
  state: ByokTransitionState;
  startedAt: number;
  updatedAt: number;
  /** Earliest time an orphaned record may be reconciled against the real key state. */
  expiresAt: number;
}

/** Background -> content scripts on open x.com / twitter.com tabs. */
export interface SettingsUpdatedBroadcast {
  type: "SETTINGS_UPDATED";
  hasByokKey: boolean;
}

export type RuntimeResponse =
  | { ok: true; settings: ContentExtensionSettings }
  | { ok: true; ratings: Record<string, RatingRecord> }
  | {
      ok: true;
      cached: boolean;
      rating: RatingRecord;
      quota?: { remaining: number | null; limit: number; bypassed: boolean };
    }
  | {
      ok: true;
      items: QueueItem[];
      summary: QueueSummary;
      addedCount?: number;
    }
  | { ok: true; acknowledged: true; hasByokKey?: boolean }
  | { ok: false; error: string; message: string; status?: number };
