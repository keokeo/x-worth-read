import {
  detectLongFormArticleNode,
  extractFeedArticleMeta,
  extractPrimaryArticleTitle,
  hasArticleMarkerElement,
  isElementVisibleInViewport,
  resolveInlineBarMountPoint,
} from "./dom-utils";
import { showFloatingRatingCard } from "./overlay";
import {
  buildCanonicalTweetUrl,
  MAX_ENQUEUE_BATCH,
  sanitizeExtensionSettings,
  validateRatingRecord,
  validateSettingsUpdatedBroadcast,
} from "./security";
import {
  DEFAULT_SETTINGS,
  type ContentExtensionSettings,
  type FeedArticleCandidate,
  type RatingGrade,
  type RatingRecord,
  type RuntimeRequest,
  type RuntimeResponse,
} from "./types";
import {
  GRADE_COLORS as SHARED_GRADE_COLORS,
  GRADE_SHORT_LABELS,
  isGenericArticleTitle,
  pickBetterTitle,
} from "../../web/src/shared/scoring";

const PROCESSED_ATTR = "data-x-worthread-id";
const BAR_CLASS = "x-worthread-inline-bar";
const BAR_MARKER_ATTR = "data-x-worthread-bar";
const BAR_TWEET_ID_ATTR = "data-x-worthread-tweet-id";
const OVERLAY_HOST_ID = "x-worthread-overlay-host";

const GRADE_COLORS: Record<RatingGrade, { bg: string; fg: string; label: string }> =
  Object.fromEntries(
    (["S", "A", "B", "C"] as const).map((g) => [
      g,
      { bg: SHARED_GRADE_COLORS[g].accent, fg: "#FFFFFF", label: `${g} ${GRADE_SHORT_LABELS[g]}` },
    ])
  ) as Record<RatingGrade, { bg: string; fg: string; label: string }>;

const STATIC_BAR_CSS = `
:host { display: block; margin: 6px 0 4px; }
.wrap {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
}
.grade-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border: none;
  border-radius: 999px;
  padding: 3px 9px;
  font-size: 11.5px;
  font-weight: 800;
  cursor: pointer;
}
.queued-pill {
  font-size: 11px;
  font-weight: 700;
  padding: 2.5px 8px;
  border-radius: 999px;
  background: #ECFDF5;
  color: #047857;
  border: 1px solid #A7F3D0;
}
.queue-btn {
  border: 1px solid #A7F3D0;
  background: #ECFDF5;
  color: #047857;
  border-radius: 999px;
  padding: 3px 9px;
  font-size: 11.5px;
  font-weight: 700;
  cursor: pointer;
  transition: background 0.15s ease;
}
.queue-btn:hover { background: #D1FAE5; }
.queue-btn:disabled { opacity: 0.6; cursor: wait; }
.rate-btn {
  border: 1px solid #CBD5E1;
  background: #FFFFFF;
  color: #0F172A;
  border-radius: 999px;
  padding: 3px 10px;
  font-size: 11.5px;
  font-weight: 700;
  cursor: pointer;
  transition: background 0.15s ease;
}
.rate-btn:hover { background: #F1F5F9; }
.rate-btn:disabled { opacity: 0.6; cursor: wait; }
.err {
  font-size: 11px;
  color: #DC2626;
  font-weight: 600;
}
`;

let currentSettings: ContentExtensionSettings = {
  ...DEFAULT_SETTINGS,
  hasByokKey: false,
};
const cachedRatings = new Map<string, RatingRecord>();
const mountedBars = new Map<string, Set<HTMLElement>>();
const barShadowRoots = new WeakMap<HTMLElement, ShadowRoot>();
const articleCandidates = new Map<string, FeedArticleCandidate>();
const reportedFeedIds = new Set<string>();
const reportedTitledIds = new Set<string>();
const manuallyQueuedIds = new Set<string>();
const pendingBatchIds = new Set<string>();
const pendingEnqueueMap = new Map<string, FeedArticleCandidate>();
let observedArticles = new WeakSet<Element>();
let batchTimer: ReturnType<typeof setTimeout> | null = null;
let enqueueTimer: ReturnType<typeof setTimeout> | null = null;
let scanDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let scrollDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let activeMutationObserver: MutationObserver | null = null;
let activeIntersectionObserver: IntersectionObserver | null = null;
let activeViewportListener: (() => void) | null = null;
let activeStorageListener:
  | ((changes: Record<string, chrome.storage.StorageChange>, areaName: string) => void)
  | null = null;
let activeRuntimeListener:
  | ((message: unknown, sender: chrome.runtime.MessageSender) => boolean)
  | null = null;
/** Bumped on every BYOK mode broadcast; stale GET_SETTINGS replies never downgrade. */
let modeVersion = 0;
const barArticles = new WeakMap<HTMLElement, Element>();
const articleToBar = new WeakMap<Element, HTMLElement>();
const barRenderSignature = new WeakMap<HTMLElement, string>();

function clearPendingBatchLookup(): void {
  pendingBatchIds.clear();
  if (batchTimer !== null) {
    clearTimeout(batchTimer);
    batchTimer = null;
  }
}

