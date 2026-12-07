import {
  isGenericArticleTitle,
  pickBetterTitle,
} from "../../web/src/shared/scoring";
import {
  BYOK_CLEAR_NOT_REMOVED_MESSAGE,
  BYOK_READBACK_FAILED_MESSAGE,
  BYOK_SAVE_EMPTY_NOT_REMOVED_MESSAGE,
  BYOK_SAVE_NOT_CONFIRMED_MESSAGE,
  BYOK_SECRETS_KEY,
  BYOK_TRANSITION_RECOVERY_MS,
  BYOK_TRANSITIONS_KEY,
  ByokStorageNotConfirmedError,
  byokEntryHasGeminiKey,
  byokEntryHasLegacyFields,
  clearByokSecrets,
  ensureTrustedLocalStorageAccess,
  normalizeByokSubmission,
  purgeByokFromSyncStorage,
  rateTweetWithByok,
  readByokSecretsStatus,
  readByokStorageEntry,
  readByokTransitionRecords,
  saveByokSecrets,
  verifyByokStorageState,
  writeByokTransitionRecords,
} from "./byok";
import {
  buildSafeBackendUrl,
  isTrustedExtensionPageSender as isTrustedExtensionPageSenderFor,
  MAX_BATCH_TWEET_IDS,
  MAX_DISMISSED_IDS,
  MAX_QUEUE_ITEMS,
  sanitizeByokSecrets,
  sanitizeExtensionSettings,
  sanitizeFeedArticleCandidate,
  sanitizeStoredQueueState,
  validateBatchRatingsResponse,
  validateRateApiResponse,
  validateRatingRecord,
  validateRuntimeRequest,
} from "./security";
import {
  type ByokSecrets,
  type ByokTransitionOp,
  type ByokTransitionRecord,
  type ClearQueueMode,
  type ExtensionSettings,
  type FeedArticleCandidate,
  type QueueItem,
  type QueueStoreState,
  type QueueSummary,
  type RatingRecord,
  type RuntimeResponse,
  type SettingsUpdatedBroadcast,
} from "./types";

export {
  BYOK_CLEAR_NOT_REMOVED_MESSAGE,
  BYOK_READBACK_FAILED_MESSAGE,
  BYOK_SAVE_EMPTY_NOT_REMOVED_MESSAGE,
  BYOK_SAVE_NOT_CONFIRMED_MESSAGE,
  BYOK_SECRETS_KEY,
  BYOK_TRANSITION_RECOVERY_MS,
  BYOK_TRANSITIONS_KEY,
};
export const SETTINGS_KEY = "x_worthread_settings";
export const QUEUE_STORAGE_KEY = "x_worthread_queue";
const LOCAL_CACHE_TTL_MS = 10 * 60 * 1000;
const LEGACY_TOKEN_STORAGE_KEYS = ["ownerToken", "ownerBypassToken"] as const;

const memoryCache = new Map<string, { record: RatingRecord; expiresAt: number }>();
let queueOpChain: Promise<unknown> = Promise.resolve();
let lastDiscoveredMs = 0;

/**
 * BYOK key changes (privacy isolation for public cache lookups).
 *
 * The popup NEVER touches the BYOK key itself: it sends SAVE_BYOK_SECRETS /
 * CLEAR_BYOK_SECRETS and the Service Worker performs, inside ONE serialized
 * `withModeLock` critical section and without leaving it:
 *   1. ensureTrustedLocalStorageAccess() (TRUSTED_CONTEXTS, fail closed);
 *   2. an in-memory marker + a persisted `in_flight` transition record;
 *   3. the actual chrome.storage.local set / remove of the key;
 *   4. a fresh read of the real key state; the record is removed only once that
 *      state is confirmed, otherwise it stays (`in_flight` / `uncertain`).
 * Every public /api/ratings/batch request runs its whole decision inside the
 * same lock, and additionally refuses at once while any marker is held. So
 * however long the write takes (there is no lease that could expire under
 * it), no Tweet ID can leave before the new key state is confirmed.
 * Records left by a crashed worker / an uncertain write keep blocking in every
 * later worker instance until, after BYOK_TRANSITION_RECOVERY_MS, the real key
 * state can be read and is determinate — or a new SAVE / CLEAR succeeds.
 */
let byokModeEpoch = 0;
/** Ops whose storage write is executing (or still pending) in THIS worker. */
const activeByokOps = new Set<string>();
/** Ops this worker confirmed; a leftover record with this id is ignored and cleaned up. */
const resolvedByokOps = new Set<string>();
let modeOpChain: Promise<unknown> = Promise.resolve();
let byokOpCounter = 0;

/** Upper bound on how long the critical section waits for a single storage write. */
export const BYOK_STORAGE_WRITE_TIMEOUT_MS = 120_000;

function withModeLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = modeOpChain.then(fn, fn);
  modeOpChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

function createByokOpId(): string {
  byokOpCounter += 1;
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  const rand =
    c && typeof c.randomUUID === "function"
      ? c.randomUUID().replace(/-/g, "").slice(0, 16)
      : Math.random().toString(36).slice(2, 12);
  return `op${Date.now().toString(36)}${byokOpCounter.toString(36)}${rand}`.slice(0, 64);
}

/**
 * True while public batch lookups must stay blocked: a live op in this worker,
 * an unreadable record store, or any persisted record that is not yet safely
 * reconcilable. A record not owned by a live op is dropped only when its
 * recovery grace has elapsed AND the real key state is readable and determinate.
 * Must run inside withModeLock.
 */
async function isAnyByokTransitionActive(now: number = Date.now()): Promise<boolean> {
  if (activeByokOps.size > 0) return true;
  const persisted = await readByokTransitionRecords(now);
  if (persisted.state !== "known") return true;
  const records = { ...persisted.records };
  let dirty = persisted.dirty;
  for (const id of Object.keys(records)) {
    if (resolvedByokOps.has(id)) {
      delete records[id];
      dirty = true;
    }
  }
  const pastGrace = Object.values(records).filter((r) => now >= r.expiresAt);
  if (pastGrace.length > 0) {
    const status = await readByokSecretsStatus();
    if (status.state !== "unknown") {
      for (const r of pastGrace) delete records[r.id];
      dirty = true;
    }
  }
  if (dirty) {
    try {
      await writeByokTransitionRecords(records);
    } catch {
      // Best effort: the normalized view is used either way.
    }
  }
  return Object.keys(records).length > 0;
}

