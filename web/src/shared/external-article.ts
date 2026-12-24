/**
 * 外链长文 URL 识别过滤、Markdown 协议清洗、字符预算截断与干净笔记导出工具。
 *
 * 纯函数 + 常量，零 Node/DOM 依赖：Web 后端（Next.js）与 Chrome 扩展共用同一份
 * 安全清洗与元数据校验逻辑，杜绝两份实现漂移。
 */
import {
  ACTION_LABELS,
  formatBreakdown,
  formatPenaltySummary,
  sanitizeShortText,
  type RatingBreakdown,
  type RatingGrade,
  type RatingPenalty,
} from "./scoring";

export type ExternalArticleStatus =
  | "extracted"
  | "ssrf_blocked"
  | "timeout"
  | "non_article"
  | "fetch_failed"
  | "extract_failed";

export const VALID_EXTERNAL_ARTICLE_STATUSES: ReadonlySet<ExternalArticleStatus> =
  new Set([
    "extracted",
    "ssrf_blocked",
    "timeout",
    "non_article",
    "fetch_failed",
    "extract_failed",
  ]);

/** 附加在 RatingRecord 上的外链长文提纯元数据（可空，兼容旧版客户端）。 */
export interface ExternalArticleMeta {
  status: ExternalArticleStatus;
  url: string;
  domain: string;
  title: string | null;
  site: string | null;
  authors: string[];
  published_at: string | null;
  word_count: number;
  is_article: boolean;
  char_len: number;
  truncated: boolean;
  reason?: string | null;
}

/** 拼入模型评分上下文的外链 Markdown 字符预算（6,000–8,000 区间内，防 Token 爆炸）。 */
export const EXTERNAL_MODEL_CHAR_BUDGET = 7_500;

/** 推文自身正文短于该字数时，主动尝试深读推文附带的首个外链文章。 */
export const EXTERNAL_ENRICH_TWEET_MAX_CHARS = 1_500;

const MAX_EXTERNAL_URL_LENGTH = 2048;

const EXCLUDED_X_DOMAINS: ReadonlySet<string> = new Set([
  "x.com",
  "twitter.com",
  "t.co",
  "twimg.com",
  "fxtwitter.com",
  "vxtwitter.com",
  "fixupx.com",
  "fixvx.com",
  "twitpic.com",
]);

const EXCLUDED_INTERNAL_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
  ".localdomain",
] as const;

const EXCLUDED_MEDIA_EXTENSIONS: ReadonlySet<string> = new Set([
  // Images
  ".jpg", ".jpeg", ".png", ".gif", ".webp", ".svg", ".avif", ".bmp", ".ico", ".tiff", ".tif", ".heic", ".heif",
  // Video
  ".mp4", ".mov", ".m4v", ".webm", ".mkv", ".avi", ".wmv", ".flv", ".m3u8", ".ts",
  // Audio
  ".mp3", ".wav", ".ogg", ".m4a", ".flac", ".aac", ".opus", ".wma",
  // Archives / Binaries / Docs
  ".pdf", ".zip", ".tar", ".gz", ".tgz", ".bz2", ".xz", ".7z", ".rar",
  ".exe", ".msi", ".dmg", ".pkg", ".deb", ".rpm", ".apk", ".ipa", ".iso",
  ".wasm", ".bin", ".dll", ".so", ".dylib",
  ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".csv", ".parquet",
  // Fonts / Stylesheets / Raw Scripts
  ".woff", ".woff2", ".ttf", ".otf", ".eot", ".css", ".js", ".mjs", ".map",
]);

// eslint-disable-next-line no-control-regex
const URL_CONTROL_OR_SPACE_REGEX = /[\u0000-\u0020\u007F]/;

function normalizeHostname(rawHost: string): string {
  return rawHost.trim().toLowerCase().replace(/\.+$/, "");
}

function matchesDomainOrSubdomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/**
 * 严格校验外部文章链接：仅允许无凭据、标准端口（http 80 / https 443）的 http(s) URL。
 * 拒绝 javascript: / data: / file: / vbscript: / ftp:、内嵌账号密码与控制字符。
 */
