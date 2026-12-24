import { afterEach, describe, expect, it, vi } from "vitest";
import manifestJson from "../../manifest.json";
import markdownExportSrc from "../markdown-export.ts?raw";
import overlaySrc from "../overlay.ts?raw";
import popupHtmlSrc from "../popup.html?raw";
import popupSrc from "../popup.ts?raw";
import {
  buildQueueItemMarkdownNote,
  buildSafeMarkdownFilename,
  extractPastedHtmlToMarkdownNote,
  MAX_LOCAL_HTML_INPUT_BYTES,
} from "../markdown-export";
import { showFloatingRatingCard } from "../overlay";
import { renderQueueItemsDom } from "../popup";
import { validateRatingRecord } from "../security";
import type { QueueItem, RatingRecord } from "../types";

const SAMPLE_BLOG_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Zero-Downtime Postgres Migrations</title>
  <meta property="og:site_name" content="Systems Weekly" />
</head>
<body>
  <article>
    <h1>Zero-Downtime Postgres Migrations</h1>
    <a rel="author">Linus Dev</a>
    <time datetime="2026-09-10">September 10, 2026</time>
    <p>Adding a nullable column in PostgreSQL 15+ is a metadata-only operation and avoids full table rewrites when no volatile default is attached.</p>
    <pre><code class="language-sql">ALTER TABLE ratings ADD COLUMN IF NOT EXISTS external_article_json TEXT;</code></pre>
    <p>Always verify links like <a href="https://postgresql.org/docs/current/sql-altertable.html">PostgreSQL Docs</a> and block <a href="javascript:alert(1)">XSS Click</a> or <a href="data:text/html,<script>alert(2)</script>">Data Click</a>.</p>
  </article>
</body>
</html>`;

function makeRatedItem(overrides: Partial<RatingRecord> = {}): QueueItem {
  const tweetId = "2126661354790798001";
  const rating: RatingRecord = {
    tweet_id: tweetId,
    url: `https://x.com/sys_author/status/${tweetId}`,
    author_name: "Sys Author",
    author_handle: "sys_author",
    author_avatar: null,
    title: "Zero-Downtime Postgres Migrations",
    is_article: true,
    char_len: 3200,
    estimated_read_mins: 6,
    metrics: {
      likes: 88,
      bookmarks: 210,
      replies: 7,
      retweets: 15,
      views: 9200,
      char_len: 3200,
      estimated_read_mins: 6,
      bookmark_to_like_ratio: 2.39,
      reply_to_like_ratio: 0.08,
      engagement_rate_pct: 3.48,
    },
    scoring_version: 2,
    grade: "S",
    total_score: 91,
    breakdown: { content: 91, parts: { evidence: 37, density: 32, honesty: 22 } },
    penalties: [],
    penalty_total: 0,
    tags: ["PostgreSQL", "实战"],
    verdict: "一手生产迁移经验，避坑细节扎实。",
    unique_value: "给出无锁加列与回滚安全的完整检查清单。",
    model: "gemini-4-hydrogen",
    rated_at: "2026-12-24T08:00:00.000Z",
    expires_at: "2027-01-23T08:00:00.000Z",
    external_article: {
      status: "extracted",
      url: "https://systems.example.com/posts/zero-downtime-pg",
      domain: "systems.example.com",
      title: "Zero-Downtime Postgres Migrations",
      site: "Systems Weekly",
      authors: ["Linus Dev"],
      published_at: "2026-09-10",
      word_count: 1450,
      is_article: true,
      char_len: 6800,
      truncated: false,
    },
    ...overrides,
  };

  return {
    tweetId,
    kind: "article",
    authorName: "Sys Author",
    authorHandle: "sys_author",
    titleOrExcerpt: rating.title,
    likes: 88,
    bookmarks: 210,
    url: `https://x.com/i/web/status/${tweetId}`,
    discoveredAt: "2026-12-24T07:55:00.000Z",
    status: "rated",
    rating,
  };
}