export function getActiveByokOpIdsForTests(): string[] {
  return Array.from(activeByokOps);
}

export function getByokModeEpochForTests(): number {
  return byokModeEpoch;
}

/** Marks a BYOK mode change; in-progress public lookups re-check and abort. */
export function bumpByokModeEpoch(): void {
  byokModeEpoch += 1;
}

export function clearMemoryCacheForTests(): void {
  memoryCache.clear();
  queueOpChain = Promise.resolve();
  modeOpChain = Promise.resolve();
  byokModeEpoch = 0;
  activeByokOps.clear();
  resolvedByokOps.clear();
  lastDiscoveredMs = 0;
}

function nextDiscoveredIso(): string {
  const now = Date.now();
  lastDiscoveredMs = now > lastDiscoveredMs ? now : lastDiscoveredMs + 1;
  return new Date(lastDiscoveredMs).toISOString();
}

function withQueueLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = queueOpChain.then(fn, fn);
  queueOpChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

export function formatBadgeText(pendingCount: number): string {
  if (!Number.isFinite(pendingCount) || pendingCount <= 0) return "";
  if (pendingCount > 99) return "99+";
  return String(Math.floor(pendingCount));
}

export function computeQueueSummary(items: QueueItem[]): QueueSummary {
  let pending = 0;
  let rated = 0;
  for (const item of items) {
    if (item.status === "rated") {
      rated += 1;
    } else {
      pending += 1;
    }
  }
  return { total: items.length, pending, rated };
}

export async function syncActionBadge(items: QueueItem[]): Promise<void> {
  if (typeof chrome === "undefined" || !chrome.action?.setBadgeText) return;
  const { pending } = computeQueueSummary(items);
  const text = formatBadgeText(pending);
  try {
    await chrome.action.setBadgeText({ text });
    if (pending > 0) {
      await chrome.action.setBadgeBackgroundColor?.({ color: "#059669" });
      await chrome.action.setBadgeTextColor?.({ color: "#FFFFFF" });
    }
  } catch {
    // Ignore badge update errors in non-action or test contexts
  }
}

async function readQueueStateWithMeta(): Promise<{
  state: QueueStoreState;
  hadLegacyOrInvalidItems: boolean;
}> {
  if (typeof chrome === "undefined" || !chrome.storage?.local) {
    return {
      state: { items: [], dismissedIds: [] },
      hadLegacyOrInvalidItems: false,
    };
  }
  try {
    const data = await chrome.storage.local.get(QUEUE_STORAGE_KEY);
    const raw = data[QUEUE_STORAGE_KEY];
    const sanitized = sanitizeStoredQueueState(raw);
    const rawItemCount =
      raw &&
      typeof raw === "object" &&
      !Array.isArray(raw) &&
      Array.isArray((raw as { items?: unknown }).items)
        ? (raw as { items: unknown[] }).items.length
        : 0;
    return {
      state: sanitized,
      hadLegacyOrInvalidItems: rawItemCount !== sanitized.items.length,
    };
  } catch {
    return {
      state: { items: [], dismissedIds: [] },
      hadLegacyOrInvalidItems: false,
    };
  }
}

async function readQueueState(): Promise<QueueStoreState> {
  const { state } = await readQueueStateWithMeta();
  return state;
}

async function writeQueueState(state: QueueStoreState): Promise<void> {
  if (typeof chrome === "undefined" || !chrome.storage?.local) return;
  await chrome.storage.local.set({ [QUEUE_STORAGE_KEY]: state });
}

export async function refreshActionBadgeFromStorage(): Promise<void> {
  const state = await withQueueLock(async () => {
    const { state: current, hadLegacyOrInvalidItems } = await readQueueStateWithMeta();
    if (hadLegacyOrInvalidItems) {
      try {
        await writeQueueState(current);
      } catch {
        // Ignore storage write failure during opportunistic legacy queue cleanup
      }
    }
    return current;
  });
  await syncActionBadge(state.items);
}

function isGenericAuthorName(name: string, handle: string): boolean {
  const trimmed = name.trim();
  if (!trimmed || trimmed === "X 用户") return true;
  if (handle && trimmed.toLowerCase() === `@${handle.toLowerCase()}`) return true;
  return false;
}

function mergeQueueCandidate(
  existing: QueueItem,
  incoming: FeedArticleCandidate
): FeedArticleCandidate {
  const authorHandle = incoming.authorHandle || existing.authorHandle;
  const authorName =
    isGenericAuthorName(incoming.authorName, authorHandle) &&
    !isGenericAuthorName(existing.authorName, existing.authorHandle)
      ? existing.authorName
      : incoming.authorName;
  return {
    ...incoming,
    authorHandle,
    authorName,
    titleOrExcerpt: pickBetterTitle(incoming.titleOrExcerpt, existing.titleOrExcerpt),
    likes: incoming.likes !== null ? incoming.likes : existing.likes,
    bookmarks: incoming.bookmarks !== null ? incoming.bookmarks : existing.bookmarks,
  };
}

function applyRatingToQueueItem(item: QueueItem, rating: RatingRecord): QueueItem {
  const authorHandle = item.authorHandle || rating.author_handle;
  const authorName =
    isGenericAuthorName(item.authorName, authorHandle) &&
    rating.author_name.trim().length > 0
      ? rating.author_name.trim()
      : item.authorName;
  const titleOrExcerpt = isGenericArticleTitle(item.titleOrExcerpt)
    ? pickBetterTitle(rating.title, item.titleOrExcerpt)
    : item.titleOrExcerpt;
  return {
    ...item,
    authorHandle,
    authorName,
    titleOrExcerpt,
    status: "rated",
    rating,
  };
}

export async function syncRatingsToQueue(ratings: RatingRecord[]): Promise<void> {
  if (ratings.length === 0) return;
  if (typeof chrome === "undefined" || !chrome.storage?.local) return;

  const validRatings = new Map<string, RatingRecord>();
  for (const r of ratings) {
    const validated = validateRatingRecord(r);
    if (validated) {
      validRatings.set(validated.tweet_id, validated);
    }
  }
  if (validRatings.size === 0) return;

  await withQueueLock(async () => {
    const state = await readQueueState();
    let changed = false;
    const nextItems = state.items.map((item) => {
      const matched = validRatings.get(item.tweetId);
      if (!matched) return item;
      changed = true;
      return applyRatingToQueueItem(item, matched);
    });

    if (changed) {
      await writeQueueState({ items: nextItems, dismissedIds: state.dismissedIds });
      await syncActionBadge(nextItems);
    }
  });
}