export function sanitizeSafeExternalUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_EXTERNAL_URL_LENGTH ||
    URL_CONTROL_OR_SPACE_REGEX.test(trimmed)
  ) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return null;
  }
  if (parsed.port !== "") {
    const allowedPort = parsed.protocol === "https:" ? "443" : "80";
    if (parsed.port !== allowedPort) {
      return null;
    }
  }
  if (!parsed.hostname) {
    return null;
  }

  parsed.hash = "";
  return parsed.toString();
}

/**
 * 判断主机名是否属于 X/Twitter 自身域名、短链域名或本地/内网保留主机名。
 */
export function isExcludedXOrInternalHost(rawHost: string): boolean {
  const host = normalizeHostname(rawHost);
  if (!host) return true;

  for (const domain of EXCLUDED_X_DOMAINS) {
    if (matchesDomainOrSubdomain(host, domain)) {
      return true;
    }
  }

  if (
    host === "localhost" ||
    host === "metadata" ||
    host === "metadata.google.internal" ||
    host === "instance-data"
  ) {
    return true;
  }

  for (const suffix of EXCLUDED_INTERNAL_SUFFIXES) {
    if (host.endsWith(suffix)) {
      return true;
    }
  }

  // Single-label hostnames (e.g. http://intranet/admin) are internal by definition.
  // IPv6 literals contain ':' and are checked separately by the SSRF IP validator.
  if (!host.includes(".") && !host.includes(":")) {
    return true;
  }

  return false;
}

/** 判断 URL 路径是否指向常见纯音视频、图片、压缩包或二进制文件。 */
export function hasExcludedMediaExtension(pathname: string): boolean {
  const lastSegment = pathname.split("/").pop() ?? "";
  const dotIdx = lastSegment.lastIndexOf(".");
  if (dotIdx <= 0) return false;
  const ext = lastSegment.slice(dotIdx).toLowerCase();
  return EXCLUDED_MEDIA_EXTENSIONS.has(ext);
}

/**
 * 判断 URL 是否为可抓取的外部文章候选链接（跳过 X/Twitter/t.co、内网域名与媒体/二进制直链）。
 */
export function isCandidateExternalArticleUrl(raw: unknown): string | null {
  const safeUrl = sanitizeSafeExternalUrl(raw);
  if (!safeUrl) return null;
  let parsed: URL;
  try {
    parsed = new URL(safeUrl);
  } catch {
    return null;
  }
  if (isExcludedXOrInternalHost(parsed.hostname)) {
    return null;
  }
  if (hasExcludedMediaExtension(parsed.pathname)) {
    return null;
  }
  return safeUrl;
}

const RAW_HTTP_URL_REGEX = /https?:\/\/[^\s<>"'`]+/gi;
const TRAILING_PUNCT_REGEX = /[.,;:!?)}\]>'"，。；：！？）》】」』]+$/;

function stripTrailingUrlPunctuation(raw: string): string {
  let out = raw.trim();
  while (out.length > 0 && TRAILING_PUNCT_REGEX.test(out)) {
    // Preserve balanced closing parenthesis in Wikipedia-style URLs like /wiki/Foo_(bar)
    if (out.endsWith(")")) {
      const opens = (out.match(/\(/g) ?? []).length;
      const closes = (out.match(/\)/g) ?? []).length;
      if (opens >= closes) break;
    }
    out = out.slice(0, -1);
  }
  return out;
}

export interface ExternalUrlExtractionInput {
  /** 显式实体 / 卡片 URL（优先级最高，通常已经过 FxTwitter 展开）。 */
  urls?: Array<string | null | undefined>;
  text?: string | null;
  blocks?: Array<{ text?: unknown }>;
}

/**
 * 从推文实体 URL、正文文本与 Article blocks 中提取去重后的外部文章候选链接。
 * 自动跳过 x.com / twitter.com / t.co 循环链接、媒体/二进制直链与内网主机名。
 */
