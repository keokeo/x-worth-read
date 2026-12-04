import {
  computeLocalPreScreenHint,
  detectLongFormArticleNode,
  extractFeedArticleMeta,
  hasArticleMarkerElement,
  isElementVisibleInViewport,
  readVisibleDomMetrics,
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
} from "../../web/src/shared/scoring";

const PROCESSED_ATTR = "data-x-worthread-id";
const BAR_CLASS = "x-worthread-inline-bar";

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
.hint-pill {
  font-size: 11px;
  font-weight: 700;
  padding: 2.5px 8px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.06);
  color: #475569;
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
      const localHint = bar.getAttribute("data-local-hint") || null;
      renderBarContent(bar, tweetId, localHint, undefined, candidate);
    }
  }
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
      }
    }
  });
}

function scheduleAutoCollect(candidate: FeedArticleCandidate): void {
  if (!currentSettings.autoCollectFromFeed) return;
  if (reportedFeedIds.has(candidate.tweetId)) return;

  reportedFeedIds.add(candidate.tweetId);
  pendingEnqueueMap.set(candidate.tweetId, candidate);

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

export function renderBarContent(
  bar: HTMLElement,
  tweetId: string,
  localHint: string | null,
  rating?: RatingRecord,
  candidateMeta?: FeedArticleCandidate
): ShadowRoot {
  if (candidateMeta) {
    articleCandidates.set(tweetId, candidateMeta);
  }

  const shadow = getOrCreateClosedShadowRoot(bar);
  const gradeStyle = rating ? GRADE_COLORS[rating.grade] : null;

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
    if (localHint) {
      const hintSpan = document.createElement("span");
      hintSpan.className = "hint-pill";
      hintSpan.textContent = localHint;
      wrap.appendChild(hintSpan);
    }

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

        const candidate =
          articleCandidates.get(tweetId) ?? buildFallbackCandidate(tweetId);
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
          if (mountedBars.get(tweetId)?.has(bar)) {
            updateAllBarsForTweet(tweetId, cachedRatings.get(tweetId));
          } else {
            renderBarContent(
              bar,
              tweetId,
              localHint,
              cachedRatings.get(tweetId),
              candidate
            );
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

function updateAllBarsForTweet(tweetId: string, rating?: RatingRecord) {
  const bars = mountedBars.get(tweetId);
  if (!bars) return;
  const candidate = articleCandidates.get(tweetId);
  for (const bar of bars) {
    if (!bar.isConnected) {
      bars.delete(bar);
      continue;
    }
    const localHint = bar.getAttribute("data-local-hint") || null;
    renderBarContent(bar, tweetId, localHint, rating, candidate);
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
  const bars = mountedBars.get(tweetId);
  if (!bars) return false;
  for (const bar of bars) {
    if (bar.isConnected !== false && barArticles.get(bar) === article) {
      return true;
    }
  }
  return false;
}

function deriveLocalPreScreenHint(
  article: Element,
  candidateMeta: FeedArticleCandidate | null
): string | null {
  if (candidateMeta) {
    const { likes, bookmarks } = candidateMeta;
    const bookmarkToLikeRatio =
      likes && likes > 0 && bookmarks !== null
        ? Math.round((bookmarks / likes) * 100) / 100
        : null;
    return computeLocalPreScreenHint({
      likes,
      bookmarks,
      replies: null,
      bookmarkToLikeRatio,
    });
  }
  return computeLocalPreScreenHint(readVisibleDomMetrics(article));
}

function mountBarOnArticle(
  article: Element,
  tweetId: string,
  candidateMeta: FeedArticleCandidate | null
) {
  if (candidateMeta) {
    articleCandidates.set(tweetId, candidateMeta);
    if (currentSettings.autoCollectFromFeed) {
      scheduleAutoCollect(candidateMeta);
    }
  }

  if (article.getAttribute(PROCESSED_ATTR) === tweetId) return;
  article.setAttribute(PROCESSED_ATTR, tweetId);

  const localHint = deriveLocalPreScreenHint(article, candidateMeta);

  const bar = document.createElement("div");
  bar.className = BAR_CLASS;
  if (localHint) bar.setAttribute("data-local-hint", localHint);

  barArticles.set(bar, article);

  const actionBar = article.querySelector('[role="group"]');
  if (actionBar && actionBar.parentElement) {
    actionBar.parentElement.insertBefore(bar, actionBar);
  } else {
    article.appendChild(bar);
  }

  let set = mountedBars.get(tweetId);
  if (!set) {
    set = new Set();
    mountedBars.set(tweetId, set);
  }
  set.add(bar);

  const existing = cachedRatings.get(tweetId);
  renderBarContent(bar, tweetId, localHint, existing, candidateMeta ?? undefined);
  if (!existing && !currentSettings.hasByokKey) {
    scheduleBatchLookup(tweetId);
  }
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

export function scanFeed() {
  const articles = document.querySelectorAll("article");
  for (const article of Array.from(articles)) {
    const processedId = article.getAttribute(PROCESSED_ATTR);
    if (processedId && hasConnectedBarForArticle(processedId, article)) {
      if (currentSettings.autoCollectFromFeed && !reportedFeedIds.has(processedId)) {
        const existingCandidate = articleCandidates.get(processedId);
        if (existingCandidate) {
          scheduleAutoCollect(existingCandidate);
        }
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
      mountBarOnArticle(article, detected.tweetId, candidateMeta);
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
    activeMutationObserver = new MutationObserver(() => {
      scheduleDebouncedScan(300, false);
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