function byDiscoveredAtDesc(a: QueueItem, b: QueueItem): number {
  return Date.parse(b.discoveredAt) - Date.parse(a.discoveredAt);
}

/**
 * Enforces MAX_QUEUE_ITEMS while protecting rated articles from being evicted
 * by feed auto-collection: oldest unrated (pending) items are dropped first;
 * only when rated items alone exceed the cap are the oldest rated items trimmed.
 */
function trimQueueItems(items: QueueItem[], maxItems = MAX_QUEUE_ITEMS): QueueItem[] {
  if (items.length <= maxItems) {
    return [...items].sort(byDiscoveredAtDesc);
  }
  const rated = items.filter((item) => item.status === "rated").sort(byDiscoveredAtDesc);
  if (rated.length >= maxItems) {
    return rated.slice(0, maxItems);
  }
  const pending = items
    .filter((item) => item.status !== "rated")
    .sort(byDiscoveredAtDesc)
    .slice(0, maxItems - rated.length);
  return [...rated, ...pending].sort(byDiscoveredAtDesc);
}

export async function handleEnqueueFeedArticles(
  rawItems: FeedArticleCandidate[],
  manual = false
): Promise<RuntimeResponse> {
  return withQueueLock(async () => {
    const state = await readQueueState();
    const itemMap = new Map<string, QueueItem>(
      state.items.map((item) => [item.tweetId, item])
    );
    let dismissedIds = [...state.dismissedIds];
    const dismissedSet = new Set<string>(dismissedIds);

    let addedCount = 0;
    let mutated = false;

    for (const rawItem of rawItems) {
      const candidate = sanitizeFeedArticleCandidate(rawItem);
      if (!candidate) continue;

      if (manual) {
        if (dismissedSet.has(candidate.tweetId)) {
          dismissedSet.delete(candidate.tweetId);
          dismissedIds = dismissedIds.filter((id) => id !== candidate.tweetId);
          mutated = true;
        }
      } else if (dismissedSet.has(candidate.tweetId)) {
        continue;
      }

      const cachedRating = getFromMemoryCache(candidate.tweetId);
      const existing = itemMap.get(candidate.tweetId);

      if (existing) {
        const merged = mergeQueueCandidate(existing, candidate);
        const nextStatus =
          existing.status === "rated" && existing.rating
            ? "rated"
            : cachedRating
            ? "rated"
            : "pending";
        const nextRating =
          existing.status === "rated" && existing.rating
            ? existing.rating
            : cachedRating ?? undefined;
        const base: QueueItem = {
          ...merged,
          discoveredAt: manual ? nextDiscoveredIso() : existing.discoveredAt,
          status: nextStatus,
          ...(nextRating ? { rating: nextRating } : {}),
        };
        const updated = nextRating ? applyRatingToQueueItem(base, nextRating) : base;
        itemMap.set(candidate.tweetId, updated);
        mutated = true;
      } else {
        const base: QueueItem = {
          ...candidate,
          discoveredAt: nextDiscoveredIso(),
          status: cachedRating ? "rated" : "pending",
          ...(cachedRating ? { rating: cachedRating } : {}),
        };
        const newItem = cachedRating ? applyRatingToQueueItem(base, cachedRating) : base;
        itemMap.set(candidate.tweetId, newItem);
        addedCount += 1;
        mutated = true;
      }
    }

    const sortedItems = trimQueueItems(Array.from(itemMap.values()), MAX_QUEUE_ITEMS);
    const trimmedDismissed = dismissedIds.slice(-MAX_DISMISSED_IDS);

    if (mutated) {
      await writeQueueState({ items: sortedItems, dismissedIds: trimmedDismissed });
    }
    await syncActionBadge(sortedItems);

    return {
      ok: true,
      items: sortedItems,
      summary: computeQueueSummary(sortedItems),
      addedCount,
    };
  });
}

export async function handleGetQueue(): Promise<RuntimeResponse> {
  return withQueueLock(async () => {
    const { state, hadLegacyOrInvalidItems } = await readQueueStateWithMeta();
    let changed = hadLegacyOrInvalidItems;
    const syncedItems = state.items.map((item) => {
      if (item.status === "rated") return item;
      const cached = getFromMemoryCache(item.tweetId);
      if (!cached) return item;
      changed = true;
      return applyRatingToQueueItem(item, cached);
    });

    if (changed) {
      await writeQueueState({
        items: syncedItems,
        dismissedIds: state.dismissedIds,
      });
    }
    await syncActionBadge(syncedItems);

    return {
      ok: true,
      items: syncedItems,
      summary: computeQueueSummary(syncedItems),
    };
  });
}

export async function handleDismissQueueItem(
  tweetId: string
): Promise<RuntimeResponse> {
  if (typeof tweetId !== "string" || !/^\d{15,22}$/.test(tweetId)) {
    return { ok: false, error: "INVALID_ID", message: "无效的 Tweet ID" };
  }

  return withQueueLock(async () => {
    const state = await readQueueState();
    const nextItems = state.items.filter((item) => item.tweetId !== tweetId);
    const nextDismissed = [
      ...state.dismissedIds.filter((id) => id !== tweetId),
      tweetId,
    ].slice(-MAX_DISMISSED_IDS);

    await writeQueueState({ items: nextItems, dismissedIds: nextDismissed });
    await syncActionBadge(nextItems);

    return {
      ok: true,
      items: nextItems,
      summary: computeQueueSummary(nextItems),
    };
  });
}

export async function handleRemoveQueueItem(
  tweetId: string
): Promise<RuntimeResponse> {
  if (typeof tweetId !== "string" || !/^\d{15,22}$/.test(tweetId)) {
    return { ok: false, error: "INVALID_ID", message: "无效的 Tweet ID" };
  }

  return withQueueLock(async () => {
    const state = await readQueueState();
    const nextItems = state.items.filter((item) => item.tweetId !== tweetId);

    await writeQueueState({ items: nextItems, dismissedIds: state.dismissedIds });
    await syncActionBadge(nextItems);

    return {
      ok: true,
      items: nextItems,
      summary: computeQueueSummary(nextItems),
    };
  });
}

