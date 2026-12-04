import {
  isUpstreamTimeoutError,
  proxyFetch,
  type ProxyFetchOptions,
} from "./http";
import {
  ModelOutputInvalidError,
  normalizeAndClampModelRating,
  truncateContentForModel,
  type NormalizedModelRating,
} from "./layer1";
import type {
  FetchedTweet,
  FilteredRepliesResult,
  Layer1Metrics,
  ModelUsage,
  RepliesFetchResult,
} from "./types";

/**
 * Upper bound for the whole model step (first attempt + any retries) under
 * Vercel maxDuration = 60s on /api/rate. rate-service additionally caps it by the
 * time left in the request budget (FxTwitter <=18s + Replies <=10s already spent),
 * so slow upstreams fail cleanly with HTTP 503 & quota refund instead of a Vercel 504.
 */
export const MODEL_CALL_TIMEOUT_MS = 38_000;

/** Below this remaining budget a model call is not attempted at all (503, refundable). */
export const MIN_MODEL_ATTEMPT_MS = 3_000;

export const VERTEX_SYSTEM_PROMPT = `你是「X 长文避雷评分插件」的生产后端评分引擎。请对输入的一篇 X 长文独立打分，严禁当「老好人」——高收藏、长字数、多回复都不等于高质量，必须把标题党、标题承诺正文未兑现、二手整理、清单凑字、灰区风险、互粉水评直接揪出来扣分；同时不能因为低曝光/低总赞误杀硬核一手实测。

【三层防骗评分量表（满分 100）】
1. 正文含金量（0–45 分）：
   - 40–45：作者亲自跑通的一手硬核实测，含具体参数/报错/精确账单/可复现命令或脚本，几乎无注水。
   - 30–39：有真实经验、真实营收/实盘数据或深刻商业洞察托底（深度思考/商业复盘不强求脚本），但有铺垫、松散或前提限制。
   - 20–29：二手整理笔记、通用常识科普、工具名录罗列、标题未兑现、或夹带推广/返佣/灰区高风险操作。
   - 0–19：纯 AI 洗稿空话、情绪鸡汤、硬广软文。
2. 去水后的评论区风向（0–35 分）：
   - 先剔除作者自回及低信息量水评（如「666/收藏了/持续关注/我也要学/非常有帮助/感谢分享/求回关」等）。
   - 若评论区大量质疑风险（掉订阅、过时、收不到款、前半段太啰嗦）或清一色互粉客套水评，必须扣至 ≤22 分。
   - 若 top_replies_sample 为空或少于 3 条，按中性保守给 24–28 分，并如实写「样本评论稀疏/未展开」，严禁编造评论内容！
3. 互动比值与防误杀（0–20 分）：
   - 严禁超过 20 分！综合看藏赞比、互动率与有效评论纯度，不盲信绝对赞数。

【等级换算】
S: >=85 | A: 75–84 | B: 60–74 | C: <60

只返回严格 JSON 对象，字段如下：
{
  "grade": "S"|"A"|"B"|"C",
  "total_score": 0-100整数(必须等于三项之和),
  "breakdown": {"content_45": int, "replies_35": int, "metrics_20": int},
  "tags": ["短标签1", "短标签2", "短标签3"],
  "verdict": "1句定性判词(<=45字，犀利说人话)",
  "reply_sentiment": "1句去水评论区风向(<=45字，无样本如实说明)",
  "unique_value": "1句唯一干货点或省时读法建议(<=45字)"
}`;

export class VertexUnavailableError extends Error {
  readonly code = "MODEL_UNAVAILABLE";
  readonly statusCode = 503;
  readonly upstreamStatus?: number;

  constructor(
    message = "评分引擎当前繁忙或暂不可用，请稍后重试",
    upstreamStatus?: number
  ) {
    super(message);
    this.name = "VertexUnavailableError";
    this.upstreamStatus = upstreamStatus;
  }
}