export function cleanupFeedObservers(): void {
  if (scanDebounceTimer !== null) {
    clearTimeout(scanDebounceTimer);
    scanDebounceTimer = null;
  }
  if (scrollDebounceTimer !== null) {
    clearTimeout(scrollDebounceTimer);
    scrollDebounceTimer = null;
  }
  if (activeMutationObserver) {
    activeMutationObserver.disconnect();
    activeMutationObserver = null;
  }
  if (activeIntersectionObserver) {
    activeIntersectionObserver.disconnect();
    activeIntersectionObserver = null;
  }
  observedArticles = new WeakSet<Element>();
  if (
    activeViewportListener &&
    typeof window !== "undefined" &&
    typeof window.removeEventListener === "function"
  ) {
    window.removeEventListener("scroll", activeViewportListener);
    window.removeEventListener("resize", activeViewportListener);
    activeViewportListener = null;
  }
  if (
    activeStorageListener &&
    typeof chrome !== "undefined" &&
    chrome.storage?.onChanged?.removeListener
  ) {
    chrome.storage.onChanged.removeListener(activeStorageListener);
    activeStorageListener = null;
  }
  if (
    activeRuntimeListener &&
    typeof chrome !== "undefined" &&
    chrome.runtime?.onMessage?.removeListener
  ) {
    chrome.runtime.onMessage.removeListener(activeRuntimeListener);
    activeRuntimeListener = null;
  }
}

export function clearContentStateForTests(): void {
  cleanupFeedObservers();
  currentSettings = { ...DEFAULT_SETTINGS, hasByokKey: false };
  modeVersion = 0;
  cachedRatings.clear();
  mountedBars.clear();
  articleCandidates.clear();
  reportedFeedIds.clear();
  reportedTitledIds.clear();
  manuallyQueuedIds.clear();
  clearPendingBatchLookup();
  pendingEnqueueMap.clear();
  if (enqueueTimer !== null) {
    clearTimeout(enqueueTimer);
    enqueueTimer = null;
  }
}

export function setContentSettingsForTests(
  overrides: Partial<ContentExtensionSettings>
): void {
  const sanitized = sanitizeExtensionSettings({
    ...currentSettings,
    ...overrides,
  });
  currentSettings = {
    ...sanitized,
    hasByokKey:
      typeof overrides.hasByokKey === "boolean"
        ? overrides.hasByokKey
        : currentSettings.hasByokKey,
  };
  if (currentSettings.hasByokKey) {
    clearPendingBatchLookup();
  }
}

function getOrCreateClosedShadowRoot(host: HTMLElement): ShadowRoot {
  const existing = barShadowRoots.get(host);
  if (existing) return existing;
  const shadow = host.attachShadow({ mode: "closed" });
  barShadowRoots.set(host, shadow);
  return shadow;
}

function sendMessage(req: RuntimeRequest): Promise<RuntimeResponse> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(req, (response: RuntimeResponse) => {
      if (chrome.runtime.lastError || !response) {
        resolve({
          ok: false,
          error: "RUNTIME_ERROR",
          message: chrome.runtime.lastError?.message || "插件后台连接失败",
        });
        return;
      }
      resolve(response);
    });
  });
}

/**
 * Loads settings from the background Service Worker (the only context allowed to
 * read the extension local storage area under TRUSTED_CONTEXTS). Returns false when the
 * background could not be reached so callers can fail closed.
 */
async function loadSettings(): Promise<boolean> {
  const versionAtRequest = modeVersion;
  const res = await sendMessage({ type: "GET_SETTINGS" });
  if (!res.ok) return false;
  if ("settings" in res) {
    const sanitized = sanitizeExtensionSettings(res.settings);
    const reportedByok = res.settings.hasByokKey === true;
    // A reply that was requested before a newer BYOK broadcast must never turn
    // privacy mode back off (fail closed); the broadcast's own refresh decides.
    const staleDowngrade =
      versionAtRequest !== modeVersion && currentSettings.hasByokKey && !reportedByok;
    currentSettings = {
      ...sanitized,
      hasByokKey: staleDowngrade ? true : reportedByok,
    };
    if (currentSettings.hasByokKey) {
      clearPendingBatchLookup();
    }
  }
  return true;
}

function rerenderAllUnratedBars(): void {
  for (const [tweetId, bars] of mountedBars.entries()) {
    const rating = cachedRatings.get(tweetId);
    if (rating) continue;
    const candidate = articleCandidates.get(tweetId);
    for (const bar of bars) {
      if (!bar.isConnected) {
        bars.delete(bar);
        continue;
      }
      renderBarContent(bar, tweetId, undefined, candidate);
    }
  }
}

function mergeFeedCandidate(
  existing: FeedArticleCandidate | undefined,
  incoming: FeedArticleCandidate
): FeedArticleCandidate {
  if (!existing) return incoming;
  const authorHandle = incoming.authorHandle || existing.authorHandle;
  const incomingNameGeneric =
    !incoming.authorName.trim() ||
    incoming.authorName === "X 用户" ||
    (authorHandle !== "" &&
      incoming.authorName.trim().toLowerCase() === `@${authorHandle.toLowerCase()}`);
  const existingNameGeneric =
    !existing.authorName.trim() ||
    existing.authorName === "X 用户" ||
    (existing.authorHandle !== "" &&
      existing.authorName.trim().toLowerCase() === `@${existing.authorHandle.toLowerCase()}`);

  return {
    ...incoming,
    authorHandle,
    authorName:
      incomingNameGeneric && !existingNameGeneric
        ? existing.authorName
        : incoming.authorName,
    titleOrExcerpt: pickBetterTitle(incoming.titleOrExcerpt, existing.titleOrExcerpt),
    likes: incoming.likes !== null ? incoming.likes : existing.likes,
    bookmarks: incoming.bookmarks !== null ? incoming.bookmarks : existing.bookmarks,
  };
}

