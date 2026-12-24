/**
 * 扩展本地 Markdown 提纯导出模块（基于打包进扩展的浏览器版 `webxtract`）。
 *
 * 隐私与权限边界：
 * - 100% 本地离线提纯用户粘贴的 HTML 或当前队列已评推文信息；
 * - 零网络请求、零扩大 manifest.json 的 host_permissions；
 * - 导出前严格过滤 javascript: / data: / vbscript: / file: 危险协议链接；
 * - 全部 UI 渲染使用纯文本节点 / textarea.value，绝不注入 innerHTML。
 */
import { extract as webxtractExtract } from "webxtract";
import {
  composeCleanMarkdownNote,
  sanitizeMarkdownLinks,
  sanitizeSafeExternalUrl,
} from "../../web/src/shared/external-article";
import { pickBetterTitle, sanitizeShortText } from "../../web/src/shared/scoring";
import { buildCanonicalTweetUrl } from "./security";
import type { QueueItem } from "./types";

/** 本地粘贴 HTML 提纯体积上限（2 MiB，防超大源码阻塞 Popup UI）。 */
export const MAX_LOCAL_HTML_INPUT_BYTES = 2 * 1024 * 1024;

export interface ExtractedHtmlNote {
  title: string;
  authors: string[];
  publishedAt: string | null;
  site: string | null;
  domain: string | null;
  sourceUrl: string | null;
  wordCount: number;
  isArticle: boolean;
  codeBlockCount: number;
  parseTimeMs: number;
  markdown: string;
}

export type LocalHtmlExtractResult =
  | { ok: true; extracted: ExtractedHtmlNote; noteMarkdown: string }
  | { ok: false; error: "EMPTY_HTML" | "HTML_TOO_LARGE" | "INVALID_URL" | "EMPTY_OUTPUT" | "EXTRACT_FAILED"; message: string };

/**
 * 调用本地打包的 `webxtract`（formats: ['text', 'markdown']）提纯用户粘贴的网页 HTML，
 * 可选附带队列中的推文评级元数据，生成干净安全的 Markdown 笔记。
 */
