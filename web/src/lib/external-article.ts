import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import {
  Agent,
  ProxyAgent,
  fetch as undiciFetch,
  type RequestInit as UndiciRequestInit,
} from "undici";
import { extract as webxtractExtract } from "webxtract";
import {
  EXTERNAL_MODEL_CHAR_BUDGET,
  hasExcludedMediaExtension,
  isExcludedXOrInternalHost,
  sanitizeMarkdownLinks,
  sanitizeSafeExternalUrl,
  truncateExternalMarkdownForModel,
  type ExternalArticleMeta,
  type ExternalArticleStatus,
} from "../shared/external-article";
import { sanitizeShortText } from "../shared/scoring";
import { getConfiguredProxyUrl, isUpstreamTimeoutError } from "./http";

/** 单链接硬超时上限（<= 7s，兼顾博客首字节与 /api/rate 60s 预算）。 */
export const EXTERNAL_FETCH_TIMEOUT_MS = 7_000;

/** 手动重定向最大跳数（redirect: "manual"，每跳重新执行 DNS 与私网校验）。 */
export const MAX_EXTERNAL_REDIRECTS = 3;

/** 流式响应 HTML 字节硬上限（2 MiB，超限时立即取消流并按上限截断）。 */
export const MAX_EXTERNAL_HTML_BYTES = 2 * 1024 * 1024;

/** 视为有效外链文章的最短正文字符数，过滤登录墙/空白页/反爬占位页。 */
export const MIN_EXTERNAL_ARTICLE_CHARS = 160;

export interface ResolvedIpAddress {
  address: string;
  family: 4 | 6;
}

export type DnsLookupFn = (
  hostname: string
) => Promise<ResolvedIpAddress[]>;

export type ExternalFetchFn = (
  url: string,
  init?: UndiciRequestInit
) => Promise<Response>;

export interface ExternalArticleFetchOptions {
  timeoutMs?: number;
  maxRedirects?: number;
  maxHtmlBytes?: number;
  maxModelChars?: number;
  lookupImpl?: DnsLookupFn;
  fetchImpl?: ExternalFetchFn;
  extractImpl?: typeof webxtractExtract;
  clock?: () => number;
}

export interface ExternalArticleExtractionSuccess {
  ok: true;
  meta: ExternalArticleMeta;
  markdown: string;
  budgetedMarkdown: string;
  bodyText: string;
  truncatedBytes: boolean;
}

export interface ExternalArticleExtractionFailure {
  ok: false;
  meta: ExternalArticleMeta;
}

export type ExternalArticleExtractionOutcome =
  | ExternalArticleExtractionSuccess
  | ExternalArticleExtractionFailure;

/* ------------------------------------------------------------------ */
/* 1. Strict IPv4 / IPv6 SSRF IP Address Guard                        */
/* ------------------------------------------------------------------ */

function parseStrictIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0], nums[1], nums[2], nums[3]];
}

/**
 * 判断 IPv4 地址是否为公网可路由单播地址。
 * 封禁 0/8、10/8、100.64/10（含阿里云元数据 100.100.100.200）、127/8、
 * 169.254/16（含云元数据 169.254.169.254）、172.16/12、192.0.0/24、
 * 192.0.2/24、192.88.99/24、192.168/16、198.18/15、198.51.100/24、
 * 203.0.113/24、224/4 组播及 240/4 保留/广播段。
 */
export function isPublicIpv4(ip: string): boolean {
  const octets = parseStrictIpv4Octets(ip);
  if (!octets) return false;
  const [a, b, c] = octets;

  if (a === 0) return false; // 0.0.0.0/8
  if (a === 10) return false; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 (CGNAT / Alibaba metadata)
  if (a === 127) return false; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return false; // 169.254.0.0/16 link-local / AWS+GCP+Azure metadata
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12 private
  if (a === 192 && b === 0 && c === 0) return false; // 192.0.0.0/24 IETF protocol
  if (a === 192 && b === 0 && c === 2) return false; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return false; // 192.88.99.0/24 6to4 relay
  if (a === 192 && b === 168) return false; // 192.168.0.0/16 private
  if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return false; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast

  return true;
}

