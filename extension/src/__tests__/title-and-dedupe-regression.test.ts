import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearMemoryCacheForTests,
  handleBatchRatings,
  handleRateTweet,
  handleRuntimeMessage,
  QUEUE_STORAGE_KEY,
  SETTINGS_KEY,
} from "../background";
import { computeRatingCardLayout } from "../card-image";
import {
  clearContentStateForTests,
  renderBarContent,
  scanFeed,
  setContentSettingsForTests,
  setupFeedObservers,
} from "../content";
import {
  extractFeedArticleMeta,
  extractPrimaryArticleTitle,
  extractVisibleText,
  resolveInlineBarMountPoint,
} from "../dom-utils";
import { showFloatingRatingCard } from "../overlay";
import { renderQueueItemsDom } from "../popup";
import {
  DEFAULT_SETTINGS,
  type FeedArticleCandidate,
  type QueueItem,
  type RatingRecord,
  type RuntimeResponse,
} from "../types";

type Rect = {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
};

const rect = (top: number, left: number, height: number, width: number): Rect => ({
  top,
  left,
  bottom: top + height,
  right: left + width,
  width,
  height,
});

const IN_VIEW = rect(100, 20, 240, 600);

/**
 * Full-featured DOM mock supporting insertBefore, remove, removeChild,
 * nextElementSibling, class/attribute/descendant CSS selectors, closed Shadow DOM,
 * Range.getClientRects, and computed styles.
 */
class RichNode {
  nodeType: number;
  tagName: string;
  attributes = new Map<string, string>();
  childNodes: RichNode[] = [];
  parentElement: RichNode | null = null;
  style: Record<string, string> = {};
  listeners = new Map<string, Array<(e: unknown) => unknown>>();
  hidden = false;
  id = "";
  type = "";
  title = "";
  disabled = false;
  isConnected = true;
  rect: Rect | null = IN_VIEW;
  lineRects?: Rect[];
  shadowRoot: RichNode | null = null;
  _closedShadow: RichNode | null = null;
  private _text: string;

  constructor(tag: string, nodeType = 1, text = "") {
    this.tagName = tag.toUpperCase();
    this.nodeType = nodeType;
    this._text = text;
  }

  get className(): string {
    return this.attributes.get("class") ?? "";
  }

  set className(val: string) {
    this.attributes.set("class", val);
  }

  get children(): RichNode[] {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }

  get nextElementSibling(): RichNode | null {
    if (!this.parentElement) return null;
    const siblings = this.parentElement.children;
    const idx = siblings.indexOf(this);
    return idx >= 0 && idx + 1 < siblings.length ? siblings[idx + 1] : null;
  }

  get textContent(): string {
    if (this.nodeType === 3) return this._text;
    return this._text + this.childNodes.map((c) => c.textContent).join("");
  }

  set textContent(v: string) {
    this._text = String(v);
    this.childNodes = [];
  }

  setAttribute(k: string, v: string) {
    this.attributes.set(k, v);
    if (k === "id") this.id = v;
  }

  getAttribute(k: string): string | null {
    if (k === "id" && this.id) return this.id;
    return this.attributes.get(k) ?? null;
  }

  removeAttribute(k: string) {
    this.attributes.delete(k);
  }

  hasAttribute(k: string): boolean {
    return this.attributes.has(k);
  }

  getBoundingClientRect() {
    return this.rect ?? undefined;
  }

  private detachFromParent() {
    if (!this.parentElement) return;
    const idx = this.parentElement.childNodes.indexOf(this);
    if (idx >= 0) this.parentElement.childNodes.splice(idx, 1);
    this.parentElement = null;
  }

  private markConnected(connected: boolean) {
    this.isConnected = connected;
    for (const c of this.childNodes) c.markConnected(connected);
  }

  appendChild(child: RichNode): RichNode {
    child.detachFromParent();
    child.parentElement = this;
    child.markConnected(this.isConnected);
    this.childNodes.push(child);
    return child;
  }

  insertBefore(child: RichNode, ref: RichNode | null): RichNode {
    child.detachFromParent();
    child.parentElement = this;
    child.markConnected(this.isConnected);
    if (!ref) {
      this.childNodes.push(child);
      return child;
    }
    const idx = this.childNodes.indexOf(ref);
    if (idx >= 0) {
      this.childNodes.splice(idx, 0, child);
    } else {
      this.childNodes.push(child);
    }
    return child;
  }