export async function handleClearQueue(
  mode: ClearQueueMode
): Promise<RuntimeResponse> {
  return withQueueLock(async () => {
    const state = await readQueueState();
    const nextItems =
      mode === "rated"
        ? state.items.filter((item) => item.status !== "rated")
        : [];

    await writeQueueState({ items: nextItems, dismissedIds: state.dismissedIds });
    await syncActionBadge(nextItems);

    return {
      ok: true,
      items: nextItems,
      summary: computeQueueSummary(nextItems),
    };
  });
}

function hasForbiddenSyncSecretField(obj: unknown): obj is Record<string, unknown> {
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return false;
  const rec = obj as Record<string, unknown>;
  return (
    Object.prototype.hasOwnProperty.call(rec, "ownerToken") ||
    Object.prototype.hasOwnProperty.call(rec, "ownerBypassToken") ||
    Object.prototype.hasOwnProperty.call(rec, "geminiApiKey") ||
    Object.prototype.hasOwnProperty.call(rec, "twitterApiIoKey")
  );
}

/**
 * Actively purges any legacy owner token keys from chrome.storage.sync and
 * chrome.storage.local, and ensures BYOK secrets never reside in chrome.storage.sync.
 */
export async function purgeLegacyOwnerTokens(): Promise<void> {
  if (typeof chrome === "undefined" || !chrome.storage) return;

  try {
    await chrome.storage.sync.remove("ownerToken");
    await chrome.storage.sync.remove([...LEGACY_TOKEN_STORAGE_KEYS]);
  } catch {
    // Ignore storage removal errors in restricted contexts
  }

  await purgeByokFromSyncStorage();

  try {
    await chrome.storage.local.remove("ownerToken");
    await chrome.storage.local.remove([...LEGACY_TOKEN_STORAGE_KEYS]);
  } catch {
    // Ignore storage removal errors in restricted contexts
  }

  try {
    const syncData = await chrome.storage.sync.get(SETTINGS_KEY);
    const rawSettings = syncData[SETTINGS_KEY];
    if (hasForbiddenSyncSecretField(rawSettings)) {
      const cleaned = sanitizeExtensionSettings(rawSettings);
      await chrome.storage.sync.set({ [SETTINGS_KEY]: cleaned });
    }
  } catch {
    // Ignore storage read/write errors
  }

  try {
    const localData = await chrome.storage.local.get(SETTINGS_KEY);
    const rawLocalSettings = localData[SETTINGS_KEY];
    if (hasForbiddenSyncSecretField(rawLocalSettings)) {
      const cleaned = sanitizeExtensionSettings(rawLocalSettings);
      await chrome.storage.local.set({ [SETTINGS_KEY]: cleaned });
    }
  } catch {
    // Ignore storage read/write errors
  }
}

export async function getSettings(): Promise<ExtensionSettings> {
  await purgeLegacyOwnerTokens();
  const data = await chrome.storage.sync.get(SETTINGS_KEY);
  return sanitizeExtensionSettings(data[SETTINGS_KEY]);
}

function getFromMemoryCache(tweetId: string): RatingRecord | null {
  const hit = memoryCache.get(tweetId);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    memoryCache.delete(tweetId);
    return null;
  }
  return hit.record;
}

function putInMemoryCache(record: RatingRecord): void {
  memoryCache.set(record.tweet_id, {
    record,
    expiresAt: Date.now() + LOCAL_CACHE_TTL_MS,
  });
}

async function hydrateMissingFromLocalQueue(
  missingIds: string[],
  result: Record<string, RatingRecord>
): Promise<void> {
  const stillMissing = missingIds.filter(
    (id) => !Object.prototype.hasOwnProperty.call(result, id)
  );
  if (stillMissing.length === 0) return;

  const stillMissingSet = new Set(stillMissing);
  const state = await readQueueState();
  for (const item of state.items) {
    if (!stillMissingSet.has(item.tweetId)) continue;
    if (item.status !== "rated" || !item.rating) continue;
    const validated = validateRatingRecord(item.rating);
    if (!validated || validated.tweet_id !== item.tweetId) continue;
    putInMemoryCache(validated);
    result[item.tweetId] = validated;
  }
}

export async function handleBatchRatings(
  tweetIds: string[],
  fetchImpl: typeof fetch = fetch
): Promise<RuntimeResponse> {
  if (!Array.isArray(tweetIds) || tweetIds.length > MAX_BATCH_TWEET_IDS) {
    return { ok: false, error: "INVALID_MESSAGE", message: "无效的批量查询参数" };
  }

  const result: Record<string, RatingRecord> = {};
  const syncableRatings: RatingRecord[] = [];
  const missing: string[] = [];
  const missingSet = new Set<string>();

  for (const id of tweetIds) {
    if (typeof id !== "string" || !/^\d{15,22}$/.test(id)) {
      return { ok: false, error: "INVALID_MESSAGE", message: "无效的 Tweet ID" };
    }
    const hit = getFromMemoryCache(id);
    if (hit) {
      result[id] = hit;
      syncableRatings.push(hit);
    } else if (!missingSet.has(id)) {
      missingSet.add(id);
      missing.push(id);
    }
  }

  const finalize = async (checkLocalQueue: boolean): Promise<RuntimeResponse> => {
    if (syncableRatings.length > 0) {
      await syncRatingsToQueue(syncableRatings);
    }
    if (checkLocalQueue) {
      await hydrateMissingFromLocalQueue(missing, result);
    }
    return { ok: true, ratings: result };
  };

  if (missing.length === 0) {
    return finalize(false);
  }

  // Privacy isolation: decide AND issue the public request inside the serialized
  // mode lock. Order: settings -> BYOK status -> final re-check -> fetch.
  // Fail closed (local memory + local queue hits only) whenever BYOK is configured,
  // the BYOK state cannot be determined, or a mode switch is pending / happened meanwhile.
  // NOTE: the in-flight fetch is wrapped in an object so the async lock callback
  // does not flatten (await) it — the lock is released as soon as the request has
  // been issued, not when the response arrives.
  // A BYOK key change in progress in this worker: refuse at once (fail closed)
  // instead of queueing behind a possibly slow storage write.
  if (activeByokOps.size > 0) {
    return finalize(true);
  }

  const issued = await withModeLock(async (): Promise<{ response: Promise<Response> } | null> => {
    if (await isAnyByokTransitionActive()) return null;
    const epochAtStart = byokModeEpoch;

    let settings: ExtensionSettings;
    try {
      settings = await getSettings();
    } catch {
      return null;
    }

    const status = await readByokSecretsStatus();
    if (status.state !== "absent") return null;

    const endpoint = buildSafeBackendUrl(settings.apiBaseUrl, "/api/ratings/batch");
    if (!endpoint) return null;

    // Final pre-flight confirmation right before issuing the request: a fresh
    // read of the BYOK key plus the mode epoch / transition lock. Nothing is
    // awaited between this check and fetch() being called.
    const recheck = await readByokSecretsStatus();
    if (
      recheck.state !== "absent" ||
      byokModeEpoch !== epochAtStart ||
      activeByokOps.size > 0
    ) {
      return null;
    }

    try {
      const response = Promise.resolve(
        fetchImpl(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          redirect: "error",
          body: JSON.stringify({ tweet_ids: missing }),
        })
      );
      response.catch(() => undefined);
      return { response };
    } catch {
      return null;
    }
  });

  if (!issued) {
    return finalize(true);
  }

  try {
    const res = await issued.response;
    if ((res.status >= 300 && res.status < 400) || !res.ok) {
      return finalize(true);
    }
    const rawJson: unknown = await res.json();
    const validatedRatings = validateBatchRatingsResponse(rawJson);
    if (!validatedRatings) {
      return finalize(true);
    }
    for (const [id, record] of Object.entries(validatedRatings)) {
      if (!missingSet.has(id) || record.tweet_id !== id) continue;
      putInMemoryCache(record);
      result[id] = record;
      syncableRatings.push(record);
    }
    return finalize(true);
  } catch {
    return finalize(true);
  }
}

