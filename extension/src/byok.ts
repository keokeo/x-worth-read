import {
  redactSecretsFromText,
  resolveGeminiModel,
  sanitizeByokSecrets,
  sanitizeGeminiModel,
  validateRatingRecord,
} from "./security";
import {
  DEFAULT_GEMINI_MODEL,
  type ByokSecrets,
  type ByokTransitionOp,
  type ByokTransitionRecord,
  type ByokTransitionState,
  type RatingRecord,
  type RuntimeResponse,
} from "./types";
import {
  buildScoringSystemPrompt,
  computeLayer1Metrics,
  filterWaterReplies,
  gradeFromScore,
  isWaterReply,
  normalizeModelRating,
  toSafeCount,
  truncateContentForModel,
  type NormalizedModelRating,
} from "../../web/src/shared/scoring";

export const BYOK_SECRETS_KEY = "x_worthread_byok_secrets";
const TWEET_ID_REGEX = /^\d{15,22}$/;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export const TRUSTED_STORAGE_UNAVAILABLE_MESSAGE =
  "当前浏览器不支持将 chrome.storage.local 锁定为 TRUSTED_CONTEXTS，已拒绝写入本地 API Key";
export const TRUSTED_STORAGE_LOCK_FAILED_MESSAGE =
  "锁定 chrome.storage.local 为 TRUSTED_CONTEXTS 失败，已拒绝写入本地 API Key";
export const BYOK_INVALID_MODEL_OUTPUT_MESSAGE =
  "Gemini 返回评分字段缺失或格式无效，请稍后重试";

export class ByokInvalidModelOutputError extends Error {
  readonly code = "INVALID_RESPONSE";

  constructor() {
    super(BYOK_INVALID_MODEL_OUTPUT_MESSAGE);
    this.name = "ByokInvalidModelOutputError";
  }
}

/** Same grade thresholds as the backend (single implementation in shared/scoring). */
export const byokGradeFromScore = gradeFromScore;

const BYOK_SYNC_FORBIDDEN_KEYS = [
  BYOK_SECRETS_KEY,
  "geminiApiKey",
  "twitterApiIoKey",
] as const;

/**
 * Enforces TRUSTED_CONTEXTS access level on chrome.storage.local so untrusted
 * content scripts running inside x.com pages cannot read BYOK API keys.
 * Fails closed: throws a clear security error if setAccessLevel is unsupported
 * or fails.
 */
export async function ensureTrustedLocalStorageAccess(): Promise<void> {
  if (
    typeof chrome === "undefined" ||
    typeof chrome.storage?.local?.setAccessLevel !== "function"
  ) {
    throw new Error(TRUSTED_STORAGE_UNAVAILABLE_MESSAGE);
  }

  try {
    await chrome.storage.local.setAccessLevel({
      accessLevel: "TRUSTED_CONTEXTS",
    });
  } catch {
    throw new Error(TRUSTED_STORAGE_LOCK_FAILED_MESSAGE);
  }
}

/** Same prompt body as the Vertex backend (shared/scoring.buildScoringSystemPrompt). */
export const BYOK_SYSTEM_PROMPT = /* @__PURE__ */ buildScoringSystemPrompt("评分引擎");

/**
 * Tri-state BYOK status. Privacy-sensitive callers (public cache lookups that
 * would reveal browsed Tweet IDs to the leaderboard backend) MUST only proceed
 * on `absent`; `unknown` (storage unavailable / read threw / corrupted value)
 * has to fail closed.
 */
export type ByokSecretsStatus =
  | { state: "configured"; secrets: ByokSecrets; entryPresent: true }
  | { state: "absent"; secrets: ByokSecrets; entryPresent: boolean }
  | { state: "unknown"; reason: "STORAGE_UNAVAILABLE" | "READ_FAILED" | "CORRUPTED" };

function emptyByokSecrets(): ByokSecrets {
  return {
    geminiApiKey: "",
    geminiModel: DEFAULT_GEMINI_MODEL,
    twitterApiIoKey: "",
  };
}

/**
 * Reads BYOK secrets from chrome.storage.local and explicitly distinguishes
 * "confirmed no key" from "could not determine" (never conflates a read error
 * with an empty key). NEVER reads from chrome.storage.sync.
 *
 * `state` is about the Gemini key only (BYOK direct mode / public lookups):
 * `absent` means "no Gemini key", even when the storage entry still holds a
 * TwitterAPI.io key or a custom model. `entryPresent` reports whether the
 * BYOK_SECRETS_KEY storage entry itself exists. Save / clear confirmation must
 * NOT use this status: it uses verifyByokStorageState(), which checks the raw
 * entry (existence and every field).
 */