  removeChild(child: RichNode): RichNode {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentElement = null;
      child.markConnected(false);
    }
    return child;
  }

  remove() {
    if (this.parentElement) {
      this.parentElement.removeChild(this);
    } else {
      this.markConnected(false);
    }
  }

  replaceChildren(...nodes: RichNode[]) {
    for (const c of this.childNodes) {
      c.parentElement = null;
      c.markConnected(false);
    }
    this.childNodes = [];
    for (const n of nodes) this.appendChild(n);
  }

  addEventListener(type: string, cb: (e: unknown) => unknown) {
    const list = this.listeners.get(type) ?? [];
    list.push(cb);
    this.listeners.set(type, list);
  }

  async dispatchClick(isTrusted = true) {
    for (const cb of this.listeners.get("click") ?? []) {
      await cb({ isTrusted, stopPropagation: vi.fn() });
    }
  }

  attachShadow(init: { mode: "open" | "closed" }): RichNode {
    if (this._closedShadow) {
      throw new Error("Shadow root already attached");
    }
    const root = new RichNode("#SHADOW-ROOT", 11);
    this._closedShadow = root;
    this.shadowRoot = init.mode === "open" ? root : null;
    return root;
  }

  private matchesSimple(sel: string): boolean {
    let rest = sel.trim();
    if (!rest) return false;

    const tagMatch = rest.match(/^([a-zA-Z0-9]+)/);
    if (tagMatch) {
      if (this.tagName !== tagMatch[1].toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }

    const classRegex = /\.([A-Za-z0-9_-]+)/g;
    let cm: RegExpExecArray | null;
    while ((cm = classRegex.exec(rest)) !== null) {
      const classes = this.className.split(/\s+/).filter(Boolean);
      if (!classes.includes(cm[1])) return false;
    }

    const attrRegex = /\[([^\]=*]+)(\*)?="([^"]*)"\]/g;
    let am: RegExpExecArray | null;
    while ((am = attrRegex.exec(rest)) !== null) {
      const [, attrName, isContains, expected] = am;
      const actual = this.getAttribute(attrName);
      if (actual === null) return false;
      if (isContains === "*") {
        if (!actual.includes(expected)) return false;
      } else if (actual !== expected) {
        return false;
      }
    }
    return true;
  }

  private matchesChain(chain: string, scopeRoot: RichNode): boolean {
    const parts = chain.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return false;
    if (!this.matchesSimple(parts[parts.length - 1])) return false;
    let idx = parts.length - 2;
    let cur = this.parentElement;
    while (idx >= 0 && cur) {
      if (cur.matchesSimple(parts[idx])) idx -= 1;
      if (cur === scopeRoot) break;
      cur = cur.parentElement;
    }
    return idx < 0;
  }

  querySelectorAll(selectorList: string): RichNode[] {
    const selectors = selectorList
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const out: RichNode[] = [];
    const walk = (n: RichNode) => {
      for (const c of n.children) {
        if (selectors.some((sel) => c.matchesChain(sel, this))) {
          out.push(c);
        }
        walk(c);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selectorList: string): RichNode | null {
    return this.querySelectorAll(selectorList)[0] ?? null;
  }
}

function el(
  tag: string,
  attrs: Record<string, string> = {},
  kids: Array<RichNode | string> = [],
  r: Rect | null = IN_VIEW
): RichNode {
  const node = new RichNode(tag);
  node.rect = r;
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else node.setAttribute(k, v);
  }
  for (const kid of kids) {
    if (typeof kid === "string") {
      const t = new RichNode("#text", 3, kid);
      t.rect = r;
      node.appendChild(t);
    } else {
      node.appendChild(kid);
    }
  }
  return node;
}

function makeTextNode(text: string, lines: Rect[]): RichNode {
  const t = new RichNode("#text", 3, text);
  t.rect = lines[0] ?? null;
  t.lineRects = lines;
  return t;
}

function makeRating(
  tweetId: string,
  overrides: Partial<RatingRecord> = {}
): RatingRecord {
  return {
    tweet_id: tweetId,
    url: `https://x.com/KeoKeoZ/status/${tweetId}`,
    author_name: "K哥加载中...",
    author_handle: "KeoKeoZ",
    author_avatar: null,
    title: "抖音官方 CLI 完整实测与开发手册：6 小时过期、4 套时间戳坑、自建代码 AI 分身与 12 套多 Agent 指令",
    is_article: true,
    char_len: 16930,
    estimated_read_mins: 31,
    metrics: {
      likes: 12,
      bookmarks: 34,
      replies: 5,
      retweets: 3,
      views: 1958,
      char_len: 16930,
      estimated_read_mins: 31,
      bookmark_to_like_ratio: 2.83,
      reply_to_like_ratio: 0.42,
      engagement_rate_pct: 2.76,
    },
    scoring_version: 2,
    grade: "S",
    total_score: 93,
    breakdown: { content: 93, parts: { evidence: 38, density: 32, honesty: 23 } },
    penalties: [],
    penalty_total: 0,
    tags: ["一手实测", "开发手册"],
    verdict: "硬核 CLI 拆解，避坑参数极详尽。",
    unique_value: "直接看四套时间戳单位坑与权限清单。",
    model: "gemini-4-hydrogen",
    rated_at: "2026-12-05T04:00:00.000Z",
    expires_at: "2026-12-06T04:00:00.000Z",
    ...overrides,
  };
}

const origGlobals = {
  window: (globalThis as { window?: unknown }).window,
  document: (globalThis as { document?: unknown }).document,
  chrome: (globalThis as { chrome?: unknown }).chrome,
  getComputedStyle: (globalThis as { getComputedStyle?: unknown }).getComputedStyle,
  MutationObserver: (globalThis as { MutationObserver?: unknown }).MutationObserver,
};

function restoreGlobals() {
  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of Object.entries(origGlobals)) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
}