export const BYOK_TRUSTED_STORAGE_FAILED_MESSAGE =
  "无法将本地存储锁定为仅插件可读（TRUSTED_CONTEXTS），已拒绝改动本地 API Key";
export const BYOK_TRANSITION_PERSIST_FAILED_MESSAGE =
  "无法记录 BYOK 切换保护状态，已取消本次操作（本地 Key 未改动），请重试";
export const BYOK_SAVE_FAILED_MESSAGE =
  "保存本地 API Key 失败；为保护隐私已暂停好文榜公共查询，请重新保存或清空本地 Key";
export const BYOK_CLEAR_FAILED_MESSAGE =
  "清空本地 API Key 失败：删除本地存储时报错，无法确认已清除，请重试";
export const BYOK_SAVE_WRITE_ERROR_MESSAGE =
  "保存本地 API Key 失败：写入本地存储时报错，请重新保存";
export const BYOK_STATE_UNCERTAIN_MESSAGE =
  "暂时无法确认本地 API Key 的写入结果；为保护隐私已暂停好文榜公共查询，请稍后重新保存或清空";
export const BYOK_FORBIDDEN_SENDER_MESSAGE = "仅允许插件设置页修改本地 BYOK Key";

type StorageWriteOutcome = "ok" | "error" | "timeout";

/** Waits for the storage write, at most BYOK_STORAGE_WRITE_TIMEOUT_MS. */
function settleStorageWrite(write: Promise<unknown>): Promise<StorageWriteOutcome> {
  return new Promise<StorageWriteOutcome>((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), BYOK_STORAGE_WRITE_TIMEOUT_MS);
    write.then(
      () => {
        clearTimeout(timer);
        resolve("ok");
      },
      () => {
        clearTimeout(timer);
        resolve("error");
      }
    );
  });
}

async function mutateTransitionRecords(
  mutate: (records: Record<string, ByokTransitionRecord>) => void
): Promise<boolean> {
  const persisted = await readByokTransitionRecords();
  if (persisted.state !== "known") return false;
  const records = { ...persisted.records };
  mutate(records);
  try {
    await writeByokTransitionRecords(records);
    return true;
  } catch {
    return false;
  }
}

interface ByokOpResult {
  response: RuntimeResponse;
  /** hasByokKey to broadcast to open X tabs (unknown => true, fail closed). */
  broadcast: boolean;
}

/**
 * Why the storage write did not settle successfully (null: it did).
 * STORAGE_ERROR: set / remove itself threw. NOT_CONFIRMED / READBACK_FAILED:
 * the primitive's own read-back did not confirm it. REJECTED: refused before
 * writing, with an explicit message.
 */
type ByokWriteFailure =
  | null
  | { kind: "STORAGE_ERROR" | "NOT_CONFIRMED" | "READBACK_FAILED" }
  | { kind: "REJECTED"; message: string };

class ByokSaveRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ByokSaveRejectedError";
  }
}

function classifyByokWriteError(err: unknown): Exclude<ByokWriteFailure, null> {
  if (err instanceof ByokSaveRejectedError) return { kind: "REJECTED", message: err.message };
  if (err instanceof ByokStorageNotConfirmedError) return { kind: err.code };
  return { kind: "STORAGE_ERROR" };
}

function byokFailureResponse(
  op: ByokTransitionOp,
  expected: ByokSecrets | null,
  writeFailure: ByokWriteFailure,
  readbackMismatch: boolean
): RuntimeResponse {
  const error = op === "clear" ? "BYOK_CLEAR_FAILED" : "BYOK_SAVE_FAILED";
  let message: string;
  if (writeFailure?.kind === "REJECTED") {
    message = writeFailure.message;
  } else if (writeFailure?.kind === "STORAGE_ERROR") {
    // The set / remove call itself threw: report that root cause.
    message = op === "clear" ? BYOK_CLEAR_FAILED_MESSAGE : BYOK_SAVE_WRITE_ERROR_MESSAGE;
  } else if (readbackMismatch || writeFailure?.kind === "NOT_CONFIRMED") {
    message =
      op === "clear"
        ? BYOK_CLEAR_NOT_REMOVED_MESSAGE
        : expected === null
          ? BYOK_SAVE_EMPTY_NOT_REMOVED_MESSAGE
          : BYOK_SAVE_NOT_CONFIRMED_MESSAGE;
  } else {
    message = BYOK_READBACK_FAILED_MESSAGE;
  }
  return { ok: false, error, message };
}

