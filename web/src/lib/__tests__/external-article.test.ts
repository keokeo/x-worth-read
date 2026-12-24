import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RatingCard } from "@/components/RatingCard";
import {
  extractExternalArticleUrls,
  formatExternalArticleSummary,
  sanitizeExternalArticleMeta,
  sanitizeMarkdownLinks,
  sanitizeSafeExternalUrl,
  truncateExternalMarkdownForModel,
} from "../../shared/external-article";
import { SqliteStorage } from "../db";
import {
  fetchAndExtractExternalArticle,
  isPublicIpAddress,
  isPublicIpv4,
  isPublicIpv6,
  readResponseHtmlWithByteLimit,
  resolveAndValidatePublicHost,
  type DnsLookupFn,
  type ExternalFetchFn,
} from "../external-article";
import { fetchTweetFromFxTwitter, NotLongFormError } from "../fxtwitter";
import { clearInflightEntriesForTests } from "../inflight";
import { rateOrGetCachedTweet } from "../rate-service";
import type { FetchedTweet } from "../types";
import type { VertexRatingResult } from "../vertex";
import { toWireRecord } from "../wire";
import { validateRatingRecord as v11ValidateRecord } from "./fixtures/v11-client/security";

const SAMPLE_ARTICLE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>SQLite WAL Benchmark in Production | Engineering Blog</title>
  <meta property="og:site_name" content="Engineering Blog" />
  <meta name="author" content="Alice Chen" />
</head>
<body>
  <nav><a href="/">Home</a><a href="/about">About</a></nav>
  <article>
    <h1>SQLite WAL Benchmark in Production</h1>
    <a rel="author">Alice Chen</a>
    <time datetime="2026-08-12">August 12, 2026</time>
    <p>We migrated our ingestion pipeline from individual autocommit writes to batched WAL transactions after measuring severe disk fsync contention under 400 concurrent writers.</p>
    <p>By switching to PRAGMA journal_mode=WAL and batching 100 rows per transaction, p99 write latency dropped from 420ms to 14ms while keeping crash durability intact across power-loss tests.</p>
    <pre><code class="language-sql">PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;</code></pre>
    <p>We also verified that readers never block writers as long as checkpointing runs periodically via wal_autocheckpoint. Read the <a href="https://sqlite.org/wal.html">official docs</a> or <a href="javascript:alert(1)">malicious link</a>.</p>
    <p>In addition, we compared NVMe SSD throughput versus network-attached storage and documented every failure mode we observed during failover drills.</p>
  </article>
  <footer>Copyright 2026</footer>