function flushAutoCollectQueue(): void {
  enqueueTimer = null;
  if (!currentSettings.autoCollectFromFeed) {
    pendingEnqueueMap.clear();
    return;
  }
  const batch = Array.from(pendingEnqueueMap.values()).slice(0, MAX_ENQUEUE_BATCH);
  for (const item of batch) {
    pendingEnqueueMap.delete(item.tweetId);
  }
  if (pendingEnqueueMap.size > 0) {
    enqueueTimer = setTimeout(flushAutoCollectQueue, 400);
  }
  if (batch.length === 0) return;

  void sendMessage({
    type: "ENQUEUE_FEED_ARTICLES",
    items: batch,
    manual: false,
  }).then((res) => {
    if (!res.ok) {
      for (const item of batch) {
        reportedFeedIds.delete(item.tweetId);
        reportedTitledIds.delete(item.tweetId);
      }
    }
  });
}

function scheduleAutoCollect(candidate: FeedArticleCandidate): void {
  if (!currentSettings.autoCollectFromFeed) return;
  const hasRealTitle = !isGenericArticleTitle(candidate.titleOrExcerpt);
  if (reportedFeedIds.has(candidate.tweetId)) {
    // Allow one follow-up enqueue when an earlier generic fallback ("X 长文")
    // gets upgraded to a real visible article title after hydration / scroll.
    if (!hasRealTitle || reportedTitledIds.has(candidate.tweetId)) return;
  }

  reportedFeedIds.add(candidate.tweetId);
  if (hasRealTitle) {
    reportedTitledIds.add(candidate.tweetId);
  }
  const prevQueued = pendingEnqueueMap.get(candidate.tweetId);
  pendingEnqueueMap.set(
    candidate.tweetId,
    mergeFeedCandidate(prevQueued, candidate)
  );

  if (enqueueTimer !== null) return;
  enqueueTimer = setTimeout(flushAutoCollectQueue, 400);
}

function buildFallbackCandidate(tweetId: string): FeedArticleCandidate | null {
  const url = buildCanonicalTweetUrl(tweetId);
  if (!url) return null;
  return {
    tweetId,
    kind: "article",
    authorName: "X 用户",
    authorHandle: "",
    titleOrExcerpt: "X 长文",
    likes: null,
    bookmarks: null,
    url,
  };
}

function computeBarRenderSignature(
  tweetId: string,
  rating?: RatingRecord
): string {
  const ratingSig = rating
    ? `rated:${rating.grade}:${rating.total_score}:${rating.rated_at}`
    : `unrated:${currentSettings.autoCollectFromFeed ? "auto" : "manual"}:${
        manuallyQueuedIds.has(tweetId) ? "q" : "nq"
      }`;
  return `${tweetId}|${ratingSig}`;
}

