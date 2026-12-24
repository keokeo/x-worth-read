/**
 * X WorthRead 评分核心（Web 后端 + Chrome 扩展 BYOK 共用的唯一事实来源）。
 *
 * 纯函数 + 常量，零依赖、零 IO：Web 端由 `web/src/lib/*` 直接引用，扩展端由
 * esbuild 以相对路径 `../../web/src/shared/scoring` 打包进 dist。任何评分规则、
 * 等级阈值、毒点钳位、行动文案、Prompt 只在这里改一处，杜绝两份逻辑漂移。
 *
 * 绝不信任 LLM 算术：模型给出的 total_score / grade / penalty 合计一律丢弃，
 * 由 `computeScore` 基于钳位后的正文子维度与毒点确定性重算。旧口径记录只经
 * `resolveRecordScore` 读取并确定性换算到当前口径。
 */

export type RatingGrade = "S" | "A" | "B" | "C";

/* ------------------------------------------------------------------ */
/* 0. 评分口径：100% 纯正文（以后调参只改 CONTENT_RUBRIC 这一处）          */
/* ------------------------------------------------------------------ */

/**
 * 评分口径版本：
 * - 1（v1.0 / v1.1，字段缺失或 null）：正文 45 + 去水评论 35 + 互动 20；
 * - 2（v1.2 起）：100% 纯正文。评论区与互动数据对新文章都没有参考意义（刚发出时
 *   0 回复、0 互动），两个维度彻底去掉；模型输入里也不含任何互动数据，同一篇文章
 *   无论刚发布还是爆款老文都按正文含金量稳定打分。
 */
export const SCORING_VERSION = 2 as const;
export type ScoringVersion = typeof SCORING_VERSION;

/** 正文 100 分的子维度（唯一权重常量；各项满分之和必须为 CONTENT_MAX）。 */
export const CONTENT_RUBRIC = {
  evidence: { max: 40, label: "一手实证" },
  density: { max: 35, label: "信息密度" },
  honesty: { max: 25, label: "逻辑诚实" },
} as const;

export type ContentPart = keyof typeof CONTENT_RUBRIC;
export const CONTENT_PARTS = Object.keys(CONTENT_RUBRIC) as ContentPart[];
export const CONTENT_MAX = 100;

export type ContentParts = Record<ContentPart, number>;

/**
 * 当前口径分项：content = 子维度之和（0–100）。parts 为 null 仅见于由旧口径记录
 * 换算而来的记录（旧数据没有子维度）。
 */
export interface RatingBreakdown {
  content: number;
  parts: ContentParts | null;
}

/** v1 旧口径量程：只用于旧记录换算与 v1.1 客户端兼容字段，勿用于新评分。 */
export const LEGACY_V1_WEIGHTS = { content: 45, replies: 35, metrics: 20 } as const;

/** v1 旧口径分项（旧缓存记录 / v1.1 客户端兼容字段）。 */
export interface LegacyRatingBreakdown {
  content_45: number;
  replies_35: number;
  metrics_20: number;
}

/* ------------------------------------------------------------------ */
/* 1. 等级阈值与行动级判定文案                                           */
/* ------------------------------------------------------------------ */

export const GRADE_THRESHOLDS = { S: 85, A: 75, B: 60 } as const;

export function gradeFromScore(totalScore: number): RatingGrade {
  if (totalScore >= GRADE_THRESHOLDS.S) return "S";
  if (totalScore >= GRADE_THRESHOLDS.A) return "A";
  if (totalScore >= GRADE_THRESHOLDS.B) return "B";
  return "C";
}

export const VALID_GRADES: ReadonlySet<RatingGrade> = new Set(["S", "A", "B", "C"]);

export function isRatingGrade(value: unknown): value is RatingGrade {
  return typeof value === "string" && VALID_GRADES.has(value as RatingGrade);
}

/** 4 档「行动级判定」：好文榜卡片、悬浮避雷卡、Popup 队列、2x PNG 图卡统一使用。 */
export const ACTION_LABELS: Readonly<Record<RatingGrade, string>> = {
  S: "值得收藏精读",
  A: "值得看，抓核心",
  B: "扫完结论划走",
  C: "直接跳过，省下时间",
};