export function extractExternalArticleUrls(
  input: ExternalUrlExtractionInput
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();

  const pushCandidate = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const cleaned = stripTrailingUrlPunctuation(raw);
    const candidate = isCandidateExternalArticleUrl(cleaned);
    if (!candidate || seen.has(candidate)) return;
    seen.add(candidate);
    out.push(candidate);
  };

  if (Array.isArray(input.urls)) {
    for (const u of input.urls) {
      pushCandidate(u);
    }
  }

  const scanText = (raw: unknown) => {
    if (typeof raw !== "string" || raw.length === 0) return;
    for (const match of raw.matchAll(RAW_HTTP_URL_REGEX)) {
      pushCandidate(match[0]);
    }
  };

  scanText(input.text);

  if (Array.isArray(input.blocks)) {
    for (const block of input.blocks) {
      scanText(block?.text);
    }
  }

  return out;
}

function decodeBasicHtmlEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&#([0-9]+);?/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&colon;/gi, ":");
}

/**
 * 检查 Markdown 链接目标是否安全：仅放行 http://、https://、mailto: 及纯相对路径（/ # ./ ../）。
 * 彻底阻断 javascript: / data: / vbscript: / file: 及其空白/控制符/实体编码变体。
 */
export function isSafeMarkdownLinkTarget(rawTarget: string): boolean {
  const trimmed = rawTarget.trim();
  if (!trimmed) return false;

  // Strip optional surrounding <...>
  const unwrapped =
    trimmed.startsWith("<") && trimmed.endsWith(">")
      ? trimmed.slice(1, -1).trim()
      : trimmed;

  // Decode HTML entities and remove whitespace/control characters before scheme check
  // eslint-disable-next-line no-control-regex
  const normalized = decodeBasicHtmlEntities(unwrapped).replace(/[\u0000-\u0020\u007F]+/g, "");
  if (!normalized) return false;

  // Reject protocol-relative //evil.com (ambiguous) and check relative links
  if (normalized.startsWith("//")) return false;
  if (
    normalized.startsWith("/") ||
    normalized.startsWith("#") ||
    normalized.startsWith("./") ||
    normalized.startsWith("../")
  ) {
    return true;
  }

  const colonIdx = normalized.indexOf(":");
  if (colonIdx === -1) {
    // Plain relative path without scheme (e.g., "docs/guide.md")
    return true;
  }

  const scheme = normalized.slice(0, colonIdx).toLowerCase();
  if (scheme === "http" || scheme === "https") {
    return sanitizeSafeExternalUrl(unwrapped) !== null;
  }
  if (scheme === "mailto") {
    return /^mailto:[^\s<>"]+$/i.test(normalized);
  }
  return false;
}

/**
 * 从 Markdown `(...)` 内容中提取链接目标（剥离末尾可选 `"title"` / `'title'`）。
 * 保留目标内部可能被用于绕过检查的空白/制表符，交给 isSafeMarkdownLinkTarget 统一检测。
 */
function extractMarkdownLinkDestination(rawInner: string): string {
  const trimmed = rawInner.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("<")) {
    const close = trimmed.indexOf(">");
    if (close !== -1) return trimmed.slice(0, close + 1);
  }
  // Strip optional trailing Markdown link title: `url "title"` or `url 'title'`
  const withoutTitle = trimmed.replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, "");
  return withoutTitle.trim();
}

/**
 * 使用括号配对扫描清洗 Markdown 行内链接与图片（支持 URL 内嵌括号如 alert(1) 或 Wikipedia_(bar)，
 * 以及含制表符/换行混淆的危险协议）。
 */