export function renderBarContent(
  bar: HTMLElement,
  tweetId: string,
  rating?: RatingRecord,
  candidateMeta?: FeedArticleCandidate
): ShadowRoot {
  if (candidateMeta) {
    articleCandidates.set(
      tweetId,
      mergeFeedCandidate(articleCandidates.get(tweetId), candidateMeta)
    );
  }

  const shadow = getOrCreateClosedShadowRoot(bar);
  const gradeStyle = rating ? GRADE_COLORS[rating.grade] : null;
  barRenderSignature.set(bar, computeBarRenderSignature(tweetId, rating));

  shadow.replaceChildren();

  const styleEl = document.createElement("style");
  styleEl.textContent = STATIC_BAR_CSS;
  shadow.appendChild(styleEl);

  const wrap = document.createElement("div");
  wrap.className = "wrap";

  const errEl = document.createElement("span");
  errEl.className = "err";
  errEl.id = "xw-err";

  const openExisting = () => {
    const latest = cachedRatings.get(tweetId);
    if (latest) {
      showFloatingRatingCard(latest, currentSettings, { cached: true });
    }
  };

  if (rating && gradeStyle) {
    const gradeBtn = document.createElement("button");
    gradeBtn.type = "button";
    gradeBtn.className = "grade-pill";
    gradeBtn.id = "xw-open";
    gradeBtn.style.background = gradeStyle.bg;
    gradeBtn.style.color = gradeStyle.fg;
    gradeBtn.textContent = `${gradeStyle.label} · ${rating.total_score}`;
    gradeBtn.addEventListener("click", (e) => {
      if (e.isTrusted !== true) return;
      e.stopPropagation();
      openExisting();
    });
    wrap.appendChild(gradeBtn);
  } else {
    if (currentSettings.autoCollectFromFeed || manuallyQueuedIds.has(tweetId)) {
      const queuedSpan = document.createElement("span");
      queuedSpan.className = "queued-pill";
      queuedSpan.id = "xw-queued";
      queuedSpan.textContent = "已收待评";
      wrap.appendChild(queuedSpan);
    } else {
      const queueBtn = document.createElement("button");
      queueBtn.type = "button";
      queueBtn.className = "queue-btn";
      queueBtn.id = "xw-enqueue";
      queueBtn.textContent = "+ 待评";
      queueBtn.addEventListener("click", async (e) => {
        if (e.isTrusted !== true) {
          return;
        }
        e.stopPropagation();

        let candidate = articleCandidates.get(tweetId) ?? null;
        if (!candidate || isGenericArticleTitle(candidate.titleOrExcerpt)) {
          const ownerArticle = barArticles.get(bar);
          if (ownerArticle) {
            const freshMeta = extractFeedArticleMeta(ownerArticle);
            if (freshMeta && freshMeta.tweetId === tweetId) {
              candidate = mergeFeedCandidate(candidate ?? undefined, freshMeta);
              articleCandidates.set(tweetId, candidate);
            }
          }
        }
        if (!candidate) {
          candidate = buildFallbackCandidate(tweetId);
        }
        if (!candidate) {
          errEl.textContent = "无效推文 ID";
          return;
        }

        queueBtn.disabled = true;
        queueBtn.textContent = "收录中...";
        errEl.textContent = "";

        const res = await sendMessage({
          type: "ENQUEUE_FEED_ARTICLES",
          items: [candidate],
          manual: true,
        });
        if (res.ok) {
          manuallyQueuedIds.add(tweetId);
          reportedFeedIds.add(tweetId);
          if (!isGenericArticleTitle(candidate.titleOrExcerpt)) {
            reportedTitledIds.add(tweetId);
          }
          if (mountedBars.get(tweetId)?.has(bar)) {
            updateAllBarsForTweet(tweetId, cachedRatings.get(tweetId));
          } else {
            renderBarContent(bar, tweetId, cachedRatings.get(tweetId), candidate);
          }
        } else {
          queueBtn.disabled = false;
          queueBtn.textContent = "+ 待评";
          errEl.textContent = res.message;
        }
      });
      wrap.appendChild(queueBtn);
    }
  }

  const triggerBtn = document.createElement("button");
  triggerBtn.type = "button";
  triggerBtn.className = "rate-btn";
  triggerBtn.id = "xw-trigger";
  triggerBtn.textContent = rating ? "查看避雷卡" : "避雷评级";

  triggerBtn.addEventListener("click", async (e) => {
    if (e.isTrusted !== true) {
      return;
    }
    e.stopPropagation();
    const existing = cachedRatings.get(tweetId);
    if (existing) {
      showFloatingRatingCard(existing, currentSettings, { cached: true });
      return;
    }

    triggerBtn.disabled = true;
    triggerBtn.textContent = "评级中...";
    errEl.textContent = "";

    const res = await sendMessage({ type: "RATE_TWEET", tweetId });
    if (res.ok && "rating" in res) {
      const validated = validateRatingRecord(res.rating);
      if (validated && validated.tweet_id === tweetId) {
        cachedRatings.set(tweetId, validated);
        updateAllBarsForTweet(tweetId, validated);
        showFloatingRatingCard(validated, currentSettings, { cached: res.cached });
        return;
      }
      triggerBtn.disabled = false;
      triggerBtn.textContent = "避雷评级";
      errEl.textContent = "返回数据校验失败";
    } else if (!res.ok) {
      triggerBtn.disabled = false;
      triggerBtn.textContent = "避雷评级";
      errEl.textContent = res.message;
    }
  });

  wrap.appendChild(triggerBtn);
  wrap.appendChild(errEl);
  shadow.appendChild(wrap);
  return shadow;
}

function isBarConnected(bar: HTMLElement): boolean {
  return bar.isConnected !== false;
}

function isWorthReadBarElement(node: Element | null | undefined): node is HTMLElement {
  if (!node) return false;
  if (typeof node.getAttribute === "function" && node.getAttribute(BAR_MARKER_ATTR) === "1") {
    return true;
  }
  const className =
    typeof (node as HTMLElement).className === "string"
      ? (node as HTMLElement).className
      : typeof node.getAttribute === "function"
        ? node.getAttribute("class") || ""
        : "";
  return className.split(/\s+/).includes(BAR_CLASS);
}

function detachBarFromTracking(bar: HTMLElement): void {
  for (const [id, set] of mountedBars.entries()) {
    if (set.delete(bar) && set.size === 0) {
      mountedBars.delete(id);
    }
  }
}

function removeBarElement(bar: HTMLElement): void {
  detachBarFromTracking(bar);
  try {
    if (typeof bar.remove === "function") {
      bar.remove();
      return;
    }
    const parent = bar.parentElement as
      | (Element & { removeChild?: (child: Element) => void; children?: Element[] })
      | null;
    if (parent && typeof parent.removeChild === "function") {
      parent.removeChild(bar);
    } else if (parent && Array.isArray(parent.children)) {
      const idx = parent.children.indexOf(bar);
      if (idx >= 0) parent.children.splice(idx, 1);
      (bar as unknown as { parentElement: Element | null }).parentElement = null;
    }
  } catch {
    // Ignore detach errors on synthetic test nodes
  }
}