/**
 * Runs after the storage write settled (inside withModeLock). Reads the raw
 * BYOK_SECRETS_KEY entry back and only reports success when the write itself
 * succeeded AND the read-back confirms it:
 * - `expected === null` (clear, or an all-empty / all-default save): the whole
 *   entry must not exist (`raw[BYOK_SECRETS_KEY] === undefined`) — an entry
 *   holding only a TwitterAPI.io key or a model is still a failure;
 * - otherwise the entry must exist and every field must equal the sanitized
 *   submitted value.
 * A determinate state confirms / releases the transition record (plus any
 * orphaned / uncertain record of no live op). An unreadable state, or a failed
 * enable that left no Gemini key behind, keeps blocking with `uncertain`.
 */
async function finalizeByokOp(
  id: string,
  op: ByokTransitionOp,
  writeFailure: ByokWriteFailure,
  expected: ByokSecrets | null
): Promise<ByokOpResult> {
  const verified = await verifyByokStorageState(expected);
  const markUncertain = async () => {
    const now = Date.now();
    await mutateTransitionRecords((records) => {
      const prev = records[id];
      records[id] = {
        id,
        op,
        state: "uncertain",
        startedAt: prev?.startedAt ?? now,
        updatedAt: now,
        expiresAt: now + BYOK_TRANSITION_RECOVERY_MS,
      };
    });
    // If even that fails, the earlier `in_flight` record (or an unreadable
    // store) keeps blocking exactly the same way.
  };

  if (verified.state === "unknown") {
    await markUncertain();
    return {
      response: { ok: false, error: "BYOK_STATE_UNCERTAIN", message: BYOK_STATE_UNCERTAIN_MESSAGE },
      broadcast: true,
    };
  }

  const actualHasGeminiKey = byokEntryHasGeminiKey(verified.entry);
  const expectGeminiKey = expected !== null && expected.geminiApiKey.length > 0;
  const reached = writeFailure === null && verified.state === "confirmed";

  if (!reached && expectGeminiKey && !actualHasGeminiKey) {
    // The enable did not land and no Gemini key is stored: never treat an
    // unfinished enable as "public mode" — keep blocking until a retry or the
    // recovery grace.
    await markUncertain();
    return {
      response: { ok: false, error: "BYOK_SAVE_FAILED", message: BYOK_SAVE_FAILED_MESSAGE },
      broadcast: true,
    };
  }

  // Determinate state with the write settled: confirm and release. Public
  // lookups keep following the real (re-read) key state from here on.
  const confirmed = await mutateTransitionRecords((records) => {
    for (const recId of Object.keys(records)) {
      // Own record + every record of no live op (orphans / uncertain results).
      if (recId === id || !activeByokOps.has(recId)) delete records[recId];
    }
  });
  if (!confirmed) {
    // Could not remove the record: ignore it in this worker; a later worker
    // reconciles it after the grace period.
    resolvedByokOps.add(id);
  }

  if (reached) {
    return {
      response: { ok: true, acknowledged: true, hasByokKey: expectGeminiKey },
      broadcast: actualHasGeminiKey,
    };
  }
  return {
    response: byokFailureResponse(op, expected, writeFailure, verified.state === "mismatch"),
    broadcast: actualHasGeminiKey,
  };
}

/**
 * The single BYOK critical section: trusted-storage check, persisted
 * `in_flight` record, the real key write / removal, and confirmation all run
 * inside ONE withModeLock call. Public lookups stay blocked (in-memory marker
 * + persisted record) until the new key state is confirmed.
 */
async function runByokKeyChange(
  op: ByokTransitionOp,
  secrets: ByokSecrets | null
): Promise<RuntimeResponse> {
  // What the read-back must confirm: null => the whole entry must be gone.
  let expected: ByokSecrets | null = null;
  if (op === "save") {
    const submission = normalizeByokSubmission(secrets ?? {});
    if (!submission.ok) {
      return { ok: false, error: "BYOK_SAVE_FAILED", message: submission.message };
    }
    expected = submission.clear ? null : submission.secrets;
  }
  return settleByokOp(await withModeLock(() => byokKeyChangeLocked(op, secrets, expected)));
}

type ByokLockedResult = ByokOpResult | { response: RuntimeResponse };

async function settleByokOp(result: ByokLockedResult): Promise<RuntimeResponse> {
  if ("broadcast" in result) {
    await broadcastSettingsUpdated(result.broadcast);
  }
  return result.response;
}

/** Body of the BYOK critical section; MUST run inside withModeLock. */
async function byokKeyChangeLocked(
  op: ByokTransitionOp,
  secrets: ByokSecrets | null,
  expected: ByokSecrets | null
): Promise<ByokLockedResult> {
  bumpByokModeEpoch();
  const id = createByokOpId();
  activeByokOps.add(id);
  let releaseMarker = true;
  try {
    // 1. TRUSTED_CONTEXTS (fail closed: nothing written).
    try {
      await ensureTrustedLocalStorageAccess();
    } catch {
      return {
        response: {
          ok: false,
          error: "TRUSTED_STORAGE_UNAVAILABLE",
          message: BYOK_TRUSTED_STORAGE_FAILED_MESSAGE,
        },
      };
    }

    // 2. Persist the in-flight record BEFORE touching the key.
    const startedAt = Date.now();
    const persisted = await mutateTransitionRecords((records) => {
      records[id] = {
        id,
        op,
        state: "in_flight",
        startedAt,
        updatedAt: startedAt,
        expiresAt: startedAt + BYOK_TRANSITION_RECOVERY_MS,
      };
    });
    if (!persisted) {
      return {
        response: {
          ok: false,
          error: "BYOK_TRANSITION_PERSIST_FAILED",
          message: BYOK_TRANSITION_PERSIST_FAILED_MESSAGE,
        },
      };
    }

    // 3. The real write / removal, still inside the same critical section.
    const write: Promise<unknown> = (async () => {
      if (op === "clear") {
        await clearByokSecrets();
        return;
      }
      const saved = await saveByokSecrets(secrets ?? {});
      if (!saved.ok) {
        // Refused before writing, or the primitive's own read-back did not
        // confirm the write (it is re-verified independently below anyway).
        if (saved.reason === "INVALID_MODEL") throw new ByokSaveRejectedError(saved.message);
        throw new ByokStorageNotConfirmedError(saved.reason);
      }
    })();
    const writeFailureOf = (): Promise<ByokWriteFailure> =>
      write.then(
        () => null,
        (err: unknown) => classifyByokWriteError(err)
      );
    const outcome = await settleStorageWrite(write);

    if (outcome === "timeout") {
      // Result unknown and the write may still land: keep the in-memory
      // marker AND the persisted in_flight record until it settles, then
      // confirm the real state inside the lock.
      releaseMarker = false;
      const settle = () =>
        withModeLock(async () => {
          activeByokOps.delete(id);
          const late = await finalizeByokOp(id, op, await writeFailureOf(), expected);
          return late.broadcast;
        }).then((hasKey) => broadcastSettingsUpdated(hasKey));
      void write.then(settle, settle).catch(() => undefined);
      return {
        response: { ok: false, error: "BYOK_STATE_UNCERTAIN", message: BYOK_STATE_UNCERTAIN_MESSAGE },
        broadcast: true,
      };
    }

    // 4. Confirm the real key state (still inside the lock, marker still held).
    return await finalizeByokOp(id, op, await writeFailureOf(), expected);
  } finally {
    if (releaseMarker) activeByokOps.delete(id);
  }
}