/** 紧凑徽章 / 筛选 Tab 用的短标签（信息流徽章空间有限）。 */
export const GRADE_SHORT_LABELS: Readonly<Record<RatingGrade, string>> = {
  S: "必读",
  A: "值得读",
  B: "扫一眼",
  C: "偏水",
};

/** 品牌色（各端只取需要的字段，不再各自维护一份调色板）。 */
export const GRADE_COLORS: Readonly<
  Record<RatingGrade, { accent: string; gradStart: string; gradEnd: string }>
> = {
  S: { accent: "#059669", gradStart: "#059669", gradEnd: "#10B981" },
  A: { accent: "#2563EB", gradStart: "#1D4ED8", gradEnd: "#3B82F6" },
  B: { accent: "#D97706", gradStart: "#B45309", gradEnd: "#F59E0B" },
  C: { accent: "#DC2626", gradStart: "#B91C1C", gradEnd: "#EF4444" },
};

export function actionLabelFor(grade: unknown): string {
  return isRatingGrade(grade) ? ACTION_LABELS[grade] : ACTION_LABELS.B;
}

/* ------------------------------------------------------------------ */
/* 2. 毒点扣分项 penalties                                               */
/* ------------------------------------------------------------------ */

export type PenaltyType = "ai_fluff" | "clickbait_anxiety" | "soft_ad";

export interface RatingPenalty {
  type: PenaltyType;
  /** 短标签（<= 8 字） */
  label: string;
  /** 负整数，已按单项上限钳位 */
  points: number;
  /** 具体依据（<= 24 字） */
  reason: string;
}

/** 单项扣分上限（绝对值）。 */
export const PENALTY_CAPS: Readonly<Record<PenaltyType, number>> = {
  ai_fluff: 15,
  clickbait_anxiety: 10,
  soft_ad: 15,
};

export const PENALTY_TYPES = Object.keys(PENALTY_CAPS) as PenaltyType[];
export const MAX_PENALTIES = 3;
export const PENALTY_TOTAL_FLOOR = -30;
export const PENALTY_LABEL_MAX = 8;
export const PENALTY_REASON_MAX = 24;

/**
 * C0/C1 控制字符、零宽字符、行/段分隔符与 Bidi 覆写符（防止 RTL 欺骗渲染）。
 */
// eslint-disable-next-line no-control-regex
const UNSAFE_TEXT_CHARS = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/g;

/** 去控制字符、折叠空白、按 Unicode 码点截断（不会切开代理对 / emoji）。 */
export function sanitizeShortText(value: unknown, maxLen: number): string {
  if (typeof value !== "string") return "";
  const cleaned = value.replace(UNSAFE_TEXT_CHARS, " ").replace(/\s+/g, " ").trim();
  const chars = Array.from(cleaned);
  return (chars.length > maxLen ? chars.slice(0, maxLen).join("") : cleaned).trim();
}

const GENERIC_ARTICLE_TITLE_SET = new Set([
  "x 长文",
  "无标题 x 长文",
  "article",
  "x article",
  "文章",
  "长文",
  "read",
  "阅读",
  "show more",
  "显示更多",
]);

const BARE_URL_REGEX =
  /^(?:https?:\/\/\S+|(?:www\.)?(?:t\.co|x\.com|twitter\.com)\/\S+)$/i;

const STANDALONE_URL_TOKEN_REGEX =
  /(?:^|\s)(?:https?:\/\/\S+|(?:www\.)?(?:t\.co|x\.com|twitter\.com)\/\S+)(?=\s|$)/gi;

/** 判断文本是否仅由裸链接（如 t.co 短链或 x.com/i/article/...）组成。 */
export function isBareUrlText(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed.length > 0 && BARE_URL_REGEX.test(trimmed);
}