export class VertexConfigError extends Error {
  readonly code = "VERTEX_NOT_CONFIGURED";
  readonly statusCode = 500;

  constructor(message = "评分服务尚未完成配置") {
    super(message);
    this.name = "VertexConfigError";
  }
}

interface VertexResponsePayload {
  candidates?: Array<{
    content?: {
      parts?: Array<{ text?: string; thought?: boolean }>;
    };
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
  };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Backoff delays between model attempts on 429/503/transient network errors. */
export const MODEL_RETRY_DELAYS_MS = [2000, 5000] as const;

function parseJsonResponseText(text: string): unknown {
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  return JSON.parse(cleaned);
}

function extractCandidateText(payload: VertexResponsePayload): string | null {
  const parts = payload.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts) || parts.length === 0) return null;

  const nonThought = parts.find(
    (part) =>
      part &&
      part.thought !== true &&
      typeof part.text === "string" &&
      part.text.trim().length > 0
  );
  if (nonThought?.text) return nonThought.text;

  const firstText = parts.find(
    (part) => part && typeof part.text === "string" && part.text.trim().length > 0
  );
  return firstText?.text ?? null;
}

export interface VertexRatingResult {
  normalized: NormalizedModelRating;
  model: string;
  usage: ModelUsage;
}

type ModelProviderMode = "vertex" | "gemini_ai_studio";