</body>
</html>`;

function makeStreamResponse(
  chunks: string[],
  options: { status?: number; headers?: Record<string, string> } = {}
): Response {
  const encoder = new TextEncoder();
  let index = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (cancelled || index >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(chunks[index]));
      index += 1;
    },
    cancel() {
      cancelled = true;
    },
  });
  const res = new Response(stream, {
    status: options.status ?? 200,
    headers: options.headers ?? { "content-type": "text/html; charset=utf-8" },
  });
  (res as Response & { _wasCancelled?: () => boolean })._wasCancelled = () => cancelled;
  return res;
}

function makeFakeVertexResult(overrides: Partial<VertexRatingResult["normalized"]> = {}): VertexRatingResult {
  return {
    normalized: {
      grade: "S",
      total_score: 90,
      raw_total: 90,
      penalty_total: 0,
      penalties: [],
      breakdown: { content: 90, parts: { evidence: 37, density: 31, honesty: 22 } },
      tags: ["SQLite", "压测实测"],
      verdict: "一手生产压测数据扎实，参数和结论可复现。",
      unique_value: "给出了 WAL 批处理前后 p99 延迟对比与关键 PRAGMA 参数。",
      ...overrides,
    },
    model: "gemini-4-hydrogen",
    usage: {
      prompt_tokens: 900,
      candidate_tokens: 140,
      thought_tokens: 60,
      est_cost_usd: 0.003,
      elapsed_ms: 85,
    },
  };
}

describe("External URL extraction, filtering, and protocol sanitization", () => {
  it("extracts valid external article URLs while skipping x.com, twitter.com, t.co, media direct links, and internal hosts", () => {
    const urls = extractExternalArticleUrls({
      urls: [
        "https://t.co/short123",
        "https://x.com/someone/status/1234567890123456789",
        "https://mobile.twitter.com/foo",
        "https://pbs.twimg.com/media/abc.jpg",
        "https://blog.example.com/posts/sqlite-wal?ref=x#top",
        "https://blog.example.com/posts/sqlite-wal?ref=x#bottom", // duplicate after hash strip
        "https://cdn.example.com/video.mp4",
        "https://cdn.example.com/slides.PDF",
        "https://cdn.example.com/archive.tar.gz",
        "http://localhost/admin",
        "http://metadata.google.internal/computeMetadata/v1/",
        "https://intranet/secret",
        "javascript:alert(1)",
        "data:text/html,<h1>hi</h1>",
        "https://user:pass@blog.example.com/private",
        "https://blog.example.com:8443/custom-port",
      ],
      text: "刚发了新文章，见 (https://substack.example.org/p/deep-dive_(2026)). 图片在 https://img.example.org/photo.webp 和 https://t.co/xyz。",
      blocks: [
        { text: "参考 https://fxtwitter.com/i/status/123 和 https://docs.example.net/guide。" },
      ],
    });

    expect(urls).toEqual([
      "https://blog.example.com/posts/sqlite-wal?ref=x",
      "https://substack.example.org/p/deep-dive_(2026)",
      "https://docs.example.net/guide",
    ]);
  });

  it("rejects dangerous schemes, credentials, and non-standard ports in sanitizeSafeExternalUrl", () => {
    expect(sanitizeSafeExternalUrl("https://blog.example.com/a")).toBe(
      "https://blog.example.com/a"
    );
    expect(sanitizeSafeExternalUrl("http://blog.example.com:80/a")).toBe(
      "http://blog.example.com/a"
    );
    expect(sanitizeSafeExternalUrl("https://blog.example.com:443/a#frag")).toBe(
      "https://blog.example.com/a"
    );
    for (const bad of [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "ftp://example.com/file",
      "https://admin:secret@example.com/post",
      "http://example.com:8080/internal",
      "https://example.com:6379/",
      "https://example.com/bad\nline",
      "",
      null,
    ]) {
      expect(sanitizeSafeExternalUrl(bad), String(bad)).toBeNull();
    }
  });

  it("sanitizes javascript:, data:, vbscript:, file:, and obfuscated dangerous protocols inside Markdown", () => {
    const dirty = [
      "Safe [Docs](https://sqlite.org/wal.html) and [Relative](/guide).",
      "Bad [Click me](javascript:alert(1)) and [Obfuscated](JaVa\tScRiPt:alert(2)).",
      "Entity [Encoded](&#106;avascript:alert(3)) and ![Img](data:text/html;base64,PHNjcmlwdD4=).",
      "Autolink <javascript:alert(4)> and <https://example.com/ok>.",
      "[ref-bad]: vbscript:evil()",
      "[ref-file]: file:///etc/passwd",
      "[ref-ok]: https://example.com/safe",
    ].join("\n");

    const clean = sanitizeMarkdownLinks(dirty);
    expect(clean).toContain("[Docs](https://sqlite.org/wal.html)");
    expect(clean).toContain("[Relative](/guide)");
    expect(clean).toContain("<https://example.com/ok>");
    expect(clean).toContain("[ref-ok]: https://example.com/safe");
    expect(clean).toContain("Bad Click me and Obfuscated.");
    expect(clean).toContain("Entity Encoded and Img.");
    expect(clean).not.toMatch(/javascript:/i);
    expect(clean).not.toMatch(/vbscript:/i);
    expect(clean).not.toMatch(/data:text\/html/i);
    expect(clean).not.toMatch(/file:\/\/\//i);
  });

  it("budget-truncates long Markdown and closes unclosed fenced code blocks", () => {
    const longMd = [
      "# Deep Dive",
      "",
      "Intro paragraph.".repeat(30),
      "",
      "```ts",
      "const x = 1;\n".repeat(400),
      "```",
    ].join("\n");

    const { text, truncated } = truncateExternalMarkdownForModel(longMd, 800);
    expect(truncated).toBe(true);
    expect(text).toContain("[...外链正文已按 800 字符预算截断...]");
    // Fenced code blocks remain balanced (even count of ``` lines)
    const fenceCount = (text.match(/^[ \t]*```/gm) ?? []).length;
    expect(fenceCount % 2).toBe(0);
  });
});

describe("SSRF guard: IPv4/IPv6 ranges, DNS resolution, manual redirect hops, and byte cap", () => {
  it("blocks all private, loopback, link-local, metadata, CGNAT, ULA, and IPv4-mapped IPv6 private addresses", () => {
    const blockedIps = [
      "0.0.0.0",
      "10.0.0.1",
      "10.255.255.255",
      "100.64.0.1",
      "100.100.100.200", // Alibaba Cloud metadata
      "127.0.0.1",
      "127.42.0.99",
      "169.254.169.254", // AWS / GCP / Azure metadata
      "172.16.0.1",
      "172.31.255.254",
      "192.0.2.1",
      "192.168.0.1",
      "198.18.0.1",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "[::1]",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:169.254.169.254",
      "::ffff:10.0.0.1",
      "::ffff:192.168.1.1",
      "64:ff9b::127.0.0.1",
      "64:ff9b::169.254.169.254",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "fe80::1%eth0",
      "ff02::1",
      "2001:db8::1",
      "2001::1",
      "2002:7f00:0001::1", // 6to4 loopback
      "2002:a9fe:a9fe::1", // 6to4 metadata
    ];

    for (const ip of blockedIps) {
      expect(isPublicIpAddress(ip), ip).toBe(false);
    }

    expect(isPublicIpv4("93.184.216.34")).toBe(true);
    expect(isPublicIpv4("1.1.1.1")).toBe(true);
    expect(isPublicIpv6("2606:2800:220:1:248:1893:25c8:1946")).toBe(true);
    expect(isPublicIpAddress("93.184.216.34")).toBe(true);
  });

  it("blocks a hostname if ANY DNS A/AAAA record resolves to a private or metadata IP", async () => {
    const mixedLookup: DnsLookupFn = async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "169.254.169.254", family: 4 },
    ];
    await expect(
      resolveAndValidatePublicHost("dual.example.com", mixedLookup)
    ).rejects.toThrow(/private_ip_resolved/);

    const mappedV6Lookup: DnsLookupFn = async () => [
      { address: "::ffff:127.0.0.1", family: 6 },
    ];
    await expect(
      resolveAndValidatePublicHost("v6mapped.example.com", mappedV6Lookup)
    ).rejects.toThrow(/private_ip_resolved/);
  });

  it("blocks redirect hops pointing to private/metadata IPs or exceeding max redirects (redirect: manual)", async () => {
    const lookup: DnsLookupFn = async (host) => {
      if (host === "public.example.com") {
        return [{ address: "93.184.216.34", family: 4 }];
      }
      if (host === "internal-hop.example.com") {
        return [{ address: "169.254.169.254", family: 4 }];
      }
      return [{ address: "93.184.216.35", family: 4 }];
    };

    const capturedRedirects: Array<string | undefined> = [];
    const fetchRedirectToMetadata: ExternalFetchFn = vi.fn(async (url, init) => {
      capturedRedirects.push(init?.redirect);
      if (url === "https://public.example.com/start") {
        return new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data/" },
        });
      }
      throw new Error("Should never fetch private metadata IP");
    });

    const blockedDirect = await fetchAndExtractExternalArticle(
      "https://public.example.com/start",
      { lookupImpl: lookup, fetchImpl: fetchRedirectToMetadata }
    );
    expect(blockedDirect.ok).toBe(false);
    expect(blockedDirect.meta.status).toBe("ssrf_blocked");
    expect(capturedRedirects).toEqual(["manual"]);
    expect(fetchRedirectToMetadata).toHaveBeenCalledTimes(1);

    // Redirect to hostname whose DNS resolves to 169.254.169.254
    const fetchRedirectToInternalDns: ExternalFetchFn = vi.fn(async (url) => {
      if (url === "https://public.example.com/start") {
        return new Response(null, {
          status: 301,
          headers: { location: "https://internal-hop.example.com/secret" },
        });
      }
      throw new Error("Should never fetch host resolving to private IP");
    });
    const blockedDnsHop = await fetchAndExtractExternalArticle(
      "https://public.example.com/start",
      { lookupImpl: lookup, fetchImpl: fetchRedirectToInternalDns }
    );
    expect(blockedDnsHop.ok).toBe(false);
    expect(blockedDnsHop.meta.status).toBe("ssrf_blocked");
    expect(fetchRedirectToInternalDns).toHaveBeenCalledTimes(1);

    // Too many redirects (> 3 hops)
    let hopCount = 0;
    const fetchLoop: ExternalFetchFn = vi.fn(async () => {
      hopCount += 1;
      return new Response(null, {
        status: 302,
        headers: { location: `https://public.example.com/hop-${hopCount}` },
      });
    });
    const tooMany = await fetchAndExtractExternalArticle(
      "https://public.example.com/hop-0",
      { lookupImpl: lookup, fetchImpl: fetchLoop, maxRedirects: 3 }
    );
    expect(tooMany.ok).toBe(false);
    expect(tooMany.meta.status).toBe("fetch_failed");
    expect(tooMany.meta.reason).toBe("too_many_redirects");
    expect(fetchLoop).toHaveBeenCalledTimes(4);
  });

  it("enforces streaming byte limit and cancels stream immediately when response exceeds maxHtmlBytes", async () => {
    const bigChunk = "A".repeat(4096);
    const response = makeStreamResponse([bigChunk, bigChunk, bigChunk, bigChunk]);
    const res = await readResponseHtmlWithByteLimit(response, 5000);
    expect(res.truncatedBytes).toBe(true);
    expect(res.bytesRead).toBe(5000);
    expect(Buffer.byteLength(res.html, "utf8")).toBe(5000);
    expect(
      (response as Response & { _wasCancelled?: () => boolean })._wasCancelled?.()
    ).toBe(true);
  });

  it("extracts real HTML article via webxtract, follows safe public redirects, sanitizes links, and caps model chars", async () => {
    const lookup: DnsLookupFn = async () => [{ address: "93.184.216.34", family: 4 }];
    const fetchFn: ExternalFetchFn = vi.fn(async (url) => {
      if (url === "https://blog.example.com/old-slug") {
        return new Response(null, {
          status: 301,
          headers: { location: "/posts/sqlite-wal" },
        });
      }
      return makeStreamResponse([SAMPLE_ARTICLE_HTML]);
    });

    const outcome = await fetchAndExtractExternalArticle(
      "https://blog.example.com/old-slug",
      {
        lookupImpl: lookup,
        fetchImpl: fetchFn,
        maxModelChars: 550,
      }
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.meta.status).toBe("extracted");
    expect(outcome.meta.url).toBe("https://blog.example.com/posts/sqlite-wal");
    expect(outcome.meta.domain).toBe("blog.example.com");
    expect(outcome.meta.title).toContain("SQLite WAL Benchmark");
    expect(outcome.meta.word_count).toBeGreaterThan(40);
    expect(outcome.meta.is_article).toBe(true);
    expect(outcome.meta.truncated).toBe(true);
    expect(outcome.markdown).toContain("PRAGMA journal_mode = WAL;");
    expect(outcome.markdown).not.toMatch(/javascript:/i);
    expect(outcome.budgetedMarkdown).toContain("[...外链正文已按 550 字符预算截断...]");
  });

  it("fails open cleanly on HTTP 403 anti-bot, non-HTML content-type, or timeout", async () => {
    const lookup: DnsLookupFn = async () => [{ address: "93.184.216.34", family: 4 }];

    const forbidden = await fetchAndExtractExternalArticle(
      "https://blocked.example.com/post",
      {
        lookupImpl: lookup,
        fetchImpl: async () => new Response("Cloudflare 403", { status: 403 }),
      }
    );
    expect(forbidden.ok).toBe(false);
    expect(forbidden.meta.status).toBe("fetch_failed");
    expect(forbidden.meta.reason).toBe("http_403");

    const nonHtml = await fetchAndExtractExternalArticle(
      "https://files.example.com/report",
      {
        lookupImpl: lookup,
        fetchImpl: async () =>
          new Response("PDF-DATA", {
            status: 200,
            headers: { "content-type": "application/pdf" },
          }),
      }
    );
    expect(nonHtml.ok).toBe(false);
    expect(nonHtml.meta.status).toBe("non_article");
    expect(nonHtml.meta.reason).toBe("non_html_content_type");

    const timedOut = await fetchAndExtractExternalArticle(
      "https://slow.example.com/post",
      {
        lookupImpl: lookup,
        fetchImpl: async () => {
          const err = new Error("timed out");
          err.name = "TimeoutError";
          throw err;
        },
      }
    );
    expect(timedOut.ok).toBe(false);
    expect(timedOut.meta.status).toBe("timeout");
  });
});