function isDescendantOrSelf(node: Element | null | undefined, ancestor: Element): boolean {
  let cur: Element | null | undefined = node;
  while (cur) {
    if (cur === ancestor) return true;
    cur = cur.parentElement;
  }
  return false;
}

function areNestedElements(a: Element | undefined, b: Element): boolean {
  if (!a) return false;
  return a === b || isDescendantOrSelf(a, b) || isDescendantOrSelf(b, a);
}

function isDetailPageForTweet(tweetId: string): boolean {
  if (typeof window === "undefined") return false;
  const pathname = (window as { location?: { pathname?: unknown } }).location?.pathname;
  if (typeof pathname !== "string" || pathname.length === 0) return false;
  return (
    pathname.includes(`/status/${tweetId}`) ||
    pathname.includes(`/statuses/${tweetId}`) ||
    pathname.includes(`/article/${tweetId}`) ||
    pathname.includes(`/articles/${tweetId}`)
  );
}

function findDedupeScopeRoot(article: Element, tweetId: string): Element | null {
  let cur: Element | null = article.parentElement;
  for (let depth = 0; depth < 12 && cur; depth += 1) {
    const testId = typeof cur.getAttribute === "function" ? cur.getAttribute("data-testid") : null;
    if (testId === "cellInnerDiv" || testId === "twitterArticleReadView") {
      return cur;
    }
    cur = cur.parentElement;
  }
  if (isDetailPageForTweet(tweetId) && typeof document !== "undefined" && document.body) {
    return document.body;
  }
  return null;
}

function collectBarsInElement(root: Element | null): HTMLElement[] {
  if (!root) return [];
  const found = new Set<HTMLElement>();
  if (typeof root.querySelectorAll === "function") {
    try {
      for (const el of Array.from(
        root.querySelectorAll(`.${BAR_CLASS}, [${BAR_MARKER_ATTR}="1"]`)
      )) {
        if (isWorthReadBarElement(el)) found.add(el);
      }
    } catch {
      // Fallback to child traversal in lightweight mock DOMs
    }
  }
  const directChildren = (root as { children?: ArrayLike<Element> }).children;
  if (directChildren) {
    for (const child of Array.from(directChildren)) {
      if (isWorthReadBarElement(child)) found.add(child);
    }
  }
  return Array.from(found);
}

function insertBarAtMountPoint(
  bar: HTMLElement,
  parent: Element,
  before: Element | null
): void {
  if (before && typeof parent.insertBefore === "function") {
    parent.insertBefore(bar, before);
    return;
  }
  parent.appendChild(bar);
}

function isAlreadyAtMountPoint(
  bar: HTMLElement,
  parent: Element,
  before: Element | null
): boolean {
  if (bar.parentElement !== parent) return false;
  if (!before) return true;
  const nextEl = (bar as { nextElementSibling?: Element | null }).nextElementSibling;
  if (nextEl !== undefined) {
    return nextEl === before;
  }
  const siblings = (parent as { children?: ArrayLike<Element> }).children;
  if (siblings) {
    const arr = Array.from(siblings);
    const idx = arr.indexOf(bar);
    return idx >= 0 && arr[idx + 1] === before;
  }
  return true;
}

function updateAllBarsForTweet(tweetId: string, rating?: RatingRecord) {
  const bars = mountedBars.get(tweetId);
  if (!bars) return;
  const candidate = articleCandidates.get(tweetId);
  const seenParents = new Set<Element>();
  const seenArticles: Element[] = [];
  for (const bar of Array.from(bars)) {
    if (!isBarConnected(bar) || !barShadowRoots.has(bar)) {
      bars.delete(bar);
      continue;
    }
    const parent = bar.parentElement;
    const ownerArticle = barArticles.get(bar);
    const duplicateParent = parent !== null && seenParents.has(parent);
    const duplicateArticle =
      ownerArticle !== undefined &&
      seenArticles.some((seen) => areNestedElements(seen, ownerArticle));
    if (duplicateParent || duplicateArticle) {
      removeBarElement(bar);
      continue;
    }
    if (parent) seenParents.add(parent);
    if (ownerArticle) seenArticles.push(ownerArticle);
    renderBarContent(bar, tweetId, rating, candidate);
  }
}

function scheduleBatchLookup(tweetId: string) {
  // Privacy isolation: in BYOK mode, never report browsed Tweet IDs to apiBaseUrl/api/ratings/batch.
  if (currentSettings.hasByokKey) return;
  if (cachedRatings.has(tweetId)) return;
  pendingBatchIds.add(tweetId);

  if (batchTimer !== null) return;
  batchTimer = setTimeout(async () => {
    const ids = Array.from(pendingBatchIds).slice(0, 50);
    pendingBatchIds.clear();
    batchTimer = null;

    if (currentSettings.hasByokKey || ids.length === 0) return;

    // content.ts cannot read the extension local storage area (TRUSTED_CONTEXTS), and clearing
    // or setting a BYOK key in the popup does not necessarily change sync storage.
    // Re-confirm the live hasByokKey state from the background right before any
    // batch lookup; fail closed if the background is unreachable or the mode
    // changed while we were asking.
    const versionBefore = modeVersion;
    const refreshed = await loadSettings();
    if (!refreshed || currentSettings.hasByokKey || modeVersion !== versionBefore) return;

    const res = await sendMessage({ type: "BATCH_RATINGS", tweetIds: ids });
    if (res.ok && "ratings" in res) {
      for (const [id, rawRating] of Object.entries(res.ratings)) {
        const validated = validateRatingRecord(rawRating);
        if (validated && validated.tweet_id === id) {
          cachedRatings.set(id, validated);
          updateAllBarsForTweet(id, validated);
        }
      }
    }
  }, 350);
}