export async function readByokSecretsStatus(): Promise<ByokSecretsStatus> {
  if (
    typeof chrome === "undefined" ||
    !chrome.storage?.local ||
    typeof chrome.storage.local.get !== "function"
  ) {
    return { state: "unknown", reason: "STORAGE_UNAVAILABLE" };
  }
  let data: Record<string, unknown>;
  try {
    data = (await chrome.storage.local.get(BYOK_SECRETS_KEY)) as Record<string, unknown>;
  } catch {
    return { state: "unknown", reason: "READ_FAILED" };
  }
  if (!data || typeof data !== "object") {
    return { state: "unknown", reason: "READ_FAILED" };
  }
  const raw = data[BYOK_SECRETS_KEY];
  if (raw === undefined || raw === null) {
    return { state: "absent", secrets: emptyByokSecrets(), entryPresent: raw !== undefined };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { state: "unknown", reason: "CORRUPTED" };
  }
  const secrets = sanitizeByokSecrets(raw);
  return secrets.geminiApiKey.length > 0
    ? { state: "configured", secrets, entryPresent: true }
    : { state: "absent", secrets, entryPresent: true };
}

// ---------------------------------------------------------------------------
// Read-back confirmation of the raw BYOK storage entry (save / clear)
// ---------------------------------------------------------------------------

/** Raw view of the BYOK_SECRETS_KEY entry, without any sanitizing. */
export type ByokStorageEntry =
  | { state: "missing" }
  | { state: "present"; raw: unknown }
  | { state: "unknown" };

/**
 * Reads the raw BYOK_SECRETS_KEY entry. `missing` ONLY when the read succeeded
 * and `raw[BYOK_SECRETS_KEY] === undefined`; any failure is `unknown`.
 */
export async function readByokStorageEntry(): Promise<ByokStorageEntry> {
  if (
    typeof chrome === "undefined" ||
    !chrome.storage?.local ||
    typeof chrome.storage.local.get !== "function"
  ) {
    return { state: "unknown" };
  }
  let data: unknown;
  try {
    data = await chrome.storage.local.get(BYOK_SECRETS_KEY);
  } catch {
    return { state: "unknown" };
  }
  if (!data || typeof data !== "object") return { state: "unknown" };
  const raw = (data as Record<string, unknown>)[BYOK_SECRETS_KEY];
  return raw === undefined ? { state: "missing" } : { state: "present", raw };
}

const BYOK_SECRET_FIELDS = ["geminiApiKey", "geminiModel", "twitterApiIoKey"] as const;

export type ByokStorageVerification =
  | { state: "confirmed"; entry: ByokStorageEntry }
  | {
      state: "mismatch";
      /** STILL_PRESENT: expected no entry; MISSING: expected an entry; FIELD_MISMATCH: entry differs. */
      reason: "STILL_PRESENT" | "MISSING" | "FIELD_MISMATCH";
      entry: ByokStorageEntry;
    }
  | { state: "unknown"; entry: ByokStorageEntry };

/**
 * Confirms the real storage state against what was submitted:
 * - expected === null (clear / all-empty save): the whole BYOK_SECRETS_KEY
 *   entry must NOT exist (`raw[BYOK_SECRETS_KEY] === undefined`), whatever it
 *   holds (a TwitterAPI.io key or a model alone still counts as present);
 * - otherwise the entry must exist, be a plain object with exactly the three
 *   fields, and each field must equal the sanitized submitted value.
 * Never returns or logs any secret value.
 */
export function verifyByokStorageEntry(
  entry: ByokStorageEntry,
  expected: ByokSecrets | null
): ByokStorageVerification {
  if (entry.state === "unknown") return { state: "unknown", entry };
  if (expected === null) {
    return entry.state === "missing"
      ? { state: "confirmed", entry }
      : { state: "mismatch", reason: "STILL_PRESENT", entry };
  }
  if (entry.state === "missing") return { state: "mismatch", reason: "MISSING", entry };
  const raw = entry.raw;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { state: "mismatch", reason: "FIELD_MISMATCH", entry };
  }
  const rec = raw as Record<string, unknown>;
  const keys = Object.keys(rec);
  const sameShape =
    keys.length === BYOK_SECRET_FIELDS.length &&
    BYOK_SECRET_FIELDS.every((field) => keys.includes(field));
  const sameValues = BYOK_SECRET_FIELDS.every(
    (field) => typeof rec[field] === "string" && rec[field] === expected[field]
  );
  return sameShape && sameValues
    ? { state: "confirmed", entry }
    : { state: "mismatch", reason: "FIELD_MISMATCH", entry };
}

/** Reads the raw entry back and verifies it (see verifyByokStorageEntry). */
export async function verifyByokStorageState(
  expected: ByokSecrets | null
): Promise<ByokStorageVerification> {
  return verifyByokStorageEntry(await readByokStorageEntry(), expected);
}

