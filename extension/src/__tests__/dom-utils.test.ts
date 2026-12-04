import { afterEach, describe, expect, it } from "vitest";
import {
  computeLocalPreScreenHint,
  detectLongFormArticleNode,
  evaluateLocalTagFilter,
  extractFeedArticleMeta,
  extractPrimaryTweetId,
  extractTweetIdFromHref,
  extractVisibleText,
  formatCompactCount,
  isElementVisibleInViewport,
  parseCompactCount,
  parseTagListInput,
  readVisibleDomMetrics,
} from "../dom-utils";

/**
 * Lightweight mock Element tree supporting parentElement, getAttribute, textContent,
 * and basic CSS selectors used by dom-utils.ts.
 */
class MockEl {
  tagName: string;
  attributes: Map<string, string>;
  children: MockEl[] = [];
  parentElement: MockEl | null = null;
  hidden = false;
  style: Record<string, string> = {};
  rect: {
    top: number;
    bottom: number;
    left: number;
    right: number;
    width: number;
    height: number;
  } = { top: 100, bottom: 300, left: 10, right: 510, width: 500, height: 200 };
  private _ownText: string;

  constructor(
    tagName: string,
    attrs: Record<string, string> = {},
    ownText = "",
    children: MockEl[] = []
  ) {
    this.tagName = tagName.toUpperCase();
    this.attributes = new Map(Object.entries(attrs));
    this._ownText = ownText;
    for (const child of children) {
      this.append(child);
    }
  }