function hasConnectedBarForArticle(tweetId: string, article: Element): boolean {
  const mapped = articleToBar.get(article);
  if (
    mapped &&
    isBarConnected(mapped) &&
    barShadowRoots.has(mapped) &&
    mapped.getAttribute(BAR_TWEET_ID_ATTR) === tweetId
  ) {
    return true;
  }
  const bars = mountedBars.get(tweetId);
  if (!bars) return false;
  for (const bar of bars) {
    if (isBarConnected(bar) && barShadowRoots.has(bar) && barArticles.get(bar) === article) {
      articleToBar.set(article, bar);
      return true;
    }
  }
  return false;
}

/**
 * Strictly idempotent single-bar mount & reconciliation for an X Article:
 * guarantees at most ONE `.x-worthread-inline-bar` across the article, its mount
 * container, nested `<article>` wrappers, and its enclosing cell/read-view scope,
 * cleaning up any stale/unowned/duplicate nodes and updating the surviving bar in-place.
 */
function ensureSingleBarForArticle(
  article: Element,
  tweetId: string,
  candidateMeta: FeedArticleCandidate | null
): HTMLElement {
  let mergedCandidate = articleCandidates.get(tweetId);
  if (candidateMeta) {
    mergedCandidate = mergeFeedCandidate(mergedCandidate, candidateMeta);
    articleCandidates.set(tweetId, mergedCandidate);
    if (currentSettings.autoCollectFromFeed) {
      scheduleAutoCollect(mergedCandidate);
    }
  }

  const { parent: mountParent, before: mountBefore } =
    resolveInlineBarMountPoint(article);
  const scopeRoot = findDedupeScopeRoot(article, tweetId);

  const existingBars = new Set<HTMLElement>();
  const addIfRelevant = (bar: HTMLElement, requireMatchingOrUnsetId: boolean) => {
    const barTweetId =
      typeof bar.getAttribute === "function" ? bar.getAttribute(BAR_TWEET_ID_ATTR) : null;
    if (requireMatchingOrUnsetId && barTweetId && barTweetId !== tweetId) return;
    existingBars.add(bar);
  };

  for (const bar of collectBarsInElement(article)) {
    const barTweetId =
      typeof bar.getAttribute === "function" ? bar.getAttribute(BAR_TWEET_ID_ATTR) : null;
    // Keep bars inside nested quoted tweets untouched unless they belong to this tweetId.
    let insideDifferentNestedArticle = false;
    let cur: Element | null = bar.parentElement;
    while (cur && cur !== article) {
      const tag = (cur.tagName || "").toUpperCase();
      const testId =
        typeof cur.getAttribute === "function" ? cur.getAttribute("data-testid") : null;
      if (
        (tag === "ARTICLE" || testId === "quoteTweet" || testId === "quotedTweet") &&
        barTweetId &&
        barTweetId !== tweetId
      ) {
        insideDifferentNestedArticle = true;
        break;
      }
      cur = cur.parentElement;
    }
    if (!insideDifferentNestedArticle) {
      existingBars.add(bar);
    }
  }

  for (const bar of collectBarsInElement(mountParent)) {
    // Only bars that are direct children of mountParent share the exact anchor container.
    if (bar.parentElement === mountParent) {
      existingBars.add(bar);
    }
  }

  if (scopeRoot) {
    for (const bar of collectBarsInElement(scopeRoot)) {
      addIfRelevant(bar, true);
    }
  }

  const trackedForTweet = mountedBars.get(tweetId);
  if (trackedForTweet) {
    for (const bar of trackedForTweet) {
      const ownerArticle = barArticles.get(bar);
      if (
        areNestedElements(ownerArticle, article) ||
        bar.parentElement === mountParent ||
        (scopeRoot !== null && isDescendantOrSelf(bar, scopeRoot))
      ) {
        existingBars.add(bar);
      }
    }
  }

  let keeper: HTMLElement | null = null;
  for (const bar of existingBars) {
    if (!barShadowRoots.has(bar) || !isBarConnected(bar)) continue;
    const barTweetId =
      typeof bar.getAttribute === "function" ? bar.getAttribute(BAR_TWEET_ID_ATTR) : null;
    if (
      isAlreadyAtMountPoint(bar, mountParent, mountBefore) &&
      barTweetId === tweetId
    ) {
      keeper = bar;
      break;
    }
    if (!keeper) {
      keeper = bar;
    }
  }

  for (const bar of existingBars) {
    if (bar !== keeper) {
      removeBarElement(bar);
    }
  }

  if (!keeper) {
    keeper = document.createElement("div");
    keeper.className = BAR_CLASS;
    keeper.setAttribute(BAR_MARKER_ATTR, "1");
    keeper.setAttribute(BAR_TWEET_ID_ATTR, tweetId);
    insertBarAtMountPoint(keeper, mountParent, mountBefore);
    barArticles.set(keeper, article);
  } else {
    const prevTweetId =
      typeof keeper.getAttribute === "function"
        ? keeper.getAttribute(BAR_TWEET_ID_ATTR)
        : null;
    if (prevTweetId && prevTweetId !== tweetId) {
      const oldSet = mountedBars.get(prevTweetId);
      if (oldSet) {
        oldSet.delete(keeper);
        if (oldSet.size === 0) mountedBars.delete(prevTweetId);
      }
    }
    keeper.setAttribute(BAR_MARKER_ATTR, "1");
    keeper.setAttribute(BAR_TWEET_ID_ATTR, tweetId);

    const existingOwner = barArticles.get(keeper);
    const ownedBySameArticle = !existingOwner || existingOwner === article;
    const upgradeFromFallbackAppend =
      existingOwner !== undefined &&
      keeper.parentElement === existingOwner &&
      mountBefore !== null;
    if (
      (ownedBySameArticle || upgradeFromFallbackAppend) &&
      !isAlreadyAtMountPoint(keeper, mountParent, mountBefore)
    ) {
      insertBarAtMountPoint(keeper, mountParent, mountBefore);
      barArticles.set(keeper, article);
    } else if (!existingOwner) {
      barArticles.set(keeper, article);
    }
  }

  article.setAttribute(PROCESSED_ATTR, tweetId);
  articleToBar.set(article, keeper);

  let set = mountedBars.get(tweetId);
  if (!set) {
    set = new Set();
    mountedBars.set(tweetId, set);
  }
  set.add(keeper);

  const existingRating = cachedRatings.get(tweetId);
  const nextSig = computeBarRenderSignature(tweetId, existingRating);
  if (barRenderSignature.get(keeper) !== nextSig) {
    renderBarContent(keeper, tweetId, existingRating, mergedCandidate);
  }
  if (!existingRating && !currentSettings.hasByokKey) {
    scheduleBatchLookup(tweetId);
  }
  return keeper;
}

