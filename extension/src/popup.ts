import { BYOK_SECRETS_KEY, readByokSecrets } from "./byok";
import { formatCompactCount, parseTagListInput } from "./dom-utils";
import {
  buildQueueItemMarkdownNote,
  buildSafeMarkdownFilename,
  copyMarkdownText,
  downloadMarkdownFile,
  extractPastedHtmlToMarkdownNote,
} from "./markdown-export";
import {
  buildCanonicalTweetUrl,
  buildSafeBackendUrl,
  sanitizeBackendOrigin,
  sanitizeExtensionSettings,
  sanitizeGeminiModel,
  validateRatingRecord,
} from "./security";
import {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_SETTINGS,
  type ExtensionSettings,
  type QueueItem,
  type RatingGrade,
  type RatingRecord,
  type RuntimeRequest,
  type RuntimeResponse,
} from "./types";
import {
  formatExternalArticleSummary,
  sanitizeSafeExternalUrl,
} from "../../web/src/shared/external-article";
import {
  ACTION_LABELS,
  GRADE_COLORS,
  formatPenaltySummary,
  isGenericArticleTitle,
  pickBetterTitle,
} from "../../web/src/shared/scoring";

const SETTINGS_KEY = "x_worthread_settings";
const QUEUE_STORAGE_KEY = "x_worthread_queue";
export const EMPTY_QUEUE_TEXT =
  "去刷 X 信息流吧，看到的 X 长文（X Article）会自动收到这里";
export const BATCH_DELAY_MS = 600;

/** Grade colors + 4-level action copy, from the single shared source. */
const GRADE_STYLE: Record<RatingGrade, { bg: string; action: string }> = Object.fromEntries(
  (["S", "A", "B", "C"] as const).map((g) => [
    g,
    { bg: GRADE_COLORS[g].accent, action: ACTION_LABELS[g] },
  ])
) as Record<RatingGrade, { bg: string; action: string }>;

type BannerTone = "info" | "success" | "warn" | "error";

export function isRateLimitOrQuotaError(res: {
  ok: false;
  error: string;
  message: string;
  status?: number;
}): boolean {
  if (res.status === 429 || res.status === 503) return true;
  if (
    /429|503|RATE_LIMIT|QUOTA|TOO_MANY|LIMIT_EXCEEDED|SERVICE_UNAVAILABLE|OVERLOAD/i.test(
      res.error
    )
  ) {
    return true;
  }
  if (
    /429|503|限流|额度|配额|上限|太频繁|繁忙|rate\s*limit|quota/i.test(
      res.message
    )
  ) {
    return true;
  }
  return false;
}

function isFatalBackendError(res: {
  ok: false;
  error: string;
  message: string;
  status?: number;
}): boolean {
  return (
    res.error === "NETWORK_ERROR" ||
    res.error === "INVALID_BACKEND_URL" ||
    res.error === "REDIRECT_BLOCKED"
  );
}

export interface SerialBatchController {
  isCancelled: () => boolean;
  waitDelay: (ms: number) => Promise<void>;
}

export interface SerialBatchCallbacks {
  rateTweet: (tweetId: string) => Promise<RuntimeResponse>;
  onItemStart?: (item: QueueItem, index: number, total: number) => void;
  onItemSuccess?: (
    item: QueueItem,
    rating: RatingRecord,
    cached: boolean,
    index: number,
    total: number
  ) => void;
  onItemError?: (
    item: QueueItem,
    res: { ok: false; error: string; message: string; status?: number },
    index: number,
    total: number
  ) => void;
}

export interface SerialBatchResult {
  completed: number;
  failed: number;
  total: number;
  stoppedReason: "completed" | "cancelled" | "rate_limited" | "fatal_error";
  stopMessage?: string;
}

/**
 * Strictly serial batch rating loop.
 * Rates one pending item at a time with a fixed delay between items,
 * stops immediately on user cancel or 429/503/quota/network error.
 */
export async function runSerialBatchRating(
  pendingItems: QueueItem[],
  callbacks: SerialBatchCallbacks,
  controller: SerialBatchController,
  delayMs = BATCH_DELAY_MS
): Promise<SerialBatchResult> {
  const total = pendingItems.length;
  let completed = 0;
  let failed = 0;

  for (let i = 0; i < total; i += 1) {
    if (controller.isCancelled()) {
      return {
        completed,
        failed,
        total,
        stoppedReason: "cancelled",
        stopMessage: `已手动停止批量评级（已完成 ${completed}/${total}）`,
      };
    }

    const item = pendingItems[i];
    callbacks.onItemStart?.(item, i, total);

    const res = await callbacks.rateTweet(item.tweetId);

    if (res.ok && "rating" in res) {
      const validated = validateRatingRecord(res.rating);
      if (validated && validated.tweet_id === item.tweetId) {
        completed += 1;
        callbacks.onItemSuccess?.(item, validated, res.cached, i, total);
      } else {
        failed += 1;
        callbacks.onItemError?.(
          item,
          {
            ok: false,
            error: "INVALID_RESPONSE",
            message: "返回数据校验失败",
          },
          i,
          total
        );
      }
    } else if (!res.ok) {
      failed += 1;
      callbacks.onItemError?.(item, res, i, total);

      if (isRateLimitOrQuotaError(res)) {
        return {
          completed,
          failed,
          total,
          stoppedReason: "rate_limited",
          stopMessage: `已自动暂停：触发限流或额度限制（${res.message}）`,
        };
      }

      if (isFatalBackendError(res)) {
        return {
          completed,
          failed,
          total,
          stoppedReason: "fatal_error",
          stopMessage: `已自动暂停：${res.message}`,
        };
      }
    }

    if (i < total - 1) {
      if (controller.isCancelled()) {
        return {
          completed,
          failed,
          total,
          stoppedReason: "cancelled",
          stopMessage: `已手动停止批量评级（已完成 ${completed}/${total}）`,
        };
      }
      await controller.waitDelay(delayMs);
    }
  }

  return {
    completed,
    failed,
    total,
    stoppedReason: "completed",
  };
}