/** True when the read-back entry holds a non-empty Gemini key (fail closed: unknown => true). */
export function byokEntryHasGeminiKey(entry: ByokStorageEntry): boolean {
  if (entry.state === "unknown") return true;
  if (entry.state === "missing") return false;
  if (!entry.raw || typeof entry.raw !== "object" || Array.isArray(entry.raw)) return false;
  return sanitizeByokSecrets(entry.raw).geminiApiKey.length > 0;
}

export type ByokSubmission =
  | { ok: true; secrets: ByokSecrets; clear: boolean }
  | { ok: false; message: string };

export const BYOK_INVALID_MODEL_MESSAGE =
  "Gemini 模型名仅允许字母、数字、点、下划线和连字符（1-64 位）";

/**
 * Sanitizes a save payload into the exact value that will be written. An
 * all-empty / all-default submission (`clear: true`) means "remove the entry".
 */
export function normalizeByokSubmission(input: Partial<ByokSecrets>): ByokSubmission {
  const validatedModel = sanitizeGeminiModel(input.geminiModel ?? "");
  if (!validatedModel) return { ok: false, message: BYOK_INVALID_MODEL_MESSAGE };
  const secrets = sanitizeByokSecrets({
    geminiApiKey: input.geminiApiKey ?? "",
    geminiModel: validatedModel,
    twitterApiIoKey: input.twitterApiIoKey ?? "",
  });
  const hasAnyCustomValue =
    secrets.geminiApiKey.length > 0 ||
    secrets.twitterApiIoKey.length > 0 ||
    secrets.geminiModel !== DEFAULT_GEMINI_MODEL;
  return { ok: true, secrets, clear: !hasAnyCustomValue };
}

export const BYOK_SAVE_NOT_CONFIRMED_MESSAGE =
  "保存本地 API Key 失败：回读确认本地存储内容与本次提交不一致，请重新保存";
export const BYOK_SAVE_EMPTY_NOT_REMOVED_MESSAGE =
  "保存失败：本次提交为空，但回读确认本地 Key 存储项仍然存在（未真正删除），请重试";
export const BYOK_CLEAR_NOT_REMOVED_MESSAGE =
  "清空本地 API Key 失败：回读确认本地 Key 存储项仍然存在（未真正删除），请重试";
export const BYOK_READBACK_FAILED_MESSAGE =
  "无法回读确认本地 API Key 的存储结果，已按失败处理，请重试";

/** Thrown when a clear could not be confirmed by reading the entry back. */
export class ByokStorageNotConfirmedError extends Error {
  readonly code: "NOT_CONFIRMED" | "READBACK_FAILED";

  constructor(code: "NOT_CONFIRMED" | "READBACK_FAILED") {
    super(code === "NOT_CONFIRMED" ? BYOK_CLEAR_NOT_REMOVED_MESSAGE : BYOK_READBACK_FAILED_MESSAGE);
    this.name = "ByokStorageNotConfirmedError";
    this.code = code;
  }
}

/**
 * Reads local-only BYOK secrets strictly from chrome.storage.local for DISPLAY
 * purposes (popup form). NEVER reads from chrome.storage.sync.
 * Privacy decisions must use readByokSecretsStatus() instead: this helper maps
 * an unknown state to empty secrets.
 */
export async function readByokSecrets(): Promise<ByokSecrets> {
  const status = await readByokSecretsStatus();
  return status.state === "unknown" ? emptyByokSecrets() : status.secrets;
}

// ---------------------------------------------------------------------------
// Persisted BYOK transition records (survive MV3 Service Worker restarts)
// ---------------------------------------------------------------------------

/**
 * chrome.storage.local key (TRUSTED_CONTEXTS enforced) holding every BYOK key
 * change the Service Worker has started but not yet confirmed, as
 * `{ [id]: ByokTransitionRecord }`. The Service Worker writes the record, then
 * the key, inside ONE serialized critical section, and only removes the record
 * once the real key state is confirmed. A worker that Chrome stopped mid-write
 * leaves the record behind, so the next worker instance keeps blocking public
 * batch lookups (fail closed) until the state can be reconciled.
 */
export const BYOK_TRANSITIONS_KEY = "x_worthread_byok_transitions";
/**
 * Recovery grace period for records NOT owned by a live operation in the
 * current worker (orphans of a crashed worker, or `uncertain` results). Only
 * after it elapses may such a record be dropped, and only when the real key
 * state can be read and is determinate. A live write is never time-limited by
 * this value: it blocks for as long as it is pending.
 */
export const BYOK_TRANSITION_RECOVERY_MS = 60_000;
const BYOK_TRANSITION_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
/** Placeholder record used when the stored value is corrupted (fail closed for one grace period). */
export const BYOK_RECOVERY_TRANSITION_ID = "recovered";
const VALID_TRANSITION_OPS = new Set<ByokTransitionOp>(["save", "clear"]);
const VALID_TRANSITION_STATES = new Set<ByokTransitionState>(["in_flight", "uncertain"]);