/** 剥离文本中独立的短链 / X 文章链接，避免把 t.co 链接当成标题展示。 */
export function stripStandaloneUrls(raw: string): string {
  return raw
    .replace(UNSAFE_TEXT_CHARS, " ")
    .replace(STANDALONE_URL_TOKEN_REGEX, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** 判断标题是否为空、通用占位词（如「X 长文」「Article」）或裸链接。 */
export function isGenericArticleTitle(raw: string | null | undefined): boolean {
  if (typeof raw !== "string") return true;
  const normalized = raw.replace(UNSAFE_TEXT_CHARS, " ").replace(/\s+/g, " ").trim();
  if (!normalized) return true;
  if (GENERIC_ARTICLE_TITLE_SET.has(normalized.toLowerCase())) return true;
  return isBareUrlText(normalized);
}

/**
 * 合并两个候选标题时保留真实标题，绝不用通用占位词或裸链接覆盖已有真实标题。
 */
export function pickBetterTitle(
  preferred: string | null | undefined,
  fallback: string | null | undefined,
  defaultTitle = "X 长文"
): string {
  const p = typeof preferred === "string" ? preferred.replace(UNSAFE_TEXT_CHARS, " ").replace(/\s+/g, " ").trim() : "";
  const f = typeof fallback === "string" ? fallback.replace(UNSAFE_TEXT_CHARS, " ").replace(/\s+/g, " ").trim() : "";
  if (!isGenericArticleTitle(p)) return p;
  if (!isGenericArticleTitle(f)) return f;
  return p || f || defaultTitle;
}

export interface FxArticleTitleInput {
  title?: unknown;
  preview_text?: unknown;
  content?: {
    blocks?: Array<{ text?: unknown }>;
  };
}

function firstMeaningfulLine(raw: string | null | undefined, maxLen = 90): string {
  if (typeof raw !== "string" || raw.trim().length === 0) return "";
  for (const line of raw.split(/\r?\n/)) {
    const cleaned = stripStandaloneUrls(line);
    if (!cleaned || isGenericArticleTitle(cleaned)) continue;
    const chars = Array.from(cleaned);
    return chars.length > maxLen ? `${chars.slice(0, maxLen - 3).join("")}...` : cleaned;
  }
  return "";
}

/**
 * FxTwitter X Article 标题解析唯一实现（Web 后端与扩展 BYOK 共用）：
 * 1) 优先使用 article.title（去除控制字符并折叠换行/空白，拒绝裸链接占位）；
 * 2) 依次回退到正文 blocks 首行、preview_text 首行、fallbackText（剥离 t.co 链接）；
 * 3) 全部缺失时兜底「无标题 X 长文」。
 */
export function resolveFxArticleTitle(
  article: FxArticleTitleInput | null | undefined,
  fallbackText?: string
): string {
  const explicit = sanitizeShortText(article?.title, 200);
  if (explicit && !isBareUrlText(explicit)) {
    return explicit;
  }

  const blocks = article?.content?.blocks;
  if (Array.isArray(blocks)) {
    for (const block of blocks) {
      if (typeof block?.text !== "string") continue;
      const line = firstMeaningfulLine(block.text, 90);
      if (line) return line;
    }
  }

  if (typeof article?.preview_text === "string") {
    const fromPreview = firstMeaningfulLine(article.preview_text, 90);
    if (fromPreview) return fromPreview;
  }

  const fromFallback = firstMeaningfulLine(fallbackText, 90);
  if (fromFallback) return fromFallback;

  return "无标题 X 长文";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPenaltyType(value: unknown): value is PenaltyType {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(PENALTY_CAPS, value);
}

/**
 * 确定性钳位毒点数组（模型输出、DB 读出、扩展缓存读出三处共用，幂等）：
 * - 非数组（缺失 / null / 对象）→ `[]`，绝不因可选字段抛错；
 * - 仅允许 3 种枚举；非法 type、非有限数字 points（含数字字符串）、缺 label/reason
 *   （清洗后为空）的项一律丢弃；
 * - points 规范化：取整后**正数按绝对值取负**（模型把「扣 8 分」写成 8 时语义无歧义），
 *   再钳位到 `[-cap, 0]`；结果为 0 的项丢弃；
 * - label 截断到 8 字、reason 截断到 24 字，去控制字符；
 * - 每种 type 至多 1 条（取扣分最重的一条，同分保留先出现者），最多 3 条，
 *   按扣分从重到轻排序输出。
 */
export function normalizePenalties(raw: unknown): RatingPenalty[] {
  if (!Array.isArray(raw)) return [];
  const byType = new Map<PenaltyType, RatingPenalty>();
  // 防御超长数组：只看前 32 项，避免恶意 payload 放大 CPU。
  for (const item of raw.slice(0, 32)) {
    if (!isPlainObject(item) || !isPenaltyType(item.type)) continue;
    if (typeof item.points !== "number" || !Number.isFinite(item.points)) continue;
    const label = sanitizeShortText(item.label, PENALTY_LABEL_MAX);
    const reason = sanitizeShortText(item.reason, PENALTY_REASON_MAX);
    if (!label || !reason) continue;
    const cap = PENALTY_CAPS[item.type];
    const points = -Math.min(cap, Math.abs(Math.round(item.points)));
    if (points === 0) continue; // also normalizes -0
    const prev = byType.get(item.type);
    if (!prev || points < prev.points) {
      byType.set(item.type, { type: item.type, label, points, reason });
    }
  }
  return Array.from(byType.values())
    .sort((a, b) => a.points - b.points)
    .slice(0, MAX_PENALTIES);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function clampInt(value: unknown, min: number, max: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : 0;
  return clamp(n, min, max);
}

function isFiniteInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/** `clamp(sum(points), -30, 0)`；入参须为已 normalize 的毒点。 */
export function computePenaltyTotal(penalties: readonly RatingPenalty[]): number {
  let sum = 0;
  for (const p of penalties) sum += p.points;
  return clamp(sum, PENALTY_TOTAL_FLOOR, 0);
}

/** 子维度严格校验：必须恰好是各自量程内的有限数，否则 null（不静默钳位）。 */
function readContentParts(raw: unknown): ContentParts | null {
  if (!isPlainObject(raw)) return null;
  const parts = {} as ContentParts;
  for (const key of CONTENT_PARTS) {
    const v = raw[key];
    if (!isFiniteInRange(v, 0, CONTENT_RUBRIC[key].max)) return null;
    parts[key] = Math.round(v);
  }
  return parts;
}

function sumParts(parts: ContentParts): number {
  return CONTENT_PARTS.reduce((s, k) => s + parts[k], 0);
}

export interface ScoreResult {
  breakdown: RatingBreakdown;
  raw_total: number;
  penalty_total: number;
  total_score: number;
  grade: RatingGrade;
}

/**
 * 唯一的总分 / 等级算法（当前口径 v2，100% 纯正文）：
 *   content       = sum(parts)（有子维度时）| clamp(content, 0, 100)（旧记录换算，无子维度）
 *   raw_total     = clamp(content, 0, 100)
 *   penalty_total = clamp(sum(points), -30, 0)
 *   total_score   = clamp(raw_total + penalty_total, 0, 100)
 *   grade         = S >= 85 | A 75–84 | B 60–74 | C < 60
 */
export function computeScore(
  breakdown: { content?: unknown; parts?: ContentParts | null },
  penalties: readonly RatingPenalty[] = []
): ScoreResult {
  const parts = breakdown.parts
    ? (Object.fromEntries(
        CONTENT_PARTS.map((k) => [k, clampInt(breakdown.parts![k], 0, CONTENT_RUBRIC[k].max)])
      ) as ContentParts)
    : null;
  const content = parts ? sumParts(parts) : clampInt(breakdown.content, 0, CONTENT_MAX);
  const penaltyTotal = computePenaltyTotal(penalties);
  const totalScore = clamp(content + penaltyTotal, 0, 100);
  return {
    breakdown: { content, parts },
    raw_total: content,
    penalty_total: penaltyTotal,
    total_score: totalScore,
    grade: gradeFromScore(totalScore),
  };
}

/**
 * 警示条文案：`毒点扣分 -12：软广钩子(-8) · AI注水(-4)`；无毒点返回 null（UI 不占位）。
 * 旧缓存记录没有经过毒点评估，因此**不**显示「0 毒点」，避免冒充已检测。
 */
export function formatPenaltySummary(
  penalties: readonly RatingPenalty[] | null | undefined
): string | null {
  if (!penalties || penalties.length === 0) return null;
  const items = penalties.map((p) => `${p.label}(${p.points})`).join(" · ");
  return `毒点扣分 ${computePenaltyTotal(penalties)}：${items}`;
}

/** 好文榜 / 悬浮卡 / PNG 图卡统一的分项条：有子维度给三条，旧记录换算的只给一条正文。 */
export function breakdownBars(b: RatingBreakdown): Array<{ label: string; value: number; max: number }> {
  if (!b.parts) return [{ label: "正文", value: b.content, max: CONTENT_MAX }];
  const parts = b.parts;
  return CONTENT_PARTS.map((k) => ({
    label: CONTENT_RUBRIC[k].label,
    value: parts[k],
    max: CONTENT_RUBRIC[k].max,
  }));
}

/** `正文 72/100（一手实证 30/40 · 信息密度 25/35 · 逻辑诚实 17/25）` */
export function formatBreakdown(b: RatingBreakdown): string {
  const head = `正文 ${b.content}/${CONTENT_MAX}`;
  if (!b.parts) return head;
  return `${head}（${breakdownBars(b)
    .map((bar) => `${bar.label} ${bar.value}/${bar.max}`)
    .join(" · ")}）`;
}

/** `100% 纯正文：一手实证 40 + 信息密度 35 + 逻辑诚实 25` */
export const WEIGHTS_SUMMARY = `100% 纯正文：${CONTENT_PARTS.map(
  (k) => `${CONTENT_RUBRIC[k].label} ${CONTENT_RUBRIC[k].max}`
).join(" + ")}`;

/* ------------------------------------------------------------------ */
/* 3. 旧口径（v1）换算与 v1.1 客户端兼容                                  */
/* ------------------------------------------------------------------ */

/** 旧正文分确定性换算到 100 分制：`round(content_45 × 100 / 45)`（45→100、22→49、0→0）。 */
export function convertLegacyContent(content45: number): number {
  const c = clampInt(content45, 0, LEGACY_V1_WEIGHTS.content);
  return Math.round((c * CONTENT_MAX) / LEGACY_V1_WEIGHTS.content);
}

/**
 * 把当前正文分拆成 v1.1 客户端能严格对账的旧字段（只用于 API 兼容 / 回滚安全的旧列）：
 * 按「正文 45 → 评论 35 → 互动 20」依次填满，保证三者之和恰等于 content 且各自不越界。
 */
export function toLegacyBreakdown(b: RatingBreakdown): LegacyRatingBreakdown {
  const content = computeScore(b).breakdown.content;
  const content45 = Math.min(LEGACY_V1_WEIGHTS.content, content);
  const replies35 = Math.min(LEGACY_V1_WEIGHTS.replies, content - content45);
  return { content_45: content45, replies_35: replies35, metrics_20: content - content45 - replies35 };
}

/**
 * v1.1 客户端必填的评论字段：给固定说明文案，不再有任何评论数据。
 * reply_sentiment 同时是 DB 里 v1.2 行的标记（见 db.ts rowToRecord），文案勿改。
 */
export const LEGACY_V11_REPLY_FIELDS = {
  reply_sentiment: "v1.2 起改为纯正文评分，不再评估评论区与互动",
  replies_source: "unavailable",
  replies_notice: null,
  water_reply_count: 0,
  substantive_reply_count: 0,
} as const;

export interface ResolvedScore extends ScoreResult {
  penalties: RatingPenalty[];
}

/**
 * 已存储 / 已收到记录的唯一读取入口（DB 读出、扩展校验后端响应与本地缓存共用）：
 * 对账通过则返回**当前口径**的分数，否则 null（被篡改 / 越界 / 未知口径一律不信任）。
 *
 * - `scoring_version === 2`：`breakdown.content` 为 0–100 有限数；`breakdown.parts`
 *   为 null/缺失（旧记录换算）或三项均在量程内且之和等于 content；total_score / grade
 *   （及存在时的 penalty_total）必须等于 computeScore 重算值；
 * - 缺失 / null（v1）：`breakdown.content_45 / replies_35 / metrics_20` 量程内；
 *   带 penalties / penalty_total 键（v1.1）时须按旧公式
 *   `clamp(c45 + r35 + m20 + penalty_total, 0, 100)` 对账；v1.0（两键皆无）不对账历史总分。
 *   之后确定性换算：content = round(c45 × 100 / 45)，丢弃评论与互动，按新公式重算；
 * - 其他版本号（未来口径）→ null（fail closed）。
 */
export function resolveRecordScore(record: {
  scoring_version?: unknown;
  grade?: unknown;
  total_score?: unknown;
  breakdown?: unknown;
  penalties?: unknown;
  penalty_total?: unknown;
}): ResolvedScore | null {
  if (!isPlainObject(record) || !isPlainObject(record.breakdown)) return null;
  const b = record.breakdown;
  const penalties = normalizePenalties(record.penalties);
  const penaltyTotal = computePenaltyTotal(penalties);
  if (hasOwn(record, "penalty_total") && record.penalty_total !== penaltyTotal) return null;

  let score: ScoreResult;
  if (record.scoring_version === SCORING_VERSION) {
    if (!isFiniteInRange(b.content, 0, CONTENT_MAX)) return null;
    let parts: ContentParts | null = null;
    if (b.parts !== null && b.parts !== undefined) {
      parts = readContentParts(b.parts);
      if (!parts || sumParts(parts) !== Math.round(b.content)) return null;
    }
    score = computeScore({ content: b.content, parts }, penalties);
    if (record.total_score !== score.total_score || record.grade !== score.grade) return null;
  } else if (record.scoring_version === undefined || record.scoring_version === null) {
    if (
      !isFiniteInRange(b.content_45, 0, LEGACY_V1_WEIGHTS.content) ||
      !isFiniteInRange(b.replies_35, 0, LEGACY_V1_WEIGHTS.replies) ||
      !isFiniteInRange(b.metrics_20, 0, LEGACY_V1_WEIGHTS.metrics)
    ) {
      return null;
    }
    if (hasOwn(record, "penalties") || hasOwn(record, "penalty_total")) {
      const legacyTotal = clamp(
        Math.round(b.content_45) + Math.round(b.replies_35) + Math.round(b.metrics_20) + penaltyTotal,
        0,
        100
      );
      if (record.total_score !== legacyTotal || record.grade !== gradeFromScore(legacyTotal)) {
        return null;
      }
    }
    score = computeScore({ content: convertLegacyContent(b.content_45), parts: null }, penalties);
  } else {
    return null;
  }
  return { ...score, penalties };
}

/* ------------------------------------------------------------------ */
/* 4. 模型输出严格校验 + 确定性重算                                       */
/* ------------------------------------------------------------------ */

export interface NormalizedModelRating extends ScoreResult {
  penalties: RatingPenalty[];
  tags: string[];
  verdict: string;
  unique_value: string;
}

const MAX_MODEL_TAGS = 12;
const KEPT_TAGS = 4;
const TAG_MAX = 18;
const TEXT_MAX = 90;

/**
 * Web 后端（layer1）与扩展 BYOK 共用的同一份模型 JSON 契约：
 * - 必填：grade(S/A/B/C)、total_score(0–100)、breakdown 恰为三项正文子维度（各自量程内
 *   有限数；旧口径字段 / 超界 / 缺项一律拒绝）、非空 tags、非空 verdict / unique_value；
 *   缺任何一项 → 抛 `makeError()`（后端 502 并退额度，绝不伪造默认 C/0）；
 * - 可选：penalties（缺失/非法 → []，见 normalizePenalties）；
 * - content / total_score / grade 由 computeScore 确定性重算，伪造的 "S"/999 无法透出。
 */
export function normalizeModelRating(raw: unknown, makeError: () => Error): NormalizedModelRating {
  if (!isPlainObject(raw)) throw makeError();
  if (!isRatingGrade(raw.grade)) throw makeError();
  if (!isFiniteInRange(raw.total_score, 0, 100)) throw makeError();
  const b = raw.breakdown;
  const parts = readContentParts(b);
  // Exactly the current sub-dimensions: any extra key (old-scale content_45 /
  // replies_35 / metrics_20, a self-reported total...) means the model answered
  // in the wrong schema.
  if (!parts || Object.keys(b as object).length !== CONTENT_PARTS.length) throw makeError();

  if (!Array.isArray(raw.tags) || raw.tags.length === 0 || raw.tags.length > MAX_MODEL_TAGS) {
    throw makeError();
  }
  const tags: string[] = [];
  for (const t of raw.tags) {
    if (typeof t !== "string" || t.trim().length === 0) throw makeError();
    if (tags.length < KEPT_TAGS) tags.push(t.trim().slice(0, TAG_MAX));
  }

  const requireText = (value: unknown): string => {
    if (typeof value !== "string" || value.trim().length === 0) throw makeError();
    return value.trim().slice(0, TEXT_MAX);
  };
  const verdict = requireText(raw.verdict);
  const uniqueValue = requireText(raw.unique_value);

  const penalties = normalizePenalties(raw.penalties);
  return {
    ...computeScore({ parts }, penalties),
    penalties,
    tags,
    verdict,
    unique_value: uniqueValue,
  };
}

/* ------------------------------------------------------------------ */
/* 5. 展示元信息（不参与评分）+ 截断                                      */
/* ------------------------------------------------------------------ */

export interface RawMetricsInput {
  likes: unknown;
  bookmarks: unknown;
  replies: unknown;
  retweets: unknown;
  views: unknown;
}

export interface Layer1Metrics {
  likes: number;
  bookmarks: number;
  replies: number;
  retweets: number;
  views: number;
  char_len: number;
  estimated_read_mins: number;
  bookmark_to_like_ratio: number;
  reply_to_like_ratio: number;
  engagement_rate_pct: number;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** 非负有限整数；NaN / Infinity / 负数 / 非数字字符串 → 0。 */
export function toSafeCount(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

/**
 * 仅更新公开互动计数及其派生比率，原样保留正文长度与阅读时长（用于互动数刷新，绝不影响评分）。
 */
export function mergeUpdatedMetrics(
  existing: Pick<Layer1Metrics, "char_len" | "estimated_read_mins">,
  raw: RawMetricsInput
): Layer1Metrics {
  const likes = toSafeCount(raw.likes);
  const bookmarks = toSafeCount(raw.bookmarks);
  const replies = toSafeCount(raw.replies);
  const retweets = toSafeCount(raw.retweets);
  const views = toSafeCount(raw.views);
  return {
    likes,
    bookmarks,
    replies,
    retweets,
    views,
    char_len: existing.char_len,
    estimated_read_mins: existing.estimated_read_mins,
    bookmark_to_like_ratio: likes > 0 ? round2(bookmarks / likes) : 0,
    reply_to_like_ratio: likes > 0 ? round2(replies / likes) : 0,
    engagement_rate_pct:
      views > 0 ? round2(((likes + bookmarks + replies + retweets) / views) * 100) : 0,
  };
}

export function computeLayer1Metrics(content: string, raw: RawMetricsInput): Layer1Metrics {
  const charLen = content.trim().length;
  return mergeUpdatedMetrics(
    {
      char_len: charLen,
      estimated_read_mins: Math.max(1, Math.round(charLen / 550)),
    },
    raw
  );
}

/** >maxChars 字按 head/mid/tail 截断（默认 6000 字，控制单篇成本）。 */
export function truncateContentForModel(
  text: string,
  maxChars = 6000
): { text: string; truncated: boolean } {
  const trimmed = text.trim();
  const limit = Math.max(1000, Math.floor(maxChars));
  if (trimmed.length <= limit) return { text: trimmed, truncated: false };
  const headLen = Math.floor(limit * 0.5);
  const midLen = Math.floor(limit * 0.25);
  const tailLen = limit - headLen - midLen;
  const head = trimmed.slice(0, headLen);
  const midStart = Math.max(headLen, Math.floor((trimmed.length - midLen) / 2));
  const mid = trimmed.slice(midStart, midStart + midLen);
  const tail = trimmed.slice(-tailLen);
  return {
    text: `${head}\n\n[...中段截取...]\n\n${mid}\n\n[...后段截取...]\n\n${tail}`,
    truncated: true,
  };
}


/**
 * 模型 user payload（Vertex 后端与扩展 BYOK 同一份结构）：**只有正文**——标题、正文、
 * 字数与阅读时长。绝不传点赞 / 收藏 / 转发 / 浏览 / 评论 / 互动比值，也不传作者，
 * 保证冷启动公平：同一篇文章刚发布与爆款老文得到同样的评分输入。
 */
export function buildModelUserPayload(input: {
  title: string;
  content: string;
  maxContentChars?: number;
}): Record<string, unknown> {
  const { text, truncated } = truncateContentForModel(
    input.content,
    input.maxContentChars ?? 6000
  );
  const charLen = input.content.trim().length;
  return {
    title: input.title,
    content_truncated: truncated,
    full_char_len: charLen,
    estimated_read_mins: Math.max(1, Math.round(charLen / 550)),
    content: text,
  };
}

/* ------------------------------------------------------------------ */
/* 6. System Prompt（Vertex 后端与扩展 BYOK 同一份正文）                   */
/* ------------------------------------------------------------------ */

/** 正文总分参考档：沿用 v1 的 40/30/20 下限（满分 45），按与旧记录相同的换算缩放。 */
function contentBands(): string {
  const at = (legacyLow: number) => convertLegacyContent(legacyLow);
  const [top, mid, low] = [at(40), at(30), at(20)];
  return [
    `   - ${top}–${CONTENT_MAX}：作者亲自跑通的一手硬核实测，含具体参数/报错/精确账单/可复现命令或脚本，几乎无注水。`,
    `   - ${mid}–${top - 1}：有真实经验、真实营收/实盘数据或深刻商业洞察托底（深度思考/商业复盘不强求脚本），但有铺垫、松散或前提限制。`,
    `   - ${low}–${mid - 1}：二手整理笔记、通用常识科普、工具名录罗列、标题未兑现、或夹带推广/返佣/灰区高风险操作。`,
    `   - 0–${low - 1}：纯 AI 洗稿空话、情绪鸡汤、硬广软文。`,
  ].join("\n");
}

export function buildScoringSystemPrompt(engineRole: string): string {
  const R = CONTENT_RUBRIC;
  const range = (k: ContentPart) => `0-${R[k].max}整数`;
  return `你是「X 长文避雷评分插件」的${engineRole}。请只根据输入的一篇 X 长文的标题与正文独立打分（你拿不到、也不应推测任何点赞/收藏/转发/浏览等数据——热度不等于质量，冷门新文同样可能是神文），严禁当「老好人」：长字数不等于高质量，必须把标题党、标题承诺正文未兑现、二手整理、清单凑字、灰区风险直接揪出来扣分；同时不能误杀硬核一手实测。

【正文含金量评分量表（满分 ${CONTENT_MAX}，三个子维度之和）】
1. ${R.evidence.label}（0–${R.evidence.max}）：作者亲自跑通的实测、真实参数/报错/账单/营收或实盘数据、可复现命令或脚本；二手整理、道听途说、无出处的数据给低分。深度商业复盘/思考长文不强求代码脚本，有真实数据与一手经历即可给高分。
2. ${R.density.label}（0–${R.density.max}）：有效信息与独特洞察的密度；铺垫冗长、车轱辘话、清单凑字、通用常识、情绪鸡汤给低分。
3. ${R.honesty.label}（0–${R.honesty.max}）：【逻辑与诚实度】主动声明适用前提、样本/数据边界与局限性的作者（含非技术类的商业、营销、方法论实操复盘）给高分；明显幸存者偏差、强行归因、以偏概全、拿个例当规律的必须扣分。
总分参考档（三项之和）：
${contentBands()}

【毒点扣分项 penalties（在正文分之外单独列出，无毒点输出 []，最多 3 项、每种类型至多 1 项）】
- "ai_fluff"：AI 注水 / 洗稿空话 / 车轱辘话凑字数，单项 -1 到 -15；
- "clickbait_anxiety"：标题党 / 贩卖焦虑 / 标题承诺正文未兑现，单项 -1 到 -10；
- "soft_ad"：软广 / 引流私域 / 返佣带货钩子，单项 -1 到 -15；
- points 必须是负整数；label 为 <=8 字短标签；reason 为 <=24 字具体依据（指出原文哪里有问题），没有确凿依据不要扣。

【硬性要求】
- 纯洗稿 / 水文 / 硬广时，unique_value 直接写「无实质内容，直接跳过」，严禁硬挤干货挽尊。
- 总分与等级由后端按「三个子维度之和 + 毒点扣分（合计最多 -30）」确定性重算，你只需如实给子维度分与毒点。

【等级换算】
S: >=${GRADE_THRESHOLDS.S} | A: ${GRADE_THRESHOLDS.A}–${GRADE_THRESHOLDS.S - 1} | B: ${GRADE_THRESHOLDS.B}–${GRADE_THRESHOLDS.A - 1} | C: <${GRADE_THRESHOLDS.B}

只返回严格 JSON 对象，字段如下：
{
  "grade": "S"|"A"|"B"|"C",
  "total_score": 0-100整数(三项之和加毒点扣分),
  "breakdown": {"evidence": ${range("evidence")}, "density": ${range("density")}, "honesty": ${range("honesty")}},
  "penalties": [{"type": "ai_fluff"|"clickbait_anxiety"|"soft_ad", "label": "短标签(<=8字)", "points": -8, "reason": "具体依据(<=24字)"}],
  "tags": ["短标签1", "短标签2", "短标签3"],
  "verdict": "1句定性判词(<=45字，犀利说人话)",
  "unique_value": "1句唯一干货点或省时读法建议(<=45字；无实质内容写「无实质内容，直接跳过」)"
}`;
}