/**
 * v1.2 removed the replies dimension: a pre-v1.2 BYOK entry may still hold a
 * TwitterAPI.io key that nothing reads any more. Rewrites the entry without
 * the legacy fields through the SAME critical section as a popup save (record,
 * write, raw read-back that requires exactly the current fields — or, when
 * only legacy data was stored, that the whole entry is gone). The decision is
 * taken inside the lock, so a concurrent popup save can never be overwritten
 * with stale values, and the Gemini key / model are kept byte-for-byte.
 * Returns null when there was nothing to purge.
 */
export async function purgeLegacyByokFields(): Promise<RuntimeResponse | null> {
  const result = await withModeLock(async (): Promise<ByokLockedResult | null> => {
    const entry = await readByokStorageEntry();
    if (entry.state !== "present" || !byokEntryHasLegacyFields(entry)) return null;
    const submission = normalizeByokSubmission(sanitizeByokSecrets(entry.raw));
    if (!submission.ok) return null;
    return byokKeyChangeLocked(
      "save",
      submission.secrets,
      submission.clear ? null : submission.secrets
    );
  });
  return result ? settleByokOp(result) : null;
}

/** SAVE_BYOK_SECRETS: validated payload from the trusted popup. */
export function handleSaveByokSecrets(secrets: ByokSecrets): Promise<RuntimeResponse> {
  return runByokKeyChange("save", secrets);
}

/** CLEAR_BYOK_SECRETS from the trusted popup. */
export function handleClearByokSecrets(): Promise<RuntimeResponse> {
  return runByokKeyChange("clear", null);
}

const X_TAB_URL_REGEX = /^https:\/\/(?:[a-z0-9-]+\.)*(?:x|twitter)\.com(?:[/:?#]|$)/i;

/**
 * Notifies already-open X tabs. Without the "tabs" permission tab.url is hidden,
 * so tabs with a known non-X URL are skipped and the rest are messaged; only our
 * content script (injected solely on x.com / twitter.com) listens for it.
 */
export async function broadcastSettingsUpdated(hasByokKey: boolean): Promise<number> {
  if (
    typeof chrome === "undefined" ||
    typeof chrome.tabs?.query !== "function" ||
    typeof chrome.tabs?.sendMessage !== "function"
  ) {
    return 0;
  }
  let tabs: chrome.tabs.Tab[] = [];
  try {
    tabs = await chrome.tabs.query({});
  } catch {
    return 0;
  }
  const message: SettingsUpdatedBroadcast = { type: "SETTINGS_UPDATED", hasByokKey };
  let sent = 0;
  for (const tab of tabs) {
    if (typeof tab.id !== "number") continue;
    if (typeof tab.url === "string" && tab.url.length > 0 && !X_TAB_URL_REGEX.test(tab.url)) {
      continue;
    }
    try {
      const maybe = chrome.tabs.sendMessage(tab.id, message) as unknown;
      if (maybe && typeof (maybe as Promise<unknown>).catch === "function") {
        (maybe as Promise<unknown>).catch(() => undefined);
      }
      sent += 1;
    } catch {
      // Tab without our content script: ignore.
    }
  }
  return sent;
}

export async function handleRateTweet(
  tweetId: string,
  fetchImpl: typeof fetch = fetch
): Promise<RuntimeResponse> {
  if (typeof tweetId !== "string" || !/^\d{15,22}$/.test(tweetId)) {
    return { ok: false, error: "INVALID_ID", message: "无效的 Tweet ID" };
  }

  // Optional BYOK mode: when user configured a local Gemini API Key in
  // chrome.storage.local, call FxTwitter + optional TwitterAPI.io + Google AI Studio
  // directly from Service Worker and NEVER request apiBaseUrl. An undeterminable
  // BYOK state fails closed (no apiBaseUrl request either).
  const byokStatus = await readByokSecretsStatus();
  if (byokStatus.state === "unknown") {
    return {
      ok: false,
      error: "BYOK_STATE_UNKNOWN",
      message: "暂时无法读取本地 BYOK 设置，已暂停请求以保护隐私，请稍后重试",
    };
  }
  if (byokStatus.state === "configured") {
    const byok = byokStatus.secrets;
    const byokRes = await rateTweetWithByok(tweetId, byok, fetchImpl);
    if (byokRes.ok && "rating" in byokRes) {
      putInMemoryCache(byokRes.rating);
      await syncRatingsToQueue([byokRes.rating]);
    }
    return byokRes;
  }

  const settings = await getSettings();
  const endpoint = buildSafeBackendUrl(settings.apiBaseUrl, "/api/rate");
  if (!endpoint) {
    return {
      ok: false,
      error: "INVALID_BACKEND_URL",
      message: "后端地址不合法，仅允许 https 或本地开发回环地址",
    };
  }

  try {
    const res = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      redirect: "error",
      body: JSON.stringify({ tweet_id: tweetId }),
    });

    if (res.status >= 300 && res.status < 400) {
      return {
        ok: false,
        error: "REDIRECT_BLOCKED",
        message: "后端响应发生未授权重定向，已安全拦截",
        status: res.status,
      };
    }

    let rawJson: unknown;
    try {
      rawJson = await res.json();
    } catch {
      rawJson = null;
    }

    if (!res.ok) {
      const errObj =
        typeof rawJson === "object" && rawJson !== null
          ? (rawJson as Record<string, unknown>)
          : {};
      const errCode =
        typeof errObj.error === "string" && errObj.error.length <= 64
          ? errObj.error
          : `HTTP_${res.status}`;
      const errMsg =
        typeof errObj.message === "string" && errObj.message.length <= 200
          ? errObj.message
          : "评级失败，请稍后重试";
      return {
        ok: false,
        error: errCode,
        message: errMsg,
        status: res.status,
      };
    }

    const validated = validateRateApiResponse(rawJson, tweetId);
    if (!validated || validated.rating.tweet_id !== tweetId) {
      return {
        ok: false,
        error: "INVALID_RESPONSE",
        message: "后端返回数据格式异常，已安全拦截",
      };
    }

    putInMemoryCache(validated.rating);
    await syncRatingsToQueue([validated.rating]);
    return {
      ok: true,
      cached: validated.cached,
      rating: validated.rating,
      quota: validated.quota,
    };
  } catch {
    return {
      ok: false,
      error: "NETWORK_ERROR",
      message: `无法连接后端 ${settings.apiBaseUrl}，请检查服务是否启动`,
    };
  }
}

