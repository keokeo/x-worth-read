// FROZEN TEST FIXTURE — verbatim copy from git 8573453 (the v1.1.0 extension that is
// already installed in users' browsers). Only import paths were rewired. DO NOT EDIT:
// it is the contract every v1.2 API response must still satisfy.
// eslint-disable
/**
 * X WorthRead 评分核心（Web 后端 + Chrome 扩展 BYOK 共用的唯一事实来源）。
 *
 * 纯函数 + 常量，零依赖、零 IO：Web 端由 `web/src/lib/*` 直接引用，扩展端由
 * esbuild 以相对路径 `../../web/src/shared/scoring` 打包进 dist。任何评分规则、
 * 等级阈值、毒点钳位、行动文案、Prompt 只在这里改一处，杜绝两份逻辑漂移。
 *
 * 绝不信任 LLM 算术：模型给出的 total_score / grade / penalty 合计一律丢弃，
 * 由 `computeScore` 基于钳位后的分项与毒点确定性重算。
 */

export type RatingGrade = "S" | "A" | "B" | "C";

export interface RatingBreakdown {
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

/** `clamp(sum(points), -30, 0)`；入参须为已 normalize 的毒点。 */
export function computePenaltyTotal(penalties: readonly RatingPenalty[]): number {
  let sum = 0;
  for (const p of penalties) sum += p.points;
  return clamp(sum, PENALTY_TOTAL_FLOOR, 0);
}

export interface ScoreResult {
  breakdown: RatingBreakdown;
  raw_total: number;
  penalty_total: number;
  total_score: number;
  grade: RatingGrade;
}

/**
 * 唯一的总分 / 等级算法：
 *   raw_total     = clamp(content_45,0,45) + clamp(replies_35,0,35) + clamp(metrics_20,0,20)
 *   penalty_total = clamp(sum(points), -30, 0)
 *   total_score   = clamp(raw_total + penalty_total, 0, 100)
 *   grade         = S >= 85 | A 75–84 | B 60–74 | C < 60
 */
export function computeScore(
  breakdown: Partial<RatingBreakdown>,
  penalties: readonly RatingPenalty[] = []
): ScoreResult {
  const clean: RatingBreakdown = {
    content_45: clampInt(breakdown.content_45, 0, 45),
    replies_35: clampInt(breakdown.replies_35, 0, 35),
    metrics_20: clampInt(breakdown.metrics_20, 0, 20),
  };
  const rawTotal = clean.content_45 + clean.replies_35 + clean.metrics_20;
  const penaltyTotal = computePenaltyTotal(penalties);
  const totalScore = clamp(rawTotal + penaltyTotal, 0, 100);
  return {
    breakdown: clean,
    raw_total: rawTotal,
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

/* ------------------------------------------------------------------ */
/* 3. 模型输出严格校验 + 确定性重算                                       */
/* ------------------------------------------------------------------ */

export interface NormalizedModelRating extends ScoreResult {
  penalties: RatingPenalty[];
  tags: string[];
  verdict: string;
  reply_sentiment: string;
  unique_value: string;
}

const MAX_MODEL_TAGS = 12;
const KEPT_TAGS = 4;
const TAG_MAX = 18;
const TEXT_MAX = 90;

function isFiniteInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

/**
 * Web 后端（layer1）与扩展 BYOK 共用的同一份模型 JSON 契约：
 * - 必填：grade(S/A/B/C)、total_score(0–100)、breakdown 三项(各自量程内有限数)、
 *   非空 tags、非空 verdict / reply_sentiment / unique_value；缺任何一项 → 抛
 *   `makeError()`（绝不伪造默认 C/0）；
 * - 可选：penalties（缺失/非法 → []，见 normalizePenalties）；
 * - total_score / grade 由 computeScore 确定性重算，伪造的 "S"/999 无法透出。
 */
export function normalizeModelRating(
  raw: unknown,
  options: { repliesUnavailable?: boolean },
  makeError: () => Error
): NormalizedModelRating {
  if (!isPlainObject(raw)) throw makeError();
  if (!isRatingGrade(raw.grade)) throw makeError();
  if (!isFiniteInRange(raw.total_score, 0, 100)) throw makeError();
  const b = raw.breakdown;
  if (
    !isPlainObject(b) ||
    !isFiniteInRange(b.content_45, 0, 45) ||
    !isFiniteInRange(b.replies_35, 0, 35) ||
    !isFiniteInRange(b.metrics_20, 0, 20)
  ) {
    throw makeError();
  }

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
  let replySentiment = requireText(raw.reply_sentiment);
  const uniqueValue = requireText(raw.unique_value);

  if (options.repliesUnavailable && !/(未配置|未展开|稀疏|降级|缺失|暂无)/.test(replySentiment)) {
    replySentiment = `评论源未配置，按保守分处理（${replySentiment.slice(0, 55)}）`;
  }

  const penalties = normalizePenalties(raw.penalties);
  return {
    ...computeScore(b as Partial<RatingBreakdown>, penalties),
    penalties,
    tags,
    verdict,
    reply_sentiment: replySentiment,
    unique_value: uniqueValue,
  };
}

/**
 * 已存储 / 已收到记录的分数自洽性校验（持久化守卫 + 公开读取守卫共用）：
 * total_score 必须等于 computeScore(breakdown, penalties) 的重算结果，grade 匹配，
 * 且 raw_total > 0（拒绝退化的默认 C/0）。旧记录无 penalties → 等价于 v1.0 规则。
 */
export function isScoreConsistent(record: {
  grade?: unknown;
  total_score?: unknown;
  breakdown?: unknown;
  penalties?: unknown;
}): boolean {
  if (!isRatingGrade(record.grade) || !isPlainObject(record.breakdown)) return false;
  const b = record.breakdown;
  const isInt = (v: unknown, max: number): v is number =>
    typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max;
  if (!isInt(b.content_45, 45) || !isInt(b.replies_35, 35) || !isInt(b.metrics_20, 20)) {
    return false;
  }
  const score = computeScore(b as Partial<RatingBreakdown>, normalizePenalties(record.penalties));
  if (score.raw_total <= 0) return false;
  return record.total_score === score.total_score && record.grade === score.grade;
}

/* ------------------------------------------------------------------ */
/* 4. Layer 1 确定性指标 + 水评过滤 + 截断                                */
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

export function computeLayer1Metrics(content: string, raw: RawMetricsInput): Layer1Metrics {
  const charLen = content.trim().length;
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
    char_len: charLen,
    estimated_read_mins: Math.max(1, Math.round(charLen / 550)),
    bookmark_to_like_ratio: likes > 0 ? round2(bookmarks / likes) : 0,
    reply_to_like_ratio: likes > 0 ? round2(replies / likes) : 0,
    engagement_rate_pct:
      views > 0 ? round2(((likes + bookmarks + replies + retweets) / views) * 100) : 0,
  };
}

/** 中英文水评 / 互吹 / 低信息量回复（SPEC：去 @mention 后 <=4 字亦视为水评）。 */
const WATER_REPLY_EXACT_OR_PHRASE =
  /^(?:666+|牛[啊呀逼了哇]?|太牛[了啦]?|好牛|真牛|强[啊呀了]?|太强[了啦]?|赞[啊呀了]?|点赞|已赞|收藏[了啦]?|已收藏|先收藏|收藏了慢慢看|收藏吃灰|收藏四连|一键三连|三连|mark[了啦]?|马住|码住|先码|持续关注|已关注|关注了|互关|求回关|回关|互粉|我也要学|学到了|受教了|涨知识了?|非常有帮助|很有帮助|很有启发|太有用了?|干货满满|全是干货|感谢分享|谢谢分享|谢分享|多谢分享|好文|好文章|顶[一个]?|支持[一下]?|求资料|求带|求拉群|滴滴|已私|安排|厉害[了啦]?|绝了|yyds|great\s+post|nice\s+post|good\s+post|awesome\s+post|bookmarked|saved|thanks\s+for\s+sharing|thank\s+you\s+for\s+sharing|thanks|thank\s+you|thx|ty|following|followed|nice|awesome|amazing|fire|gold|helpful|valuable|love\s+this|well\s+said|spot\s+on|100%)[!！。.,，~～\s]*$/i;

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
  const compact = stripped.replace(/\s+/g, "");
  if (compact.length <= 4) return true;
  if (WATER_REPLY_EXACT_OR_PHRASE.test(stripped)) return true;
  return compact.length <= 16 && WATER_MUTUAL_PRAISE_SUBSTR.test(compact);
}

export interface ReplyLike {
  author_handle: string;
  text: string;
}

export interface FilteredReplies<R extends ReplyLike> {
  substantive_replies: R[];
  water_reply_count: number;
  author_self_reply_count: number;
  substantive_reply_count: number;
}

export function filterWaterReplies<R extends ReplyLike>(
  replies: readonly R[],
  authorHandle: string
): FilteredReplies<R> {
  const normalizedAuthor = authorHandle.trim().toLowerCase();
  const substantive: R[] = [];
  let waterCount = 0;
  let authorSelfCount = 0;
  for (const reply of replies) {
    if (normalizedAuthor && reply.author_handle.trim().toLowerCase() === normalizedAuthor) {
      authorSelfCount += 1;
    } else if (isWaterReply(reply.text)) {
      waterCount += 1;
    } else {
      substantive.push(reply);
    }
  }
  return {
    substantive_replies: substantive,
    water_reply_count: waterCount,
    author_self_reply_count: authorSelfCount,
    substantive_reply_count: substantive.length,
  };
}

/** >6000 字按 head 3000 + mid 1500 + tail 1500 截断，控制单篇成本。 */
export function truncateContentForModel(text: string): { text: string; truncated: boolean } {
  const trimmed = text.trim();
  if (trimmed.length <= 6000) return { text: trimmed, truncated: false };
  const head = trimmed.slice(0, 3000);
  const midStart = Math.max(3000, Math.floor((trimmed.length - 1500) / 2));
  const mid = trimmed.slice(midStart, midStart + 1500);
  const tail = trimmed.slice(-1500);
  return {
    text: `${head}\n\n[...中段截取...]\n\n${mid}\n\n[...后段截取...]\n\n${tail}`,
    truncated: true,
  };
}

/* ------------------------------------------------------------------ */
/* 5. System Prompt（Vertex 后端与扩展 BYOK 同一份正文）                   */
/* ------------------------------------------------------------------ */

export function buildScoringSystemPrompt(engineRole: string): string {
  return `你是「X 长文避雷评分插件」的${engineRole}。请对输入的一篇 X 长文独立打分，严禁当「老好人」——高收藏、长字数、多回复都不等于高质量，必须把标题党、标题承诺正文未兑现、二手整理、清单凑字、灰区风险、互粉水评直接揪出来扣分；同时不能因为低曝光/低总赞误杀硬核一手实测。

【三层防骗评分量表（基础分满分 100）】
1. 正文含金量（0–45 分）：
   - 40–45：作者亲自跑通的一手硬核实测，含具体参数/报错/精确账单/可复现命令或脚本，几乎无注水。
   - 30–39：有真实经验、真实营收/实盘数据或深刻商业洞察托底（深度思考/商业复盘不强求脚本），但有铺垫、松散或前提限制。
   - 20–29：二手整理笔记、通用常识科普、工具名录罗列、标题未兑现、或夹带推广/返佣/灰区高风险操作。
   - 0–19：纯 AI 洗稿空话、情绪鸡汤、硬广软文。
   - 【逻辑与诚实度】正文分必须同时看论证是否诚实：主动声明适用前提、样本/数据边界与局限性的作者（含非技术类的商业、营销、方法论实操复盘）在同档内给高分；明显幸存者偏差、强行归因、以偏概全、拿个例当规律的必须扣分。
2. 去水后的评论区风向（0–35 分）：
   - 先剔除作者自回及低信息量水评（如「666/收藏了/持续关注/我也要学/非常有帮助/感谢分享/求回关」等）。
   - 若评论区大量质疑风险（掉订阅、过时、收不到款、前半段太啰嗦）或清一色互粉客套水评，必须扣至 ≤22 分。
   - 若 top_replies_sample 为空或少于 3 条，按中性保守给 24–28 分，并如实写「样本评论稀疏/未展开」，严禁编造评论内容！
3. 互动比值与防误杀（0–20 分）：
   - 严禁超过 20 分！综合看藏赞比、互动率与有效评论纯度，不盲信绝对赞数。

【毒点扣分项 penalties（在基础分之外单独列出，无毒点输出 []，最多 3 项、每种类型至多 1 项）】
- "ai_fluff"：AI 注水 / 洗稿空话 / 车轱辘话凑字数，单项 -1 到 -15；
- "clickbait_anxiety"：标题党 / 贩卖焦虑 / 标题承诺正文未兑现，单项 -1 到 -10；
- "soft_ad"：软广 / 引流私域 / 返佣带货钩子，单项 -1 到 -15；
- points 必须是负整数；label 为 <=8 字短标签；reason 为 <=24 字具体依据（指出原文哪里有问题），没有确凿依据不要扣。

【硬性要求】
- 纯洗稿 / 水文 / 硬广时，unique_value 直接写「无实质内容，直接跳过」，严禁硬挤干货挽尊。
- 总分与等级由后端按「三项之和 + 毒点扣分（合计最多 -30）」确定性重算，你只需如实给分项与毒点。

【等级换算】
S: >=85 | A: 75–84 | B: 60–74 | C: <60

只返回严格 JSON 对象，字段如下：
{
  "grade": "S"|"A"|"B"|"C",
  "total_score": 0-100整数(三项之和加毒点扣分),
  "breakdown": {"content_45": int, "replies_35": int, "metrics_20": int},
  "penalties": [{"type": "ai_fluff"|"clickbait_anxiety"|"soft_ad", "label": "短标签(<=8字)", "points": -8, "reason": "具体依据(<=24字)"}],
  "tags": ["短标签1", "短标签2", "短标签3"],
  "verdict": "1句定性判词(<=45字，犀利说人话)",
  "reply_sentiment": "1句去水评论区风向(<=45字，无样本如实说明)",
  "unique_value": "1句唯一干货点或省时读法建议(<=45字；无实质内容写「无实质内容，直接跳过」)"
}`;
}