function sanitizeInlineMarkdownLinks(markdown: string): string {
  let out = "";
  let i = 0;
  const len = markdown.length;

  while (i < len) {
    const isImage = markdown[i] === "!" && markdown[i + 1] === "[";
    const bracketStart = isImage ? i + 1 : markdown[i] === "[" ? i : -1;

    if (bracketStart === -1) {
      out += markdown[i];
      i += 1;
      continue;
    }

    // Find matching closing ']' for label (simple single-level scan, respects escaped brackets)
    let labelEnd = -1;
    for (let j = bracketStart + 1; j < len; j += 1) {
      if (markdown[j] === "\\" && j + 1 < len) {
        j += 1;
        continue;
      }
      if (markdown[j] === "]") {
        labelEnd = j;
        break;
      }
      if (markdown[j] === "\n") break;
    }

    if (labelEnd === -1 || markdown[labelEnd + 1] !== "(") {
      out += markdown[i];
      i += 1;
      continue;
    }

    // Scan balanced parentheses for the link destination
    let parenEnd = -1;
    let depth = 0;
    for (let j = labelEnd + 1; j < len; j += 1) {
      const ch = markdown[j];
      if (ch === "\\" && j + 1 < len) {
        j += 1;
        continue;
      }
      if (ch === "(") {
        depth += 1;
      } else if (ch === ")") {
        depth -= 1;
        if (depth === 0) {
          parenEnd = j;
          break;
        }
      }
    }

    if (parenEnd === -1) {
      out += markdown[i];
      i += 1;
      continue;
    }

    const label = markdown.slice(bracketStart + 1, labelEnd);
    const inner = markdown.slice(labelEnd + 2, parenEnd);
    const destination = extractMarkdownLinkDestination(inner);

    if (isSafeMarkdownLinkTarget(destination)) {
      out += markdown.slice(i, parenEnd + 1);
    } else {
      out += label;
    }
    i = parenEnd + 1;
  }

  return out;
}

/**
 * 清洗 Markdown 中的危险协议链接（javascript: / data: / vbscript: / file: 等）：
 * - 行内链接/图片 `[label](dangerous)` / `![alt](dangerous)` 降级为纯文本 `label` / `alt`；
 * - 引用式链接定义 `[id]: dangerous` 整行移除；
 * - 危险自动链接 `<javascript:...>` / `<data:...>` 移除。
 */
export function sanitizeMarkdownLinks(markdown: string): string {
  if (typeof markdown !== "string" || markdown.length === 0) return "";

  // 1. Inline links and images (balanced-parens scanner)
  let cleaned = sanitizeInlineMarkdownLinks(markdown);

  // 2. Reference-style link definitions: [ref]: javascript:...
  cleaned = cleaned.replace(
    /^[ \t]{0,3}\[[^\]]+\]:[ \t]*(.+)$/gm,
    (line, rest: string) => {
      const dest = extractMarkdownLinkDestination(rest);
      return isSafeMarkdownLinkTarget(dest) ? line : "";
    }
  );

  // 3. Dangerous autolinks: <javascript:...> / <data:...> / <vbscript:...> / <file:...>
  cleaned = cleaned.replace(
    /<([^>\n]+)>/g,
    (full, inner: string) => {
      if (!inner.includes(":")) return full;
      return isSafeMarkdownLinkTarget(inner) ? full : "";
    }
  );

  return cleaned.replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * 按字符预算安全截断外链 Markdown 正文（默认 7,500 字），
 * 尽量在段落/换行边界截断，并补齐未闭合的代码围栏，防止超长网页打爆模型 Token 成本。
 */
