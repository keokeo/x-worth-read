import {
  isGenericArticleTitle,
  stripStandaloneUrls,
} from "../../web/src/shared/scoring";
import { buildCanonicalTweetUrl } from "./security";
import type {
  ExtensionSettings,
  FeedArticleCandidate,
  QueueItemKind,
  VisibleDomMetrics,
} from "./types";

export const TWEET_ID_REGEX = /^\d{15,22}$/;
const STATUS_HREF_REGEX =
  /\/(?:[A-Za-z0-9_]{1,30}|i\/web|i)\/status(?:es)?\/(\d{15,22})(?:[/?#]|$)/i;
const HANDLE_FROM_STATUS_HREF_REGEX =
  /\/([A-Za-z0-9_]{1,30})\/status(?:es)?\/\d{15,22}(?:[/?#]|$)/i;
const CONTROL_CHAR_REGEX = /[\u0000-\u001F\u007F]/g;
const NON_CONTENT_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);

const INLINE_STYLE_REGEX_CACHE = new Map<string, RegExp>();

function parseInlineStyleProp(styleAttr: string | null, prop: string): string {
  if (!styleAttr) return "";
  let regex = INLINE_STYLE_REGEX_CACHE.get(prop);
  if (!regex) {
    regex = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, "i");
    INLINE_STYLE_REGEX_CACHE.set(prop, regex);
  }
  const match = styleAttr.match(regex);
  return match ? match[1].replace(/!important/i, "").trim().toLowerCase() : "";
}

interface ResolvedStyle {
  display: string;
  visibility: string;
  opacity: string;
  clip: string;
  clipPath: string;
  overflow: string;
  overflowX: string;
  overflowY: string;
  transform: string;
  contentVisibility: string;
  fontSize: string;
  textOverflow: string;
  webkitLineClamp: string;
}

const STYLE_PROPS: Array<[keyof ResolvedStyle, string]> = [
  ["display", "display"],
  ["visibility", "visibility"],
  ["opacity", "opacity"],
  ["clip", "clip"],
  ["clipPath", "clip-path"],
  ["overflow", "overflow"],
  ["overflowX", "overflow-x"],
  ["overflowY", "overflow-y"],
  ["transform", "transform"],
  ["contentVisibility", "content-visibility"],
  ["fontSize", "font-size"],
  ["textOverflow", "text-overflow"],
  ["webkitLineClamp", "-webkit-line-clamp"],
];

function readComputedStyle(node: Element): Partial<CSSStyleDeclaration> | null {
  if (typeof globalThis.getComputedStyle !== "function") return null;
  try {
    return globalThis.getComputedStyle(node) ?? null;
  } catch {
    return null;
  }
}

/**
 * Resolves the effective style of a node from (in order) the computed style, the
 * inline style object, and the raw `style` attribute, so it works in real
 * browsers as well as in lightweight test mocks without a layout engine.
 */
function resolveStyle(node: Element): ResolvedStyle {
  const computed = readComputedStyle(node) as Record<string, unknown> | null;
  const inlineObj = (node as HTMLElement).style as unknown as
    | Record<string, unknown>
    | undefined;
  const inlineAttr =
    typeof node.getAttribute === "function" ? node.getAttribute("style") : null;

  const out = {} as ResolvedStyle;
  for (const [key, cssName] of STYLE_PROPS) {
    const fromComputed = computed?.[key];
    const fromInline = inlineObj?.[key];
    const raw =
      typeof fromComputed === "string" && fromComputed !== ""
        ? fromComputed
        : typeof fromInline === "string" && fromInline !== ""
          ? fromInline
          : parseInlineStyleProp(inlineAttr, cssName);
    out[key] = String(raw ?? "").trim().toLowerCase();
  }
  return out;
}

function parseCssNumbers(raw: string): number[] {
  return (raw.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number).filter(Number.isFinite);
}

/** `clip: rect(...)` / `clip-path` patterns used by visually-hidden (sr-only) helpers. */
function isClippedAway(style: ResolvedStyle): boolean {
  const clip = style.clip;
  if (clip && clip !== "auto" && clip.startsWith("rect(")) {
    const [top, right, bottom, left] = parseCssNumbers(clip);
    if (
      [top, right, bottom, left].every((n) => typeof n === "number") &&
      (right - left <= 1 || bottom - top <= 1)
    ) {
      return true;
    }
  }
  const clipPath = style.clipPath;
  if (clipPath && clipPath !== "none") {
    if (/inset\(\s*(?:50|[5-9]\d(?:\.\d+)?|100)%/.test(clipPath)) return true;
    if (/(?:circle|ellipse)\(\s*0(?:px|%)?[\s)]/.test(clipPath)) return true;
    if (/polygon\(\s*(?:0(?:px|%)?\s+0(?:px|%)?\s*,?\s*)+\)/.test(clipPath)) return true;
  }
  return false;
}

/** `transform: scale(0)` style collapses (computed as matrix(0, 0, 0, 0, x, y)). */
function isTransformCollapsed(transform: string): boolean {
  if (!transform || transform === "none") return false;
  const matrix = transform.match(/^matrix\(([^)]*)\)$/);
  if (matrix) {
    const [a, b, c, d] = parseCssNumbers(matrix[1]);
    return (a === 0 && b === 0) || (c === 0 && d === 0);
  }
  return /scale[xy]?\(\s*0(?:\.0+)?\s*[,)]/.test(transform);
}

function isElementHiddenByAttrOrTag(node: Element): boolean {
  const tag = (node.tagName || "").toUpperCase();
  if (NON_CONTENT_TAGS.has(tag)) return true;

  if (
    (typeof node.hasAttribute === "function" && node.hasAttribute("hidden")) ||
    (typeof node.getAttribute === "function" && node.getAttribute("hidden") !== null) ||
    (node as HTMLElement).hidden === true
  ) {
    return true;
  }

  const ariaHidden =
    typeof node.getAttribute === "function"
      ? node.getAttribute("aria-hidden")
      : null;
  return typeof ariaHidden === "string" && ariaHidden.trim().toLowerCase() === "true";
}

function isStyleHidden(style: ResolvedStyle): boolean {
  if (style.display === "none") return true;
  if (style.visibility === "hidden" || style.visibility === "collapse") return true;
  if (style.contentVisibility === "hidden") return true;

  if (style.opacity !== "") {
    const opacityNum = Number.parseFloat(style.opacity);
    if (Number.isFinite(opacityNum) && opacityNum <= 0) return true;
  }

  if (style.fontSize !== "") {
    const fontSize = Number.parseFloat(style.fontSize);
    if (Number.isFinite(fontSize) && fontSize <= 0) return true;
  }

  return isClippedAway(style) || isTransformCollapsed(style.transform);
}

function isSingleElementHidden(
  node: Element,
  preResolvedStyle?: ResolvedStyle
): boolean {
  if (isElementHiddenByAttrOrTag(node)) return true;
  return isStyleHidden(preResolvedStyle ?? resolveStyle(node));
}

interface Box {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

function readViewport(): { width: number; height: number } | null {
  const win =
    typeof window !== "undefined"
      ? window
      : (globalThis as unknown as { innerWidth?: number; innerHeight?: number });
  const width = typeof win?.innerWidth === "number" ? win.innerWidth : 0;
  const height = typeof win?.innerHeight === "number" ? win.innerHeight : 0;
  return width > 0 && height > 0 ? { width, height } : null;
}

function readRect(target: { getBoundingClientRect?: () => unknown } | null | undefined):
  | (Box & { width: number; height: number })
  | null {
  if (!target || typeof target.getBoundingClientRect !== "function") return null;
  let rect: Record<string, unknown> | null = null;
  try {
    rect = target.getBoundingClientRect() as Record<string, unknown> | null;
  } catch {
    return null;
  }
  if (!rect) return null;
  const top = Number(rect.top);
  const bottom = Number(rect.bottom);
  const left = Number(rect.left);
  const right = Number(rect.right);
  const width = rect.width !== undefined ? Number(rect.width) : right - left;
  const height = rect.height !== undefined ? Number(rect.height) : bottom - top;
  if (![top, bottom, left, right, width, height].every(Number.isFinite)) return null;
  return { top, bottom, left, right, width, height };
}

/**
 * Layout is only trusted when a real viewport exists and the document itself has
 * a non-empty box (jsdom-like environments report all-zero rects everywhere).
 * Test mocks without `document.documentElement` are treated as measurable, but
 * an individual node is still only judged when it exposes a valid rect.
 */
function getMeasurableViewport(): Box | null {
  const viewport = readViewport();
  if (!viewport) return null;
  const docEl =
    typeof document !== "undefined" ? (document.documentElement ?? null) : null;
  if (docEl) {
    const docRect = readRect(docEl);
    if (docRect && docRect.width <= 0 && docRect.height <= 0) return null;
  }
  return { top: 0, left: 0, bottom: viewport.height, right: viewport.width };
}

function intersectBoxes(a: Box, b: Box): Box | null {
  const box = {
    top: Math.max(a.top, b.top),
    bottom: Math.min(a.bottom, b.bottom),
    left: Math.max(a.left, b.left),
    right: Math.min(a.right, b.right),
  };
  return box.bottom > box.top && box.right > box.left ? box : null;
}

function clipsOverflow(style: ResolvedStyle): boolean {
  return [style.overflow, style.overflowX, style.overflowY].some(
    (v) => v === "hidden" || v === "clip" || v === "auto" || v === "scroll"
  );
}

function isRootLayoutElement(el: Element): boolean {
  const tag = (el.tagName || "").toUpperCase();
  return tag === "HTML" || tag === "BODY";
}

/**
 * Geometry verdict for a single element against the current visible clip box
 * (viewport ∩ every overflow-clipping ancestor). Returns:
 * - `null`    → no reliable measurement (mock DOM / display: contents): not judged;
 * - `false`   → zero-size, 1px sr-only box, or entirely outside the clip box;
 * - `Box`     → the element's visible region (to clip its descendants).
 */
function measureVisibleRegion(
  el: Element,
  clipBox: Box,
  style: ResolvedStyle = resolveStyle(el)
): Box | false | null {
  if (style.display === "contents") return null;
  const rect = readRect(el as unknown as { getBoundingClientRect?: () => unknown });
  if (!rect) return null;
  if (rect.width <= 0 || rect.height <= 0) return false;
  if ((rect.width <= 1 || rect.height <= 1) && clipsOverflow(style)) return false;
  return intersectBoxes(rect, clipBox) ?? false;
}

/**
 * Single upward pass over ancestors of `el`: verifies no ancestor is hidden AND
 * intersects every overflow-clipping ancestor into `clip` in one walk (halving
 * getComputedStyle calls compared to separate hidden + clip passes).
 * Returns null if any ancestor is hidden or clips `targetRect` / `clip` away.
 */
function walkAncestorsVisibilityAndClip(
  el: Element,
  initialClip: Box | null,
  targetRect?: Box
): { clip: Box | null } | null {
  const docEl =
    typeof document !== "undefined" ? (document.documentElement ?? null) : null;
  let clip: Box | null = initialClip;
  let reachedRootLayout = false;
  let cur: Element | null = el.parentElement;

  while (cur) {
    if (isElementHiddenByAttrOrTag(cur)) return null;
    const style = resolveStyle(cur);
    if (isStyleHidden(style)) return null;

    if (clip && !reachedRootLayout) {
      if (isRootLayoutElement(cur)) {
        reachedRootLayout = true;
      } else if (clipsOverflow(style) && style.display !== "contents") {
        const curRect = readRect(
          cur as unknown as { getBoundingClientRect?: () => unknown }
        );
        if (curRect) {
          if (curRect.width <= 0 || curRect.height <= 0) return null;
          clip = intersectBoxes(clip, curRect);
          if (!clip) return null;
          if (targetRect && !intersectBoxes(targetRect, clip)) return null;
        }
      }
    }

    if (docEl && cur === docEl) break;
    cur = cur.parentElement;
  }

  return { clip };
}

/**
 * True when the element is actually rendered and visible to the user right now:
 * neither it nor any ancestor is hidden (hidden / aria-hidden / display:none /
 * visibility:hidden|collapse / opacity:0 / clip / clip-path / scale(0) / font-size:0),
 * and — whenever a real layout measurement is available — it has a non-empty box
 * that intersects the viewport and every overflow-clipping ancestor.
 */
export function isNodeActuallyVisible(el: Element | null | undefined): boolean {
  if (!el || el.isConnected === false) return false;
  if (isElementHiddenByAttrOrTag(el)) return false;
  const selfStyle = resolveStyle(el);
  if (isStyleHidden(selfStyle)) return false;

  const viewport = getMeasurableViewport();
  if (!viewport) {
    return walkAncestorsVisibilityAndClip(el, null) !== null;
  }

  const selfRegion = measureVisibleRegion(el, viewport, selfStyle);
  if (selfRegion === false) return false;

  return (
    walkAncestorsVisibilityAndClip(el, viewport, selfRegion ?? undefined) !== null
  );
}

/**
 * Checks whether an Element is actually visible (neither itself nor any ancestor
 * up to document.documentElement is hidden) and intersects the current viewport
 * with positive bounding box dimensions. Strict: requires a real viewport and a
 * real bounding box (used to gate whole feed cards).
 */
export function isElementVisibleInViewport(el: Element): boolean {
  if (!el || el.isConnected === false) return false;

  const viewport = readViewport();
  if (!viewport) return false;

  const rect = readRect(el as unknown as { getBoundingClientRect?: () => unknown });
  if (!rect || !(rect.width > 0 && rect.height > 0)) return false;

  const viewportBox: Box = {
    top: 0,
    left: 0,
    bottom: viewport.height,
    right: viewport.width,
  };
  if (!intersectBoxes(rect, viewportBox)) return false;

  if (isSingleElementHidden(el)) return false;
  return walkAncestorsVisibilityAndClip(el, viewportBox, rect) !== null;
}

interface TextRangeLike {
  selectNodeContents(node: Node): void;
  getClientRects?: () => ArrayLike<unknown>;
  getBoundingClientRect?: () => unknown;
  detach?: () => void;
}

/** Sub-pixel tolerance when checking that a line box lies inside the clip box. */
const TEXT_CONTAIN_EPSILON_PX = 1;
/**
 * CJK font glyph ascent/descent boxes (e.g. PingFang SC on macOS Chrome) can
 * protrude 1.5–4px beyond React Native Web's tight `line-height` + `overflow: hidden`
 * wrapper while the line itself is 100% visible. Allow up to min(4px, 20% of line
 * height) vertically while keeping strict horizontal bounds and rejecting any
 * actually clipped or off-screen line.
 */
const MAX_VERTICAL_FONT_METRIC_EPSILON_PX = 4;

function verticalContainEpsilon(lineHeight: number): number {
  if (!Number.isFinite(lineHeight) || lineHeight <= 0) return TEXT_CONTAIN_EPSILON_PX;
  return Math.max(
    TEXT_CONTAIN_EPSILON_PX,
    Math.min(MAX_VERTICAL_FONT_METRIC_EPSILON_PX, lineHeight * 0.2)
  );
}

function boxContainedIn(
  inner: Box,
  outer: Box,
  verticalEps = verticalContainEpsilon(inner.bottom - inner.top)
): boolean {
  return (
    inner.top >= outer.top - verticalEps &&
    inner.bottom <= outer.bottom + verticalEps &&
    inner.left >= outer.left - TEXT_CONTAIN_EPSILON_PX &&
    inner.right <= outer.right + TEXT_CONTAIN_EPSILON_PX
  );
}

/**
 * Text-node level visibility, measured on the text's own line boxes via a DOM
 * Range. We cannot reliably trim a text node character-by-character, so a text
 * node is collected only when it is FULLY visible: every non-zero line box (and
 * the overall bounding box, when measurable) must lie inside the current
 * viewport ∩ overflow-clip box. A partially visible text node (some lines on
 * screen, others scrolled off or clipped) is conservatively skipped so that
 * off-screen / clipped lines never reach the summary.
 * Unmeasurable (no layout, e.g. mock/jsdom) → not judged.
 */
function isTextNodeVisible(node: Node, clipBox: Box | null): boolean {
  if (!clipBox) return true;
  const text = node.textContent || "";
  if (text.trim().length === 0) return true;
  const doc = typeof document !== "undefined" ? document : null;
  const createRange = (doc as { createRange?: () => TextRangeLike } | null)?.createRange;
  if (typeof createRange !== "function") return true;
  let range: TextRangeLike;
  try {
    range = createRange.call(doc);
    range.selectNodeContents(node);
  } catch {
    return true;
  }
  try {
    const rawRects =
      typeof range.getClientRects === "function" ? Array.from(range.getClientRects()) : [];
    const lineBoxes = rawRects
      .map((r) => readRect({ getBoundingClientRect: () => r }))
      .filter((b): b is Box & { width: number; height: number } => !!b && b.width > 0 && b.height > 0);
    const bounding = readRect(range as { getBoundingClientRect?: () => unknown });
    const boundingNonEmpty = !!bounding && bounding.width > 0 && bounding.height > 0;

    if (lineBoxes.length === 0) {
      if (rawRects.length > 0) return false; // laid out but zero-size lines → not visible
      if (!bounding) return true; // no layout information at all → not judged
      return boundingNonEmpty && boxContainedIn(bounding, clipBox);
    }
    // Every non-zero line box must be fully inside the visible clip box.
    if (!lineBoxes.every((b) => boxContainedIn(b, clipBox))) return false;
    // The overall bounding box (if measurable) must also be inside it.
    if (boundingNonEmpty) {
      const maxLineHeight = Math.max(...lineBoxes.map((b) => b.height));
      if (!boxContainedIn(bounding!, clipBox, verticalContainEpsilon(maxLineHeight))) {
        return false;
      }
    }
    return true;
  } finally {
    range.detach?.();
  }
}

/**
 * Extracts visible text from a DOM subtree. Every element AND every text node
 * actually used is checked: hidden nodes (`hidden`, `aria-hidden="true"`,
 * `display: none`, `visibility: hidden/collapse`, `opacity: 0`, clip / clip-path
 * sr-only patterns, `scale(0)`, `font-size: 0`), non-content elements
 * (`script`, `style`, `noscript`, `template`) and — when real layout is
 * available — zero-size boxes and anything outside the viewport / overflow
 * clipping ancestors are skipped. The root's ancestors are checked too.
 */
export function extractVisibleText(root: Element | null | undefined): string {
  if (!root) return "";
  if (isElementHiddenByAttrOrTag(root)) return "";
  const rootStyle = resolveStyle(root);
  if (isStyleHidden(rootStyle)) return "";

  const viewport = getMeasurableViewport();
  const ancestorRes = walkAncestorsVisibilityAndClip(root, viewport);
  if (!ancestorRes) return "";

  let rootClip: Box | null = null;
  if (viewport && ancestorRes.clip) {
    const region = measureVisibleRegion(root, ancestorRes.clip, rootStyle);
    if (region === false) return "";
    rootClip =
      region === null
        ? ancestorRes.clip
        : clipForChildren(root, region, ancestorRes.clip, rootStyle);
  }

  const walkNode = (node: Node, clip: Box | null, isRoot = false): string => {
    if (node.nodeType === 3) {
      return isTextNodeVisible(node, clip) ? node.textContent || "" : "";
    }

    if (node.nodeType === 1 || node.nodeType === undefined) {
      const el = node as Element;
      let childClip = clip;

      if (!isRoot) {
        if (isElementHiddenByAttrOrTag(el)) {
          return "";
        }
        const style = resolveStyle(el);
        if (isStyleHidden(style)) {
          return "";
        }
        if (clip) {
          const region = measureVisibleRegion(el, clip, style);
          if (region === false) return "";
          if (region !== null) childClip = clipForChildren(el, region, clip, style);
        }
      }

      if (el.childNodes && el.childNodes.length > 0) {
        let out = "";
        for (const child of Array.from(el.childNodes)) {
          out += walkNode(child, childClip);
        }
        return out;
      }

      const mockEl = el as unknown as {
        children?: Element[];
        _ownText?: string;
        _text?: string;
      };
      if (Array.isArray(mockEl.children) && mockEl.children.length > 0) {
        const own =
          typeof mockEl._ownText === "string"
            ? mockEl._ownText
            : typeof mockEl._text === "string"
              ? mockEl._text
              : "";
        return own + mockEl.children.map((child) => walkNode(child, childClip)).join("");
      }

      return el.textContent || "";
    }

    return "";
  };

  return walkNode(root, rootClip, true);
}

function isSelfTextTruncated(style: ResolvedStyle): boolean {
  if (style.textOverflow === "ellipsis") return true;
  if (style.webkitLineClamp && style.webkitLineClamp !== "none") {
    const clamp = Number.parseInt(style.webkitLineClamp, 10);
    if (Number.isFinite(clamp) && clamp >= 1) return true;
  }
  return false;
}

function clipForChildren(
  el: Element,
  region: Box,
  parentClip: Box,
  style: ResolvedStyle = resolveStyle(el)
): Box {
  // Elements intentionally truncating visible headings/titles via CSS
  // text-overflow: ellipsis or -webkit-line-clamp keep the outer parentClip
  // (viewport ∩ outer scroll/overflow ancestors) so clamped tail lines in
  // Range.getClientRects() do not wipe out the entire visible title, while
  // off-screen or ancestor-clipped elements are still rejected.
  if (isSelfTextTruncated(style)) return parentClip;
  // Overflow-clipping containers restrict their descendants to their own box;
  // otherwise descendants may overflow, so keep the parent clip.
  return clipsOverflow(style) ? region : parentClip;
}

const ARTICLE_SELECTORS = [
  '[data-testid="article-cover"]',
  '[data-testid="article-cover-image"]',
  '[data-testid="twitterArticleReadView"]',
  '[data-testid="twitterArticleRichTextView"]',
  '[data-testid="twitter-article-title"]',
  '[data-testid="article-title"]',
  '[data-testid="article-card-title"]',
  'a[href*="/i/article"]',
  'a[href*="/article/"]',
  'a[href*="/articles/"]',
].join(", ");

const ARTICLE_TITLE_SELECTORS = [
  '[data-testid="twitter-article-title"]',
  '[data-testid="article-title"]',
  '[data-testid="article-card-title"]',
  '[data-testid="twitterArticleReadView"] h1',
  '[data-testid="twitterArticleReadView"] [role="heading"]',
  "h1",
];

const ARTICLE_CARD_CONTAINER_SELECTORS = [
  '[data-testid="twitterArticleReadView"]',
  '[data-testid="card.layoutLarge.detail"]',
  '[data-testid="card.layoutSmall.detail"]',
  '[data-testid="card.wrapper"]',
];

const ARTICLE_ANCHOR_SELECTORS = [
  'a[href*="/i/article"]',
  'a[href*="/article/"]',
  'a[href*="/articles/"]',
].join(", ");

const ARTICLE_COVER_SELECTORS = [
  '[data-testid="article-cover"]',
  '[data-testid="article-cover-image"]',
].join(", ");

const ACTION_BAR_CHILD_SELECTOR = [
  '[data-testid="reply"]',
  '[data-testid="retweet"]',
  '[data-testid="unretweet"]',
  '[data-testid="like"]',
  '[data-testid="unlike"]',
  '[data-testid="bookmark"]',
  '[data-testid="removeBookmark"]',
].join(", ");

const NON_TITLE_CONTAINER_TESTIDS = new Set([
  "User-Name",
  "User-Names",
  "tweetText",
  "twitterArticleRichTextView",
]);

const PURE_HANDLE_REGEX = /^@[A-Za-z0-9_]{1,40}$/;
const PURE_COUNT_OR_TIME_REGEX =
  /^(?:·|•|\d+(?:[.,]\d+)?\s*[KkMmWw万千]?|\d+\s*(?:s|m|h|d|秒|分|分钟|小时|天))$/;

const X_ARTICLE_PATH_REGEX =
  /^\/(?:i\/articles?(?:\/|$|[?#])|[A-Za-z0-9_]{1,30}\/articles?\/)/i;
const ALLOWED_X_HOSTS = new Set([
  "x.com",
  "www.x.com",
  "mobile.x.com",
  "twitter.com",
  "www.twitter.com",
  "mobile.twitter.com",
]);
const QUOTED_TWEET_INNER_SELECTOR =
  '[data-testid="User-Name"], [data-testid="User-Names"], [data-testid="Tweet-User-Avatar"], [data-testid="tweetText"], time, a[href*="/status/"]';

function isXArticleHref(href: string | null | undefined): boolean {
  if (!href) return false;
  const trimmed = href.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("/")) {
    return !trimmed.startsWith("//") && X_ARTICLE_PATH_REGEX.test(trimmed);
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    if (!ALLOWED_X_HOSTS.has(parsed.hostname.toLowerCase())) return false;
    return X_ARTICLE_PATH_REGEX.test(parsed.pathname);
  } catch {
    return false;
  }
}

/**
 * Strictly extracts a 15-22 digit tweet ID from an href string.
 * Never makes any network calls or reads cookies.
 */
export function extractTweetIdFromHref(href: string | null | undefined): string | null {
  if (!href) return null;
  const match = href.match(STATUS_HREF_REGEX);
  if (!match) return null;
  return TWEET_ID_REGEX.test(match[1]) ? match[1] : null;
}

function extractHandleFromStatusHref(href: string | null | undefined): string {
  if (!href) return "";
  const match = href.match(HANDLE_FROM_STATUS_HREF_REGEX);
  if (!match) return "";
  const handle = match[1];
  if (handle.toLowerCase() === "i") return "";
  return handle.slice(0, 40);
}

/**
 * Parses compact engagement numbers rendered on X cards (e.g. "1.5K", "2.1万", "703").
 */
export function parseCompactCount(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/,/g, "");
  const match = cleaned.match(
    /(\d+(?:\.\d+)?)\s*(?:([KkMmWw])(?![A-Za-z])|([万千]))?/
  );
  if (!match) return null;

  const base = Number(match[1]);
  if (!Number.isFinite(base)) return null;

  const unit = (match[2] || match[3] || "").toLowerCase();
  if (unit === "k" || unit === "千") return Math.round(base * 1_000);
  if (unit === "w" || unit === "万") return Math.round(base * 10_000);
  if (unit === "m") return Math.round(base * 1_000_000);
  return Math.round(base);
}

export function formatCompactCount(n: number | null | undefined): string {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return "";
  if (n >= 10_000) return `${(n / 10_000).toFixed(1)}万`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

export interface TagMatchStatus {
  blockedMatched: string[];
  followedMatched: string[];
  outOfInterest: boolean;
  label: string | null;
}

export function evaluateLocalTagFilter(
  articleTags: string[],
  settings: Pick<ExtensionSettings, "followedTags" | "blockedTags">
): TagMatchStatus {
  const normArticle = articleTags.map((t) => t.trim().toLowerCase()).filter(Boolean);
  const blockedList = settings.blockedTags.map((t) => t.trim().toLowerCase()).filter(Boolean);
  const followedList = settings.followedTags.map((t) => t.trim().toLowerCase()).filter(Boolean);

  const blockedMatched = blockedList.filter((blocked) =>
    normArticle.some((t) => t.includes(blocked) || blocked.includes(t))
  );

  const followedMatched = followedList.filter((followed) =>
    normArticle.some((t) => t.includes(followed) || followed.includes(t))
  );

  if (blockedMatched.length > 0) {
    return {
      blockedMatched,
      followedMatched,
      outOfInterest: true,
      label: "非关注领域（已屏蔽）",
    };
  }

  if (followedList.length > 0 && followedMatched.length === 0) {
    return {
      blockedMatched: [],
      followedMatched: [],
      outOfInterest: true,
      label: "非关注领域",
    };
  }

  return {
    blockedMatched: [],
    followedMatched,
    outOfInterest: false,
    label: null,
  };
}

export function parseTagListInput(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[,，、\n]+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
        .slice(0, 30)
    )
  );
}

function normalizeCollapsedText(raw: string | null | undefined, maxLen: number): string {
  if (!raw) return "";
  const collapsed = raw
    .replace(CONTROL_CHAR_REGEX, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function isInsideAncestorMatch(
  node: Element,
  root: Element,
  predicate: (ancestor: Element) => boolean
): boolean {
  let cur: Element | null = node.parentElement;
  while (cur && cur !== root) {
    if (predicate(cur)) return true;
    cur = cur.parentElement;
  }
  return false;
}

function isQuotedContainer(el: Element): boolean {
  const tag = (el.tagName || "").toUpperCase();
  if (tag === "ARTICLE") return true;
  const testId = el.getAttribute("data-testid") || "";
  if (testId === "quoteTweet" || testId === "quotedTweet") return true;
  if (el.getAttribute("role") === "link" && tag !== "A") {
    // Distinguish a Quote Tweet card (<div role="link"> embedding quoted author /
    // avatar / timestamp / status link / tweetText) from a clickable primary
    // X Article card wrapper (contains none of those quoted-tweet markers).
    if (typeof el.querySelector !== "function") return true;
    return el.querySelector(QUOTED_TWEET_INNER_SELECTOR) !== null;
  }
  return false;
}

function isInsideTweetText(el: Element): boolean {
  return (el.getAttribute("data-testid") || "") === "tweetText";
}

function findAncestorStatusLink(
  node: Element,
  articleRoot: Element
): { tweetId: string; href: string; link: Element } | null {
  let cur: Element | null = node.parentElement;
  while (cur && cur !== articleRoot) {
    if ((cur.tagName || "").toUpperCase() === "A") {
      const href = cur.getAttribute("href");
      const id = extractTweetIdFromHref(href);
      if (id && href) {
        return { tweetId: id, href, link: cur };
      }
    }
    cur = cur.parentElement;
  }
  return null;
}

/**
 * Extracts the primary tweetId for an X <article> node.
 * Priority 1: <time> element inside the article whose ancestor is a[href*="/status/"]
 *             (preferring non-quoted <time> so quoted tweets & body links never hijack).
 * Priority 2: Fallback scanning a[href*="/status/"], skipping quoted tweets and body tweetText links first.
 *
 * Privacy: only the <time> element and status link actually rendered on screen
 * are used — a hidden (hidden / aria-hidden / display:none / visibility / opacity /
 * clipped / zero-size) or off-viewport <time> or <a> is NEVER taken as the ID, so
 * a hidden status link can never be queued or sent to the cache lookup.
 */
export function extractPrimaryTweetId(article: Element): {
  tweetId: string | null;
  statusHref: string | null;
} {
  // 1. Prioritize <time> elements with an ancestor a[href*="/status/"]
  const timeNodes = Array.from(article.querySelectorAll("time"));
  let fallbackTimeMatch: { tweetId: string; href: string } | null = null;
  for (const timeEl of timeNodes) {
    if (!isNodeActuallyVisible(timeEl)) continue;
    const match = findAncestorStatusLink(timeEl, article);
    if (!match) continue;
    if (!isNodeActuallyVisible(match.link)) continue;
    const inQuote = isInsideAncestorMatch(timeEl, article, isQuotedContainer);
    if (!inQuote) {
      return { tweetId: match.tweetId, statusHref: match.href };
    }
    if (!fallbackTimeMatch) {
      fallbackTimeMatch = match;
    }
  }
  if (fallbackTimeMatch) {
    return {
      tweetId: fallbackTimeMatch.tweetId,
      statusHref: fallbackTimeMatch.href,
    };
  }

  // 2. Fallback when no <time> status link exists: scan a[href*="/status/"]
  const links = Array.from(article.querySelectorAll('a[href*="/status/"]'));
  let nonQuoteFallback: { tweetId: string; href: string } | null = null;
  let anyFallback: { tweetId: string; href: string } | null = null;

  for (const link of links) {
    const href = link.getAttribute("href");
    const id = extractTweetIdFromHref(href);
    if (!id || !href) continue;
    if (!isNodeActuallyVisible(link) || !hasVisibleRenderedContent(link)) continue;

    const inQuote = isInsideAncestorMatch(link, article, isQuotedContainer);
    const inBodyText = isInsideAncestorMatch(link, article, isInsideTweetText);

    if (!inQuote && !inBodyText) {
      return { tweetId: id, statusHref: href };
    }
    if (!inQuote && !nonQuoteFallback) {
      nonQuoteFallback = { tweetId: id, href };
    }
    if (!anyFallback) {
      anyFallback = { tweetId: id, href };
    }
  }

  const chosen = nonQuoteFallback ?? anyFallback;
  return chosen
    ? { tweetId: chosen.tweetId, statusHref: chosen.href }
    : { tweetId: null, statusHref: null };
}

const VISUAL_CONTENT_SELECTOR = "img, svg, time, video, picture, canvas";

/**
 * A link only counts as "seen" when something inside it is actually rendered:
 * visible text, or a visible media / <time> element. An anchor whose only
 * content is hidden (e.g. a hidden <time>) is ignored even if its own box exists.
 */
function hasVisibleRenderedContent(link: Element): boolean {
  if (extractVisibleText(link).trim().length > 0) return true;
  const media =
    typeof link.querySelectorAll === "function"
      ? Array.from(link.querySelectorAll(VISUAL_CONTENT_SELECTOR))
      : [];
  return media.some((m) => isNodeActuallyVisible(m));
}

function findPrimaryElement(article: Element, selector: string): Element | null {
  const matches = Array.from(article.querySelectorAll(selector)).filter((el) =>
    isNodeActuallyVisible(el)
  );
  if (matches.length === 0) return null;
  const nonQuoted = matches.find(
    (el) => !isInsideAncestorMatch(el, article, isQuotedContainer)
  );
  return nonQuoted ?? matches[0];
}

function isPrimaryArticleMarker(el: Element, article: Element): boolean {
  if (isInsideAncestorMatch(el, article, isQuotedContainer)) return false;
  if ((el.tagName || "").toUpperCase() === "A") {
    if (isInsideAncestorMatch(el, article, isInsideTweetText)) return false;
    if (!isXArticleHref(el.getAttribute("href"))) return false;
  }
  return isNodeActuallyVisible(el);
}

/**
 * Fast zero-layout structural pre-check for scanFeed() so normal tweets and
 * Blue-V long posts bail out before paying for getBoundingClientRect/getComputedStyle.
 */
export function hasArticleMarkerElement(article: Element): boolean {
  if (typeof article.querySelector === "function") {
    return article.querySelector(ARTICLE_SELECTORS) !== null;
  }
  return article.querySelectorAll(ARTICLE_SELECTORS).length > 0;
}

/**
 * Detects whether an X <article> DOM node represents a genuine primary X Article
 * (excluding Blue-V long posts and normal tweets that merely quote an X Article).
 * Purely inspects already-rendered visible DOM elements.
 */
export function detectLongFormArticleNode(article: Element): {
  isCandidate: boolean;
  kind: QueueItemKind | null;
  tweetId: string | null;
} {
  const markers = Array.from(article.querySelectorAll(ARTICLE_SELECTORS));
  if (markers.length === 0) {
    return { isCandidate: false, kind: null, tweetId: null };
  }

  const hasPrimaryArticleDom = markers.some((el) =>
    isPrimaryArticleMarker(el, article)
  );
  if (!hasPrimaryArticleDom) {
    return { isCandidate: false, kind: null, tweetId: null };
  }

  const { tweetId } = extractPrimaryTweetId(article);
  if (!tweetId) {
    return { isCandidate: false, kind: null, tweetId: null };
  }

  return { isCandidate: true, kind: "article", tweetId };
}

function isNonTitleElement(el: Element): boolean {
  const tag = (el.tagName || "").toUpperCase();
  if (tag === "TIME" || tag === "BUTTON" || tag === "NAV" || tag === "FOOTER") {
    return true;
  }
  const role = (el.getAttribute("role") || "").toLowerCase();
  if (role === "group" || role === "button") return true;
  const testId = el.getAttribute("data-testid") || "";
  if (NON_TITLE_CONTAINER_TESTIDS.has(testId)) return true;
  if (typeof el.className === "string" && el.className.includes("x-worthread-inline-bar")) {
    return true;
  }
  return false;
}

function isUsableArticleTitle(raw: string): boolean {
  if (!raw) return false;
  if (isGenericArticleTitle(raw)) return false;
  if (PURE_HANDLE_REGEX.test(raw)) return false;
  if (PURE_COUNT_OR_TIME_REGEX.test(raw)) return false;
  return true;
}

function normalizeCandidateTitle(raw: string, maxLen: number): string {
  const cleaned = stripStandaloneUrls(raw);
  const normalized = normalizeCollapsedText(cleaned, maxLen);
  return isUsableArticleTitle(normalized) ? normalized : "";
}

function hasChildMatching(el: Element, selector: string): boolean {
  if (typeof el.querySelector !== "function") return false;
  return el.querySelector(selector) !== null;
}

function extractTitleFromArticleContainer(
  container: Element,
  article: Element
): string {
  if (typeof container.querySelectorAll === "function") {
    // Pass 1: atomic heading / dir="auto" text blocks (skips outer wrappers that
    // concatenate "Article" badge + title + preview paragraph into one string).
    const atomicCandidates = Array.from(
      container.querySelectorAll('h1, h2, h3, [role="heading"], [dir="auto"]')
    );
    for (const node of atomicCandidates) {
      if (isNonTitleElement(node)) continue;
      if (isInsideAncestorMatch(node, article, isQuotedContainer)) continue;
      if (isInsideAncestorMatch(node, container, isNonTitleElement)) continue;
      if (hasChildMatching(node, 'h1, h2, h3, [role="heading"], [dir="auto"]')) continue;
      if (!isNodeActuallyVisible(node)) continue;
      const title = normalizeCandidateTitle(extractVisibleText(node), 140);
      if (title) return title;
    }

    // Pass 2: atomic leaf span/div/p elements inside the card container.
    const leafCandidates = Array.from(container.querySelectorAll("span, div, p"));
    for (const node of leafCandidates) {
      if (isNonTitleElement(node)) continue;
      if (isInsideAncestorMatch(node, article, isQuotedContainer)) continue;
      if (isInsideAncestorMatch(node, container, isNonTitleElement)) continue;
      if (hasChildMatching(node, "div, p, h1, h2, h3")) continue;
      if (!isNodeActuallyVisible(node)) continue;
      const title = normalizeCandidateTitle(extractVisibleText(node), 140);
      if (title) return title;
    }
  }

  // Pass 3: container's own visible text (stripping leading "Article"/"文章" badge if present).
  if (isNodeActuallyVisible(container)) {
    const raw = extractVisibleText(container).replace(
      /^\s*(?:X\s+Article|Article|文章|长文)\s+/i,
      ""
    );
    const title = normalizeCandidateTitle(raw, 140);
    if (title) return title;
  }

  return "";
}

function findPrimaryArticleCardContainers(article: Element): Element[] {
  const containers: Element[] = [];
  const seen = new Set<Element>();
  const add = (el: Element | null) => {
    if (!el || el === article || seen.has(el)) return;
    if (isInsideAncestorMatch(el, article, isQuotedContainer)) return;
    if (!isNodeActuallyVisible(el)) return;
    seen.add(el);
    containers.push(el);
  };

  for (const selector of ARTICLE_CARD_CONTAINER_SELECTORS) {
    for (const el of Array.from(article.querySelectorAll(selector))) {
      add(el);
    }
  }

  for (const anchor of Array.from(article.querySelectorAll(ARTICLE_ANCHOR_SELECTORS))) {
    if (isPrimaryArticleMarker(anchor, article)) {
      add(anchor);
    }
  }

  // Enclosing card wrapper around article-cover / article-cover-image (never climbing to article itself
  // or absorbing User-Name / tweetText).
  for (const cover of Array.from(article.querySelectorAll(ARTICLE_COVER_SELECTORS))) {
    if (isInsideAncestorMatch(cover, article, isQuotedContainer)) continue;
    if (!isNodeActuallyVisible(cover)) continue;
    let cur: Element | null = cover.parentElement;
    for (let depth = 0; depth < 3 && cur && cur !== article; depth += 1) {
      if (
        hasChildMatching(
          cur,
          '[data-testid="User-Name"], [data-testid="User-Names"], [data-testid="tweetText"]'
        )
      ) {
        break;
      }
      add(cur);
      const tag = (cur.tagName || "").toUpperCase();
      const role = (cur.getAttribute("role") || "").toLowerCase();
      if (tag === "A" || role === "link") break;
      cur = cur.parentElement;
    }
  }

  return containers;
}

/**
 * Single-responsibility pure extractor for a primary X Article title on both
 * detail pages and feed preview cards. Never reads hidden/off-screen or quoted
 * titles, and never returns a bare t.co / x.com URL as a title.
 */
export function extractPrimaryArticleTitle(article: Element): string {
  // 1. Explicit X Article title selectors (detail page & feed cards)
  for (const selector of ARTICLE_TITLE_SELECTORS) {
    const titleEls = Array.from(article.querySelectorAll(selector));
    for (const titleEl of titleEls) {
      if (isInsideAncestorMatch(titleEl, article, isQuotedContainer)) continue;
      if (isInsideAncestorMatch(titleEl, article, isNonTitleElement)) continue;
      if (!isNodeActuallyVisible(titleEl)) continue;
      const candidateTitle = normalizeCandidateTitle(extractVisibleText(titleEl), 140);
      if (candidateTitle) {
        return candidateTitle;
      }
    }
  }

  // 2. X Article card / read-view container fallback (handles feed cards without data-testid="article-title")
  for (const container of findPrimaryArticleCardContainers(article)) {
    const cardTitle = extractTitleFromArticleContainer(container, article);
    if (cardTitle) {
      return cardTitle;
    }
  }

  // 3. Primary tweetText fallback (stripping standalone t.co / article URLs)
  const tweetTextEl = findPrimaryElement(article, '[data-testid="tweetText"]');
  if (tweetTextEl) {
    const excerpt = normalizeCandidateTitle(extractVisibleText(tweetTextEl), 90);
    if (excerpt) {
      return excerpt;
    }
  }

  return "X 长文";
}

/**
 * Resolves the single canonical insertion anchor for an X Article's inline badge bar.
 * Prefers the primary visible engagement action bar ([role="group"] containing action
 * controls outside quoted containers), falling back to the first visible non-quoted
 * [role="group"], or appending directly to the article.
 */
export function resolveInlineBarMountPoint(article: Element): {
  parent: Element;
  before: Element | null;
} {
  let groups: Element[] =
    typeof article.querySelectorAll === "function"
      ? Array.from(article.querySelectorAll('[role="group"]'))
      : [];
  if (groups.length === 0 && typeof article.querySelector === "function") {
    const single = article.querySelector('[role="group"]');
    if (single) groups = [single];
  }

  let firstVisibleGroup: Element | null = null;
  for (const group of groups) {
    if (!group.parentElement) continue;
    if (isInsideAncestorMatch(group, article, isQuotedContainer)) continue;
    if (!isNodeActuallyVisible(group)) continue;
    if (!firstVisibleGroup) {
      firstVisibleGroup = group;
    }
    if (
      typeof group.querySelector === "function" &&
      group.querySelector(ACTION_BAR_CHILD_SELECTOR) !== null
    ) {
      return { parent: group.parentElement, before: group };
    }
  }

  if (firstVisibleGroup && firstVisibleGroup.parentElement) {
    return { parent: firstVisibleGroup.parentElement, before: firstVisibleGroup };
  }

  return { parent: article, before: null };
}

/**
 * Pure local DOM metadata extraction for a detected long-form feed article/post.
 * Zero network calls, zero cookie reads, and ALWAYS constructs canonical x.com URL from tweetId.
 */
export function extractFeedArticleMeta(
  article: Element,
  preDetected?: {
    isCandidate: boolean;
    kind: QueueItemKind | null;
    tweetId: string | null;
  }
): FeedArticleCandidate | null {
  const detected = preDetected ?? detectLongFormArticleNode(article);
  if (!detected.isCandidate || !detected.tweetId || !detected.kind) {
    return null;
  }

  const canonicalUrl = buildCanonicalTweetUrl(detected.tweetId);
  if (!canonicalUrl) return null;

  const { statusHref } = extractPrimaryTweetId(article);

  // Extract authorName & authorHandle from User-Name block (prefer non-quoted, visible)
  let authorName = "";
  let authorHandle = "";
  const userNameEl =
    findPrimaryElement(article, '[data-testid="User-Name"]') ??
    findPrimaryElement(article, '[data-testid="User-Names"]');

  if (userNameEl) {
    const pieces = Array.from(userNameEl.querySelectorAll("span, a"));
    for (const piece of pieces) {
      if (!isNodeActuallyVisible(piece)) continue;
      const text = extractVisibleText(piece).replace(CONTROL_CHAR_REGEX, " ").trim();
      if (!text || text === "·") continue;
      if (/^@[A-Za-z0-9_]{1,30}$/.test(text)) {
        if (!authorHandle) {
          authorHandle = text.slice(1);
        }
        continue;
      }
      if (!authorName && !text.startsWith("@")) {
        authorName = normalizeCollapsedText(text, 80);
      }
    }
  }

  if (!authorHandle) {
    authorHandle = extractHandleFromStatusHref(statusHref);
  }
  if (!authorName) {
    authorName = authorHandle ? `@${authorHandle}` : "X 用户";
  }

  const titleOrExcerpt = extractPrimaryArticleTitle(article);
  const metrics = readVisibleDomMetrics(article);

  return {
    tweetId: detected.tweetId,
    kind: detected.kind,
    authorName,
    authorHandle,
    titleOrExcerpt,
    likes: metrics.likes,
    bookmarks: metrics.bookmarks,
    url: canonicalUrl,
  };
}

export function readVisibleDomMetrics(article: Element): VisibleDomMetrics {
  const readTestIdCount = (testIds: string[]): number | null => {
    for (const tid of testIds) {
      const btns = Array.from(article.querySelectorAll(`[data-testid="${tid}"]`));
      for (const btn of btns) {
        if (isInsideAncestorMatch(btn, article, isQuotedContainer)) continue;
        if (!isNodeActuallyVisible(btn)) continue;
        const aria = btn.getAttribute("aria-label") || "";
        const fromText = parseCompactCount(extractVisibleText(btn));
        if (fromText !== null) return fromText;
        const fromAria = parseCompactCount(aria);
        if (fromAria !== null) return fromAria;
      }
    }
    return null;
  };

  // Display-only counts for the popup queue list; never used for scoring.
  return {
    likes: readTestIdCount(["like", "unlike"]),
    bookmarks: readTestIdCount(["bookmark", "removeBookmark"]),
  };
}