function expandIpv6Words(rawIp: string): number[] | null {
  let ip = rawIp.trim().toLowerCase();
  if (ip.startsWith("[") && ip.endsWith("]")) {
    ip = ip.slice(1, -1);
  }
  // Zone identifiers (e.g. fe80::1%eth0) are strictly non-public link-local.
  if (!ip || ip.includes("%")) return null;

  // Handle embedded dotted-quad IPv4 suffix (e.g. ::ffff:169.254.169.254)
  if (ip.includes(".")) {
    const lastColon = ip.lastIndexOf(":");
    if (lastColon === -1) return null;
    const v4Part = ip.slice(lastColon + 1);
    const octets = parseStrictIpv4Octets(v4Part);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    ip = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const doubleColonParts = ip.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSegmentList = (seg: string): number[] | null => {
    if (seg === "") return [];
    const parts = seg.split(":");
    const words: number[] = [];
    for (const p of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(p)) return null;
      words.push(Number.parseInt(p, 16));
    }
    return words;
  };

  if (doubleColonParts.length === 1) {
    const words = parseSegmentList(doubleColonParts[0]);
    return words && words.length === 8 ? words : null;
  }

  const left = parseSegmentList(doubleColonParts[0]);
  const right = parseSegmentList(doubleColonParts[1]);
  if (!left || !right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function wordsToIpv4(hi: number, lo: number): string {
  return `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
}

/**
 * 判断 IPv6 地址是否为公网可路由单播地址。
 * 封禁 ::、::1、::ffff:私网 IPv4 映射段、::/96、64:ff9b::/96 映射私网、
 * fc00::/7 (ULA)、fe80::/10 (link-local)、fec0::/10、ff00::/8、
 * 2001:db8::/32、Teredo 2001::/32、私网 6to4 2002::/16 及所有非全球单播段。
 */
export function isPublicIpv6(rawIp: string): boolean {
  const words = expandIpv6Words(rawIp);
  if (!words || words.length !== 8) return false;

  // ::ffff:0:0/96 (IPv4-mapped IPv6): unwrap embedded IPv4 and apply IPv4 rules
  if (
    words[0] === 0 &&
    words[1] === 0 &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0 &&
    words[5] === 0xffff
  ) {
    return isPublicIpv4(wordsToIpv4(words[6], words[7]));
  }

  // ::ffff:0:0:0/96 (IPv4-translated)
  if (
    words[0] === 0 &&
    words[1] === 0 &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0xffff &&
    words[5] === 0
  ) {
    return false;
  }

  // 64:ff9b::/96 (NAT64 well-known prefix) -> unwrap embedded IPv4
  if (
    words[0] === 0x0064 &&
    words[1] === 0xff9b &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0 &&
    words[5] === 0
  ) {
    return isPublicIpv4(wordsToIpv4(words[6], words[7]));
  }

  // Fail closed: outside IANA Global Unicast 2000::/3, block everything
  // (covers ::/128, ::1/128, ::/96, 100::/64, fc00::/7, fe80::/10, fec0::/10, ff00::/8, etc.)
  if ((words[0] & 0xe000) !== 0x2000) {
    return false;
  }

  // Special-purpose blocks inside 2000::/3
  if (words[0] === 0x2001) {
    if (words[1] === 0x0000) return false; // 2001::/32 Teredo
    if (words[1] === 0x0002 && words[2] === 0x0000) return false; // 2001:2::/48 benchmarking
    if (words[1] === 0x0db8) return false; // 2001:db8::/32 documentation
    if ((words[1] & 0xfff0) === 0x0010 || (words[1] & 0xfff0) === 0x0020) {
      return false; // 2001:10::/28 ORCHID, 2001:20::/28 ORCHIDv2
    }
  }

  // 2002::/16 (6to4): embedded IPv4 in words[1], words[2]
  if (words[0] === 0x2002) {
    return isPublicIpv4(wordsToIpv4(words[1], words[2]));
  }

  return true;
}

/** 统一校验 IPv4 / IPv6（含方括号与 IPv4-mapped IPv6）是否为公网地址。 */
export function isPublicIpAddress(rawIp: string): boolean {
  const trimmed = rawIp.trim();
  if (!trimmed) return false;
  const unwrapped =
    trimmed.startsWith("[") && trimmed.endsWith("]")
      ? trimmed.slice(1, -1)
      : trimmed;
  const family = isIP(unwrapped);
  if (family === 4) return isPublicIpv4(unwrapped);
  if (family === 6) return isPublicIpv6(unwrapped);
  return false;
}

async function defaultDnsLookup(hostname: string): Promise<ResolvedIpAddress[]> {
  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  return records
    .filter((r) => r && (r.family === 4 || r.family === 6) && typeof r.address === "string")
    .map((r) => ({ address: r.address, family: r.family as 4 | 6 }));
}

export class ExternalSsrfBlockedError extends Error {
  readonly code = "SSRF_BLOCKED";
  readonly reason: string;

  constructor(reason: string) {
    super(`Blocked external target: ${reason}`);
    this.name = "ExternalSsrfBlockedError";
    this.reason = reason;
  }
}

/**
 * 校验外部主机名并通过 DNS 解析校验**全部**返回的 IPv4 / IPv6 地址。
 * 任意一条解析结果落入私网、回环、链路本地、云元数据或映射私网段即整次拒止。
 */
export async function resolveAndValidatePublicHost(
  rawHostname: string,
  lookupImpl: DnsLookupFn = defaultDnsLookup
): Promise<ResolvedIpAddress[]> {
  const hostname = rawHostname.trim().toLowerCase().replace(/\.+$/, "");
  if (!hostname) {
    throw new ExternalSsrfBlockedError("empty_host");
  }

  const unwrapped =
    hostname.startsWith("[") && hostname.endsWith("]")
      ? hostname.slice(1, -1)
      : hostname;
  const literalFamily = isIP(unwrapped);
  if (literalFamily === 4 || literalFamily === 6) {
    if (!isPublicIpAddress(unwrapped)) {
      throw new ExternalSsrfBlockedError("private_ip_literal");
    }
    return [{ address: unwrapped, family: literalFamily as 4 | 6 }];
  }

  if (isExcludedXOrInternalHost(hostname)) {
    throw new ExternalSsrfBlockedError("excluded_or_internal_host");
  }

  let resolved: ResolvedIpAddress[];
  try {
    resolved = await lookupImpl(hostname);
  } catch {
    throw new ExternalSsrfBlockedError("dns_lookup_failed");
  }

  if (!Array.isArray(resolved) || resolved.length === 0) {
    throw new ExternalSsrfBlockedError("dns_empty");
  }

  for (const entry of resolved) {
    if (!entry || typeof entry.address !== "string" || !isPublicIpAddress(entry.address)) {
      throw new ExternalSsrfBlockedError("private_ip_resolved");
    }
  }

  return resolved;
}

/* ------------------------------------------------------------------ */
/* 2. Streaming Byte-Capped Reader & Pinned-IP Manual Redirect Fetch  */
/* ------------------------------------------------------------------ */

export async function readResponseHtmlWithByteLimit(
  response: Response,
  maxBytes = MAX_EXTERNAL_HTML_BYTES
): Promise<{ html: string; bytesRead: number; truncatedBytes: boolean }> {
  const safeMax = Math.max(1024, Math.floor(maxBytes));

  if (!response.body || typeof response.body.getReader !== "function") {
    const fallbackText = await response.text();
    const buf = Buffer.from(fallbackText, "utf8");
    if (buf.byteLength <= safeMax) {
      return { html: fallbackText, bytesRead: buf.byteLength, truncatedBytes: false };
    }
    const sliced = buf.subarray(0, safeMax);
    return {
      html: new TextDecoder("utf-8", { fatal: false }).decode(sliced),
      bytesRead: sliced.byteLength,
      truncatedBytes: true,
    };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytesRead = 0;
  let truncatedBytes = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      const remaining = safeMax - bytesRead;
      if (value.byteLength > remaining) {
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          bytesRead += remaining;
        }
        truncatedBytes = true;
        try {
          await reader.cancel();
        } catch {
          // ignore stream cancel errors
        }
        break;
      }

      chunks.push(value);
      bytesRead += value.byteLength;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore lock release errors
    }
  }

  const combined = new Uint8Array(bytesRead);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const html = new TextDecoder("utf-8", { fatal: false }).decode(combined);
  return { html, bytesRead, truncatedBytes };
}

function createPinnedAgent(resolved: ResolvedIpAddress[]): Agent {
  const first = resolved[0];
  return new Agent({
    connect: {
      lookup: (_hostname, options, callback) => {
        if (options && typeof options === "object" && options.all) {
          callback(
            null,
            resolved.map((entry) => ({
              address: entry.address,
              family: entry.family,
            }))
          );
          return;
        }
        callback(null, first.address, first.family);
      },
    },
  });
}

function isHtmlContentType(contentTypeHeader: string | null): boolean {
  if (!contentTypeHeader) return true;
  const mediaType = contentTypeHeader.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!mediaType) return true;
  return mediaType === "text/html" || mediaType === "application/xhtml+xml";
}

function makeFailureMeta(
  url: string,
  status: Exclude<ExternalArticleStatus, "extracted">,
  reason: string
): ExternalArticleMeta {
  let domain = "";
  try {
    domain = new URL(url).hostname.toLowerCase();
  } catch {
    domain = "unknown";
  }
  return {
    status,
    url,
    domain,
    title: null,
    site: null,
    authors: [],
    published_at: null,
    word_count: 0,
    is_article: false,
    char_len: 0,
    truncated: false,
    reason,
  };
}

/**
 * 安全拉取外部文章链接并通过本地 `webxtract` 提纯为干净 Markdown 与元数据。
 *
 * 绝对保证：
 * - 严格 SSRF 防护（协议/端口/X 域名/媒体后缀 + 每跳手动重定向 + DNS 全 IPv4/IPv6 公网校验 + IP 绑定防 DNS Rebinding）；
 * - 单链接硬超时（<= 7s）与流式字节上限（<= 2 MiB）；
 * - 永不向外抛未捕获异常（Fail-open）：任何拒止/反爬/超时/非文章页均返回结构化失败元数据，由评分管线优雅降级为推文正文评分。
 */
export async function fetchAndExtractExternalArticle(
  rawUrl: string,
  options: ExternalArticleFetchOptions = {}
): Promise<ExternalArticleExtractionOutcome> {
  const safeInitialUrl = sanitizeSafeExternalUrl(rawUrl);
  if (!safeInitialUrl) {
    return {
      ok: false,
      meta: makeFailureMeta("https://invalid.local/", "ssrf_blocked", "invalid_url"),
    };
  }

  const clock = options.clock ?? Date.now;
  const timeoutCap = Math.max(
    1,
    Math.min(
      EXTERNAL_FETCH_TIMEOUT_MS,
      typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs)
        ? Math.floor(options.timeoutMs)
        : EXTERNAL_FETCH_TIMEOUT_MS
    )
  );
  const deadlineMs = clock() + timeoutCap;
  const maxRedirects =
    typeof options.maxRedirects === "number" && Number.isFinite(options.maxRedirects)
      ? Math.max(0, Math.min(4, Math.floor(options.maxRedirects)))
      : MAX_EXTERNAL_REDIRECTS;
  const maxHtmlBytes =
    typeof options.maxHtmlBytes === "number" && Number.isFinite(options.maxHtmlBytes)
      ? Math.max(1024, Math.min(MAX_EXTERNAL_HTML_BYTES, Math.floor(options.maxHtmlBytes)))
      : MAX_EXTERNAL_HTML_BYTES;
  const maxModelChars =
    typeof options.maxModelChars === "number" && Number.isFinite(options.maxModelChars)
      ? Math.max(500, Math.floor(options.maxModelChars))
      : EXTERNAL_MODEL_CHAR_BUDGET;

  const lookupImpl = options.lookupImpl ?? defaultDnsLookup;
  const fetchFn: ExternalFetchFn =
    options.fetchImpl ??
    ((url, init) => undiciFetch(url, init) as unknown as Promise<Response>);
  const extractFn = options.extractImpl ?? webxtractExtract;

  let currentUrl = safeInitialUrl;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const safeHopUrl = sanitizeSafeExternalUrl(currentUrl);
    if (!safeHopUrl) {
      return {
        ok: false,
        meta: makeFailureMeta(safeInitialUrl, "ssrf_blocked", "invalid_redirect_url"),
      };
    }

    let parsedHop: URL;
    try {
      parsedHop = new URL(safeHopUrl);
    } catch {
      return {
        ok: false,
        meta: makeFailureMeta(safeInitialUrl, "ssrf_blocked", "invalid_redirect_url"),
      };
    }

    if (hasExcludedMediaExtension(parsedHop.pathname)) {
      return {
        ok: false,
        meta: makeFailureMeta(safeHopUrl, "non_article", "excluded_media_extension"),
      };
    }

    let resolved: ResolvedIpAddress[];
    try {
      resolved = await resolveAndValidatePublicHost(parsedHop.hostname, lookupImpl);
    } catch (err) {
      const reason =
        err instanceof ExternalSsrfBlockedError ? err.reason : "ssrf_blocked";
      return {
        ok: false,
        meta: makeFailureMeta(safeHopUrl, "ssrf_blocked", reason),
      };
    }

    const remainingMs = deadlineMs - clock();
    if (remainingMs <= 0) {
      return {
        ok: false,
        meta: makeFailureMeta(safeHopUrl, "timeout", "deadline_exceeded"),
      };
    }

    let ephemeralAgent: Agent | ProxyAgent | null = null;
    try {
      const init: UndiciRequestInit = {
        method: "GET",
        redirect: "manual",
        headers: {
          Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
          "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
          "User-Agent":
            "Mozilla/5.0 (compatible; X-WorthRead/1.2; +https://x.com/KeoKeoZ)",
        },
        signal: AbortSignal.timeout(remainingMs),
      };

      if (!options.fetchImpl) {
        const proxyUrl = getConfiguredProxyUrl();
        if (proxyUrl) {
          ephemeralAgent = new ProxyAgent(proxyUrl);
        } else {
          ephemeralAgent = createPinnedAgent(resolved);
        }
        init.dispatcher = ephemeralAgent;
      }

      const response = await fetchFn(safeHopUrl, init);

      // Manual redirect handling: validate Location and re-check DNS/IP on the next hop
      if (response.status >= 300 && response.status < 400) {
        try {
          await response.body?.cancel();
        } catch {
          // ignore cancel errors
        }
        const location = response.headers?.get?.("location");
        if (!location) {
          return {
            ok: false,
            meta: makeFailureMeta(safeHopUrl, "fetch_failed", "redirect_missing_location"),
          };
        }
        if (hop >= maxRedirects) {
          return {
            ok: false,
            meta: makeFailureMeta(safeHopUrl, "fetch_failed", "too_many_redirects"),
          };
        }
        try {
          currentUrl = new URL(location, safeHopUrl).toString();
        } catch {
          return {
            ok: false,
            meta: makeFailureMeta(safeHopUrl, "ssrf_blocked", "invalid_redirect_location"),
          };
        }
        continue;
      }

      if (!response.ok) {
        try {
          await response.body?.cancel();
        } catch {
          // ignore
        }
        return {
          ok: false,
          meta: makeFailureMeta(safeHopUrl, "fetch_failed", `http_${response.status}`),
        };
      }

      const contentType = response.headers?.get?.("content-type") ?? null;
      if (!isHtmlContentType(contentType)) {
        try {
          await response.body?.cancel();
        } catch {
          // ignore
        }
        return {
          ok: false,
          meta: makeFailureMeta(safeHopUrl, "non_article", "non_html_content_type"),
        };
      }

      const { html, truncatedBytes } = await readResponseHtmlWithByteLimit(
        response,
        maxHtmlBytes
      );

      if (!html.trim()) {
        return {
          ok: false,
          meta: makeFailureMeta(safeHopUrl, "non_article", "empty_html"),
        };
      }

      let extracted;
      try {
        extracted = await extractFn(html, {
          url: safeHopUrl,
          formats: ["text", "markdown"],
        });
      } catch {
        return {
          ok: false,
          meta: makeFailureMeta(safeHopUrl, "extract_failed", "webxtract_error"),
        };
      }

      const rawMarkdown =
        typeof extracted.markdown === "string" && extracted.markdown.trim().length > 0
          ? extracted.markdown
          : typeof extracted.bodyText === "string"
            ? extracted.bodyText
            : "";
      const cleanMarkdown = sanitizeMarkdownLinks(rawMarkdown);
      const bodyText =
        typeof extracted.bodyText === "string" && extracted.bodyText.trim().length > 0
          ? extracted.bodyText.trim()
          : cleanMarkdown;

      const wordCount =
        typeof extracted.wordCount === "number" && Number.isFinite(extracted.wordCount)
          ? Math.max(0, Math.floor(extracted.wordCount))
          : 0;
      const isArticleFlag = Boolean(extracted.isArticle);
      const extractorType = extracted.extractorType;

      // Reject thin / anti-bot / login-wall / non-article pages cleanly (fail-open to tweet text)
      const isSubstantialRichDoc =
        (extractorType === "article" || extractorType === "document") &&
        (wordCount >= 120 || cleanMarkdown.length >= 450);

      if (
        cleanMarkdown.length < MIN_EXTERNAL_ARTICLE_CHARS ||
        (!isArticleFlag && !isSubstantialRichDoc)
      ) {
        return {
          ok: false,
          meta: makeFailureMeta(safeHopUrl, "non_article", "not_an_article"),
        };
      }

      const { text: budgetedMarkdown, truncated: truncatedModel } =
        truncateExternalMarkdownForModel(cleanMarkdown, maxModelChars);

      const finalDomain =
        sanitizeShortText(extracted.domain, 120).toLowerCase() ||
        parsedHop.hostname.toLowerCase();
      const cleanTitle = sanitizeShortText(extracted.title, 200) || null;
      const cleanSite = sanitizeShortText(extracted.site, 120) || null;
      const cleanPublished =
        sanitizeShortText(extracted.publishedAt ?? extracted.published, 64) || null;
      const cleanAuthors = Array.isArray(extracted.authors)
        ? extracted.authors
            .map((a) => sanitizeShortText(a, 80))
            .filter(Boolean)
            .slice(0, 6)
        : [];

      const meta: ExternalArticleMeta = {
        status: "extracted",
        url: safeHopUrl,
        domain: finalDomain,
        title: cleanTitle,
        site: cleanSite,
        authors: cleanAuthors,
        published_at: cleanPublished,
        word_count: wordCount,
        is_article: isArticleFlag,
        char_len: cleanMarkdown.length,
        truncated: truncatedModel || truncatedBytes,
      };

      return {
        ok: true,
        meta,
        markdown: cleanMarkdown,
        budgetedMarkdown,
        bodyText,
        truncatedBytes,
      };
    } catch (err) {
      if (isUpstreamTimeoutError(err) || clock() >= deadlineMs) {
        return {
          ok: false,
          meta: makeFailureMeta(safeHopUrl, "timeout", "request_timeout"),
        };
      }
      return {
        ok: false,
        meta: makeFailureMeta(safeHopUrl, "fetch_failed", "network_error"),
      };
    } finally {
      if (ephemeralAgent) {
        try {
          await ephemeralAgent.close();
        } catch {
          // ignore close errors
        }
      }
    }
  }

  return {
    ok: false,
    meta: makeFailureMeta(safeInitialUrl, "fetch_failed", "too_many_redirects"),
  };
}