export type ByokTransitionRecords =
  | { state: "known"; records: Record<string, ByokTransitionRecord>; dirty: boolean }
  | { state: "unknown" };

function recoveryRecord(now: number): ByokTransitionRecord {
  return {
    id: BYOK_RECOVERY_TRANSITION_ID,
    op: "save",
    state: "uncertain",
    startedAt: now,
    updatedAt: now,
    expiresAt: now + BYOK_TRANSITION_RECOVERY_MS,
  };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Normalizes the stored value. Records are NEVER dropped here because of their
 * age (dropping needs a confirmed key state, see the background). A malformed
 * value / entry becomes a fresh recovery record and a grace deadline further
 * in the future than one grace period (clock moved back) is clamped, so
 * corruption fails closed but can always be reconciled later.
 */
function normalizeByokTransitionRecords(
  raw: unknown,
  now: number
): { records: Record<string, ByokTransitionRecord>; dirty: boolean } {
  const records: Record<string, ByokTransitionRecord> = {};
  if (raw === undefined || raw === null) return { records, dirty: false };
  const maxExpiresAt = now + BYOK_TRANSITION_RECOVERY_MS;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    records[BYOK_RECOVERY_TRANSITION_ID] = recoveryRecord(now);
    return { records, dirty: true };
  }
  let dirty = false;
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    const rec =
      value && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
    if (
      !rec ||
      !BYOK_TRANSITION_ID_PATTERN.test(id) ||
      rec.id !== id ||
      !VALID_TRANSITION_OPS.has(rec.op as ByokTransitionOp) ||
      !VALID_TRANSITION_STATES.has(rec.state as ByokTransitionState) ||
      !isFiniteNumber(rec.startedAt) ||
      !isFiniteNumber(rec.updatedAt) ||
      !isFiniteNumber(rec.expiresAt)
    ) {
      if (!records[BYOK_RECOVERY_TRANSITION_ID]) {
        records[BYOK_RECOVERY_TRANSITION_ID] = recoveryRecord(now);
      }
      dirty = true;
      continue;
    }
    let expiresAt = rec.expiresAt as number;
    if (expiresAt > maxExpiresAt) {
      expiresAt = maxExpiresAt;
      dirty = true;
    }
    records[id] = {
      id,
      op: rec.op as ByokTransitionOp,
      state: rec.state as ByokTransitionState,
      startedAt: rec.startedAt as number,
      updatedAt: rec.updatedAt as number,
      expiresAt,
    };
  }
  return { records, dirty };
}

/**
 * Reads the persisted transition records (TRUSTED_CONTEXTS enforced first).
 * Any failure to lock or read storage is reported as `unknown`: callers MUST
 * fail closed on it.
 */
export async function readByokTransitionRecords(
  now: number = Date.now()
): Promise<ByokTransitionRecords> {
  if (
    typeof chrome === "undefined" ||
    !chrome.storage?.local ||
    typeof chrome.storage.local.get !== "function"
  ) {
    return { state: "unknown" };
  }
  try {
    await ensureTrustedLocalStorageAccess();
    const data = (await chrome.storage.local.get(BYOK_TRANSITIONS_KEY)) as Record<string, unknown>;
    if (!data || typeof data !== "object") return { state: "unknown" };
    return { state: "known", ...normalizeByokTransitionRecords(data[BYOK_TRANSITIONS_KEY], now) };
  } catch {
    return { state: "unknown" };
  }
}

/** Persists the record map (TRUSTED_CONTEXTS enforced first). Throws on failure. */
export async function writeByokTransitionRecords(
  records: Record<string, ByokTransitionRecord>
): Promise<void> {
  await ensureTrustedLocalStorageAccess();
  if (Object.keys(records).length === 0) {
    await chrome.storage.local.remove(BYOK_TRANSITIONS_KEY);
    return;
  }
  await chrome.storage.local.set({ [BYOK_TRANSITIONS_KEY]: records });
}

/**
 * Saves BYOK secrets strictly to chrome.storage.local under BYOK_SECRETS_KEY.
 * NEVER writes to chrome.storage.sync.
 * Returns `ok: false` if geminiModel fails strict allowlist validation, or when
 * the read-back does not confirm the write: for a non-empty submission the
 * entry must exist and every field must equal the sanitized submitted value;
 * for an all-empty / all-default submission the whole entry must be gone.
 * A throwing set / remove propagates (the caller treats it as a failure).
 * Low-level storage primitive: only the background Service Worker calls it,
 * inside its serialized BYOK critical section (see background.ts).
 */