function observePendingArticle(article: Element): void {
  if (!activeIntersectionObserver) return;
  if (observedArticles.has(article)) return;
  observedArticles.add(article);
  try {
    activeIntersectionObserver.observe(article);
  } catch {
    // Ignore observe errors on detached/mock nodes
  }
}

function unobserveArticle(article: Element): void {
  if (!activeIntersectionObserver || !observedArticles.has(article)) return;
  observedArticles.delete(article);
  try {
    activeIntersectionObserver.unobserve(article);
  } catch {
    // Ignore unobserve errors
  }
}

function scheduleDebouncedScan(delayMs: number, useScrollTimer = false): void {
  if (useScrollTimer) {
    if (scrollDebounceTimer !== null) {
      clearTimeout(scrollDebounceTimer);
    }
    scrollDebounceTimer = setTimeout(() => {
      scrollDebounceTimer = null;
      scanFeed();
    }, delayMs);
    return;
  }

  if (scanDebounceTimer !== null) return;
  scanDebounceTimer = setTimeout(() => {
    scanDebounceTimer = null;
    scanFeed();
  }, delayMs);
}

/**
 * After returning to public mode, resume cache lookups for bars of articles that
 * are currently visible and still unrated.
 */
function resumePublicLookupsForVisibleArticles(): void {
  if (currentSettings.hasByokKey) return;
  for (const [tweetId, bars] of mountedBars.entries()) {
    if (cachedRatings.has(tweetId)) continue;
    for (const bar of bars) {
      if (bar.isConnected === false) continue;
      const article = barArticles.get(bar);
      if (article && isElementVisibleInViewport(article)) {
        scheduleBatchLookup(tweetId);
        break;
      }
    }
  }
}

/**
 * Handles the background's SETTINGS_UPDATED broadcast (sent after the popup saves
 * or clears a BYOK key — clearing only touches the extension-local key area, so no sync
 * change would ever reach this content script).
 * - hasByokKey = true: switch to BYOK immediately, drop queued lookups & timer.
 * - hasByokKey = false: re-confirm via GET_SETTINGS, then re-render unrated bars
 *   and resume public cache lookups for visible articles.
 */
export async function applySettingsUpdatedBroadcast(
  raw: unknown,
  sender?: chrome.runtime.MessageSender
): Promise<boolean> {
  const runtimeId =
    typeof chrome !== "undefined" && chrome.runtime ? chrome.runtime.id : undefined;
  if (sender && runtimeId && sender.id !== runtimeId) return false;
  const message = validateSettingsUpdatedBroadcast(raw);
  if (!message) return false;

  modeVersion += 1;
  const version = modeVersion;

  if (message.hasByokKey) {
    currentSettings = { ...currentSettings, hasByokKey: true };
    clearPendingBatchLookup();
    await loadSettings();
    rerenderAllUnratedBars();
    return true;
  }

  const refreshed = await loadSettings();
  if (!refreshed || version !== modeVersion) return true;
  rerenderAllUnratedBars();
  if (!currentSettings.hasByokKey) {
    resumePublicLookupsForVisibleArticles();
    scanFeed();
  }
  return true;
}

