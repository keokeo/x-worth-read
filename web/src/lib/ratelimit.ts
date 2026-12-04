import crypto from "node:crypto";
import { API_ERROR_CODES, API_ERROR_MESSAGES } from "./api-error";
import type {
  QuotaDenyReason,
  QuotaReservationResult,
  StorageBackend,
} from "./db";
import type { QuotaInfo } from "./types";

export const GLOBAL_ANON_QUOTA_KEY = "global:anon";

export class ClientIpUnavailableError extends Error {
  readonly code = API_ERROR_CODES.CLIENT_IP_UNAVAILABLE;
  readonly statusCode = 503;

  constructor(message = API_ERROR_MESSAGES.CLIENT_IP_UNAVAILABLE) {
    super(message);
    this.name = "ClientIpUnavailableError";
  }
}

export type TrustedProxyHeader =
  | "none"
  | "cf-connecting-ip"
  | "x-real-ip"
  | "x-forwarded-for";

const ALLOWED_TRUSTED_PROXY_HEADERS = new Set<TrustedProxyHeader>([
  "none",
  "cf-connecting-ip",
  "x-real-ip",
  "x-forwarded-for",
]);

export function getDailyFreeLimit(): number {
  const raw = Number(process.env.DAILY_FREE_LIMIT ?? "5");
  if (!Number.isFinite(raw) || raw < 1) return 5;
  return Math.floor(raw);
}

export function getGlobalDailyRateLimit(): number {
  const raw = Number(process.env.GLOBAL_DAILY_RATE_LIMIT ?? "100");
  if (!Number.isFinite(raw) || raw < 1) return 100;
  return Math.floor(raw);
}

export function getGlobalDailyHardLimit(): number {
  const raw = Number(process.env.GLOBAL_DAILY_HARD_LIMIT ?? "150");
  if (!Number.isFinite(raw) || raw < 1) return 150;
  return Math.floor(raw);
}

export function getDailyProbeLimit(ipLimit = getDailyFreeLimit()): number {
  const raw = Number(process.env.DAILY_PROBE_LIMIT ?? "15");
  if (!Number.isFinite(raw) || raw < ipLimit) return Math.max(15, ipLimit);
  return Math.floor(raw);
}

export function getTrustedProxyHeader(
  raw: string | null | undefined = process.env.TRUSTED_PROXY_HEADER
): TrustedProxyHeader {
  if (typeof raw !== "string") return "none";
  const normalized = raw.trim().toLowerCase();
  if (ALLOWED_TRUSTED_PROXY_HEADERS.has(normalized as TrustedProxyHeader)) {
    return normalized as TrustedProxyHeader;
  }
  return "none";
}

export function getTrustedProxyHops(): number {
  const raw = Number(
    process.env.TRUSTED_PROXY_HOPS ?? process.env.TRUST_PROXY_HOPS ?? "1"
  );
  if (!Number.isFinite(raw) || raw < 1) return 1;
  return Math.floor(raw);
}

export const getTrustProxyHops = getTrustedProxyHops;

export function getDayKey(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/**
 * Constant-time owner bypass token comparison using fixed-length SHA-256 digests
 * so differing lengths never short-circuit before timingSafeEqual.
 */
export function isOwnerBypass(
  providedToken: string | null | undefined,
  expectedToken = process.env.OWNER_BYPASS_TOKEN
): boolean {
  if (typeof expectedToken !== "string" || typeof providedToken !== "string") {
    return false;
  }
  const expected = expectedToken.trim();
  const provided = providedToken.trim();
  if (expected.length === 0 || provided.length === 0) {
    return false;
  }

  const digestA = crypto.createHash("sha256").update(provided, "utf8").digest();
  const digestB = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

export const isOwnerBypassToken = isOwnerBypass;

function isValidPort(rawPort: string): boolean {
  if (!/^(?:0|[1-9]\d{0,4})$/.test(rawPort)) return false;
  const port = Number(rawPort);
  return Number.isInteger(port) && port >= 0 && port <= 65535;
}

function parseIpv4Octets(input: string): [number, number, number, number] | null {
  const parts = input.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    octets.push(value);
  }
  return [octets[0], octets[1], octets[2], octets[3]];
}

function parseIpv6Half(
  segment: string,
  allowEmbeddedIpv4: boolean
): number[] | null {
  if (segment === "") return [];
  const tokens = segment.split(":");
  const groups: number[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.length === 0) return null;
    if (token.includes(".")) {
      if (!allowEmbeddedIpv4 || i !== tokens.length - 1) return null;
      const octets = parseIpv4Octets(token);
      if (!octets) return null;
      groups.push((octets[0] << 8) | octets[1]);
      groups.push((octets[2] << 8) | octets[3]);
    } else {
      if (!/^[0-9a-f]{1,4}$/i.test(token)) return null;
      groups.push(parseInt(token, 16));
    }
  }
  return groups;
}