export function truncateExternalMarkdownForModel(
  markdown: string,
  maxChars = EXTERNAL_MODEL_CHAR_BUDGET
): { text: string; truncated: boolean } {
  const normalized = markdown.replace(/\r\n?/g, "\n").trim();
  const safeLimit = Math.max(200, Math.floor(maxChars));
  if (normalized.length <= safeLimit) {
    return { text: normalized, truncated: false };
  }

  let cut = normalized.slice(0, safeLimit);
  const minBoundary = Math.floor(safeLimit * 0.8);
  const lastParagraph = cut.lastIndexOf("\n\n");
  const lastLine = cut.lastIndexOf("\n");

  if (lastParagraph >= minBoundary) {
    cut = cut.slice(0, lastParagraph);
  } else if (lastLine >= minBoundary) {
    cut = cut.slice(0, lastLine);
  }

  cut = cut.trimEnd();

  // Close any unclosed fenced code block so downstream model/export sees valid Markdown
  const fenceMatches = cut.match(/^[ \t]*```/gm);
  if (fenceMatches && fenceMatches.length % 2 === 1) {
    cut = `${cut}\n\`\`\``;
  }

  return {
    text: `${cut}\n\n[...外链正文已按 ${safeLimit} 字符预算截断...]`,
    truncated: true,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 校验并规范化 ExternalArticleMeta（Web DB 读出与扩展安全校验共用）。
 * 缺失/null 返回 null；字段损坏返回 null（不抛错、不破坏主评分记录）。
 */
export function sanitizeExternalArticleMeta(
  raw: unknown
): ExternalArticleMeta | null {
  if (!isPlainObject(raw)) return null;
  if (
    typeof raw.status !== "string" ||
    !VALID_EXTERNAL_ARTICLE_STATUSES.has(raw.status as ExternalArticleStatus)
  ) {
    return null;
  }
  const safeUrl = sanitizeSafeExternalUrl(raw.url);
  if (!safeUrl) return null;

  let derivedDomain = "";
  try {
    derivedDomain = new URL(safeUrl).hostname.toLowerCase();
  } catch {
    return null;
  }

  const domain = sanitizeShortText(raw.domain, 120).toLowerCase() || derivedDomain;
  const title =
    raw.title === null || raw.title === undefined
      ? null
      : sanitizeShortText(raw.title, 200) || null;
  const site =
    raw.site === null || raw.site === undefined
      ? null
      : sanitizeShortText(raw.site, 120) || null;
  const publishedAt =
    raw.published_at === null || raw.published_at === undefined
      ? null
      : sanitizeShortText(raw.published_at, 64) || null;

  const authors: string[] = [];
  if (Array.isArray(raw.authors)) {
    for (const a of raw.authors.slice(0, 8)) {
      const clean = sanitizeShortText(a, 80);
      if (clean && !authors.includes(clean)) {
        authors.push(clean);
      }
    }
  }

  const wordCount =
    typeof raw.word_count === "number" && Number.isFinite(raw.word_count) && raw.word_count >= 0
      ? Math.min(1_000_000, Math.floor(raw.word_count))
      : 0;
  const charLen =
    typeof raw.char_len === "number" && Number.isFinite(raw.char_len) && raw.char_len >= 0
      ? Math.min(10_000_000, Math.floor(raw.char_len))
      : 0;
  const reason =
    raw.reason === null || raw.reason === undefined
      ? null
      : sanitizeShortText(raw.reason, 80) || null;

  return {
    status: raw.status as ExternalArticleStatus,
    url: safeUrl,
    domain,
    title,
    site,
    authors,
    published_at: publishedAt,
    word_count: wordCount,
    is_article: Boolean(raw.is_article),
    char_len: charLen,
    truncated: Boolean(raw.truncated),
    ...(reason ? { reason } : {}),
  };
}

const DEGRADED_STATUS_LABELS: Readonly<Record<Exclude<ExternalArticleStatus, "extracted">, string>> = {
  ssrf_blocked: "安全策略拦截",
  timeout: "抓取超时",
  non_article: "非文章页",
  fetch_failed: "目标站拒绝或不可达",
  extract_failed: "正文解析失败",
};

/**
 * 用于好文榜卡片、悬浮卡、Popup 队列的外链深读状态摘要（纯文本，零 HTML）。
 */
export function formatExternalArticleSummary(
  meta: ExternalArticleMeta | null | undefined
): string | null {
  if (!meta) return null;
  if (meta.status === "extracted") {
    const parts = [meta.domain];
    if (meta.title) {
      parts.push(sanitizeShortText(meta.title, 48));
    }
    if (meta.word_count > 0) {
      parts.push(`约 ${meta.word_count.toLocaleString("en-US")} 词`);
    } else if (meta.char_len > 0) {
      parts.push(`约 ${meta.char_len.toLocaleString("en-US")} 字`);
    }
    return `已深读外链正文（${parts.join(" · ")}）`;
  }
  const label = DEGRADED_STATUS_LABELS[meta.status] ?? "未提取";
  return `外链未提纯，已降级为推文正文评分（${meta.domain} · ${label}）`;
}

export interface CleanMarkdownNoteInput {
  title: string;
  sourceUrl?: string | null;
  tweetUrl?: string | null;
  authorHandle?: string | null;
  authors?: string[];
  site?: string | null;
  publishedAt?: string | null;
  wordCount?: number | null;
  markdownBody?: string | null;
  rating?: {
    grade: RatingGrade;
    total_score: number;
    breakdown: RatingBreakdown;
    penalties?: RatingPenalty[];
    tags?: string[];
    verdict: string;
    unique_value: string;
    external_article?: ExternalArticleMeta | null;
  } | null;
}

/**
 * 生成干净的可复制/可下载 Markdown 笔记（含安全协议过滤后的链接、元数据与评分结论）。
 */
export function composeCleanMarkdownNote(input: CleanMarkdownNoteInput): string {
  const title = sanitizeShortText(input.title, 200) || "无标题文章";
  const safeSourceUrl = sanitizeSafeExternalUrl(input.sourceUrl);
  const safeTweetUrl = sanitizeSafeExternalUrl(input.tweetUrl);
  const lines: string[] = [`# ${title}`, ""];

  const metaLines: string[] = [];
  if (input.authorHandle) {
    metaLines.push(`- **X 作者**：@${sanitizeShortText(input.authorHandle, 60)}`);
  }
  if (input.authors && input.authors.length > 0) {
    const cleanAuthors = input.authors
      .map((a) => sanitizeShortText(a, 60))
      .filter(Boolean);
    if (cleanAuthors.length > 0) {
      metaLines.push(`- **文章作者**：${cleanAuthors.join(", ")}`);
    }
  }
  if (input.site) {
    metaLines.push(`- **来源站点**：${sanitizeShortText(input.site, 80)}`);
  }
  if (input.publishedAt) {
    metaLines.push(`- **发布时间**：${sanitizeShortText(input.publishedAt, 64)}`);
  }
  if (typeof input.wordCount === "number" && input.wordCount > 0) {
    metaLines.push(`- **词数统计**：约 ${Math.floor(input.wordCount)} 词`);
  }
  if (safeTweetUrl) {
    metaLines.push(`- **原推文**：${safeTweetUrl}`);
  }
  if (safeSourceUrl && safeSourceUrl !== safeTweetUrl) {
    metaLines.push(`- **外链原文**：${safeSourceUrl}`);
  }

  if (metaLines.length > 0) {
    lines.push(...metaLines, "");
  }

  if (input.rating) {
    const r = input.rating;
    const action = ACTION_LABELS[r.grade] ?? ACTION_LABELS.B;
    lines.push("## X WorthRead 避雷评级", "");
    lines.push(`- **综合判定**：${r.grade} 级（${r.total_score}/100 · ${action}）`);
    lines.push(`- **正文分项**：${formatBreakdown(r.breakdown)}`);
    const penaltyText = formatPenaltySummary(r.penalties);
    if (penaltyText) {
      lines.push(`- **警示**：${penaltyText}`);
    }
    const extSummary = formatExternalArticleSummary(r.external_article);
    if (extSummary) {
      lines.push(`- **外链深读**：${extSummary}`);
    }
    if (r.tags && r.tags.length > 0) {
      lines.push(`- **主题标签**：${r.tags.map((t) => sanitizeShortText(t, 30)).filter(Boolean).join(" / ")}`);
    }
    lines.push(`- **定性**：${sanitizeShortText(r.verdict, 200)}`);
    lines.push(`- **干货/读法**：${sanitizeShortText(r.unique_value, 200)}`, "");
  }

  const sanitizedBody = sanitizeMarkdownLinks(input.markdownBody ?? "");
  if (sanitizedBody) {
    lines.push("## 提纯正文", "", sanitizedBody, "");
  }

  return `${lines.join("\n").trim()}\n`;
}