function isOwnUiNode(node: Node): boolean {
  if (!node || node.nodeType !== 1) return false;
  const el = node as Element;
  return el.id === OVERLAY_HOST_ID || isWorthReadBarElement(el);
}

function mutationsNeedFeedScan(records?: MutationRecord[]): boolean {
  if (!records || records.length === 0) return true;
  for (const record of records) {
    if (record.type !== "childList") continue;
    for (const list of [record.addedNodes, record.removedNodes]) {
      if (!list) continue;
      for (const node of Array.from(list)) {
        if (node.nodeType === 1 && !isOwnUiNode(node)) {
          return true;
        }
      }
    }
  }
  return false;
}

export function scanFeed() {
  const articles = document.querySelectorAll("article");
  for (const article of Array.from(articles)) {
    const processedId = article.getAttribute(PROCESSED_ATTR);
    if (processedId && hasConnectedBarForArticle(processedId, article)) {
      const barsInArticle = collectBarsInElement(article).filter((b) => {
        const id = typeof b.getAttribute === "function" ? b.getAttribute(BAR_TWEET_ID_ATTR) : null;
        return !id || id === processedId;
      });
      if (barsInArticle.length > 1) {
        ensureSingleBarForArticle(
          article,
          processedId,
          articleCandidates.get(processedId) ?? null
        );
        continue;
      }

      const existingCandidate = articleCandidates.get(processedId);
      if (existingCandidate && isGenericArticleTitle(existingCandidate.titleOrExcerpt)) {
        const upgradedTitle = extractPrimaryArticleTitle(article);
        if (!isGenericArticleTitle(upgradedTitle)) {
          const upgraded = mergeFeedCandidate(existingCandidate, {
            ...existingCandidate,
            titleOrExcerpt: upgradedTitle,
          });
          articleCandidates.set(processedId, upgraded);
          if (currentSettings.autoCollectFromFeed) {
            scheduleAutoCollect(upgraded);
          }
        }
      } else if (
        currentSettings.autoCollectFromFeed &&
        !reportedFeedIds.has(processedId) &&
        existingCandidate
      ) {
        scheduleAutoCollect(existingCandidate);
      }
      continue;
    }

    // Fast structural pre-check: skip normal tweets & Blue-V long posts before
    // paying for layout/computed-style visibility checks or IntersectionObserver.
    if (!hasArticleMarkerElement(article)) {
      unobserveArticle(article);
      continue;
    }

    if (!isElementVisibleInViewport(article)) {
      observePendingArticle(article);
      continue;
    }
    unobserveArticle(article);
    const detected = detectLongFormArticleNode(article);
    if (detected.isCandidate && detected.tweetId) {
      const candidateMeta = extractFeedArticleMeta(article, detected);
      ensureSingleBarForArticle(article, detected.tweetId, candidateMeta);
    }
  }
}

export function setupFeedObservers(): () => void {
  cleanupFeedObservers();

  if (typeof IntersectionObserver === "function") {
    activeIntersectionObserver = new IntersectionObserver((entries) => {
      const hasVisible = entries.some((entry) => entry.isIntersecting);
      if (hasVisible) {
        scheduleDebouncedScan(120, true);
      }
    });
  }

  if (
    typeof window !== "undefined" &&
    typeof window.addEventListener === "function"
  ) {
    activeViewportListener = () => {
      scheduleDebouncedScan(150, true);
    };
    window.addEventListener("scroll", activeViewportListener, { passive: true });
    window.addEventListener("resize", activeViewportListener, { passive: true });
  }

  if (
    typeof MutationObserver === "function" &&
    typeof document !== "undefined" &&
    document.body
  ) {
    activeMutationObserver = new MutationObserver((records) => {
      if (mutationsNeedFeedScan(records)) {
        scheduleDebouncedScan(300, false);
      }
    });
    activeMutationObserver.observe(document.body, {
      childList: true,
      subtree: true,
    });
  }

  if (
    typeof chrome !== "undefined" &&
    chrome.storage?.onChanged?.addListener
  ) {
    activeStorageListener = (_changes, areaName) => {
      if (areaName === "sync") {
        void loadSettings().then(() => {
          rerenderAllUnratedBars();
          if (currentSettings.autoCollectFromFeed) {
            scanFeed();
          }
        });
      }
    };
    chrome.storage.onChanged.addListener(activeStorageListener);
  }

  if (typeof chrome !== "undefined" && chrome.runtime?.onMessage?.addListener) {
    activeRuntimeListener = (message, sender) => {
      void applySettingsUpdatedBroadcast(message, sender);
      return false;
    };
    chrome.runtime.onMessage.addListener(activeRuntimeListener);
  }

  return cleanupFeedObservers;
}

async function init() {
  await loadSettings();
  setupFeedObservers();
  scanFeed();
}

if (
  typeof document !== "undefined" &&
  typeof chrome !== "undefined" &&
  chrome.runtime &&
  typeof chrome.runtime.sendMessage === "function"
) {
  void init();
}