describe("End-to-end FxTwitter + rate-service + DB + v1.1 compat + RatingCard UI", () => {
  let storage: SqliteStorage | null = null;

  afterEach(async () => {
    clearInflightEntriesForTests();
    if (storage) {
      await storage.close();
      storage = null;
    }
  });

  it("FxTwitter accepts short tweet with external blog link (and still rejects plain short tweet without external link)", async () => {
    const tweetId = "2126661354790795001";
    const withLinkFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        tweet: {
          id: tweetId,
          text: "刚写完 SQLite WAL 压测复盘 https://t.co/xyz",
          external: { url: "https://blog.example.com/posts/sqlite-wal" },
          likes: 50,
          bookmarks: 120,
          replies: 4,
          retweets: 9,
          views: 4000,
          author: { name: "Alice", screen_name: "alice_dev" },
        },
      }),
    }));

    const parsed = await fetchTweetFromFxTwitter(tweetId, {
      fetchImpl: withLinkFetch as never,
    });
    expect(parsed.is_article).toBe(false);
    expect(parsed.external_urls).toEqual(["https://blog.example.com/posts/sqlite-wal"]);

    // Plain tweet with only a t.co / x.com link is still rejected with 422 NotLongFormError
    const onlyXLinkFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        tweet: {
          id: tweetId,
          text: "看看这条推文 https://x.com/someone/status/1234567890123456789",
          author: { name: "Bob", screen_name: "bob" },
        },
      }),
    }));
    await expect(
      fetchTweetFromFxTwitter(tweetId, { fetchImpl: onlyXLinkFetch as never })
    ).rejects.toBeInstanceOf(NotLongFormError);
  });

  it("deep-reads external article in rate-service, persists metadata, passes v1.1 wire compat, and renders safely in RatingCard", async () => {
    storage = new SqliteStorage(":memory:");
    const tweetId = "2126661354790795002";
    let capturedTweetForModel: FetchedTweet | null = null;

    const shortTweet: FetchedTweet = {
      tweet_id: tweetId,
      url: `https://x.com/alice_dev/status/${tweetId}`,
      author_name: "Alice",
      author_handle: "alice_dev",
      author_avatar: null,
      title: "刚写完 SQLite WAL 压测复盘",
      content: "刚写完 SQLite WAL 压测复盘 https://blog.example.com/posts/sqlite-wal",
      is_article: false,
      external_urls: ["https://blog.example.com/posts/sqlite-wal"],
      created_at: "2026-12-20T00:00:00Z",
      metrics: { likes: 50, bookmarks: 120, replies: 4, retweets: 9, views: 4000 },
    };

    const result = await rateOrGetCachedTweet({
      tweetId,
      ip: "203.0.113.10",
      ownerToken: null,
      storage,
      now: new Date("2026-12-24T10:00:00Z"),
      deps: {
        fetchTweet: async () => shortTweet,
        extractExternalArticle: (url, opts) =>
          fetchAndExtractExternalArticle(url, {
            ...opts,
            lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
            fetchImpl: async () => makeStreamResponse([SAMPLE_ARTICLE_HTML]),
          }),
        rateTweet: async ({ tweet }) => {
          capturedTweetForModel = tweet;
          return makeFakeVertexResult();
        },
      },
    });

    expect(result.cached).toBe(false);
    expect(capturedTweetForModel).not.toBeNull();
    expect(capturedTweetForModel!.content).toContain("PRAGMA journal_mode = WAL;");
    expect(capturedTweetForModel!.content).toContain("外链文章正文");
    expect(result.rating.is_article).toBe(true);
    expect(result.rating.title).toContain("SQLite WAL Benchmark");
    expect(result.rating.external_article?.status).toBe("extracted");
    expect(result.rating.external_article?.domain).toBe("blog.example.com");

    // Wire record still passes frozen v1.1 extension validator
    const wire = JSON.parse(JSON.stringify(toWireRecord(result.rating)));
    const v11 = v11ValidateRecord(wire);
    expect(v11).not.toBeNull();
    expect(v11!.total_score).toBe(90);
    expect(v11!.grade).toBe("S");

    // Persisted in SQLite and retrieved on cache hit with external_article intact
    const cachedHit = await rateOrGetCachedTweet({
      tweetId,
      ip: "203.0.113.11",
      ownerToken: null,
      storage,
      now: new Date("2026-12-24T10:05:00Z"),
    });
    expect(cachedHit.cached).toBe(true);
    expect(cachedHit.rating.external_article?.status).toBe("extracted");
    expect(cachedHit.rating.external_article?.domain).toBe("blog.example.com");

    // RatingCard renders external deep-read summary and sanitized link cleanly
    const html = renderToStaticMarkup(createElement(RatingCard, { rating: cachedHit.rating }));
    expect(html).toContain("已深读外链正文");
    expect(html).toContain("blog.example.com");
    expect(html).toContain("https://blog.example.com/posts/sqlite-wal");
    expect(formatExternalArticleSummary(cachedHit.rating.external_article)).toContain(
      "已深读外链正文"
    );
  });

  it("gracefully degrades (fail-open to tweet text) when external URL is SSRF-blocked or unreachable without breaking /api/rate", async () => {
    storage = new SqliteStorage(":memory:");
    const tweetId = "2126661354790795003";
    let capturedContent = "";

    const shortTweetWithSsrfLink: FetchedTweet = {
      tweet_id: tweetId,
      url: `https://x.com/bob/status/${tweetId}`,
      author_name: "Bob",
      author_handle: "bob",
      author_avatar: null,
      title: "分享一篇内网测试笔记",
      content: "分享一篇内网测试笔记，这是推文自己的核心总结。https://evil-ssrf.example.com/meta",
      is_article: false,
      external_urls: ["https://evil-ssrf.example.com/meta"],
      created_at: "2026-12-20T00:00:00Z",
      metrics: { likes: 10, bookmarks: 12, replies: 1, retweets: 0, views: 500 },
    };

    const result = await rateOrGetCachedTweet({
      tweetId,
      ip: "203.0.113.12",
      ownerToken: null,
      storage,
      now: new Date("2026-12-24T10:00:00Z"),
      deps: {
        fetchTweet: async () => shortTweetWithSsrfLink,
        extractExternalArticle: (url, opts) =>
          fetchAndExtractExternalArticle(url, {
            ...opts,
            lookupImpl: async () => [{ address: "169.254.169.254", family: 4 }],
            fetchImpl: vi.fn(async () => {
              throw new Error("Should never hit network for SSRF IP");
            }),
          }),
        rateTweet: async ({ tweet }) => {
          capturedContent = tweet.content;
          return makeFakeVertexResult({
            grade: "B",
            total_score: 64,
            raw_total: 64,
            breakdown: { content: 64, parts: { evidence: 22, density: 22, honesty: 20 } },
          });
        },
      },
    });

    // Fail-open succeeded: rated original tweet text and marked ssrf_blocked metadata
    expect(capturedContent).toContain("这是推文自己的核心总结");
    expect(result.rating.grade).toBe("B");
    expect(result.rating.external_article?.status).toBe("ssrf_blocked");
    expect(result.rating.external_article?.domain).toBe("evil-ssrf.example.com");

    // Non-X-Article degraded fallback does NOT pollute the public long-form leaderboard
    const board = await storage.listLeaderboard();
    expect(board.items).toHaveLength(0);

    // sanitizeExternalArticleMeta rejects tampered javascript: URLs
    expect(
      sanitizeExternalArticleMeta({
        status: "extracted",
        url: "javascript:alert(1)",
        domain: "evil.com",
        title: "XSS",
      })
    ).toBeNull();
  });
});