export async function saveByokSecrets(
  input: Partial<ByokSecrets>
): Promise<
  | { ok: true; secrets: ByokSecrets }
  | { ok: false; message: string; reason: "INVALID_MODEL" | "NOT_CONFIRMED" | "READBACK_FAILED" }
> {
  const submission = normalizeByokSubmission(input);
  if (!submission.ok) return { ok: false, message: submission.message, reason: "INVALID_MODEL" };
  const sanitized = submission.secrets;

  if (!submission.clear) {
    // Fail-closed: MUST lock chrome.storage.local to TRUSTED_CONTEXTS before writing any BYOK secret.
    await ensureTrustedLocalStorageAccess();
    await chrome.storage.local.set({ [BYOK_SECRETS_KEY]: sanitized });
  } else {
    if (typeof chrome === "undefined" || !chrome.storage?.local) {
      return { ok: false, message: BYOK_READBACK_FAILED_MESSAGE, reason: "READBACK_FAILED" };
    }
    await chrome.storage.local.remove(BYOK_SECRETS_KEY);
  }

  const verified = await verifyByokStorageState(submission.clear ? null : sanitized);
  if (verified.state === "unknown") {
    return { ok: false, message: BYOK_READBACK_FAILED_MESSAGE, reason: "READBACK_FAILED" };
  }
  if (verified.state === "mismatch") {
    return {
      ok: false,
      message: submission.clear ? BYOK_SAVE_EMPTY_NOT_REMOVED_MESSAGE : BYOK_SAVE_NOT_CONFIRMED_MESSAGE,
      reason: "NOT_CONFIRMED",
    };
  }
  return { ok: true, secrets: sanitized };
}

/**
 * Clears all local BYOK secrets from chrome.storage.local, then reads the
 * entry back: it only resolves once `raw[BYOK_SECRETS_KEY] === undefined` is
 * confirmed. A throwing remove propagates; a read-back failure or an entry
 * that is still there (even one holding only a TwitterAPI.io key / a model)
 * throws ByokStorageNotConfirmedError.
 * Low-level storage primitive: only the background Service Worker calls it.
 */
export async function clearByokSecrets(): Promise<void> {
  if (typeof chrome === "undefined" || !chrome.storage?.local) {
    throw new ByokStorageNotConfirmedError("READBACK_FAILED");
  }
  await chrome.storage.local.remove(BYOK_SECRETS_KEY);
  const verified = await verifyByokStorageState(null);
  if (verified.state === "unknown") throw new ByokStorageNotConfirmedError("READBACK_FAILED");
  if (verified.state === "mismatch") throw new ByokStorageNotConfirmedError("NOT_CONFIRMED");
}

/**
 * Defensively purges any accidentally written BYOK keys from chrome.storage.sync.
 */
export async function purgeByokFromSyncStorage(): Promise<void> {
  if (typeof chrome === "undefined" || !chrome.storage?.sync) return;
  try {
    await chrome.storage.sync.remove([...BYOK_SYNC_FORBIDDEN_KEYS]);
  } catch {
    // Ignore storage removal errors in restricted contexts
  }
}

interface RawReply {
  id: string;
  author_handle: string;
  text: string;
  likes: number;
}

/** Shared Layer-1 water-reply filter (identical to the backend implementation). */
export const isByokWaterReply = isWaterReply;

export function filterByokWaterReplies(replies: RawReply[], authorHandle: string) {
  return filterWaterReplies(replies, authorHandle);
}

/**
 * Strictly validates and normalizes the JSON object returned by the BYOK Gemini
 * model with the exact same contract as the backend (shared/scoring
 * `normalizeModelRating`): never fabricates defaults for `{}` / incomplete
 * objects, clamps optional `penalties`, and recomputes total_score / grade as
 * clamp(raw_total + penalty_total, 0, 100). Throws ByokInvalidModelOutputError
 * with a fixed safe message on any invalid payload.
 */
export function validateAndNormalizeByokModelOutput(
  raw: unknown,
  repliesUnavailable: boolean
): NormalizedModelRating {
  return normalizeModelRating(
    raw,
    { repliesUnavailable },
    () => new ByokInvalidModelOutputError()
  );
}

function createTimeoutSignal(ms: number): AbortSignal | undefined {
  if (
    typeof AbortSignal !== "undefined" &&
    typeof AbortSignal.timeout === "function"
  ) {
    return AbortSignal.timeout(ms);
  }
  return undefined;
}

function deriveTitleFromText(text: string): string {
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return "无标题 X 长文";
  return firstLine.length > 90 ? `${firstLine.slice(0, 87)}...` : firstLine;
}