function installDomEnv(options: {
  pathname?: string;
  computed?: Map<unknown, Record<string, string>>;
} = {}) {
  const computed = options.computed ?? new Map<unknown, Record<string, string>>();
  const body = new RichNode("body");
  body.rect = rect(0, 0, 800, 1280);

  (globalThis as { window?: unknown }).window = {
    innerWidth: 1280,
    innerHeight: 800,
    location: { pathname: options.pathname ?? "/home" },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  (globalThis as { getComputedStyle?: unknown }).getComputedStyle = (node: unknown) => ({
    display: "block",
    visibility: "visible",
    opacity: "1",
    ...computed.get(node),
  });
  (globalThis as { document?: unknown }).document = {
    body,
    documentElement: body,
    createElement: (tag: string) => new RichNode(tag),
    createTextNode: (text: string) => new RichNode("#text", 3, text),
    getElementById: (id: string) => body.querySelectorAll("*").find((n) => n.id === id) ?? null,
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
    querySelector: (sel: string) => body.querySelector(sel),
    createRange: () => {
      let target: RichNode | null = null;
      const lines = () => target?.lineRects ?? (target?.rect ? [target.rect] : []);
      return {
        selectNodeContents: (n: RichNode) => {
          target = n;
        },
        getClientRects: () => lines(),
        getBoundingClientRect: () => {
          const ls = lines();
          if (ls.length === 0) return undefined;
          const top = Math.min(...ls.map((l) => l.top));
          const bottom = Math.max(...ls.map((l) => l.bottom));
          const left = Math.min(...ls.map((l) => l.left));
          const right = Math.max(...ls.map((l) => l.right));
          return { top, bottom, left, right, width: right - left, height: bottom - top };
        },
        detach: () => undefined,
      };
    },
  };

  return { body, computed };
}

function makeChromeEnv() {
  const syncStore = new Map<string, unknown>([
    [SETTINGS_KEY, { ...DEFAULT_SETTINGS, autoCollectFromFeed: true }],
  ]);
  const localStore = new Map<string, unknown>();
  const area = (store: Map<string, unknown>) => ({
    get: vi.fn(async (key?: string | string[]) => {
      if (!key) return Object.fromEntries(store.entries());
      const keys = Array.isArray(key) ? key : [key];
      const out: Record<string, unknown> = {};
      for (const k of keys) if (store.has(k)) out[k] = store.get(k);
      return out;
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(items)) store.set(k, v);
    }),
    remove: vi.fn(async (key: string | string[]) => {
      for (const k of Array.isArray(key) ? key : [key]) store.delete(k);
    }),
  });
  const chromeMock = {
    storage: {
      sync: area(syncStore),
      local: { ...area(localStore), setAccessLevel: vi.fn(async () => undefined) },
      onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    action: {
      setBadgeText: vi.fn(async () => undefined),
      setBadgeBackgroundColor: vi.fn(async () => undefined),
      setBadgeTextColor: vi.fn(async () => undefined),
    },
    runtime: {
      id: "kbpceplfigpjpddnhflkjilflecghfnj",
      onInstalled: { addListener: vi.fn() },
      onStartup: { addListener: vi.fn() },
      onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
    },
  };
  (globalThis as { chrome?: unknown }).chrome = chromeMock;
  return { syncStore, localStore, chromeMock };
}

// ============================================================================
// BUG 1 REGRESSION SUITE: X Article Title Extraction, Merging & Display
// ============================================================================

describe("Bug 1 Regression: X Article title extraction across detail pages, feed cards, CJK/line-clamp CSS, queue merge, and UI views", () => {
  afterEach(() => {
    vi.useRealTimers();
    clearContentStateForTests();
    clearMemoryCacheForTests();
    restoreGlobals();
  });

  it("extracts title on X Article detail page with twitter-article-title, PingFang SC vertical glyph overhang, and -webkit-line-clamp", () => {
    const computed = new Map<unknown, Record<string, string>>();
    installDomEnv({ computed });

    const realTitle =
      "抖音官方 CLI 完整实测与开发手册：6 小时过期、4 套时间戳坑、自建代码 AI 分身与 12 套多 Agent 指令";

    // Case A: Detail page title with overflow:hidden and PingFang SC glyph box protruding 2.5px beyond line-height
    const titleText = makeTextNode(realTitle, [
      rect(117.5, 40, 29, 540), // top 117.5 vs container 120 (-2.5px overhang)
      rect(144, 40, 29, 540), // bottom 173 vs container 170 (+3px overhang)
    ]);
    const titleNode = el(
      "div",
      { "data-testid": "twitter-article-title" },
      [titleText],
      rect(120, 40, 50, 540)
    );
    computed.set(titleNode, { overflow: "hidden" });

    const detailArticle = el("article", {}, [
      el("div", { "data-testid": "User-Name" }, [
        el("span", {}, ["K哥加载中..."]),
        el("span", {}, ["@KeoKeoZ"]),
      ]),
      el("a", { href: "/KeoKeoZ/status/2128895411868123285" }, [el("time", {}, ["1h"])]),
      el("div", { "data-testid": "tweetText" }, [
        "抖音官方都出CLI了，小红书啥时候下场呢 https://t.co/iVqu3I4Kf3",
      ]),
      el("div", { "data-testid": "twitterArticleReadView" }, [
        titleNode,
        el("div", { "data-testid": "twitterArticleRichTextView" }, [
          el("h1", {}, ["正文里的二级标题不应抢占文章标题"]),
        ]),
      ]),
    ]);

    const meta = extractFeedArticleMeta(detailArticle as unknown as Element);
    expect(meta?.titleOrExcerpt).toBe(realTitle);
    expect(meta?.authorHandle).toBe("KeoKeoZ");
    expect(meta?.authorName).toBe("K哥加载中...");

    // Case B: Feed card title clamped with -webkit-line-clamp: 2 + text-overflow: ellipsis + overflow: hidden
    const clampedText = makeTextNode(realTitle, [
      rect(200, 40, 24, 520),
      rect(224, 40, 24, 520),
      rect(248, 40, 24, 300), // 3rd line clamped inside the 48px container, still within viewport
    ]);
    const clampedTitle = el(
      "div",
      { "data-testid": "article-title" },
      [clampedText],
      rect(200, 40, 48, 520)
    );
    computed.set(clampedTitle, {
      overflow: "hidden",
      textOverflow: "ellipsis",
      webkitLineClamp: "2",
    });

    const clampedCard = el("article", {}, [
      el("a", { href: "/KeoKeoZ/status/2128895411868123285" }, [el("time", {}, ["1h"])]),
      el("div", { "data-testid": "article-cover" }, []),
      clampedTitle,
    ]);
    expect(extractPrimaryArticleTitle(clampedCard as unknown as Element)).toBe(realTitle);
  });

  it("extracts real title from feed X Article cards without data-testid='article-title', skipping Article badges, bare t.co URLs, and body h1", () => {
    installDomEnv();

    // Feed card with card.wrapper + article-cover + "Article" badge + dir="auto" title (no article-title testid)
    const feedCard = el("article", {}, [
      el("a", { href: "/KeoKeoZ/status/2128895411868123285" }, [el("time", {}, ["2h"])]),
      el("div", { "data-testid": "tweetText" }, ["https://t.co/iVqu3I4Kf3"]),
      el("div", { "data-testid": "card.wrapper" }, [
        el("div", { "data-testid": "article-cover" }, []),
        el("div", { "data-testid": "card.layoutLarge.detail" }, [
          el("div", { dir: "auto" }, ["Article"]),
          el("div", { dir: "auto" }, [
            el("span", {}, ["从零拆解多 Agent 工作流：真实账单与踩坑全记录"]),
          ]),
          el("div", { dir: "auto" }, ["正文预览第一段..."]),
        ]),
      ]),
    ]);
    expect(extractPrimaryArticleTitle(feedCard as unknown as Element)).toBe(
      "从零拆解多 Agent 工作流：真实账单与踩坑全记录"
    );

    // Feed card with clickable <div role="link"> enclosing article-cover-image + bare x.com/i/article link in tweetText
    const coverLinkCard = el("article", {}, [
      el("a", { href: "/author_a/status/2128895411868123299" }, [el("time", {}, ["3h"])]),
      el("div", { "data-testid": "tweetText" }, [
        "https://x.com/i/article/2128888447733792771",
      ]),
      el("div", { role: "link" }, [
        el("div", { "data-testid": "article-cover-image" }, []),
        el("span", {}, ["文章"]),
        el("div", { dir: "auto" }, ["全链路排查浏览器插件 DOM 渲染问题实战"]),
      ]),
    ]);
    expect(extractPrimaryArticleTitle(coverLinkCard as unknown as Element)).toBe(
      "全链路排查浏览器插件 DOM 渲染问题实战"
    );

    // Detail page where title is a plain dir="auto" inside twitterArticleReadView and body has an <h1>
    const bodyH1Article = el("article", {}, [
      el("a", { href: "/author_b/status/2128895411868123300" }, [el("time", {}, ["4h"])]),
      el("div", { "data-testid": "twitterArticleReadView" }, [
        el("div", { dir: "auto" }, ["真正的主文章标题"]),
        el("div", { "data-testid": "twitterArticleRichTextView" }, [
          el("h1", {}, ["第一章：正文小标题"]),
        ]),
      ]),
    ]);
    expect(extractPrimaryArticleTitle(bodyH1Article as unknown as Element)).toBe(
      "真正的主文章标题"
    );

    // Graceful fallback when tweetText is ONLY a bare t.co short link and card has no title
    const bareUrlOnly = el("article", {}, [
      el("a", { href: "/author_c/status/2128895411868123301" }, [el("time", {}, ["5h"])]),
      el("div", { "data-testid": "article-cover" }, []),
      el("div", { "data-testid": "tweetText" }, ["https://t.co/shortlink123"]),
    ]);
    expect(extractPrimaryArticleTitle(bareUrlOnly as unknown as Element)).toBe("X 长文");
  });

  it("preserves real titles during queue merge and backfills generic 'X 长文' when hydrated or rated", async () => {
    const { localStore } = makeChromeEnv();
    const tweetId = "2128895411868123285";
    const realTitle =
      "抖音官方 CLI 完整实测与开发手册：6 小时过期、4 套时间戳坑、自建代码 AI 分身与 12 套多 Agent 指令";

    // 1. Enqueue with real title first
    const goodCandidate: FeedArticleCandidate = {
      tweetId,
      kind: "article",
      authorName: "K哥加载中...",
      authorHandle: "KeoKeoZ",
      titleOrExcerpt: realTitle,
      likes: 12,
      bookmarks: 34,
      url: `https://x.com/i/web/status/${tweetId}`,
    };
    await handleRuntimeMessage({ type: "ENQUEUE_FEED_ARTICLES", items: [goodCandidate] });

    // 2. Re-enqueue from fallback / incomplete card with generic "X 长文" and null metrics -> MUST NOT overwrite real title
    const fallbackCandidate: FeedArticleCandidate = {
      tweetId,
      kind: "article",
      authorName: "X 用户",
      authorHandle: "",
      titleOrExcerpt: "X 长文",
      likes: null,
      bookmarks: null,
      url: `https://x.com/i/web/status/${tweetId}`,
    };
    const merged = await handleRuntimeMessage({
      type: "ENQUEUE_FEED_ARTICLES",
      items: [fallbackCandidate],
    });
    expect(merged.ok).toBe(true);
    if (merged.ok && "items" in merged) {
      expect(merged.items[0]?.titleOrExcerpt).toBe(realTitle);
      expect(merged.items[0]?.authorName).toBe("K哥加载中...");
      expect(merged.items[0]?.authorHandle).toBe("KeoKeoZ");
      expect(merged.items[0]?.likes).toBe(12);
      expect(merged.items[0]?.bookmarks).toBe(34);
    }

    // 3. Item enqueued with generic "X 长文" gets backfilled with real rating.title on BATCH_RATINGS
    const id2 = "2128895411868123290";
    await handleRuntimeMessage({
      type: "ENQUEUE_FEED_ARTICLES",
      items: [
        {
          tweetId: id2,
          kind: "article",
          authorName: "X 用户",
          authorHandle: "",
          titleOrExcerpt: "X 长文",
          likes: null,
          bookmarks: null,
          url: `https://x.com/i/web/status/${id2}`,
        },
      ],
    });

    const rating2 = makeRating(id2, { title: "后端缓存回填的真实长文标题" });
    const batchFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ratings: { [id2]: rating2 } }),
    }));
    await handleBatchRatings([id2], batchFetch as unknown as typeof fetch);

    const stored = localStore.get(QUEUE_STORAGE_KEY) as { items: QueueItem[] };
    const item2 = stored.items.find((i) => i.tweetId === id2);
    expect(item2?.status).toBe("rated");
    expect(item2?.titleOrExcerpt).toBe("后端缓存回填的真实长文标题");
    expect(item2?.authorHandle).toBe("KeoKeoZ");
    expect(item2?.authorName).toBe("K哥加载中...");

    // Also check handleRateTweet backfills generic title
    const id3 = "2128895411868123291";
    await handleRuntimeMessage({
      type: "ENQUEUE_FEED_ARTICLES",
      items: [
        {
          tweetId: id3,
          kind: "article",
          authorName: "X 用户",
          authorHandle: "",
          titleOrExcerpt: "X 长文",
          likes: null,
          bookmarks: null,
          url: `https://x.com/i/web/status/${id3}`,
        },
      ],
    });
    const rateFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        cached: false,
        rating: makeRating(id3, { title: "实时评级回填的真实长文标题" }),
      }),
    }));
    await handleRateTweet(id3, rateFetch as unknown as typeof fetch);
    const storedAfterRate = localStore.get(QUEUE_STORAGE_KEY) as { items: QueueItem[] };
    expect(
      storedAfterRate.items.find((i) => i.tweetId === id3)?.titleOrExcerpt
    ).toBe("实时评级回填的真实长文标题");
  });

  it("upgrades a generic 'X 长文' candidate in content.ts once the real title hydrates in DOM", async () => {
    vi.useFakeTimers();
    const { body } = installDomEnv();
    const tweetId = "2128895411868123285";
    const sentMessages: unknown[] = [];

    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        lastError: undefined,
        sendMessage: vi.fn((req: { type: string }, cb: (res: RuntimeResponse) => void) => {
          sentMessages.push(req);
          if (req.type === "GET_SETTINGS") {
            cb({ ok: true, settings: { ...DEFAULT_SETTINGS, hasByokKey: true } });
            return;
          }
          cb({
            ok: true,
            items: [],
            summary: { total: 1, pending: 1, rated: 0 },
            addedCount: 1,
          });
        }),
      },
    };

    const article = el("article", {}, [
      el("a", { href: `/KeoKeoZ/status/${tweetId}` }, [el("time", {}, ["1m"])]),
      el("div", { "data-testid": "article-cover" }, []),
    ]);
    body.appendChild(article);

    setContentSettingsForTests({ autoCollectFromFeed: true, hasByokKey: true });
    scanFeed();
    await vi.advanceTimersByTimeAsync(500);

    // First scan had no title yet -> collected with fallback "X 长文"
    const enqueues1 = sentMessages.filter(
      (m) => (m as { type: string }).type === "ENQUEUE_FEED_ARTICLES"
    );
    expect(enqueues1).toHaveLength(1);
    expect((enqueues1[0] as { items: FeedArticleCandidate[] }).items[0]?.titleOrExcerpt).toBe(
      "X 长文"
    );

    // Now X hydrates the title element inside the already-mounted article
    article.appendChild(
      el("div", { "data-testid": "twitter-article-title" }, ["水合完成后的真实 X 长文标题"])
    );
    scanFeed();
    await vi.advanceTimersByTimeAsync(500);

    // Second scan upgrades title ONCE; third scan does NOT spam enqueue again
    scanFeed();
    await vi.advanceTimersByTimeAsync(500);

    const enqueuesAfter = sentMessages.filter(
      (m) => (m as { type: string }).type === "ENQUEUE_FEED_ARTICLES"
    );
    expect(enqueuesAfter).toHaveLength(2);
    expect(
      (enqueuesAfter[1] as { items: FeedArticleCandidate[] }).items[0]?.titleOrExcerpt
    ).toBe("水合完成后的真实 X 长文标题");
  });

  it("renders article titles cleanly across popup queue, floating overlay card, and 2x PNG card layout (with graceful fallback)", () => {
    const { body } = installDomEnv();
    const tweetId = "2128895411868123285";
    const fullTitle =
      "抖音官方 CLI 完整实测与开发手册：6 小时过期、4 套时间戳坑、自建代码 AI 分身与 12 套多 Agent 指令";
    const rating = makeRating(tweetId, { title: fullTitle });

    // 1. Popup queue list: pending real title + rated real title + rated with generic rating.title falling back to item title
    const queueContainer = new RichNode("div");
    const items: QueueItem[] = [
      {
        tweetId,
        kind: "article",
        authorName: "K哥加载中...",
        authorHandle: "KeoKeoZ",
        titleOrExcerpt: fullTitle,
        likes: 12,
        bookmarks: 34,
        url: `https://x.com/i/web/status/${tweetId}`,
        discoveredAt: "2026-12-05T04:00:00.000Z",
        status: "pending",
      },
      {
        tweetId: "2128895411868123286",
        kind: "article",
        authorName: "K哥加载中...",
        authorHandle: "KeoKeoZ",
        titleOrExcerpt: "X 长文",
        likes: null,
        bookmarks: null,
        url: "https://x.com/i/web/status/2128895411868123286",
        discoveredAt: "2026-12-05T03:00:00.000Z",
        status: "rated",
        rating: makeRating("2128895411868123286", { title: "已评级真实标题" }),
      },
      {
        tweetId: "2128895411868123287",
        kind: "article",
        authorName: "Author",
        authorHandle: "author",
        titleOrExcerpt: "前端采到的真实标题",
        likes: null,
        bookmarks: null,
        url: "https://x.com/i/web/status/2128895411868123287",
        discoveredAt: "2026-12-05T02:00:00.000Z",
        status: "rated",
        rating: makeRating("2128895411868123287", { title: "无标题 X 长文" }),
      },
    ];
    renderQueueItemsDom(queueContainer as unknown as HTMLElement, {
      items,
      apiBaseUrl: DEFAULT_SETTINGS.apiBaseUrl,
      activeRatingId: null,
      isBatchRunning: false,
      itemErrors: new Map(),
      onRateSingle: vi.fn(),
      onDismiss: vi.fn(),
      onRemove: vi.fn(),
      onOpenUrl: vi.fn(),
      onInvalidUrl: vi.fn(),
    });
    const renderedTitles = queueContainer.querySelectorAll(".q-title").map((n) => n.textContent);
    expect(renderedTitles).toEqual([fullTitle, "已评级真实标题", "前端采到的真实标题"]);
    expect(queueContainer.querySelectorAll(".q-title")[0]?.title).toBe(fullTitle);

    // 2. Floating overlay card
    const host = showFloatingRatingCard(rating, DEFAULT_SETTINGS, {
      cached: true,
      container: body as unknown as HTMLElement,
    }) as unknown as RichNode;
    const overlayTitle = host._closedShadow?.querySelector(".title");
    expect(overlayTitle?.textContent).toBe(`@KeoKeoZ｜${fullTitle}`);
    expect(overlayTitle?.title).toBe(fullTitle);

    // 3. 2x PNG rating card layout
    const layout = computeRatingCardLayout(rating, (t) => Array.from(t).length * 10);
    expect(layout.title.lines.join("")).toContain("@KeoKeoZ｜抖音官方 CLI");

    // 4. Graceful fallback when rating.title is blank
    const blankLayout = computeRatingCardLayout(
      makeRating(tweetId, { title: "   " }),
      (t) => Array.from(t).length * 10
    );
    expect(blankLayout.title.lines.join("")).toContain("无标题 X 长文");
  });

  it("extractVisibleText still rejects genuinely clipped/off-screen text while keeping CJK overhang within 4px", () => {
    const computed = new Map<unknown, Record<string, string>>();
    installDomEnv({ computed });

    const scroller = el("div", {}, [], rect(100, 10, 40, 300));
    computed.set(scroller, { overflow: "hidden" });
    const inner = el(
      "div",
      {},
      [
        makeTextNode("完全可见", [rect(105, 10, 20, 100)]),
        makeTextNode("被裁切掉的隐藏行", [rect(105, 10, 20, 100), rect(150, 10, 20, 100)]),
      ],
      rect(100, 10, 100, 300)
    );
    scroller.appendChild(inner);
    expect(extractVisibleText(inner as unknown as Element)).toBe("完全可见");
  });
});