function parseIpv6Groups(input: string): number[] | null {
  if (!input || input.includes(":::")) return null;
  const split = input.split("::");
  if (split.length > 2) return null;

  if (split.length === 1) {
    const groups = parseIpv6Half(split[0], true);
    if (!groups || groups.length !== 8) return null;
    return groups;
  }

  const [leftRaw, rightRaw] = split;
  const leftGroups = parseIpv6Half(leftRaw, false);
  const rightGroups = parseIpv6Half(rightRaw, true);
  if (!leftGroups || !rightGroups) return null;

  const missingZeros = 8 - (leftGroups.length + rightGroups.length);
  if (missingZeros < 1) return null;

  return [
    ...leftGroups,
    ...Array.from({ length: missingZeros }, () => 0),
    ...rightGroups,
  ];
}

function formatCanonicalIpv6(groups: number[]): string {
  // Detect all IPv4-mapped IPv6 forms (::ffff:0:0/96) and unwrap to canonical IPv4
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    const a = (groups[6] >> 8) & 0xff;
    const b = groups[6] & 0xff;
    const c = (groups[7] >> 8) & 0xff;
    const d = groups[7] & 0xff;
    return `${a}.${b}.${c}.${d}`;
  }

  // RFC 5952: compress the longest run of >= 2 consecutive 0 groups (leftmost on tie)
  let bestStart = -1;
  let bestLen = 0;
  let runStart = -1;
  let runLen = 0;

  for (let i = 0; i < groups.length; i += 1) {
    if (groups[i] === 0) {
      if (runStart === -1) {
        runStart = i;
        runLen = 1;
      } else {
        runLen += 1;
      }
      if (runLen > bestLen) {
        bestStart = runStart;
        bestLen = runLen;
      }
    } else {
      runStart = -1;
      runLen = 0;
    }
  }

  if (bestLen >= 2 && bestStart !== -1) {
    const left = groups
      .slice(0, bestStart)
      .map((g) => g.toString(16))
      .join(":");
    const right = groups
      .slice(bestStart + bestLen)
      .map((g) => g.toString(16))
      .join(":");
    return `${left}::${right}`;
  }

  return groups.map((g) => g.toString(16)).join(":");
}

function stripIpv6Zone(rawIpv6: string): string | null {
  const zoneIdx = rawIpv6.indexOf("%");
  if (zoneIdx === -1) return rawIpv6;
  const zone = rawIpv6.slice(zoneIdx + 1);
  if (!/^[a-z0-9._-]+$/i.test(zone)) return null;
  return rawIpv6.slice(0, zoneIdx);
}

/**
 * Strictly validates and normalizes an IPv4 or IPv6 address:
 * - Strips optional brackets `[...]` and valid `:port` suffix (0..65535)
 * - IPv4: strict 4 decimal octets `0..255` without leading zeros
 * - IPv6: parses full 8x16-bit groups (supporting `::`, case-insensitive hex,
 *   and embedded IPv4 tail), unwraps all `::ffff:0:0/96` IPv4-mapped forms
 *   (including hex forms like `::ffff:c000:0201`) to canonical IPv4, and
 *   formats all other IPv6 addresses per RFC 5952 canonical compression.
 */