interface FxTwitterPayload {
  tweet?: {
    text?: string;
    likes?: number;
    bookmarks?: number;
    replies?: number;
    retweets?: number;
    views?: number;
    author?: {
      name?: string;
      screen_name?: string;
      avatar_url?: string;
    };
    article?: {
      title?: string;
      preview_text?: string;
      content?: {
        blocks?: Array<{ text?: string }>;
      };
    };
  };
}

interface TwitterApiIoPayload {
  tweets?: Array<{
    id?: string;
    text?: string;
    likeCount?: number;
    likes?: number;
    author?: {
      userName?: string;
      screen_name?: string;
    };
  }>;
  replies?: Array<{
    id?: string;
    text?: string;
    likeCount?: number;
    likes?: number;
    author?: {
      userName?: string;
      screen_name?: string;
    };
  }>;
  data?: Array<{
    id?: string;
    text?: string;
    likeCount?: number;
    likes?: number;
    author?: {
      userName?: string;
      screen_name?: string;
    };
  }>;
}

interface GeminiResponsePayload {
  candidates?: Array<{
    content?: {
      parts?: Array<{ text?: string; thought?: boolean }>;
    };
  }>;
}

function extractGeminiText(payload: GeminiResponsePayload): string | null {
  const parts = payload.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts) || parts.length === 0) return null;

  const nonThought = parts.find(
    (part) =>
      part &&
      part.thought !== true &&
      typeof part.text === "string" &&
      part.text.trim().length > 0
  );
  if (nonThought?.text) return nonThought.text;

  const first = parts.find(
    (part) => part && typeof part.text === "string" && part.text.trim().length > 0
  );
  return first?.text ?? null;
}

function parseJsonResponseText(text: string): unknown {
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  return JSON.parse(cleaned);
}

/**
 * Executes the complete BYOK direct rating pipeline exclusively inside the
 * background Service Worker:
 * 1. FxTwitter public status/article fetch (redirect: error)
 * 2. Optional TwitterAPI.io replies fetch via X-API-Key header (redirect: error)
 *    with local Layer-1 water reply filtering & graceful fallback
 * 3. Google AI Studio Gemini API call via x-goog-api-key header (redirect: error)
 * 4. Strict validateRatingRecord schema validation
 *
 * NEVER calls apiBaseUrl and NEVER echoes any API key plaintext in errors.
 */