// ============================================================================
// BUG 2 REGRESSION SUITE: Strictly 1 Inline Bar per Article Under All Races
// ============================================================================

describe("Bug 2 Regression: strictly 1 inline badge/action bar per X Article under all DOM/observer/async conditions", () => {
  afterEach(() => {
    vi.useRealTimers();
    clearContentStateForTests();
    clearMemoryCacheForTests();
    restoreGlobals();
  });

  function countInlineBars(root: RichNode): number {
    return root.querySelectorAll(".x-worthread-inline-bar").length;
  }

  function makeArticleWithActionBar(tweetId: string, title = "抖音官方 CLI 完整实测与开发手册") {
    const actionBar = el("div", { role: "group" }, [
      el("button", { "data-testid": "reply" }, ["9"]),
      el("button", { "data-testid": "like" }, ["6"]),
      el("button", { "data-testid": "bookmark" }, ["1"]),
    ]);
    const headerWrap = el("div", {}, [
      el("div", { "data-testid": "twitter-article-title" }, [title]),
      actionBar,
    ]);
    const article = el("article", { "data-testid": "tweet" }, [
      el("a", { href: `/KeoKeoZ/status/${tweetId}` }, [el("time", {}, ["1h"])]),
      el("div", { "data-testid": "twitterArticleReadView" }, [headerWrap]),
    ]);
    return { article, headerWrap, actionBar };
  }

  it("picks the primary engagement [role='group'] when multiple [role='group'] candidates exist (quoted tweet + media group + engagement bar)", () => {
    installDomEnv();
    const quotedGroup = el("div", { role: "group" }, [
      el("button", { "data-testid": "like" }, ["1"]),
    ]);
    const mediaGroup = el("div", { role: "group" }, [el("img", {}, [])]);
    const engagementGroup = el("div", { role: "group" }, [
      el("button", { "data-testid": "like" }, ["6"]),
      el("button", { "data-testid": "bookmark" }, ["1"]),
    ]);

    const article = el("article", {}, [
      el("div", { "data-testid": "quoteTweet" }, [quotedGroup]),
      el("div", {}, [mediaGroup]),
      el("div", {}, [engagementGroup]),
    ]);

    const mount = resolveInlineBarMountPoint(article as unknown as Element);
    expect(mount.before).toBe(engagementGroup);
    expect(mount.parent).toBe(engagementGroup.parentElement);
  });

  it("mounts strictly 1 bar when nested <article> elements or two <article> wrappers inside cellInnerDiv / detail page share the same tweetId", () => {
    const { body } = installDomEnv({
      pathname: "/KeoKeoZ/status/2128895411868123285",
    });
    const tweetId = "2128895411868123285";

    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        lastError: undefined,
        sendMessage: vi.fn((_req: unknown, cb: (res: RuntimeResponse) => void) => {
          cb({ ok: true, ratings: {} });
        }),
      },
    };
    setContentSettingsForTests({ autoCollectFromFeed: false, hasByokKey: true });

    // Case 1: Nested <article> sharing the exact same actionBar under the title
    const actionBar = el("div", { role: "group" }, [
      el("button", { "data-testid": "like" }, ["6"]),
    ]);
    const innerArticle = el("article", {}, [
      el("a", { href: `/KeoKeoZ/status/${tweetId}` }, [el("time", {}, ["1h"])]),
      el("div", { "data-testid": "twitter-article-title" }, ["抖音官方 CLI 完整实测"]),
      actionBar,
    ]);
    const outerArticle = el("article", {}, [
      el("a", { href: `/KeoKeoZ/status/${tweetId}` }, [el("time", {}, ["1h"])]),
      el("div", { "data-testid": "article-cover" }, []),
      innerArticle,
    ]);
    const cell = el("div", { "data-testid": "cellInnerDiv" }, [outerArticle]);
    body.appendChild(cell);

    scanFeed();
    scanFeed();
    expect(countInlineBars(body)).toBe(1);
    expect(actionBar.parentElement?.querySelectorAll(".x-worthread-inline-bar")).toHaveLength(1);

    // Case 2: Second sibling <article> rendered for the same tweetId on the same detail page
    const { article: siblingArticle } = makeArticleWithActionBar(tweetId);
    body.appendChild(siblingArticle);
    scanFeed();
    expect(countInlineBars(body)).toBe(1);
  });

  it("remains strictly 1 bar across React attribute stripping, SPA re-entry, repeated MutationObserver firing, and ignores own UI mutations", async () => {
    vi.useFakeTimers();
    const { body } = installDomEnv({ pathname: "/KeoKeoZ/status/2128895411868123285" });
    const tweetId = "2128895411868123285";

    const moHolder: { cb: ((records: MutationRecord[]) => void) | null } = { cb: null };
    (globalThis as { MutationObserver?: unknown }).MutationObserver = class {
      constructor(cb: (records: MutationRecord[]) => void) {
        moHolder.cb = cb;
      }
      observe() {}
      disconnect() {}
    };

    const sendMessageMock = vi.fn((req: { type: string }, cb: (res: RuntimeResponse) => void) => {
      if (req.type === "GET_SETTINGS") {
        cb({ ok: true, settings: { ...DEFAULT_SETTINGS, hasByokKey: true } });
        return;
      }
      cb({ ok: true, ratings: {} });
    });
    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        lastError: undefined,
        sendMessage: sendMessageMock,
        onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      storage: { onChanged: { addListener: vi.fn(), removeListener: vi.fn() } },
    };

    const { article, headerWrap } = makeArticleWithActionBar(tweetId);
    body.appendChild(article);

    setContentSettingsForTests({ autoCollectFromFeed: false, hasByokKey: true });
    const cleanup = setupFeedObservers();
    scanFeed();
    expect(countInlineBars(headerWrap)).toBe(1);

    // 1. React strips data-x-worthread-id attribute on re-render / SPA hydration
    article.removeAttribute("data-x-worthread-id");
    moHolder.cb?.([
      {
        type: "childList",
        addedNodes: [el("div")] as unknown as NodeList,
        removedNodes: [] as unknown as NodeList,
      } as MutationRecord,
    ]);
    await vi.advanceTimersByTimeAsync(400);
    expect(countInlineBars(headerWrap)).toBe(1);
    expect(countInlineBars(body)).toBe(1);

    // 2. Mutations caused ONLY by our own inline bar or overlay host must NOT schedule another scan
    const bar = headerWrap.querySelector(".x-worthread-inline-bar")!;
    const qsaSpy = vi.spyOn(document, "querySelectorAll");
    moHolder.cb?.([
      {
        type: "childList",
        addedNodes: [bar] as unknown as NodeList,
        removedNodes: [] as unknown as NodeList,
      } as MutationRecord,
    ]);
    await vi.advanceTimersByTimeAsync(500);
    expect(qsaSpy).not.toHaveBeenCalled();
    qsaSpy.mockRestore();

    // 3. SPA route re-entry: another call to scanFeed after DOM re-attach
    scanFeed();
    scanFeed();
    expect(countInlineBars(body)).toBe(1);

    cleanup();
  });

  it("cleans up pre-existing stale/unowned duplicate bars in DOM and keeps strictly 1 owned bar", () => {
    const { body } = installDomEnv();
    const tweetId = "2128895411868123285";
    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        lastError: undefined,
        sendMessage: vi.fn((_req: unknown, cb: (res: RuntimeResponse) => void) => {
          cb({ ok: true, ratings: {} });
        }),
      },
    };
    setContentSettingsForTests({ autoCollectFromFeed: false, hasByokKey: true });

    const { article, headerWrap, actionBar } = makeArticleWithActionBar(tweetId);

    // Inject TWO pre-existing unowned/stale bars right before actionBar (simulating extension reload or DOM clone)
    const stale1 = el("div", { class: "x-worthread-inline-bar" }, []);
    const stale2 = el(
      "div",
      {
        class: "x-worthread-inline-bar",
        "data-x-worthread-bar": "1",
        "data-x-worthread-tweet-id": tweetId,
      },
      []
    );
    headerWrap.insertBefore(stale1, actionBar);
    headerWrap.insertBefore(stale2, actionBar);
    body.appendChild(article);

    expect(countInlineBars(headerWrap)).toBe(2);

    scanFeed();

    // Both stale bars must be removed and replaced by strictly 1 owned bar
    expect(countInlineBars(headerWrap)).toBe(1);
    expect(stale1.isConnected).toBe(false);
    expect(stale2.isConnected).toBe(false);
    const liveBar = headerWrap.querySelector(".x-worthread-inline-bar")!;
    expect(liveBar._closedShadow).not.toBeNull();
    expect(liveBar.nextElementSibling).toBe(actionBar);
  });

  it("updates the single bar in-place without duplicating when BATCH_RATINGS and live RATE_TWEET callbacks race concurrently", async () => {
    vi.useFakeTimers();
    const { body } = installDomEnv();
    const tweetId = "2128895411868123285";
    const rating93 = makeRating(tweetId, { grade: "S", total_score: 93 });

    let resolveBatch!: (res: RuntimeResponse) => void;
    let resolveRate!: (res: RuntimeResponse) => void;

    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        lastError: undefined,
        sendMessage: vi.fn((req: { type: string }, cb: (res: RuntimeResponse) => void) => {
          if (req.type === "GET_SETTINGS") {
            cb({ ok: true, settings: { ...DEFAULT_SETTINGS, hasByokKey: false } });
            return;
          }
          if (req.type === "BATCH_RATINGS") {
            resolveBatch = cb;
            return;
          }
          if (req.type === "RATE_TWEET") {
            resolveRate = cb;
            return;
          }
          cb({ ok: true, items: [], summary: { total: 0, pending: 0, rated: 0 } });
        }),
      },
    };

    const { article, headerWrap } = makeArticleWithActionBar(tweetId);
    body.appendChild(article);
    setContentSettingsForTests({ autoCollectFromFeed: false, hasByokKey: false });

    scanFeed();
    await vi.advanceTimersByTimeAsync(400); // fires BATCH_RATINGS (in flight)
    expect(countInlineBars(headerWrap)).toBe(1);

    // User clicks "避雷评级" while BATCH_RATINGS is still in flight
    const bar = headerWrap.querySelector(".x-worthread-inline-bar")!;
    const triggerBtn = bar._closedShadow!
      .querySelectorAll("button")
      .find((b) => b.id === "xw-trigger")!;
    const clickPromise = triggerBtn.dispatchClick(true);

    // Both callbacks settle back-to-back AND scanFeed runs concurrently
    resolveRate({ ok: true, cached: false, rating: rating93 });
    await clickPromise;
    resolveBatch({ ok: true, ratings: { [tweetId]: rating93 } });
    scanFeed();

    // Strictly 1 inline bar, updated in-place to S 必读 · 93 + 查看避雷卡
    expect(countInlineBars(headerWrap)).toBe(1);
    expect(countInlineBars(body)).toBe(1);
    const finalBar = headerWrap.querySelector(".x-worthread-inline-bar")!;
    expect(finalBar).toBe(bar);
    expect(finalBar._closedShadow?.textContent).toContain("S 必读 · 93");
    expect(finalBar._closedShadow?.textContent).toContain("查看避雷卡");

    // Re-rendering directly via renderBarContent also stays single-bar
    renderBarContent(finalBar as unknown as HTMLElement, tweetId, rating93);
    expect(countInlineBars(headerWrap)).toBe(1);
  });
});