function resolveModelEndpointConfig(params: {
  apiKey?: string;
  geminiApiKey?: string;
  projectId?: string;
  model?: string;
}): {
  mode: ModelProviderMode;
  apiKey: string;
  model: string;
  endpoint: string;
} {
  const vertexApiKey = (params.apiKey ?? process.env.VERTEX_API_KEY ?? "").trim();
  const geminiApiKey = (
    params.geminiApiKey ??
    process.env.GEMINI_API_KEY ??
    ""
  ).trim();

  if (vertexApiKey) {
    const projectId = (
      params.projectId ??
      process.env.GCP_PROJECT_ID ??
      ""
    ).trim();
    if (!projectId) {
      throw new VertexConfigError(
        "Vertex AI 模式缺少 GCP_PROJECT_ID 配置"
      );
    }

    const model = (
      params.model?.trim() ||
      process.env.VERTEX_MODEL?.trim() ||
      "gemini-4-hydrogen"
    );
    const endpoint = `https://aiplatform.googleapis.com/v1/projects/${encodeURIComponent(
      projectId
    )}/locations/global/publishers/google/models/${encodeURIComponent(
      model
    )}:generateContent`;

    return {
      mode: "vertex",
      apiKey: vertexApiKey,
      model,
      endpoint,
    };
  }

  if (geminiApiKey) {
    const model = (
      params.model?.trim() ||
      process.env.GEMINI_MODEL?.trim() ||
      process.env.VERTEX_MODEL?.trim() ||
      "gemini-2.5-flash"
    );
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      model
    )}:generateContent`;

    return {
      mode: "gemini_ai_studio",
      apiKey: geminiApiKey,
      model,
      endpoint,
    };
  }

  throw new VertexConfigError();
}

export async function rateTweetWithVertex(params: {
  tweet: FetchedTweet;
  metrics: Layer1Metrics;
  repliesResult: RepliesFetchResult;
  filteredReplies: FilteredRepliesResult;
  apiKey?: string;
  geminiApiKey?: string;
  projectId?: string;
  model?: string;
  fetchImpl?: ProxyFetchOptions["fetchImpl"];
  /** Remaining request budget for the model step; clamped to MODEL_CALL_TIMEOUT_MS. */
  timeoutBudgetMs?: number;
  /**
   * Absolute wall-clock deadline (same clock as `clock`) shared by the whole
   * /api/rate pipeline, already net of the DB-finalize / quota-refund reserve.
   * Every attempt AND every retry backoff is capped by it.
   */
  deadlineMs?: number;
  /** Injectable clock for tests; defaults to Date.now. */
  clock?: () => number;
  /** Injectable sleep for tests; defaults to setTimeout. */
  sleepImpl?: (ms: number) => Promise<void>;
}): Promise<VertexRatingResult> {
  const { mode, apiKey, model, endpoint } = resolveModelEndpointConfig({
    apiKey: params.apiKey,
    geminiApiKey: params.geminiApiKey,
    projectId: params.projectId,
    model: params.model,
  });

  const clock = params.clock ?? Date.now;
  const sleep = params.sleepImpl ?? defaultSleep;
  const startedAt = clock();

  const requestedBudget =
    typeof params.timeoutBudgetMs === "number" &&
    Number.isFinite(params.timeoutBudgetMs)
      ? Math.floor(params.timeoutBudgetMs)
      : MODEL_CALL_TIMEOUT_MS;
  // One absolute deadline for the whole model step (all attempts + backoffs):
  // never later than startedAt + 38s, the caller budget, or the pipeline deadline.
  let modelDeadlineMs = startedAt + Math.min(MODEL_CALL_TIMEOUT_MS, requestedBudget);
  if (typeof params.deadlineMs === "number" && Number.isFinite(params.deadlineMs)) {
    modelDeadlineMs = Math.min(modelDeadlineMs, Math.floor(params.deadlineMs));
  }
  const budgetMs = modelDeadlineMs - startedAt;
  if (budgetMs < MIN_MODEL_ATTEMPT_MS) {
    // Not enough time left before the serverless deadline: fail fast & refundable.
    throw new VertexUnavailableError(
      "评分引擎当前繁忙或暂不可用，请稍后重试",
      504
    );
  }

  const { text: truncatedContent, truncated } = truncateContentForModel(
    params.tweet.content
  );

  const userPayload = {
    tweet_id: params.tweet.tweet_id,
    author: params.tweet.author_handle,
    author_name: params.tweet.author_name,
    is_article: params.tweet.is_article,
    title: params.tweet.title,
    content_truncated: truncated,
    full_char_len: params.metrics.char_len,
    estimated_read_mins: params.metrics.estimated_read_mins,
    metrics: {
      likes: params.metrics.likes,
      bookmarks: params.metrics.bookmarks,
      replies: params.metrics.replies,
      retweets: params.metrics.retweets,
      views: params.metrics.views,
      bookmark_to_like_ratio: params.metrics.bookmark_to_like_ratio,
      reply_to_like_ratio: params.metrics.reply_to_like_ratio,
      engagement_rate_pct: params.metrics.engagement_rate_pct,
    },
    replies_source: params.repliesResult.source,
    replies_notice: params.repliesResult.reason ?? null,
    water_reply_count: params.filteredReplies.water_reply_count,
    author_self_reply_count: params.filteredReplies.author_self_reply_count,
    substantive_reply_count: params.filteredReplies.substantive_reply_count,
    top_replies_sample: params.filteredReplies.substantive_replies
      .slice(0, 15)
      .map((r) => ({
        author: r.author_handle,
        likes: r.likes,
        text: r.text.slice(0, 280),
      })),
    content: truncatedContent,
  };

  const generationConfig: Record<string, unknown> = {
    temperature: 0.2,
    responseMimeType: "application/json",
  };
  if (mode === "vertex") {
    generationConfig.thinkingConfig = {
      thinkingLevel: "LOW",
    };
  }

  const requestBody = JSON.stringify({
    systemInstruction: {
      parts: [{ text: VERTEX_SYSTEM_PROMPT }],
    },
    contents: [
      {
        role: "user",
        parts: [{ text: JSON.stringify(userPayload) }],
      },
    ],
    generationConfig,
  });

  const retryDelaysMs = MODEL_RETRY_DELAYS_MS;
  let lastError: Error | null = null;

  const timeoutError = () =>
    new VertexUnavailableError("评分引擎响应超时，请稍后重试", 504);

  /**
   * A retry is only scheduled when the backoff PLUS a full minimum attempt window
   * still fit before the absolute deadline; otherwise we stop immediately and
   * never stretch an attempt beyond the remaining budget.
   */
  const canRetryAfter = (attempt: number): boolean =>
    attempt < retryDelaysMs.length &&
    clock() + retryDelaysMs[attempt] + MIN_MODEL_ATTEMPT_MS <= modelDeadlineMs;

  const backoff = async (attempt: number): Promise<void> => {
    const wait = Math.min(retryDelaysMs[attempt], Math.max(0, modelDeadlineMs - clock()));
    await sleep(wait);
  };

  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
    const t0 = attempt === 0 ? startedAt : clock();
    const remainingMs = modelDeadlineMs - t0;
    if (remainingMs < MIN_MODEL_ATTEMPT_MS) {
      // Not enough budget left for a meaningful attempt: abort the retry chain
      // with a clean, refundable 503 instead of overrunning the deadline.
      throw lastError ?? timeoutError();
    }
    const attemptTimeoutMs = Math.min(MODEL_CALL_TIMEOUT_MS, remainingMs);

    try {
      const response = await proxyFetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: requestBody,
        timeoutMs: attemptTimeoutMs,
        fetchImpl: params.fetchImpl,
      });

      if (response.status === 429 || response.status === 503) {
        throw new VertexUnavailableError(
          "评分引擎当前繁忙或暂不可用，请稍后重试",
          response.status
        );
      }

      if (!response.ok) {
        throw new VertexUnavailableError(
          "评分引擎当前繁忙或暂不可用，请稍后重试",
          response.status
        );
      }

      const payload = (await response.json()) as VertexResponsePayload;
      const elapsedMs = clock() - t0;
      const rawText = extractCandidateText(payload);
      if (!rawText) {
        throw new ModelOutputInvalidError();
      }

      let parsed: unknown;
      try {
        parsed = parseJsonResponseText(rawText);
      } catch {
        throw new ModelOutputInvalidError();
      }

      // Throws ModelOutputInvalidError (502, refundable) on `{}` / missing fields.
      const normalized = normalizeAndClampModelRating(parsed, {
        repliesUnavailable: params.repliesResult.source === "unavailable",
      });

      const usageMeta = payload.usageMetadata ?? {};
      const promptTokens = usageMeta.promptTokenCount ?? 0;
      const candidateTokens = usageMeta.candidatesTokenCount ?? 0;
      const thoughtTokens = usageMeta.thoughtsTokenCount ?? 0;
      const estCostUsd =
        Math.round(
          ((promptTokens * 1.5 + (candidateTokens + thoughtTokens) * 7.5) /
            1_000_000) *
            100_000
        ) / 100_000;

      return {
        normalized,
        model,
        usage: {
          prompt_tokens: promptTokens,
          candidate_tokens: candidateTokens,
          thought_tokens: thoughtTokens,
          est_cost_usd: estCostUsd,
          elapsed_ms: elapsedMs,
        },
      };
    } catch (err) {
      if (err instanceof ModelOutputInvalidError) {
        // Malformed / incomplete model JSON: never retried, never persisted.
        throw err;
      }
      if (err instanceof VertexUnavailableError) {
        lastError = err;
        if (
          (err.upstreamStatus === 429 || err.upstreamStatus === 503) &&
          canRetryAfter(attempt)
        ) {
          await backoff(attempt);
          continue;
        }
        throw err;
      }
      if (isUpstreamTimeoutError(err)) {
        // The attempt consumed its whole remaining budget (request or body read
        // aborted by AbortSignal.timeout). Never retry past the deadline: surface a
        // clean, refundable 503 instead of letting Vercel kill the function (504).
        throw timeoutError();
      }
      lastError = new VertexUnavailableError();
      if (canRetryAfter(attempt)) {
        await backoff(attempt);
        continue;
      }
      throw lastError;
    }
  }

  throw lastError ?? new VertexUnavailableError();
}