export function normalizeIp(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  let candidate = raw.trim().replace(/^["']|["']$/g, "").trim();
  if (!candidate || candidate.length > 128) return null;

  // Bracketed IPv6 literal with optional :port -> [2001:db8::1] or [::1]:3000
  if (candidate.startsWith("[")) {
    const closeIdx = candidate.indexOf("]");
    if (closeIdx === -1) return null;
    const afterBracket = candidate.slice(closeIdx + 1);
    if (afterBracket.length > 0) {
      if (!afterBracket.startsWith(":")) return null;
      if (!isValidPort(afterBracket.slice(1))) return null;
    }
    const inner = stripIpv6Zone(candidate.slice(1, closeIdx));
    if (!inner || !inner.includes(":")) return null;
    const groups = parseIpv6Groups(inner);
    return groups ? formatCanonicalIpv6(groups) : null;
  }

  const firstColon = candidate.indexOf(":");
  if (firstColon === -1) {
    // Plain IPv4 without port
    const octets = parseIpv4Octets(candidate);
    return octets ? `${octets[0]}.${octets[1]}.${octets[2]}.${octets[3]}` : null;
  }

  const lastColon = candidate.lastIndexOf(":");
  if (firstColon === lastColon) {
    // Single colon -> must be IPv4:port
    const hostPart = candidate.slice(0, firstColon);
    const portPart = candidate.slice(firstColon + 1);
    if (!isValidPort(portPart)) return null;
    const octets = parseIpv4Octets(hostPart);
    return octets ? `${octets[0]}.${octets[1]}.${octets[2]}.${octets[3]}` : null;
  }

  // Multiple colons -> unbracketed IPv6
  const stripped = stripIpv6Zone(candidate);
  if (!stripped) return null;
  const groups = parseIpv6Groups(stripped);
  return groups ? formatCanonicalIpv6(groups) : null;
}

type RequestWithConnectionIp = Request & {
  ip?: unknown;
  socket?: { remoteAddress?: unknown } | null;
  connection?: { remoteAddress?: unknown } | null;
  info?: { remoteAddress?: unknown } | null;
};

/**
 * Extracts a normalized connection-level remote IP from Next.js / Node request
 * context when exposed (`req.ip` or underlying socket `remoteAddress`).
 */
export function extractRequestRemoteAddress(request: Request): string | null {
  const req = request as RequestWithConnectionIp;
  const candidates: unknown[] = [
    req.ip,
    req.socket?.remoteAddress,
    req.connection?.remoteAddress,
    req.info?.remoteAddress,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string") {
      const normalized = normalizeIp(candidate);
      if (normalized) return normalized;
    }
  }
  return null;
}

export interface ExtractClientIpOptions {
  trustProxy?: boolean;
  trustedProxyHeader?: TrustedProxyHeader | string;
  trustedProxyHops?: number;
  trustProxyHops?: number;
  remoteAddress?: string | null;
  nodeEnv?: string;
}

/**
 * Extracts and normalizes the client IP for rate limiting:
 * - Never trusts any proxy header when `TRUST_PROXY=false` or `TRUSTED_PROXY_HEADER=none`
 *   (default `"none"`, unknown values treated as `"none"`).
 * - Never trusts multiple proxy headers simultaneously; reads ONLY the single
 *   header selected by `TRUSTED_PROXY_HEADER`.
 * - For `x-forwarded-for`, preserves original comma-separated segment positions,
 *   requires `segments.length >= TRUSTED_PROXY_HOPS`, and validates ALL rightmost
 *   `TRUSTED_PROXY_HOPS` segments via `normalizeIp`; never falls back to `segments[0]`
 *   on short, empty, or invalid trusted-hop segments.
 * - In development/test (`NODE_ENV !== "production"`), falls back to normalized
 *   `remoteAddress` or `"127.0.0.1"` for local debugging.
 * - In production (`NODE_ENV === "production"`), NEVER falls back to `"127.0.0.1"`,
 *   other proxy headers, or `remoteAddress`; returns `null` so uncached anonymous
 *   requests fail closed with HTTP 503 (`CLIENT_IP_UNAVAILABLE`).
 */
export function extractClientIp(
  headers: Headers,
  options: ExtractClientIpOptions = {}
): string | null {
  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV ?? "development";
  const isProd = nodeEnv === "production";
  const devFallback = normalizeIp(options.remoteAddress) ?? "127.0.0.1";

  const rawTrustProxyEnv = process.env.TRUST_PROXY?.trim().toLowerCase();
  const trustProxyDisabled =
    options.trustProxy === false ||
    (options.trustProxy === undefined &&
      rawTrustProxyEnv !== undefined &&
      rawTrustProxyEnv !== "" &&
      rawTrustProxyEnv !== "true");

  if (trustProxyDisabled) {
    return isProd ? null : devFallback;
  }

  const headerChoice = getTrustedProxyHeader(
    options.trustedProxyHeader !== undefined
      ? options.trustedProxyHeader
      : process.env.TRUSTED_PROXY_HEADER
  );

  if (headerChoice === "none") {
    return isProd ? null : devFallback;
  }

  if (headerChoice === "cf-connecting-ip" || headerChoice === "x-real-ip") {
    const candidate = normalizeIp(headers.get(headerChoice));
    if (candidate) return candidate;
    return isProd ? null : devFallback;
  }

  // headerChoice === "x-forwarded-for"
  const forwarded = headers.get("x-forwarded-for");
  if (forwarded && forwarded.trim().length > 0) {
    const segments = forwarded.split(",");
    const rawHops =
      options.trustedProxyHops ??
      options.trustProxyHops ??
      getTrustedProxyHops();
    const hops =
      Number.isFinite(rawHops) && rawHops >= 1 ? Math.floor(rawHops) : 1;
    if (segments.length >= hops) {
      const trustedIdx = segments.length - hops;
      let trustedClientIp: string | null = null;
      let allTrustedHopsValid = true;
      for (let i = trustedIdx; i < segments.length; i += 1) {
        const trimmed = segments[i].trim();
        const normalized = trimmed ? normalizeIp(trimmed) : null;
        if (!normalized) {
          allTrustedHopsValid = false;
          break;
        }
        if (i === trustedIdx) {
          trustedClientIp = normalized;
        }
      }
      if (allTrustedHopsValid && trustedClientIp) {
        return trustedClientIp;
      }
    }
  }

  return isProd ? null : devFallback;
}

/**
 * Builds the anonymous per-IP quota bucket key.
 * Client-controlled headers such as x-device-id are intentionally excluded.
 */
export function buildIpQuotaKey(ip: string | null | undefined): string {
  const normalized = normalizeIp(ip) ?? "127.0.0.1";
  const digest = crypto
    .createHash("sha256")
    .update(`ip::${normalized}`, "utf8")
    .digest("hex");
  return `ip:${digest}`;
}

export function buildProbeQuotaKey(ip: string | null | undefined): string {
  const normalized = normalizeIp(ip) ?? "127.0.0.1";
  const digest = crypto
    .createHash("sha256")
    .update(`probe::${normalized}`, "utf8")
    .digest("hex");
  return `probe:${digest}`;
}

export interface AnonymousQuotaReservation {
  allowed: boolean;
  reason?: QuotaDenyReason;
  bypassed: boolean;
  reserved: boolean;
  ipQuotaKey: string;
  probeQuotaKey: string;
  globalQuotaKey: string;
  dayKey: string;
  quota: QuotaInfo;
  globalLimit: number;
  globalHardLimit: number;
  probeLimit: number;
}

export async function readQuotaSnapshot(params: {
  storage: StorageBackend;
  ip: string | null;
  ownerToken: string | null;
  expectedOwnerToken?: string;
  dailyLimit?: number;
  now?: Date;
}): Promise<{
  bypassed: boolean;
  ipQuotaKey: string | null;
  dayKey: string;
  quota: QuotaInfo;
}> {
  const ipLimit = params.dailyLimit ?? getDailyFreeLimit();
  const dayKey = getDayKey(params.now);
  const normalizedIp = normalizeIp(params.ip);
  const ipQuotaKey = normalizedIp ? buildIpQuotaKey(normalizedIp) : null;

  if (isOwnerBypass(params.ownerToken, params.expectedOwnerToken)) {
    return {
      bypassed: true,
      ipQuotaKey,
      dayKey,
      quota: {
        bypassed: true,
        limit: ipLimit,
        remaining: null,
        charged: false,
      },
    };
  }

  if (!ipQuotaKey) {
    return {
      bypassed: false,
      ipQuotaKey: null,
      dayKey,
      quota: {
        bypassed: false,
        limit: ipLimit,
        remaining: null,
        charged: false,
      },
    };
  }

  const used = await params.storage.getDailyUsage(ipQuotaKey, dayKey);
  return {
    bypassed: false,
    ipQuotaKey,
    dayKey,
    quota: {
      bypassed: false,
      limit: ipLimit,
      remaining: Math.max(0, ipLimit - used),
      charged: false,
    },
  };
}

export async function reserveAnonymousQuota(params: {
  storage: StorageBackend;
  ip: string | null;
  ownerToken: string | null;
  expectedOwnerToken?: string;
  dailyLimit?: number;
  globalLimit?: number;
  globalHardLimit?: number;
  probeLimit?: number;
  now?: Date;
}): Promise<AnonymousQuotaReservation> {
  const ipLimit = params.dailyLimit ?? getDailyFreeLimit();
  const globalLimit = params.globalLimit ?? getGlobalDailyRateLimit();
  const globalHardLimit = params.globalHardLimit ?? getGlobalDailyHardLimit();
  const probeLimit = params.probeLimit ?? getDailyProbeLimit(ipLimit);
  const dayKey = getDayKey(params.now);
  const normalizedIp = normalizeIp(params.ip);

  if (isOwnerBypass(params.ownerToken, params.expectedOwnerToken)) {
    const ipQuotaKey = normalizedIp ? buildIpQuotaKey(normalizedIp) : "";
    const probeQuotaKey = normalizedIp ? buildProbeQuotaKey(normalizedIp) : "";
    return {
      allowed: true,
      bypassed: true,
      reserved: false,
      ipQuotaKey,
      probeQuotaKey,
      globalQuotaKey: GLOBAL_ANON_QUOTA_KEY,
      dayKey,
      globalLimit,
      globalHardLimit,
      probeLimit,
      quota: {
        bypassed: true,
        limit: ipLimit,
        remaining: null,
        charged: false,
      },
    };
  }

  if (!normalizedIp) {
    throw new ClientIpUnavailableError();
  }

  const ipQuotaKey = buildIpQuotaKey(normalizedIp);
  const probeQuotaKey = buildProbeQuotaKey(normalizedIp);

  const reservationParams = {
    ipQuotaKey,
    globalQuotaKey: GLOBAL_ANON_QUOTA_KEY,
    probeQuotaKey,
    dayKey,
    ipLimit,
    globalLimit,
    globalHardLimit,
    probeLimit,
  };

  const res: QuotaReservationResult = params.storage.reserveDailyQuotaSync
    ? params.storage.reserveDailyQuotaSync(reservationParams)
    : await params.storage.reserveDailyQuota(reservationParams);

  return {
    allowed: res.allowed,
    reason: res.reason,
    bypassed: false,
    reserved: res.allowed,
    ipQuotaKey,
    probeQuotaKey,
    globalQuotaKey: GLOBAL_ANON_QUOTA_KEY,
    dayKey,
    globalLimit,
    globalHardLimit,
    probeLimit,
    quota: {
      bypassed: false,
      limit: ipLimit,
      remaining: Math.max(0, ipLimit - res.ipUsed),
      charged: res.allowed,
    },
  };
}

export async function releaseAnonymousQuota(
  storage: StorageBackend,
  reservation: Pick<
    AnonymousQuotaReservation,
    "reserved" | "bypassed" | "ipQuotaKey" | "globalQuotaKey" | "dayKey"
  >
): Promise<void> {
  if (!reservation.reserved || reservation.bypassed) return;
  await storage.releaseDailyQuota({
    ipQuotaKey: reservation.ipQuotaKey,
    globalQuotaKey: reservation.globalQuotaKey,
    dayKey: reservation.dayKey,
  });
}