export interface RenderQueueDomOptions {
  items: QueueItem[];
  apiBaseUrl: string;
  activeRatingId: string | null;
  isBatchRunning: boolean;
  itemErrors: Map<string, string>;
  onRateSingle: (item: QueueItem) => void;
  onDismiss: (item: QueueItem) => void;
  onRemove: (item: QueueItem) => void;
  onOpenUrl: (url: string) => void;
  onInvalidUrl: (message: string) => void;
  onExportMarkdown?: (item: QueueItem) => void;
}

function createEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function formatAuthorLabel(item: QueueItem): string {
  const name = item.authorName.trim();
  const handle = item.authorHandle.trim();
  if (name && handle && name.toLowerCase() !== `@${handle.toLowerCase()}`) {
    return `${name} (@${handle})`;
  }
  if (handle) return `@${handle}`;
  return name || "X 用户";
}

function formatMetricsLine(item: QueueItem): string | null {
  const parts: string[] = [];
  if (item.likes !== null) {
    parts.push(`赞 ${formatCompactCount(item.likes)}`);
  }
  if (item.bookmarks !== null) {
    parts.push(`藏 ${formatCompactCount(item.bookmarks)}`);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

/**
 * Renders the queue list using 100% pure DOM API (createElement / textContent).
 * ZERO dynamic HTML injection anywhere.
 */
export function renderQueueItemsDom(
  container: HTMLElement,
  options: RenderQueueDomOptions
): void {
  container.replaceChildren();

  if (options.items.length === 0) {
    const empty = createEl("div", "empty-state", EMPTY_QUEUE_TEXT);
    container.appendChild(empty);
    return;
  }

  for (const item of options.items) {
    const isRatingThis = options.activeRatingId === item.tweetId;
    const card = createEl(
      "div",
      isRatingThis ? "q-card rating-now" : "q-card"
    );

    const top = createEl("div", "q-top");

    if (item.status === "rated" && item.rating) {
      const style = GRADE_STYLE[item.rating.grade] ?? GRADE_STYLE.B;
      const gradeBadge = createEl(
        "span",
        "grade-badge",
        `${item.rating.grade} ${item.rating.total_score} · ${style.action}`
      );
      gradeBadge.style.background = style.bg;
      top.appendChild(gradeBadge);
    }

    const authorSpan = createEl("span", "author", formatAuthorLabel(item));
    top.appendChild(authorSpan);
    card.appendChild(top);

    const titleText =
      item.status === "rated" && item.rating?.title
        ? pickBetterTitle(item.rating.title, item.titleOrExcerpt)
        : pickBetterTitle(item.titleOrExcerpt, item.rating?.title);
    const titleEl = createEl("div", "q-title", titleText);
    titleEl.title = titleText;
    card.appendChild(titleEl);

    if (item.status === "rated" && item.rating) {
      const verdictEl = createEl("div", "q-verdict", item.rating.verdict);
      const gradeColor = (GRADE_STYLE[item.rating.grade] ?? GRADE_STYLE.B).bg;
      verdictEl.style.borderLeftColor = gradeColor;
      card.appendChild(verdictEl);
      const penaltySummary = formatPenaltySummary(item.rating.penalties);
      if (penaltySummary) {
        card.appendChild(createEl("div", "q-penalty", `⚠ ${penaltySummary}`));
      }
      const extMeta = item.rating.external_article ?? null;
      const extSummary = formatExternalArticleSummary(extMeta);
      if (extSummary && extMeta) {
        const isExtracted = extMeta.status === "extracted";
        card.appendChild(
          createEl(
            "div",
            isExtracted ? "q-ext" : "q-ext degraded",
            `${isExtracted ? "📄 " : "ℹ "}${extSummary}`
          )
        );
      }
    } else {
      const metricsLine = formatMetricsLine(item);
      if (metricsLine) {
        card.appendChild(createEl("div", "q-meta", metricsLine));
      }
    }

    const errMsg = options.itemErrors.get(item.tweetId);
    if (errMsg) {
      card.appendChild(createEl("div", "q-err", errMsg));
    }

    const actions = createEl("div", "q-actions");

    if (item.status === "rated" && item.rating) {
      const detailBtn = createEl("button", "item-btn item-btn-detail", "详情 ↗");
      detailBtn.type = "button";
      detailBtn.addEventListener("click", () => {
        const canonicalCheck = buildCanonicalTweetUrl(item.tweetId);
        if (!canonicalCheck) {
          options.onInvalidUrl("推文 ID 校验失败，已拦截跳转");
          return;
        }
        const safeDetailUrl = buildSafeBackendUrl(
          options.apiBaseUrl,
          `/article/${item.tweetId}`
        );
        if (!safeDetailUrl) {
          options.onInvalidUrl("后端地址不合法，已拦截跳转");
          return;
        }
        options.onOpenUrl(safeDetailUrl);
      });
      actions.appendChild(detailBtn);

      if (options.onExportMarkdown) {
        const exportBtn = createEl("button", "item-btn", "导出 MD");
        exportBtn.type = "button";
        exportBtn.addEventListener("click", () => {
          options.onExportMarkdown?.(item);
        });
        actions.appendChild(exportBtn);
      }
    } else {
      const rateBtn = createEl(
        "button",
        "item-btn item-btn-rate",
        isRatingThis ? "评级中..." : "评级"
      );
      rateBtn.type = "button";
      rateBtn.disabled = isRatingThis || options.isBatchRunning;
      rateBtn.addEventListener("click", () => {
        options.onRateSingle(item);
      });
      actions.appendChild(rateBtn);
    }

    const originBtn = createEl("button", "item-btn", "原文 ↗");
    originBtn.type = "button";
    originBtn.addEventListener("click", () => {
      const safeTweetUrl = buildCanonicalTweetUrl(item.tweetId);
      if (!safeTweetUrl) {
        options.onInvalidUrl("推文链接校验失败，已拦截跳转");
        return;
      }
      options.onOpenUrl(safeTweetUrl);
    });
    actions.appendChild(originBtn);

    if (item.status === "rated") {
      const removeBtn = createEl("button", "item-btn item-btn-muted", "移除");
      removeBtn.type = "button";
      removeBtn.disabled = options.isBatchRunning;
      removeBtn.addEventListener("click", () => {
        options.onRemove(item);
      });
      actions.appendChild(removeBtn);
    } else {
      const dismissBtn = createEl("button", "item-btn item-btn-muted", "忽略");
      dismissBtn.type = "button";
      dismissBtn.disabled = isRatingThis || options.isBatchRunning;
      dismissBtn.addEventListener("click", () => {
        options.onDismiss(item);
      });
      actions.appendChild(dismissBtn);
    }

    card.appendChild(actions);
    container.appendChild(card);
  }
}

function sendRuntimeMessage(req: RuntimeRequest): Promise<RuntimeResponse> {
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

type RuntimeSender = (req: RuntimeRequest) => Promise<RuntimeResponse>;

export const BYOK_WORKER_UNREACHABLE_MESSAGE =
  "无法连接插件后台，为保护隐私已取消本次操作（本地 Key 未改动），请重试";

/**
 * Popup-side serial queue: one BYOK request at a time from this popup. The
 * background serializes all key changes again inside its own critical section.
 */
let byokOpChain: Promise<unknown> = Promise.resolve();
function runByokOpSerially<T>(fn: () => Promise<T>): Promise<T> {
  const next = byokOpChain.then(fn, fn);
  byokOpChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

async function sendByokRequest(
  send: RuntimeSender,
  req: RuntimeRequest
): Promise<RuntimeResponse> {
  let res: RuntimeResponse | undefined;
  try {
    res = await send(req);
  } catch {
    res = undefined;
  }
  if (!res || typeof res !== "object") {
    return { ok: false, error: "RUNTIME_ERROR", message: BYOK_WORKER_UNREACHABLE_MESSAGE };
  }
  return res;
}

/**
 * Asks the background Service Worker to save the BYOK secrets. The popup NEVER
 * writes chrome.storage.local itself: the worker checks TRUSTED_CONTEXTS,
 * records the transition, writes the key and confirms the real state inside one
 * serialized critical section, and only then answers. Resolves to
 * `{ ok: true, acknowledged: true, hasByokKey }` on a confirmed save.
 */
export function requestSaveByokSecrets(
  input: { geminiApiKey: string; geminiModel: string },
  send: RuntimeSender = sendRuntimeMessage
): Promise<RuntimeResponse> {
  return runByokOpSerially(() =>
    sendByokRequest(send, {
      type: "SAVE_BYOK_SECRETS",
      geminiApiKey: input.geminiApiKey,
      geminiModel: input.geminiModel,
    })
  );
}

/** Asks the background Service Worker to clear the BYOK key (same critical section). */
export function requestClearByokSecrets(
  send: RuntimeSender = sendRuntimeMessage
): Promise<RuntimeResponse> {
  return runByokOpSerially(() => sendByokRequest(send, { type: "CLEAR_BYOK_SECRETS" }));
}

/** The BYOK part of the settings form (inputs + status line). */
export interface ByokFormView {
  geminiApiKey: { value: string };
  geminiModel: { value: string };
  status: { textContent: string | null; style: { color: string } };
}

export const BYOK_UNKNOWN_FAILURE_MESSAGE = "本地 API Key 操作失败，请重试";
const STATUS_ERROR_COLOR = "#DC2626";
const STATUS_OK_COLOR = "#059669";
export const BYOK_CLEARED_STATUS_TEXT = "已清空本地 Key，已切回好文榜免费额度 ✓";

/**
 * True while the BYOK inputs hold the user's own (unconfirmed) values: a save /
 * clear is pending, or the last one failed. Storage change events must then
 * NOT reload the inputs from storage (that would wipe what the user typed).
 */
let byokFormHoldsUserInput = false;
export function byokFormHoldsUserInputForTests(): boolean {
  return byokFormHoldsUserInput;
}
export function resetByokFormStateForTests(): void {
  byokFormHoldsUserInput = false;
}

function showByokFailure(form: ByokFormView, res: RuntimeResponse): void {
  const message =
    !res.ok && typeof res.message === "string" && res.message.length > 0
      ? res.message
      : BYOK_UNKNOWN_FAILURE_MESSAGE;
  form.status.style.color = STATUS_ERROR_COLOR;
  form.status.textContent = message;
}

/**
 * Save button, BYOK part: sends the current inputs to the worker. On any
 * failure (`!res.ok`) it shows the error as-is and leaves every input exactly
 * as the user typed it (never cleared, never reloaded, no "saved" text).
 */
export async function submitByokSaveFromForm(
  form: ByokFormView,
  validatedModel: string,
  send: RuntimeSender = sendRuntimeMessage
): Promise<RuntimeResponse> {
  byokFormHoldsUserInput = true;
  const res = await requestSaveByokSecrets(
    {
      geminiApiKey: form.geminiApiKey.value,
      geminiModel: validatedModel,
    },
    send
  );
  if (!res.ok) {
    showByokFailure(form, res);
    return res;
  }
  byokFormHoldsUserInput = false;
  return res;
}

/**
 * Clear button: asks the worker to clear the key. Only a confirmed clear
 * (`ok: true`, i.e. the worker read back that the storage entry is gone)
 * empties the inputs and says so; any failure shows the error and keeps every
 * input untouched.
 */
export async function submitByokClearFromForm(
  form: ByokFormView,
  send: RuntimeSender = sendRuntimeMessage
): Promise<RuntimeResponse> {
  byokFormHoldsUserInput = true;
  const res = await requestClearByokSecrets(send);
  if (!res.ok) {
    showByokFailure(form, res);
    return res;
  }
  byokFormHoldsUserInput = false;
  form.geminiApiKey.value = "";
  form.geminiModel.value = "";
  form.status.style.color = STATUS_OK_COLOR;
  form.status.textContent = BYOK_CLEARED_STATUS_TEXT;
  return res;
}

export type ExportSourceUrlMode = "auto" | "manual";

export interface ExportSourceUrlSnapshot {
  mode: ExportSourceUrlMode;
  lastAutoSyncedUrl: string;
  lastSyncedTweetId: string;
}

/**
 * 解析队列条目对应的自动同步来源 URL：
 * - 有外链原文 URL 且通过安全协议校验时返回该外链 URL；
 * - 未关联队列条目或条目无外链时返回空串（清空上一条自动填入的旧链接，防止跨条目误归因）。
 */
export function resolveAutoSourceUrlForQueueItem(
  item: QueueItem | null | undefined
): string {
  const raw = item?.rating?.external_article?.url;
  if (!raw) return "";
  return sanitizeSafeExternalUrl(raw) ?? "";
}

export interface ExportSourceUrlController {
  onUserInput(currentValue: string): ExportSourceUrlSnapshot;
  syncForSelection(
    item: QueueItem | null | undefined,
    input: { value: string } | null
  ): ExportSourceUrlSnapshot;
  reset(): ExportSourceUrlSnapshot;
  getState(): ExportSourceUrlSnapshot;
}

/**
 * 区分「随选中队列条目自动同步的来源 URL」与「用户手动编辑覆盖的来源 URL」：
 * - 自动同步状态下切换下拉条目、取消选择或重新导出另一条时，自动更新为新条目的外链 URL 或清空；
 * - 用户手动填写自定义 URL 后进入 manual 模式，切换队列条目时保留用户手填值；
 * - 用户主动清空输入框或点击「清空」时恢复 auto 模式。
 */
export function createExportSourceUrlController(): ExportSourceUrlController {
  let mode: ExportSourceUrlMode = "auto";
  let lastAutoSyncedUrl = "";
  let lastSyncedTweetId = "";

  const snapshot = (): ExportSourceUrlSnapshot => ({
    mode,
    lastAutoSyncedUrl,
    lastSyncedTweetId,
  });

  return {
    onUserInput(currentValue: string): ExportSourceUrlSnapshot {
      const trimmed = currentValue.trim();
      if (trimmed.length === 0) {
        mode = "auto";
        lastAutoSyncedUrl = "";
      } else if (lastAutoSyncedUrl.length > 0 && trimmed === lastAutoSyncedUrl) {
        mode = "auto";
      } else {
        mode = "manual";
      }
      return snapshot();
    },

    syncForSelection(
      item: QueueItem | null | undefined,
      input: { value: string } | null
    ): ExportSourceUrlSnapshot {
      const nextTweetId = item?.tweetId ?? "";
      const nextAutoUrl = resolveAutoSourceUrlForQueueItem(item);
      lastSyncedTweetId = nextTweetId;

      if (!input) {
        if (mode === "auto") {
          lastAutoSyncedUrl = nextAutoUrl;
        }
        return snapshot();
      }

      const trimmedCurrent = input.value.trim();
      if (trimmedCurrent.length === 0) {
        mode = "auto";
      } else if (mode === "auto" && trimmedCurrent !== lastAutoSyncedUrl) {
        mode = "manual";
      }

      if (mode === "auto") {
        input.value = nextAutoUrl;
        lastAutoSyncedUrl = nextAutoUrl;
      }

      return snapshot();
    },

    reset(): ExportSourceUrlSnapshot {
      mode = "auto";
      lastAutoSyncedUrl = "";
      lastSyncedTweetId = "";
      return snapshot();
    },

    getState(): ExportSourceUrlSnapshot {
      return snapshot();
    },
  };
}

export function initPopup(): void {
  const tabQueue = document.getElementById("tabQueue") as HTMLButtonElement | null;
  const tabExport = document.getElementById("tabExport") as HTMLButtonElement | null;
  const tabSettings = document.getElementById("tabSettings") as HTMLButtonElement | null;
  const panelQueue = document.getElementById("panelQueue") as HTMLElement | null;
  const panelExport = document.getElementById("panelExport") as HTMLElement | null;
  const panelSettings = document.getElementById("panelSettings") as HTMLElement | null;

  const exportQueueSelect = document.getElementById(
    "exportQueueSelect"
  ) as HTMLSelectElement | null;
  const exportSourceUrlInput = document.getElementById(
    "exportSourceUrl"
  ) as HTMLInputElement | null;
  const exportHtmlInput = document.getElementById(
    "exportHtmlInput"
  ) as HTMLTextAreaElement | null;
  const extractMarkdownBtn = document.getElementById(
    "extractMarkdownBtn"
  ) as HTMLButtonElement | null;
  const copyMarkdownBtn = document.getElementById(
    "copyMarkdownBtn"
  ) as HTMLButtonElement | null;
  const downloadMarkdownBtn = document.getElementById(
    "downloadMarkdownBtn"
  ) as HTMLButtonElement | null;
  const clearExportBtn = document.getElementById(
    "clearExportBtn"
  ) as HTMLButtonElement | null;
  const exportMetaEl = document.getElementById(
    "exportMeta"
  ) as HTMLDivElement | null;
  const exportPreviewEl = document.getElementById(
    "exportPreview"
  ) as HTMLTextAreaElement | null;
  const exportStatusEl = document.getElementById(
    "exportStatus"
  ) as HTMLDivElement | null;

  const batchRateBtn = document.getElementById("batchRateBtn") as HTMLButtonElement | null;
  const clearRatedBtn = document.getElementById("clearRatedBtn") as HTMLButtonElement | null;
  const clearAllBtn = document.getElementById("clearAllBtn") as HTMLButtonElement | null;
  const queueBoardBtn = document.getElementById("queueBoardBtn") as HTMLButtonElement | null;
  const queueBanner = document.getElementById("queueBanner") as HTMLDivElement | null;
  const queueList = document.getElementById("queueList") as HTMLDivElement | null;

  const apiInput = document.getElementById("apiBaseUrl") as HTMLInputElement | null;
  const followedInput = document.getElementById("followedTags") as HTMLInputElement | null;
  const blockedInput = document.getElementById("blockedTags") as HTMLInputElement | null;
  const autoCollectInput = document.getElementById(
    "autoCollectFromFeed"
  ) as HTMLInputElement | null;
  const byokGeminiApiKeyInput = document.getElementById(
    "byokGeminiApiKey"
  ) as HTMLInputElement | null;
  const byokGeminiModelInput = document.getElementById(
    "byokGeminiModel"
  ) as HTMLInputElement | null;
  const clearByokBtn = document.getElementById(
    "clearByokBtn"
  ) as HTMLButtonElement | null;
  const byokModeBadge = document.getElementById(
    "byokModeBadge"
  ) as HTMLSpanElement | null;
  const saveBtn = document.getElementById("saveBtn") as HTMLButtonElement | null;
  const openBoardBtn = document.getElementById("openBoardBtn") as HTMLButtonElement | null;
  const statusEl = document.getElementById("status") as HTMLDivElement | null;

  if (
    !tabQueue ||
    !tabSettings ||
    !panelQueue ||
    !panelSettings ||
    !batchRateBtn ||
    !clearRatedBtn ||
    !clearAllBtn ||
    !queueBoardBtn ||
    !queueBanner ||
    !queueList ||
    !apiInput ||
    !followedInput ||
    !blockedInput ||
    !autoCollectInput ||
    !byokGeminiApiKeyInput ||
    !byokGeminiModelInput ||
    !clearByokBtn ||
    !byokModeBadge ||
    !saveBtn ||
    !openBoardBtn ||
    !statusEl
  ) {
    return;
  }

  let currentSettings: ExtensionSettings = { ...DEFAULT_SETTINGS };
  let queueItems: QueueItem[] = [];
  let activeRatingId: string | null = null;
  let isBatchRunning = false;
  let batchCancelled = false;
  let cancelDelayResolver: (() => void) | null = null;
  const itemErrors = new Map<string, string>();

  let currentExportMarkdown = "";
  let currentExportFilename = "x-worthread-note.md";
  const exportSourceUrlController = createExportSourceUrlController();

  function syncExportSourceUrlForItem(item: QueueItem | null | undefined): void {
    exportSourceUrlController.syncForSelection(item, exportSourceUrlInput);
  }

  function setBanner(tone: BannerTone | null, text = ""): void {
    queueBanner!.className = tone ? `banner visible ${tone}` : "banner";
    queueBanner!.textContent = text;
  }

  function setActiveTab(tab: "queue" | "export" | "settings"): void {
    const isQueue = tab === "queue";
    const isExport = tab === "export";
    const isSettings = tab === "settings";
    tabQueue!.classList.toggle("active", isQueue);
    tabQueue!.setAttribute("aria-selected", String(isQueue));
    tabExport?.classList.toggle("active", isExport);
    tabExport?.setAttribute("aria-selected", String(isExport));
    tabSettings!.classList.toggle("active", isSettings);
    tabSettings!.setAttribute("aria-selected", String(isSettings));
    panelQueue!.classList.toggle("active", isQueue);
    panelExport?.classList.toggle("active", isExport);
    panelSettings!.classList.toggle("active", isSettings);
  }

  function setExportStatus(text: string, isError = false): void {
    if (!exportStatusEl) return;
    exportStatusEl.style.color = isError ? STATUS_ERROR_COLOR : STATUS_OK_COLOR;
    exportStatusEl.textContent = text;
  }

  function setExportResult(markdown: string, filename: string, metaText?: string): void {
    currentExportMarkdown = markdown;
    currentExportFilename = filename;
    if (exportPreviewEl) {
      exportPreviewEl.value = markdown;
    }
    if (copyMarkdownBtn) {
      copyMarkdownBtn.disabled = markdown.length === 0;
    }
    if (downloadMarkdownBtn) {
      downloadMarkdownBtn.disabled = markdown.length === 0;
    }
    if (exportMetaEl) {
      if (metaText) {
        exportMetaEl.className = "export-meta visible";
        exportMetaEl.textContent = metaText;
      } else {
        exportMetaEl.className = "export-meta";
        exportMetaEl.textContent = "";
      }
    }
  }

  function syncExportQueueOptions(): void {
    if (!exportQueueSelect) return;
    const prevValue = exportQueueSelect.value;
    exportQueueSelect.replaceChildren();
    const noneOpt = createEl("option", undefined, "仅提纯粘贴的外链网页 HTML");
    noneOpt.value = "";
    exportQueueSelect.appendChild(noneOpt);
    for (const item of queueItems) {
      const title = pickBetterTitle(item.rating?.title, item.titleOrExcerpt, "X 长文");
      const gradeTag = item.status === "rated" && item.rating ? `[${item.rating.grade}] ` : "";
      const opt = createEl("option", undefined, `${gradeTag}${title.slice(0, 38)}`);
      opt.value = item.tweetId;
      exportQueueSelect.appendChild(opt);
    }
    const nextValue =
      prevValue && queueItems.some((i) => i.tweetId === prevValue) ? prevValue : "";
    exportQueueSelect.value = nextValue;
    if (nextValue !== prevValue) {
      const matchedItem = nextValue
        ? queueItems.find((i) => i.tweetId === nextValue) ?? null
        : null;
      syncExportSourceUrlForItem(matchedItem);
    }
  }

  function exportQueueItemToWorkbench(item: QueueItem): void {
    const note = buildQueueItemMarkdownNote(item);
    const title = pickBetterTitle(item.rating?.title, item.titleOrExcerpt, "X 长文");
    const filename = buildSafeMarkdownFilename(title, item.tweetId);
    if (exportQueueSelect) {
      exportQueueSelect.value = item.tweetId;
    }
    syncExportSourceUrlForItem(item);
    const extSummary = formatExternalArticleSummary(item.rating?.external_article);
    setExportResult(
      note,
      filename,
      extSummary
        ? `已生成推文评级笔记 · ${extSummary}（可粘贴外链 HTML 合并全文）`
        : "已生成推文评级笔记（可粘贴外链 HTML 本地 webxtract 提纯合并全文）"
    );
    setActiveTab("export");
    void copyMarkdownText(note).then((copied) => {
      setExportStatus(
        copied
          ? "已复制干净 Markdown 笔记到剪贴板 ✓"
          : "已生成干净 Markdown 笔记，可点击复制或下载 .md ✓"
      );
    });
  }

  function updateControls(): void {
    const pendingCount = queueItems.filter((i) => i.status === "pending").length;
    const ratedCount = queueItems.filter((i) => i.status === "rated").length;

    tabQueue!.textContent = `待评级 (${pendingCount})`;

    if (isBatchRunning) {
      batchRateBtn!.textContent = "停止";
      batchRateBtn!.className = "tb-btn tb-btn-stop";
      batchRateBtn!.disabled = false;
    } else {
      batchRateBtn!.textContent = "批量评级";
      batchRateBtn!.className = "tb-btn tb-btn-primary";
      batchRateBtn!.disabled = pendingCount === 0 || activeRatingId !== null;
    }

    clearRatedBtn!.disabled = isBatchRunning || ratedCount === 0;
    clearAllBtn!.disabled = isBatchRunning || queueItems.length === 0;
  }

  function renderQueue(): void {
    updateControls();
    syncExportQueueOptions();
    renderQueueItemsDom(queueList!, {
      items: queueItems,
      apiBaseUrl: currentSettings.apiBaseUrl,
      activeRatingId,
      isBatchRunning,
      itemErrors,
      onRateSingle: (item) => {
        void rateSingleItem(item);
      },
      onDismiss: (item) => {
        void dismissItem(item);
      },
      onRemove: (item) => {
        void removeItem(item);
      },
      onOpenUrl: (url) => {
        chrome.tabs.create({ url });
      },
      onInvalidUrl: (msg) => {
        setBanner("error", msg);
      },
      onExportMarkdown: (item) => {
        exportQueueItemToWorkbench(item);
      },
    });
  }

  function updateByokModeBadge(hasKey: boolean): void {
    byokModeBadge!.className = hasKey ? "byok-badge active" : "byok-badge";
    byokModeBadge!.textContent = hasKey ? "已启用 BYOK 本地直连" : "好文榜免费额度";
  }

  const byokForm: ByokFormView = {
    geminiApiKey: byokGeminiApiKeyInput,
    geminiModel: byokGeminiModelInput,
    status: statusEl,
  };

  /** Updates only the mode badge from the real key state; never touches the inputs. */
  async function refreshByokModeBadge(): Promise<void> {
    const secrets = await readByokSecrets();
    updateByokModeBadge(secrets.geminiApiKey.length > 0);
  }

  async function loadByokSettings(): Promise<void> {
    const secrets = await readByokSecrets();
    byokGeminiApiKeyInput!.value = secrets.geminiApiKey;
    byokGeminiModelInput!.value =
      secrets.geminiModel === DEFAULT_GEMINI_MODEL && !secrets.geminiApiKey
        ? ""
        : secrets.geminiModel;
    updateByokModeBadge(secrets.geminiApiKey.length > 0);
  }

  async function loadSettings(): Promise<void> {
    const data = await chrome.storage.sync.get(SETTINGS_KEY);
    currentSettings = sanitizeExtensionSettings(data[SETTINGS_KEY]);
    apiInput!.value = currentSettings.apiBaseUrl;
    followedInput!.value = currentSettings.followedTags.join(", ");
    blockedInput!.value = currentSettings.blockedTags.join(", ");
    autoCollectInput!.checked = currentSettings.autoCollectFromFeed;
    await loadByokSettings();
  }

  async function loadQueue(): Promise<void> {
    const res = await sendRuntimeMessage({ type: "GET_QUEUE" });
    if (res.ok && "items" in res) {
      queueItems = res.items;
      renderQueue();
    } else if (!res.ok) {
      setBanner("error", res.message);
      renderQueue();
    }
  }

  function patchItemRated(tweetId: string, rating: RatingRecord): void {
    itemErrors.delete(tweetId);
    queueItems = queueItems.map((item) =>
      item.tweetId === tweetId
        ? {
            ...item,
            titleOrExcerpt: isGenericArticleTitle(item.titleOrExcerpt)
              ? pickBetterTitle(rating.title, item.titleOrExcerpt)
              : item.titleOrExcerpt,
            status: "rated" as const,
            rating,
          }
        : item
    );
  }

  async function rateSingleItem(item: QueueItem): Promise<void> {
    if (isBatchRunning || activeRatingId !== null) return;
    activeRatingId = item.tweetId;
    itemErrors.delete(item.tweetId);
    setBanner(null);
    renderQueue();

    const res = await sendRuntimeMessage({
      type: "RATE_TWEET",
      tweetId: item.tweetId,
    });

    activeRatingId = null;
    if (res.ok && "rating" in res) {
      const validated = validateRatingRecord(res.rating);
      if (validated && validated.tweet_id === item.tweetId) {
        patchItemRated(item.tweetId, validated);
      } else {
        itemErrors.set(item.tweetId, "返回数据校验失败");
      }
    } else if (!res.ok) {
      itemErrors.set(item.tweetId, res.message);
      if (isRateLimitOrQuotaError(res)) {
        setBanner("warn", `触发限流/额度限制：${res.message}`);
      }
    }
    renderQueue();
  }

  async function dismissItem(item: QueueItem): Promise<void> {
    if (isBatchRunning) return;
    const res = await sendRuntimeMessage({
      type: "DISMISS_QUEUE_ITEM",
      tweetId: item.tweetId,
    });
    if (res.ok && "items" in res) {
      itemErrors.delete(item.tweetId);
      queueItems = res.items;
      renderQueue();
    } else if (!res.ok) {
      setBanner("error", res.message);
    }
  }

  async function removeItem(item: QueueItem): Promise<void> {
    if (isBatchRunning) return;
    const res = await sendRuntimeMessage({
      type: "REMOVE_QUEUE_ITEM",
      tweetId: item.tweetId,
    });
    if (res.ok && "items" in res) {
      itemErrors.delete(item.tweetId);
      queueItems = res.items;
      renderQueue();
    } else if (!res.ok) {
      setBanner("error", res.message);
    }
  }

  async function clearQueue(mode: "rated" | "all"): Promise<void> {
    if (isBatchRunning) return;
    const res = await sendRuntimeMessage({ type: "CLEAR_QUEUE", mode });
    if (res.ok && "items" in res) {
      if (mode === "all") {
        itemErrors.clear();
      }
      queueItems = res.items;
      setBanner("info", mode === "rated" ? "已清空已评级条目" : "已清空待评级队列");
      renderQueue();
    } else if (!res.ok) {
      setBanner("error", res.message);
    }
  }

  function openLeaderboard(originRaw: string, onError: (msg: string) => void): void {
    const safeUrl = buildSafeBackendUrl(originRaw, "/");
    if (!safeUrl) {
      onError("后端地址不合法，已拦截跳转");
      return;
    }
    chrome.tabs.create({ url: safeUrl });
  }

  async function startBatchRating(): Promise<void> {
    const pendingSnapshot = queueItems.filter((item) => item.status === "pending");
    if (pendingSnapshot.length === 0) return;

    isBatchRunning = true;
    batchCancelled = false;
    setBanner("info", `准备串行批量评级（共 ${pendingSnapshot.length} 篇）...`);
    renderQueue();

    const result = await runSerialBatchRating(
      pendingSnapshot,
      {
        rateTweet: (tweetId) => sendRuntimeMessage({ type: "RATE_TWEET", tweetId }),
        onItemStart: (item, index, total) => {
          activeRatingId = item.tweetId;
          itemErrors.delete(item.tweetId);
          setBanner(
            "info",
            `批量评级中 (${index + 1}/${total})：正在分析 ${formatAuthorLabel(item)}...`
          );
          renderQueue();
        },
        onItemSuccess: (item, rating) => {
          activeRatingId = null;
          patchItemRated(item.tweetId, rating);
          renderQueue();
        },
        onItemError: (item, res) => {
          activeRatingId = null;
          itemErrors.set(item.tweetId, res.message);
          renderQueue();
        },
      },
      {
        isCancelled: () => batchCancelled,
        waitDelay: (ms) =>
          new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              cancelDelayResolver = null;
              resolve();
            }, ms);
            cancelDelayResolver = () => {
              clearTimeout(timer);
              cancelDelayResolver = null;
              resolve();
            };
          }),
      },
      BATCH_DELAY_MS
    );

    isBatchRunning = false;
    activeRatingId = null;
    batchCancelled = false;

    if (result.stoppedReason === "rate_limited") {
      setBanner("warn", result.stopMessage || "触发限流/额度限制，已暂停批量评级");
    } else if (result.stoppedReason === "fatal_error") {
      setBanner("error", result.stopMessage || "后端连接异常，已暂停批量评级");
    } else if (result.stoppedReason === "cancelled") {
      setBanner("info", result.stopMessage || "已停止批量评级");
    } else if (result.failed > 0) {
      setBanner(
        "warn",
        `批量评级完成：成功 ${result.completed} 篇，失败 ${result.failed} 篇`
      );
    } else {
      setBanner("success", `批量评级完成：成功评级 ${result.completed} 篇 ✓`);
    }

    renderQueue();
  }

  tabQueue.addEventListener("click", () => setActiveTab("queue"));
  tabExport?.addEventListener("click", () => setActiveTab("export"));
  tabSettings.addEventListener("click", () => setActiveTab("settings"));

  exportQueueSelect?.addEventListener("change", () => {
    const selectedId = exportQueueSelect.value || "";
    const matchedItem = selectedId
      ? queueItems.find((item) => item.tweetId === selectedId) ?? null
      : null;
    syncExportSourceUrlForItem(matchedItem);
  });

  exportSourceUrlInput?.addEventListener("input", () => {
    exportSourceUrlController.onUserInput(exportSourceUrlInput.value);
  });

  extractMarkdownBtn?.addEventListener("click", async () => {
    const selectedId = exportQueueSelect?.value || "";
    const matchedItem = selectedId
      ? queueItems.find((item) => item.tweetId === selectedId) ?? null
      : null;
    if (exportSourceUrlController.getState().lastSyncedTweetId !== selectedId) {
      syncExportSourceUrlForItem(matchedItem);
    }
    const html = exportHtmlInput?.value ?? "";
    const sourceUrl = exportSourceUrlInput?.value ?? "";

    // Allow 1-click export of a selected queue item even without pasted HTML
    if (!html.trim() && matchedItem) {
      exportQueueItemToWorkbench(matchedItem);
      return;
    }

    extractMarkdownBtn.disabled = true;
    extractMarkdownBtn.textContent = "提纯中...";
    setExportStatus("");
    try {
      const res = await extractPastedHtmlToMarkdownNote({
        html,
        sourceUrl,
        queueItem: matchedItem,
      });
      if (!res.ok) {
        setExportStatus(res.message, true);
        return;
      }
      const ext = res.extracted;
      const metaParts = [
        ext.domain || ext.site || "本地 HTML",
        ext.title,
        `约 ${ext.wordCount} 词`,
      ];
      if (ext.codeBlockCount > 0) {
        metaParts.push(`${ext.codeBlockCount} 个代码块`);
      }
      metaParts.push(`${ext.parseTimeMs}ms`);
      const filename = buildSafeMarkdownFilename(
        ext.title,
        matchedItem?.tweetId ?? "article"
      );
      setExportResult(
        res.noteMarkdown,
        filename,
        `已本地提纯：${metaParts.join(" · ")}`
      );
      setExportStatus("本地 webxtract 提纯完成，可复制或下载 .md ✓");
    } finally {
      extractMarkdownBtn.disabled = false;
      extractMarkdownBtn.textContent = "提纯 Markdown";
    }
  });

  copyMarkdownBtn?.addEventListener("click", async () => {
    if (!currentExportMarkdown) return;
    const copied = await copyMarkdownText(currentExportMarkdown);
    setExportStatus(
      copied
        ? "已复制干净 Markdown 到剪贴板 ✓"
        : "剪贴板不可用，请点击「下载 .md」保存",
      !copied
    );
  });

  downloadMarkdownBtn?.addEventListener("click", () => {
    if (!currentExportMarkdown) return;
    downloadMarkdownFile(currentExportFilename, currentExportMarkdown);
    setExportStatus(`已下载 ${currentExportFilename} ✓`);
  });

  clearExportBtn?.addEventListener("click", () => {
    if (exportHtmlInput) exportHtmlInput.value = "";
    if (exportSourceUrlInput) exportSourceUrlInput.value = "";
    if (exportQueueSelect) exportQueueSelect.value = "";
    exportSourceUrlController.reset();
    setExportResult("", "x-worthread-note.md");
    setExportStatus("");
  });

  batchRateBtn.addEventListener("click", () => {
    if (isBatchRunning) {
      batchCancelled = true;
      cancelDelayResolver?.();
      setBanner("info", "正在停止批量评级...");
      return;
    }
    void startBatchRating();
  });

  clearRatedBtn.addEventListener("click", () => {
    void clearQueue("rated");
  });

  clearAllBtn.addEventListener("click", () => {
    void clearQueue("all");
  });

  queueBoardBtn.addEventListener("click", () => {
    openLeaderboard(currentSettings.apiBaseUrl, (msg) => setBanner("error", msg));
  });

  saveBtn.addEventListener("click", async () => {
    const rawUrl = apiInput.value.trim() || DEFAULT_SETTINGS.apiBaseUrl;
    const safeOrigin = sanitizeBackendOrigin(rawUrl);
    if (!safeOrigin) {
      statusEl.style.color = "#DC2626";
      statusEl.textContent =
        "后端地址仅允许 https:// 或本地回环 http://localhost / 127.0.0.1";
      return;
    }

    const validatedModel = sanitizeGeminiModel(byokGeminiModelInput.value);
    if (!validatedModel) {
      statusEl.style.color = "#DC2626";
      statusEl.textContent =
        "Gemini 模型名格式不合法（仅允许字母、数字、.、_、-，1-64 位）";
      return;
    }

    const nextSettings: ExtensionSettings = {
      apiBaseUrl: safeOrigin,
      followedTags: parseTagListInput(followedInput.value),
      blockedTags: parseTagListInput(blockedInput.value),
      autoCollectFromFeed: autoCollectInput.checked,
    };

    // BYOK secrets are handed to the background Service Worker, which writes
    // them to chrome.storage.local (TRUSTED_CONTEXTS) inside its serialized
    // critical section. The popup never writes / removes the key itself. Only
    // a confirmed save continues to the regular settings below.
    // On failure the inputs are kept exactly as typed and the error is shown.
    const byokSaved = await submitByokSaveFromForm(byokForm, validatedModel);
    if (!byokSaved.ok) {
      void refreshByokModeBadge();
      return;
    }
    const hasByokKey = "hasByokKey" in byokSaved && byokSaved.hasByokKey === true;

    // Regular settings go to chrome.storage.sync (ZERO secrets).
    await chrome.storage.sync.set({ [SETTINGS_KEY]: nextSettings });

    currentSettings = nextSettings;
    apiInput.value = safeOrigin;
    await loadByokSettings();
    updateByokModeBadge(hasByokKey);

    statusEl.style.color = "#059669";
    statusEl.textContent = hasByokKey
      ? "已保存设置（BYOK 本地直连已启用） ✓"
      : "已保存设置 ✓";
    setTimeout(() => {
      statusEl.textContent = "";
    }, 2200);
  });

  clearByokBtn.addEventListener("click", async () => {
    // Only a confirmed clear empties the inputs; a failure keeps them as-is.
    const cleared = await submitByokClearFromForm(byokForm);
    if (!cleared.ok) {
      void refreshByokModeBadge();
      return;
    }
    updateByokModeBadge(false);
    setTimeout(() => {
      statusEl.textContent = "";
    }, 2200);
  });

  openBoardBtn.addEventListener("click", () => {
    const rawUrl = apiInput.value.trim() || DEFAULT_SETTINGS.apiBaseUrl;
    openLeaderboard(rawUrl, (msg) => {
      statusEl.style.color = "#DC2626";
      statusEl.textContent = msg;
    });
  });

  chrome.storage.onChanged?.addListener((changes, areaName) => {
    if (areaName === "local" && changes[QUEUE_STORAGE_KEY] && !isBatchRunning) {
      void loadQueue();
    }
    if (areaName === "local" && changes[BYOK_SECRETS_KEY]) {
      // Never overwrite inputs the user is saving / failed to save.
      if (byokFormHoldsUserInput) void refreshByokModeBadge();
      else void loadByokSettings();
    }
    if (areaName === "sync" && changes[SETTINGS_KEY]) {
      void loadSettings().then(() => renderQueue());
    }
  });

  void Promise.all([loadSettings(), loadQueue()]);
}

if (
  typeof document !== "undefined" &&
  typeof chrome !== "undefined" &&
  chrome.storage &&
  chrome.runtime
) {
  initPopup();
}