export async function extractPastedHtmlToMarkdownNote(params: {
  html: string;
  sourceUrl?: string | null;
  queueItem?: QueueItem | null;
  extractImpl?: typeof webxtractExtract;
}): Promise<LocalHtmlExtractResult> {
  const rawHtml = typeof params.html === "string" ? params.html.trim() : "";
  if (!rawHtml) {
    return {
      ok: false,
      error: "EMPTY_HTML",
      message: "请先粘贴外链文章的网页 HTML 源码",
    };
  }

  const byteLen = new TextEncoder().encode(rawHtml).byteLength;
  if (byteLen > MAX_LOCAL_HTML_INPUT_BYTES) {
    return {
      ok: false,
      error: "HTML_TOO_LARGE",
      message: "粘贴的 HTML 体积超过 2 MiB 上限，请截取正文区域后重试",
    };
  }

  const rawSourceUrl = (params.sourceUrl ?? "").trim();
  let safeSourceUrl: string | null = null;
  if (rawSourceUrl.length > 0) {
    safeSourceUrl = sanitizeSafeExternalUrl(rawSourceUrl);
    if (!safeSourceUrl) {
      return {
        ok: false,
        error: "INVALID_URL",
        message: "来源链接仅允许合法的 http:// 或 https:// 地址（已拦截危险协议）",
      };
    }
  } else if (params.queueItem?.rating?.external_article?.url) {
    safeSourceUrl = sanitizeSafeExternalUrl(
      params.queueItem.rating.external_article.url
    );
  }

  const extractFn = params.extractImpl ?? webxtractExtract;
  let result;
  try {
    result = await extractFn(rawHtml, {
      url: safeSourceUrl,
      formats: ["text", "markdown"],
    });
  } catch {
    return {
      ok: false,
      error: "EXTRACT_FAILED",
      message: "本地提纯 HTML 失败，请确认粘贴的是有效网页源码",
    };
  }

  const rawMarkdown =
    typeof result.markdown === "string" && result.markdown.trim().length > 0
      ? result.markdown
      : typeof result.bodyText === "string"
        ? result.bodyText
        : "";
  const cleanMarkdown = sanitizeMarkdownLinks(rawMarkdown);
  if (!cleanMarkdown) {
    return {
      ok: false,
      error: "EMPTY_OUTPUT",
      message: "未从粘贴的 HTML 中提纯出有效正文内容",
    };
  }

  const cleanAuthors = Array.isArray(result.authors)
    ? result.authors.map((a) => sanitizeShortText(a, 80)).filter(Boolean).slice(0, 8)
    : [];
  const extractedTitle =
    sanitizeShortText(result.title, 200) ||
    (params.queueItem
      ? pickBetterTitle(
          params.queueItem.rating?.title,
          params.queueItem.titleOrExcerpt,
          "提纯笔记"
        )
      : "提纯笔记");

  let fallbackDomain: string | null = null;
  if (safeSourceUrl) {
    try {
      fallbackDomain = new URL(safeSourceUrl).hostname.toLowerCase();
    } catch {
      fallbackDomain = null;
    }
  }

  const extracted: ExtractedHtmlNote = {
    title: extractedTitle,
    authors: cleanAuthors,
    publishedAt:
      sanitizeShortText(result.publishedAt ?? result.published, 64) || null,
    site: sanitizeShortText(result.site, 120) || null,
    domain: sanitizeShortText(result.domain, 120).toLowerCase() || fallbackDomain,
    sourceUrl: safeSourceUrl,
    wordCount:
      typeof result.wordCount === "number" && Number.isFinite(result.wordCount)
        ? Math.max(0, Math.floor(result.wordCount))
        : 0,
    isArticle: Boolean(result.isArticle),
    codeBlockCount: Array.isArray(result.codeBlocks) ? result.codeBlocks.length : 0,
    parseTimeMs:
      typeof result.parseTime === "number" && Number.isFinite(result.parseTime)
        ? Math.max(0, Math.round(result.parseTime))
        : 0,
    markdown: cleanMarkdown,
  };

  const item = params.queueItem ?? null;
  const tweetUrl = item ? buildCanonicalTweetUrl(item.tweetId) : null;
  const noteMarkdown = composeCleanMarkdownNote({
    title: extracted.title,
    sourceUrl: extracted.sourceUrl,
    tweetUrl,
    authorHandle: item?.rating?.author_handle || item?.authorHandle || null,
    authors: extracted.authors,
    site: extracted.site || extracted.domain,
    publishedAt: extracted.publishedAt,
    wordCount: extracted.wordCount,
    markdownBody: extracted.markdown,
    rating: item?.rating ?? null,
  });

  return { ok: true, extracted, noteMarkdown };
}

/**
 * 将队列中的单条推文（含避雷评级与外链深读元数据）直接导出为干净 Markdown 笔记。
 */
export function buildQueueItemMarkdownNote(item: QueueItem): string {
  const rating = item.rating ?? null;
  const title = pickBetterTitle(rating?.title, item.titleOrExcerpt, "X 长文笔记");
  const tweetUrl = buildCanonicalTweetUrl(item.tweetId);
  const ext = rating?.external_article ?? null;

  return composeCleanMarkdownNote({
    title,
    sourceUrl: ext?.url ?? null,
    tweetUrl,
    authorHandle: rating?.author_handle || item.authorHandle || null,
    authors: ext?.authors ?? [],
    site: ext?.site || ext?.domain || null,
    publishedAt: ext?.published_at ?? null,
    wordCount: ext?.word_count ?? null,
    rating,
  });
}

/** 生成安全的 .md 下载文件名（移除路径分隔符与非法文件名字符）。 */
export function buildSafeMarkdownFilename(
  title: string,
  fallbackId = "note"
): string {
  const cleaned = sanitizeShortText(title, 60)
    .replace(/[<>:"/\\|?*]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  const safeFallback = fallbackId.replace(/[^a-zA-Z0-9_-]/g, "") || "note";
  const base = cleaned || `x-worthread-${safeFallback}`;
  return `${base}.md`;
}

export async function copyMarkdownText(text: string): Promise<boolean> {
  if (
    typeof navigator !== "undefined" &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === "function"
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function downloadMarkdownFile(filename: string, content: string): void {
  const safeName = filename.endsWith(".md") ? filename : `${filename}.md`;
  const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = safeName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