  append(child: MockEl): this {
    child.parentElement = this;
    this.children.push(child);
    return this;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  getBoundingClientRect() {
    return this.rect;
  }

  get textContent(): string {
    return this._ownText + this.children.map((c) => c.textContent).join("");
  }

  private matchesSimple(sel: string): boolean {
    const s = sel.trim();
    if (!s) return false;

    // Handle tag + optional attribute selectors, e.g. a[href*="/status/"], [data-testid="like"], h1
    let rest = s;
    const tagMatch = rest.match(/^([a-zA-Z0-9]+)/);
    if (tagMatch) {
      if (this.tagName !== tagMatch[1].toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }

    const attrRegex = /\[([^\]=*]+)(\*)?="([^"]*)"\]/g;
    let m: RegExpExecArray | null;
    while ((m = attrRegex.exec(rest)) !== null) {
      const [, attrName, isContains, expected] = m;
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

  private matchesSingleChain(chain: string, scopeRoot: MockEl): boolean {
    const parts = chain.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return false;
    if (!this.matchesSimple(parts[parts.length - 1])) return false;

    let idx = parts.length - 2;
    let cur = this.parentElement;
    while (idx >= 0 && cur) {
      if (cur.matchesSimple(parts[idx])) {
        idx -= 1;
      }
      if (cur === scopeRoot) break;
      cur = cur.parentElement;
    }
    return idx < 0;
  }

  querySelectorAll(selectorList: string): MockEl[] {
    const selectors = selectorList
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const out: MockEl[] = [];
    const walk = (node: MockEl) => {
      for (const child of node.children) {
        if (selectors.some((sel) => child.matchesSingleChain(sel, this))) {
          out.push(child);
        }
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selectorList: string): MockEl | null {
    return this.querySelectorAll(selectorList)[0] ?? null;
  }
}

const el = (
  tag: string,
  attrs: Record<string, string> = {},
  text = "",
  children: MockEl[] = []
) => new MockEl(tag, attrs, text, children);

describe("Extension DOM utilities", () => {
  it("extracts valid 15-22 digit tweet IDs from X status hrefs only", () => {
    expect(
      extractTweetIdFromHref("/leaf_sanren/status/2126661354790785099")
    ).toBe("2126661354790785099");
    expect(
      extractTweetIdFromHref("https://x.com/i/web/status/2127708844856119522?s=20")
    ).toBe("2127708844856119522");
    expect(extractTweetIdFromHref("/leaf_sanren/status/12345")).toBeNull();
    expect(extractTweetIdFromHref("/explore")).toBeNull();
  });

  it("parses compact English and Chinese engagement counts without false unit matches", () => {
    expect(parseCompactCount("703")).toBe(703);
    expect(parseCompactCount("1.5K")).toBe(1500);
    expect(parseCompactCount("2.1万")).toBe(21000);
    expect(parseCompactCount("1,566")).toBe(1566);
    expect(parseCompactCount("123 More")).toBe(123);
    expect(parseCompactCount("1.5K Likes. Like")).toBe(1500);
    expect(parseCompactCount("")).toBeNull();
    expect(formatCompactCount(1500)).toBe("1.5K");
    expect(formatCompactCount(21000)).toBe("2.1万");
    expect(formatCompactCount(703)).toBe("703");
  });

  it("computes local pre-screen bookmark/like hints", () => {
    expect(
      computeLocalPreScreenHint({
        likes: 100,
        bookmarks: 220,
        replies: 10,
        bookmarkToLikeRatio: 2.2,
      })
    ).toBe("高藏赞比 2.2x");
    expect(
      computeLocalPreScreenHint({
        likes: 5,
        bookmarks: 10,
        replies: 1,
        bookmarkToLikeRatio: 2.0,
      })
    ).toBeNull();
  });

  it("evaluates local followed and blocked topic tag filters", () => {
    expect(
      evaluateLocalTagFilter(["Colab", "GPU"], {
        followedTags: ["独立开发"],
        blockedTags: [],
      })
    ).toMatchObject({ outOfInterest: true, label: "非关注领域" });

    expect(
      evaluateLocalTagFilter(["灰区教程", "AI"], {
        followedTags: ["AI"],
        blockedTags: ["灰区"],
      })
    ).toMatchObject({ outOfInterest: true, label: "非关注领域（已屏蔽）" });

    expect(
      evaluateLocalTagFilter(["Colab", "AI"], {
        followedTags: ["AI"],
        blockedTags: ["币圈"],
      })
    ).toMatchObject({ outOfInterest: false, label: null });

    expect(parseTagListInput("AI，独立开发, 出海\nGPU")).toEqual([
      "AI",
      "独立开发",
      "出海",
      "GPU",
    ]);
  });

  it("prioritizes <time> ancestor status link so body links and quoted tweets never hijack primary tweetId", () => {
    // Case 1: Body has an earlier external status link AND a quoted tweet has a <time> link,
    // while primary tweet <time> appears later (like on a detail page or mixed card)
    const article = el("article", {}, "", [
      el("div", { "data-testid": "tweetText" }, "Check this out ", [
        el("a", { href: "/other_user/status/9999999999999999999" }, "link"),
      ]),
      el("div", { "data-testid": "quoteTweet" }, "", [
        el("a", { href: "/quoted_user/status/8888888888888888888" }, "", [
          el("time", { datetime: "2026-12-01T00:00:00Z" }, "1d"),
        ]),
      ]),
      el("div", {}, "", [
        el("a", { href: "/primary_author/status/2126661354790785099" }, "", [
          el("time", { datetime: "2026-12-03T01:00:00Z" }, "2h"),
        ]),
      ]),
    ]);

    const res = extractPrimaryTweetId(article as unknown as Element);
    expect(res.tweetId).toBe("2126661354790785099");

    // Case 2: Fallback when no <time> element exists: skips tweetText & quoteTweet links
    const noTimeArticle = el("article", {}, "", [
      el("div", { "data-testid": "tweetText" }, "", [
        el("a", { href: "/body_link/status/1111111111111111111" }, "external"),
      ]),
      el("div", { "data-testid": "quoteTweet" }, "", [
        el("a", { href: "/quoted/status/2222222222222222222" }, "quoted"),
      ]),
      el("a", { href: "/real_author/status/2126661354790785123" }, "permalink"),
    ]);

    expect(extractPrimaryTweetId(noTimeArticle as unknown as Element).tweetId).toBe(
      "2126661354790785123"
    );
  });

  it("detects only primary X Articles (feed cards & reading views) and ignores Blue-V long posts, quote-tweets of articles, and normal tweets", () => {
    // 1. Reading view / rich text view
    const xArticle = el("article", {}, "", [
      el("a", { href: "/alice/status/2126661354790785001" }, "", [
        el("time", {}, "1h"),
      ]),
      el("div", { "data-testid": "twitterArticleRichTextView" }, "Full article body"),
    ]);
    expect(detectLongFormArticleNode(xArticle as unknown as Element)).toEqual({
      isCandidate: true,
      kind: "article",
      tweetId: "2126661354790785001",
    });

    // 2. X Article link (/article/, /articles/, /i/article)
    const articleLink = el("article", {}, "", [
      el("a", { href: "/bob/status/2126661354790785002" }, "", [
        el("time", {}, "2h"),
      ]),
      el("a", { href: "/bob/article/2126661354790785002" }, "Read article"),
    ]);
    expect(detectLongFormArticleNode(articleLink as unknown as Element)).toEqual({
      isCandidate: true,
      kind: "article",
      tweetId: "2126661354790785002",
    });

    const articlesPluralLink = el("article", {}, "", [
      el("a", { href: "/bob/status/2126661354790785012" }, "", [
        el("time", {}, "2h"),
      ]),
      el("a", { href: "/bob/articles/2126661354790785012" }, "Read article"),
    ]);
    expect(detectLongFormArticleNode(articlesPluralLink as unknown as Element)).toEqual({
      isCandidate: true,
      kind: "article",
      tweetId: "2126661354790785012",
    });

    // 3. Primary X Article clickable card wrapped in <div role="link"> (NOT a quote tweet)
    const clickableCardArticle = el("article", {}, "", [
      el("div", { "data-testid": "User-Name" }, "", [
        el("span", {}, "Primary Author"),
        el("span", {}, "@primary_author"),
      ]),
      el("a", { href: "/primary_author/status/2126661354790785013" }, "", [
        el("time", {}, "1h"),
      ]),
      el("div", { role: "link", tabindex: "0" }, "", [
        el("div", { "data-testid": "article-cover" }),
        el("div", { "data-testid": "article-title" }, "Primary Clickable X Article"),
      ]),
    ]);
    expect(
      detectLongFormArticleNode(clickableCardArticle as unknown as Element)
    ).toEqual({
      isCandidate: true,
      kind: "article",
      tweetId: "2126661354790785013",
    });

    // 4. Blue-V long posts (Show more / 显示更多 / >=280 chars) MUST be rejected
    const showMoreZhPost = el("article", {}, "", [
      el("a", { href: "/carol/status/2126661354790785003" }, "", [
        el("time", {}, "3h"),
      ]),
      el("span", {}, "显示更多"),
    ]);
    expect(detectLongFormArticleNode(showMoreZhPost as unknown as Element)).toEqual({
      isCandidate: false,
      kind: null,
      tweetId: null,
    });

    const showMoreTestIdPost = el("article", {}, "", [
      el("a", { href: "/carol/status/2126661354790785014" }, "", [
        el("time", {}, "3h"),
      ]),
      el("div", { "data-testid": "tweet-text-show-more-link" }, "Show more"),
    ]);
    expect(detectLongFormArticleNode(showMoreTestIdPost as unknown as Element)).toEqual({
      isCandidate: false,
      kind: null,
      tweetId: null,
    });

    const longBodyPost = el("article", {}, "", [
      el("a", { href: "/dave/status/2126661354790785004" }, "", [
        el("time", {}, "4h"),
      ]),
      el("div", { "data-testid": "tweetText" }, "测".repeat(600)),
    ]);
    expect(detectLongFormArticleNode(longBodyPost as unknown as Element)).toEqual({
      isCandidate: false,
      kind: null,
      tweetId: null,
    });

    // 5. Normal tweet or long post QUOTING an X Article MUST NOT be treated as an X Article
    const quoteTweetWithTestId = el("article", {}, "", [
      el("a", { href: "/quoter/status/2126661354790785015" }, "", [
        el("time", {}, "10m"),
      ]),
      el("div", { "data-testid": "tweetText" }, "这篇长文写得太好了，强烈推荐！"),
      el("div", { "data-testid": "quoteTweet" }, "", [
        el("div", { "data-testid": "article-cover" }),
        el("div", { "data-testid": "article-title" }, "被引用长文标题"),
      ]),
    ]);
    expect(detectLongFormArticleNode(quoteTweetWithTestId as unknown as Element)).toEqual({
      isCandidate: false,
      kind: null,
      tweetId: null,
    });

    const quoteTweetRoleLink = el("article", {}, "", [
      el("a", { href: "/quoter2/status/2126661354790785016" }, "", [
        el("time", {}, "12m"),
      ]),
      el("div", { "data-testid": "tweetText" }, "转评一下这篇 X Article。".repeat(30)),
      el("div", { role: "link", tabindex: "0" }, "", [
        el("div", { "data-testid": "User-Name" }, "", [
          el("span", {}, "Original Author"),
          el("span", {}, "@orig_author"),
        ]),
        el("time", {}, "2h"),
        el("div", { "data-testid": "article-cover" }),
        el("div", { "data-testid": "twitter-article-title" }, "被引用长文"),
      ]),
    ]);
    expect(detectLongFormArticleNode(quoteTweetRoleLink as unknown as Element)).toEqual({
      isCandidate: false,
      kind: null,
      tweetId: null,
    });

    const nestedArticleQuote = el("article", {}, "", [
      el("a", { href: "/quoter3/status/2126661354790785017" }, "", [
        el("time", {}, "15m"),
      ]),
      el("article", {}, "", [
        el("div", { "data-testid": "twitterArticleReadView" }, "Quoted read view"),
      ]),
    ]);
    expect(detectLongFormArticleNode(nestedArticleQuote as unknown as Element)).toEqual({
      isCandidate: false,
      kind: null,
      tweetId: null,
    });

    // 6. Normal tweet pasting an article link inside tweetText or external blog /article/ link MUST NOT qualify
    const tweetWithArticleLinkInText = el("article", {}, "", [
      el("a", { href: "/sharer/status/2126661354790785018" }, "", [
        el("time", {}, "5m"),
      ]),
      el("div", { "data-testid": "tweetText" }, "推荐阅读 ", [
        el("a", { href: "https://x.com/other/article/9999999999999999999" }, "x.com/other/article/..."),
      ]),
    ]);
    expect(
      detectLongFormArticleNode(tweetWithArticleLinkInText as unknown as Element)
    ).toEqual({
      isCandidate: false,
      kind: null,
      tweetId: null,
    });

    const tweetWithExternalBlogLink = el("article", {}, "", [
      el("a", { href: "/blogger/status/2126661354790785019" }, "", [
        el("time", {}, "5m"),
      ]),
      el("a", { href: "https://medium.com/article/my-post" }, "External blog card"),
    ]);
    expect(
      detectLongFormArticleNode(tweetWithExternalBlogLink as unknown as Element)
    ).toEqual({
      isCandidate: false,
      kind: null,
      tweetId: null,
    });

    // 7. Short normal tweet
    const shortTweet = el("article", {}, "", [
      el("a", { href: "/eve/status/2126661354790785005" }, "", [
        el("time", {}, "5m"),
      ]),
      el("div", { "data-testid": "tweetText" }, "早安，今天天气不错"),
    ]);
    expect(detectLongFormArticleNode(shortTweet as unknown as Element)).toEqual({
      isCandidate: false,
      kind: null,
      tweetId: null,
    });
  });

  it("extracts local DOM metadata cleanly for primary X Articles, skipping quoted article titles & rejecting long posts", () => {
    const articleNode = el("article", {}, "", [
      el("div", { "data-testid": "User-Name" }, "", [
        el("span", {}, "KeoKeo"),
        el("span", {}, "@KeoKeoZ"),
      ]),
      el(
        "a",
        { href: "https://evil.com/spoof/status/2126661354790785099?ref=phish" },
        "",
        [el("time", {}, "3h")]
      ),
      el("div", { "data-testid": "quoteTweet" }, "", [
        el("div", { "data-testid": "article-title" }, "被引用长文标题不应劫持主帖"),
      ]),
      el("div", { "data-testid": "card.wrapper" }, "", [
        el("div", { "data-testid": "article-cover" }),
        el(
          "div",
          { "data-testid": "article-title" },
          "  深入解析 Chrome MV3   安全架构实践  "
        ),
      ]),
      el("div", { "data-testid": "tweetText" }, "这条推文正文不会被优先当标题"),
      el("button", { "data-testid": "like", "aria-label": "1.2K Likes. Like" }, "1.2K"),
      el(
        "button",
        { "data-testid": "bookmark", "aria-label": "2.4万 Bookmarks. Bookmark" },
        ""
      ),
    ]);

    const meta = extractFeedArticleMeta(articleNode as unknown as Element);
    expect(meta).toEqual({
      tweetId: "2126661354790785099",
      kind: "article",
      authorName: "KeoKeo",
      authorHandle: "KeoKeoZ",
      titleOrExcerpt: "深入解析 Chrome MV3 安全架构实践",
      likes: 1200,
      bookmarks: 24000,
      // Canonical URL strictly constructed from tweetId, NEVER trusting raw DOM href
      url: "https://x.com/i/web/status/2126661354790785099",
    });

    // Blue-V long post with Show more MUST NOT extract as a feed article candidate
    const longPostNode = el("article", {}, "", [
      el("a", { href: "/indie_dev/status/2126661354790785100" }, "", [
        el("time", {}, "1h"),
      ]),
      el("div", { "data-testid": "tweet-text-show-more-link" }, "Show more"),
      el(
        "div",
        { "data-testid": "tweetText" },
        `这是一篇非常长的复盘帖，${"包含大量细节和踩坑经验".repeat(20)}`
      ),
      el("button", { "data-testid": "like" }, "350"),
      el("button", { "data-testid": "bookmark" }, "700"),
    ]);

    expect(extractFeedArticleMeta(longPostNode as unknown as Element)).toBeNull();

    const metrics = readVisibleDomMetrics(longPostNode as unknown as Element);
    expect(metrics.bookmarkToLikeRatio).toBe(2);
  });
});

describe("BLOCK-2: isElementVisibleInViewport & visible-only text extraction", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalGetComputedStyle = (
    globalThis as { getComputedStyle?: unknown }
  ).getComputedStyle;

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
    if (originalGetComputedStyle === undefined) {
      delete (globalThis as { getComputedStyle?: unknown }).getComputedStyle;
    } else {
      (globalThis as { getComputedStyle?: unknown }).getComputedStyle =
        originalGetComputedStyle;
    }
  });

  function installViewport(
    innerWidth = 1280,
    innerHeight = 800,
    computedMap = new Map<unknown, Partial<CSSStyleDeclaration>>()
  ) {
    (globalThis as { window?: unknown }).window = {
      innerWidth,
      innerHeight,
    };
    (globalThis as { getComputedStyle?: unknown }).getComputedStyle = (
      node: unknown
    ) => {
      const override = computedMap.get(node);
      return {
        display: "block",
        visibility: "visible",
        opacity: "1",
        ...override,
      };
    };
  }

  it("returns true for visible in-viewport elements and false for offscreen, zero-size, or hidden self/ancestors", () => {
    const computedMap = new Map<unknown, Partial<CSSStyleDeclaration>>();
    installViewport(1280, 800, computedMap);

    const visible = el("article");
    visible.rect = {
      top: 120,
      bottom: 420,
      left: 50,
      right: 650,
      width: 600,
      height: 300,
    };
    expect(isElementVisibleInViewport(visible as unknown as Element)).toBe(true);

    // Offscreen below viewport (top >= innerHeight)
    const below = el("article");
    below.rect = {
      top: 850,
      bottom: 1100,
      left: 50,
      right: 650,
      width: 600,
      height: 250,
    };
    expect(isElementVisibleInViewport(below as unknown as Element)).toBe(false);

    // Offscreen above viewport (bottom <= 0)
    const above = el("article");
    above.rect = {
      top: -300,
      bottom: 0,
      left: 50,
      right: 650,
      width: 600,
      height: 300,
    };
    expect(isElementVisibleInViewport(above as unknown as Element)).toBe(false);

    // Offscreen horizontally (left >= innerWidth / right <= 0)
    const rightOff = el("article");
    rightOff.rect = {
      top: 100,
      bottom: 300,
      left: 1300,
      right: 1800,
      width: 500,
      height: 200,
    };
    expect(isElementVisibleInViewport(rightOff as unknown as Element)).toBe(false);

    const leftOff = el("article");
    leftOff.rect = {
      top: 100,
      bottom: 300,
      left: -500,
      right: 0,
      width: 500,
      height: 200,
    };
    expect(isElementVisibleInViewport(leftOff as unknown as Element)).toBe(false);

    // Zero dimensions
    const zeroW = el("article");
    zeroW.rect = { top: 100, bottom: 300, left: 50, right: 50, width: 0, height: 200 };
    expect(isElementVisibleInViewport(zeroW as unknown as Element)).toBe(false);

    const zeroH = el("article");
    zeroH.rect = { top: 100, bottom: 100, left: 50, right: 550, width: 500, height: 0 };
    expect(isElementVisibleInViewport(zeroH as unknown as Element)).toBe(false);

    // Self hidden via computed CSS: display:none, visibility:hidden/collapse, opacity:0
    for (const css of [
      { display: "none" },
      { visibility: "hidden" },
      { visibility: "collapse" },
      { opacity: "0" },
    ] as Array<Partial<CSSStyleDeclaration>>) {
      const node = el("article");
      computedMap.set(node, css);
      expect(isElementVisibleInViewport(node as unknown as Element)).toBe(false);
    }

    // Self hidden via hidden attribute, hidden property, and aria-hidden="true"
    const hiddenAttr = el("article", { hidden: "" });
    expect(isElementVisibleInViewport(hiddenAttr as unknown as Element)).toBe(false);

    const hiddenProp = el("article");
    hiddenProp.hidden = true;
    expect(isElementVisibleInViewport(hiddenProp as unknown as Element)).toBe(false);

    const ariaHidden = el("article", { "aria-hidden": "true" });
    expect(isElementVisibleInViewport(ariaHidden as unknown as Element)).toBe(false);

    // Ancestor hidden (display: none, hidden, aria-hidden="true", opacity: 0)
    const hiddenAncestorCss = el("div", {}, "", [el("article")]);
    computedMap.set(hiddenAncestorCss, { display: "none" });
    expect(
      isElementVisibleInViewport(
        hiddenAncestorCss.children[0] as unknown as Element
      )
    ).toBe(false);

    const hiddenAncestorAttr = el("section", { "aria-hidden": "true" }, "", [
      el("div", {}, "", [el("article")]),
    ]);
    expect(
      isElementVisibleInViewport(
        hiddenAncestorAttr.children[0].children[0] as unknown as Element
      )
    ).toBe(false);

    // Zero-dimension viewport returns false
    installViewport(0, 800, computedMap);
    expect(isElementVisibleInViewport(visible as unknown as Element)).toBe(false);
  });

  it("filters hidden and non-content descendant nodes during text & metadata extraction", () => {
    const computedMap = new Map<unknown, Partial<CSSStyleDeclaration>>();
    installViewport(1280, 800, computedMap);

    const cssNoneSpan = el("span", {}, " [HIDDEN_DISPLAY_NONE] ");
    computedMap.set(cssNoneSpan, { display: "none" });
    const cssVisSpan = el("span", {}, " [HIDDEN_VISIBILITY] ");
    computedMap.set(cssVisSpan, { visibility: "hidden" });
    const cssOpSpan = el("span", {}, " [HIDDEN_OPACITY_0] ");
    computedMap.set(cssOpSpan, { opacity: "0" });

    const tweetText = el("div", { "data-testid": "tweetText" }, "可见摘要前缀", [
      el("span", { hidden: "" }, " [HIDDEN_ATTR] "),
      el("span", { "aria-hidden": "true" }, " [ARIA_HIDDEN] "),
      cssNoneSpan,
      cssVisSpan,
      cssOpSpan,
      el("script", {}, "window.secret='x'"),
      el("style", {}, ".foo{display:none}"),
      el("noscript", {}, "enable js"),
      el("template", {}, "placeholder template text"),
      el("span", {}, "，以及真实正文内容。"),
    ]);

    const visibleText = extractVisibleText(tweetText as unknown as Element);
    expect(visibleText).toBe("可见摘要前缀，以及真实正文内容。");
    expect(visibleText).not.toContain("HIDDEN");
    expect(visibleText).not.toContain("window.secret");
    expect(visibleText).not.toContain("placeholder");

    // Hidden article-cover must NOT make a normal tweet qualify as an X Article
    const hiddenCover = el("div", { "data-testid": "article-cover" });
    computedMap.set(hiddenCover, { display: "none" });
    const shortWithHiddenFiller = el("article", {}, "", [
      el("a", { href: "/alice/status/2126661354790785555" }, "", [
        el("time", {}, "5m"),
      ]),
      hiddenCover,
      el("div", { "data-testid": "tweetText" }, "这是一条短帖", [
        el("span", { "aria-hidden": "true" }, "隐藏占位文本".repeat(80)),
      ]),
    ]);
    expect(
      detectLongFormArticleNode(shortWithHiddenFiller as unknown as Element)
    ).toEqual({
      isCandidate: false,
      kind: null,
      tweetId: null,
    });

    // Hidden article-title is skipped in favor of visible title
    const hiddenTitle = el("div", { "data-testid": "article-title" }, "隐藏占位标题");
    computedMap.set(hiddenTitle, { display: "none" });
    const articleWithHiddenTitle = el("article", {}, "", [
      el("a", { href: "/bob/status/2126661354790785556" }, "", [
        el("time", {}, "1h"),
      ]),
      el("div", { "data-testid": "article-cover" }),
      hiddenTitle,
      el("div", { "data-testid": "article-title" }, "真实可见标题", [
        el("span", { hidden: "" }, " 不可见尾巴"),
      ]),
    ]);
    const meta = extractFeedArticleMeta(
      articleWithHiddenTitle as unknown as Element
    );
    expect(meta?.titleOrExcerpt).toBe("真实可见标题");
  });
});