export async function rateTweetWithByok(
  tweetId: string,
  rawSecrets: ByokSecrets,
  fetchImpl: typeof fetch = fetch
): Promise<RuntimeResponse> {
  if (typeof tweetId !== "string" || !TWEET_ID_REGEX.test(tweetId)) {
    return { ok: false, error: "INVALID_ID", message: "无效的 Tweet ID" };
  }

  const secrets = sanitizeByokSecrets(rawSecrets);
  const sensitiveValues = [secrets.geminiApiKey, secrets.twitterApiIoKey].filter(
    Boolean
  );
  const safeError = (
    error: string,
    message: string,
    status?: number
  ): RuntimeResponse => ({
    ok: false,
    error,
    message: redactSecretsFromText(message, sensitiveValues),
    ...(status !== undefined ? { status } : {}),
  });

  if (!secrets.geminiApiKey) {
    return safeError("BYOK_NOT_CONFIGURED", "未配置本地 Gemini API Key");
  }

  const model = resolveGeminiModel(secrets.geminiModel);

  // 1. Fetch tweet / X Article from FxTwitter
  let fxRes: Response;
  try {
    fxRes = await fetchImpl(`https://api.fxtwitter.com/i/status/${tweetId}`, {
      method: "GET",
      headers: { Accept: "application/json" },
      redirect: "error",
      signal: createTimeoutSignal(18_000),
    });
  } catch {
    return safeError("UPSTREAM_FETCH_ERROR", "抓取 X 原文失败，请稍后重试", 502);
  }

  if (fxRes.status >= 300 && fxRes.status < 400) {
    return safeError(
      "REDIRECT_BLOCKED",
      "抓取 X 原文时发生未授权重定向，已安全拦截",
      fxRes.status
    );
  }

  if (fxRes.status === 404) {
    return safeError(
      "TWEET_NOT_FOUND",
      "未找到该 X 帖子，可能已删除或为私密账号内容",
      404
    );
  }

  if (!fxRes.ok) {
    return safeError(
      "UPSTREAM_FETCH_ERROR",
      "抓取 X 原文失败，请稍后重试",
      fxRes.status
    );
  }

  let fxData: FxTwitterPayload;
  try {
    fxData = (await fxRes.json()) as FxTwitterPayload;
  } catch {
    return safeError("UPSTREAM_FETCH_ERROR", "解析 X 原文数据失败，请稍后重试", 502);
  }

  if (!fxData?.tweet) {
    return safeError(
      "TWEET_NOT_FOUND",
      "未找到该 X 帖子，可能已删除或为私密账号内容",
      404
    );
  }

  const tweet = fxData.tweet;
  const blocks = tweet.article?.content?.blocks;
  const articleBody =
    Array.isArray(blocks) && blocks.length > 0
      ? blocks
          .map((b) => (typeof b?.text === "string" ? b.text.trim() : ""))
          .filter((line) => line.length > 0)
          .join("\n")
      : "";
  const articleTitle = (tweet.article?.title || "").trim();
  const articlePreview = (tweet.article?.preview_text || "").trim();

  // Strictly require primary tweet.article (never treat Blue-V long posts or
  // tweets quoting an article via tweet.quote as an X Article).
  const isArticle = Boolean(
    tweet.article &&
      (articleBody.length > 0 || articleTitle.length > 0 || articlePreview.length > 0)
  );

  if (!isArticle) {
    return safeError(
      "NOT_LONG_FORM",
      "仅支持 X 长文（X Article），普通推文与长贴不参与避雷评级",
      422
    );
  }

  const content = (
    articleBody ||
    articlePreview ||
    (tweet.text || "").trim() ||
    articleTitle
  ).trim();

  const authorHandle = (tweet.author?.screen_name || "unknown").trim();
  const authorName = (tweet.author?.name || authorHandle).trim();
  const authorAvatar =
    typeof tweet.author?.avatar_url === "string" &&
    /^https?:\/\//i.test(tweet.author.avatar_url)
      ? tweet.author.avatar_url
      : null;
  const title =
    (tweet.article?.title || "").trim() || deriveTitleFromText(content);

  // 2. Optional replies via TwitterAPI.io (X-API-Key header only, redirect: error)
  let repliesSource: "twitterapi.io" | "unavailable" = "unavailable";
  let repliesNotice: string | null =
    "未配置评论数据源（TwitterAPI.io Key 未填），已按中性保守分降级处理";
  let rawReplies: RawReply[] = [];

  if (secrets.twitterApiIoKey) {
    try {
      const repRes = await fetchImpl(
        `https://api.twitterapi.io/twitter/tweet/replies?tweetId=${encodeURIComponent(
          tweetId
        )}`,
        {
          method: "GET",
          headers: {
            Accept: "application/json",
            "X-API-Key": secrets.twitterApiIoKey,
          },
          redirect: "error",
          signal: createTimeoutSignal(10_000),
        }
      );

      if (repRes.status >= 300 && repRes.status < 400) {
        repliesNotice = "评论数据源发生未授权重定向，已自动降级为中性保守评分";
      } else if (!repRes.ok) {
        repliesNotice = `评论数据源返回 HTTP ${repRes.status}，已自动降级为中性保守评分`;
      } else {
        const repJson = (await repRes.json()) as TwitterApiIoPayload;
        const list = repJson.tweets ?? repJson.replies ?? repJson.data ?? [];
        if (Array.isArray(list)) {
          rawReplies = list
            .map((item, idx) => ({
              id: String(item.id || `${tweetId}-r-${idx}`),
              author_handle: String(
                item.author?.userName || item.author?.screen_name || "unknown"
              ).trim(),
              text: String(item.text || "").trim(),
              likes: toSafeCount(item.likeCount ?? item.likes),
            }))
            .filter((item) => item.text.length > 0)
            .sort((a, b) => b.likes - a.likes)
            .slice(0, 20);
          repliesSource = "twitterapi.io";
          repliesNotice = null;
        } else {
          repliesNotice = "评论数据源返回格式异常，已自动降级为中性保守评分";
        }
      }
    } catch {
      repliesNotice = "评论数据源请求超时或连接失败，已自动降级为中性保守评分";
    }
  }

  const metrics = computeLayer1Metrics(content, {
    likes: toSafeCount(tweet.likes),
    bookmarks: toSafeCount(tweet.bookmarks),
    replies: toSafeCount(tweet.replies),
    retweets: toSafeCount(tweet.retweets),
    views: toSafeCount(tweet.views),
  });
  const filteredReplies = filterByokWaterReplies(rawReplies, authorHandle);
  const { text: truncatedContent, truncated } = truncateContentForModel(content);

  // 3. Call Google AI Studio Gemini API (x-goog-api-key header only, redirect: error)
  const userPayload = {
    tweet_id: tweetId,
    author: authorHandle,
    author_name: authorName,
    is_article: isArticle,
    title,
    content_truncated: truncated,
    full_char_len: metrics.char_len,
    estimated_read_mins: metrics.estimated_read_mins,
    metrics: {
      likes: metrics.likes,
      bookmarks: metrics.bookmarks,
      replies: metrics.replies,
      retweets: metrics.retweets,
      views: metrics.views,
      bookmark_to_like_ratio: metrics.bookmark_to_like_ratio,
      reply_to_like_ratio: metrics.reply_to_like_ratio,
      engagement_rate_pct: metrics.engagement_rate_pct,
    },
    replies_source: repliesSource,
    replies_notice: repliesNotice,
    water_reply_count: filteredReplies.water_reply_count,
    author_self_reply_count: filteredReplies.author_self_reply_count,
    substantive_reply_count: filteredReplies.substantive_reply_count,
    top_replies_sample: filteredReplies.substantive_replies
      .slice(0, 15)
      .map((r) => ({
        author: r.author_handle,
        likes: r.likes,
        text: r.text.slice(0, 280),
      })),
    content: truncatedContent,
  };

  const geminiEndpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent`;

  let gemRes: Response;
  try {
    gemRes = await fetchImpl(geminiEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": secrets.geminiApiKey,
      },
      redirect: "error",
      signal: createTimeoutSignal(60_000),
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: BYOK_SYSTEM_PROMPT }],
        },
        contents: [
          {
            role: "user",
            parts: [{ text: JSON.stringify(userPayload) }],
          },
        ],
        generationConfig: {
          temperature: 0.2,
          responseMimeType: "application/json",
        },
      }),
    });
  } catch {
    return safeError(
      "MODEL_UNAVAILABLE",
      "直连 Gemini API 失败，请检查网络连接或本地代理后重试",
      503
    );
  }

  if (gemRes.status >= 300 && gemRes.status < 400) {
    return safeError(
      "REDIRECT_BLOCKED",
      "Gemini API 发生未授权重定向，已安全拦截",
      gemRes.status
    );
  }

  if (gemRes.status === 401 || gemRes.status === 403) {
    return safeError(
      "BYOK_AUTH_ERROR",
      "Gemini API Key 无效或无权访问所选模型，请检查本地设置",
      gemRes.status
    );
  }

  if (gemRes.status === 429 || gemRes.status === 503) {
    return safeError(
      "MODEL_UNAVAILABLE",
      "Gemini API 当前限流或繁忙，请稍后重试",
      gemRes.status
    );
  }

  if (!gemRes.ok) {
    return safeError(
      "MODEL_UNAVAILABLE",
      `Gemini API 评分请求失败（HTTP ${gemRes.status}），请稍后重试`,
      gemRes.status
    );
  }

  let gemJson: GeminiResponsePayload;
  try {
    gemJson = (await gemRes.json()) as GeminiResponsePayload;
  } catch {
    return safeError("INVALID_RESPONSE", "Gemini 返回数据解析失败，请稍后重试", 502);
  }

  const rawText = extractGeminiText(gemJson);
  if (!rawText) {
    return safeError("INVALID_RESPONSE", "Gemini 返回内容为空，请稍后重试", 502);
  }

  let parsedModelJson: unknown;
  try {
    parsedModelJson = parseJsonResponseText(rawText);
  } catch {
    return safeError("INVALID_RESPONSE", "Gemini 返回 JSON 格式异常，请稍后重试", 502);
  }

  let normalized: ReturnType<typeof validateAndNormalizeByokModelOutput>;
  try {
    normalized = validateAndNormalizeByokModelOutput(
      parsedModelJson,
      repliesSource === "unavailable"
    );
  } catch {
    return safeError(
      "INVALID_RESPONSE",
      BYOK_INVALID_MODEL_OUTPUT_MESSAGE,
      502
    );
  }

  const now = new Date();
  const expires = new Date(now.getTime() + CACHE_TTL_MS);

  const candidateRecord: RatingRecord = {
    tweet_id: tweetId,
    url: `https://x.com/${authorHandle}/status/${tweetId}`,
    author_name: authorName,
    author_handle: authorHandle,
    author_avatar: authorAvatar,
    title,
    is_article: isArticle,
    char_len: metrics.char_len,
    estimated_read_mins: metrics.estimated_read_mins,
    metrics,
    grade: normalized.grade,
    total_score: normalized.total_score,
    breakdown: normalized.breakdown,
    penalties: normalized.penalties,
    penalty_total: normalized.penalty_total,
    tags: normalized.tags,
    verdict: normalized.verdict,
    reply_sentiment: normalized.reply_sentiment,
    unique_value: normalized.unique_value,
    replies_source: repliesSource,
    replies_notice: repliesNotice,
    water_reply_count: filteredReplies.water_reply_count,
    substantive_reply_count: filteredReplies.substantive_reply_count,
    model,
    rated_at: now.toISOString(),
    expires_at: expires.toISOString(),
  };

  // 4. Strong schema validation (exact same contract as backend responses)
  const validated = validateRatingRecord(candidateRecord);
  if (!validated || validated.tweet_id !== tweetId) {
    return safeError("INVALID_RESPONSE", "本地模型返回数据校验失败，已安全拦截");
  }

  return {
    ok: true,
    cached: false,
    rating: validated,
  };
}