describe("Extension local webxtract Markdown extraction and export", () => {
  it("extracts pasted HTML locally via webxtract, attaches queue rating metadata, and strips javascript:/data: links", async () => {
    const item = makeRatedItem();
    const res = await extractPastedHtmlToMarkdownNote({
      html: SAMPLE_BLOG_HTML,
      sourceUrl: "https://systems.example.com/posts/zero-downtime-pg",
      queueItem: item,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.extracted.title).toContain("Zero-Downtime Postgres Migrations");
    expect(res.extracted.domain).toBe("systems.example.com");
    expect(res.extracted.authors).toContain("Linus Dev");
    expect(res.extracted.publishedAt).toBe("2026-09-10");
    expect(res.extracted.codeBlockCount).toBeGreaterThanOrEqual(1);
    expect(res.noteMarkdown).toContain("# Zero-Downtime Postgres Migrations");
    expect(res.noteMarkdown).toContain("## X WorthRead 避雷评级");
    expect(res.noteMarkdown).toContain("S 级（91/100");
    expect(res.noteMarkdown).toContain("已深读外链正文");
    expect(res.noteMarkdown).toContain("ALTER TABLE ratings ADD COLUMN");
    expect(res.noteMarkdown).toContain("https://postgresql.org/docs/current/sql-altertable.html");
    expect(res.noteMarkdown).not.toMatch(/javascript:/i);
    expect(res.noteMarkdown).not.toMatch(/data:text\/html/i);
  });

  it("rejects dangerous sourceUrl protocols and oversized HTML (> 2 MiB)", async () => {
    for (const badUrl of [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
    ]) {
      const res = await extractPastedHtmlToMarkdownNote({
        html: SAMPLE_BLOG_HTML,
        sourceUrl: badUrl,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toBe("INVALID_URL");
    }

    const hugeHtml = `<article><p>${"x".repeat(MAX_LOCAL_HTML_INPUT_BYTES + 128)}</p></article>`;
    const oversized = await extractPastedHtmlToMarkdownNote({ html: hugeHtml });
    expect(oversized.ok).toBe(false);
    if (!oversized.ok) expect(oversized.error).toBe("HTML_TOO_LARGE");
  });

  it("exports queue item Markdown note and generates safe filenames", () => {
    const item = makeRatedItem();
    const note = buildQueueItemMarkdownNote(item);
    expect(note).toContain("# Zero-Downtime Postgres Migrations");
    expect(note).toContain("https://x.com/i/web/status/2126661354790798001");
    expect(note).toContain("https://systems.example.com/posts/zero-downtime-pg");
    expect(note).toContain("已深读外链正文（systems.example.com");

    expect(buildSafeMarkdownFilename("../../evil/path:name?.txt", "123")).toBe(
      "..-..-evil-path-name-.txt.md"
    );
    expect(buildSafeMarkdownFilename("   ", "212666")).toBe("x-worthread-212666.md");
  });
});

describe("Extension external_article schema validation, XSS-safe rendering, and MV3 CSP/manifest audit", () => {
  const originalDocument = (globalThis as { document?: unknown }).document;

  afterEach(() => {
    if (originalDocument === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = originalDocument;
    }
  });

  it("validateRatingRecord preserves valid external_article metadata and rejects tampered/unsafe external_article", () => {
    const item = makeRatedItem();
    const validated = validateRatingRecord(item.rating);
    expect(validated).not.toBeNull();
    expect(validated?.external_article?.status).toBe("extracted");
    expect(validated?.external_article?.domain).toBe("systems.example.com");
    expect(validated?.external_article?.word_count).toBe(1450);

    // Reject javascript: external_article URL
    expect(
      validateRatingRecord({
        ...item.rating,
        external_article: {
          ...item.rating!.external_article,
          url: "javascript:alert(1)",
        },
      })
    ).toBeNull();

    // Reject unknown status
    expect(
      validateRatingRecord({
        ...item.rating,
        external_article: {
          ...item.rating!.external_article,
          status: "injected_status",
        },
      })
    ).toBeNull();
  });

  it("renders external_article badge safely in closed Shadow DOM overlay and popup queue DOM without innerHTML", () => {
    class FakeNode {
      nodeType: number;
      tagName: string;
      children: FakeNode[] = [];
      attributes = new Map<string, string>();
      listeners = new Map<string, Array<(e: unknown) => unknown>>();
      style: Record<string, string> = {};
      id = "";
      className = "";
      type = "";
      title = "";
      disabled = false;
      shadowRoot: FakeNode | null = null;
      _internalShadow: FakeNode | null = null;
      private _text = "";

      constructor(tagName: string, nodeType = 1, text = "") {
        this.tagName = tagName.toUpperCase();
        this.nodeType = nodeType;
        this._text = text;
      }

      get textContent(): string {
        if (this.nodeType === 3) return this._text;
        return this._text + this.children.map((c) => c.textContent).join("");
      }

      set textContent(v: string) {
        this._text = String(v);
        this.children = [];
      }

      set innerHTML(_v: string) {
        throw new Error("SECURITY VIOLATION: innerHTML must never be assigned");
      }

      appendChild(child: FakeNode): FakeNode {
        this.children.push(child);
        return child;
      }

      replaceChildren(...nodes: FakeNode[]) {
        this.children = [...nodes];
      }

      setAttribute(k: string, v: string) {
        this.attributes.set(k, v);
      }

      getAttribute(k: string): string | null {
        return this.attributes.get(k) ?? null;
      }

      addEventListener(type: string, cb: (e: unknown) => unknown) {
        const list = this.listeners.get(type) ?? [];
        list.push(cb);
        this.listeners.set(type, list);
      }

      remove() {}

      attachShadow(init: { mode: "open" | "closed" }): FakeNode {
        const root = new FakeNode("#SHADOW-ROOT", 11);
        this._internalShadow = root;
        this.shadowRoot = init.mode === "open" ? root : null;
        return root;
      }
    }

    const body = new FakeNode("body");
    (globalThis as { document?: unknown }).document = {
      body,
      getElementById: () => null,
      createElement: (tag: string) => new FakeNode(tag),
      createTextNode: (text: string) => new FakeNode("#text", 3, text),
    };

    const xssTitle = `<img src=x onerror=alert(1)>`;
    const item = makeRatedItem({
      external_article: {
        status: "extracted",
        url: "https://systems.example.com/posts/xss-test",
        domain: "systems.example.com",
        title: xssTitle,
        site: "Systems Weekly",
        authors: [],
        published_at: null,
        word_count: 980,
        is_article: true,
        char_len: 4200,
        truncated: false,
      },
    });

    const host = showFloatingRatingCard(item.rating!, {
      apiBaseUrl: "https://x-worth-read.vercel.app",
      followedTags: [],
      blockedTags: [],
      autoCollectFromFeed: true,
    }) as unknown as FakeNode;

    expect(host.shadowRoot).toBeNull();
    expect(host._internalShadow!.textContent).toContain("已深读外链正文");
    expect(host._internalShadow!.textContent).toContain("systems.example.com");
    expect(host._internalShadow!.textContent).toContain(xssTitle);

    const queueContainer = new FakeNode("div");
    const onExport = vi.fn();
    renderQueueItemsDom(queueContainer as unknown as HTMLElement, {
      items: [item],
      apiBaseUrl: "https://x-worth-read.vercel.app",
      activeRatingId: null,
      isBatchRunning: false,
      itemErrors: new Map(),
      onRateSingle: vi.fn(),
      onDismiss: vi.fn(),
      onRemove: vi.fn(),
      onOpenUrl: vi.fn(),
      onInvalidUrl: vi.fn(),
      onExportMarkdown: onExport,
    });
    expect(queueContainer.textContent).toContain("已深读外链正文");
    expect(queueContainer.textContent).toContain("导出 MD");
  });

  it("keeps manifest host_permissions strictly unchanged and source/popup free of eval, inline scripts, and innerHTML", () => {
    expect(manifestJson.host_permissions).toEqual([
      "https://x-worth-read.vercel.app/*",
      "http://localhost:3000/*",
      "http://127.0.0.1:3000/*",
      "https://api.fxtwitter.com/*",
      "https://generativelanguage.googleapis.com/*",
    ]);
    expect("optional_host_permissions" in manifestJson).toBe(false);

    for (const [name, src] of Object.entries({
      markdownExportSrc,
      overlaySrc,
      popupSrc,
    })) {
      expect(src, `${name} eval`).not.toMatch(/\beval\s*\(/);
      expect(src, `${name} new Function`).not.toMatch(/new\s+Function\s*\(/);
      expect(src, `${name} innerHTML sink`).not.toMatch(
        /\.\s*(?:innerHTML|outerHTML|insertAdjacentHTML)\b/
      );
    }

    // popup.html loads module script externally with zero inline JS code
    expect(popupHtmlSrc).toContain('<script type="module" src="popup.js"></script>');
    expect(popupHtmlSrc).not.toMatch(/<script[^>]*>[\s\S]*\S[\s\S]*<\/script>/i);
  });
});