/**
 * Only this extension's own popup page may save / clear the BYOK key (see
 * security.isTrustedExtensionPageSender). Missing runtime id => rejected.
 */
export function isTrustedExtensionPageSender(
  sender: chrome.runtime.MessageSender | undefined
): boolean {
  const runtimeId =
    typeof chrome !== "undefined" && chrome.runtime ? chrome.runtime.id : undefined;
  return isTrustedExtensionPageSenderFor(sender, runtimeId);
}

const BYOK_KEY_MESSAGE_TYPES = new Set(["SAVE_BYOK_SECRETS", "CLEAR_BYOK_SECRETS"]);

export async function handleRuntimeMessage(
  rawRequest: unknown,
  fetchImpl: typeof fetch = fetch,
  sender?: chrome.runtime.MessageSender
): Promise<RuntimeResponse> {
  // Sender check FIRST for key-changing messages: an untrusted sender is
  // refused before its payload is even parsed (zero storage access).
  if (
    typeof rawRequest === "object" &&
    rawRequest !== null &&
    BYOK_KEY_MESSAGE_TYPES.has((rawRequest as { type?: unknown }).type as string) &&
    !isTrustedExtensionPageSender(sender)
  ) {
    return { ok: false, error: "FORBIDDEN_SENDER", message: BYOK_FORBIDDEN_SENDER_MESSAGE };
  }

  const request = validateRuntimeRequest(rawRequest);
  if (!request) {
    return { ok: false, error: "INVALID_MESSAGE", message: "非法消息格式" };
  }

  if (request.type === "GET_SETTINGS") {
    const [settings, byokStatus] = await Promise.all([
      getSettings(),
      readByokSecretsStatus(),
    ]);
    return {
      ok: true,
      settings: {
        ...settings,
        // Unknown BYOK state is reported as "has key" so content fails closed.
        hasByokKey: byokStatus.state !== "absent",
      },
    };
  }
  if (request.type === "SAVE_BYOK_SECRETS" || request.type === "CLEAR_BYOK_SECRETS") {
    // Defense in depth: re-checked after validation as well.
    if (!isTrustedExtensionPageSender(sender)) {
      return { ok: false, error: "FORBIDDEN_SENDER", message: BYOK_FORBIDDEN_SENDER_MESSAGE };
    }
    return request.type === "SAVE_BYOK_SECRETS"
      ? handleSaveByokSecrets({
          geminiApiKey: request.geminiApiKey,
          geminiModel: request.geminiModel,
        })
      : handleClearByokSecrets();
  }
  if (request.type === "BATCH_RATINGS") {
    return handleBatchRatings(request.tweetIds, fetchImpl);
  }
  if (request.type === "RATE_TWEET") {
    return handleRateTweet(request.tweetId, fetchImpl);
  }
  if (request.type === "ENQUEUE_FEED_ARTICLES") {
    return handleEnqueueFeedArticles(request.items, request.manual === true);
  }
  if (request.type === "GET_QUEUE") {
    return handleGetQueue();
  }
  if (request.type === "DISMISS_QUEUE_ITEM") {
    return handleDismissQueueItem(request.tweetId);
  }
  if (request.type === "REMOVE_QUEUE_ITEM") {
    return handleRemoveQueueItem(request.tweetId);
  }
  if (request.type === "CLEAR_QUEUE") {
    return handleClearQueue(request.mode);
  }
  return { ok: false, error: "UNKNOWN_ACTION", message: "未知请求类型" };
}

function enforceTrustedLocalStorageOnInit(): void {
  void ensureTrustedLocalStorageAccess().catch((err) => {
    console.warn(
      "[X WorthRead] Unable to lock chrome.storage.local to TRUSTED_CONTEXTS:",
      err instanceof Error ? err.message : "unknown error"
    );
  });
}

export function initBackgroundListeners(): void {
  if (typeof chrome === "undefined" || !chrome.runtime) return;

  const runMaintenance = () => {
    enforceTrustedLocalStorageOnInit();
    void purgeLegacyOwnerTokens();
    void purgeLegacyByokFields().catch(() => undefined);
    void refreshActionBadgeFromStorage();
  };
  runMaintenance();
  chrome.runtime.onInstalled?.addListener(runMaintenance);
  chrome.runtime.onStartup?.addListener(runMaintenance);

  // Any change of the BYOK key (from any extension page) invalidates in-progress
  // public lookups and is pushed to open X tabs.
  chrome.storage?.onChanged?.addListener((changes, areaName) => {
    if (areaName === "local" && changes && changes[BYOK_SECRETS_KEY]) {
      bumpByokModeEpoch();
      void readByokSecretsStatus().then((status) =>
        broadcastSettingsUpdated(status.state !== "absent")
      );
    }
  });

  chrome.runtime.onMessage?.addListener(
    (request: unknown, sender, sendResponse) => {
      handleRuntimeMessage(request, fetch, sender)
        .then(sendResponse)
        .catch(() => {
          sendResponse({
            ok: false,
            error: "INTERNAL_ERROR",
            message: "后台处理请求失败",
          });
        });
      return true;
    }
  );
}

initBackgroundListeners();
