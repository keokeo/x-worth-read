import { NextResponse } from "next/server";
import { createFixedErrorPayload, createRequestId } from "./api-error";
import { normalizeIp } from "./ratelimit";

const LOCALHOST_ORIGIN_REGEX = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/i;
const CHROME_EXTENSION_ORIGIN_REGEX = /^chrome-extension:\/\/([a-p]{32})$/i;

function parseCsvEnv(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function normalizeOrigin(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function isLocalhostOrigin(origin: string): boolean {
  return LOCALHOST_ORIGIN_REGEX.test(origin);
}

/**
 * Checks whether a URL hostname refers to any loopback / unspecified local address:
 * localhost, *.localhost, 127.0.0.0/8, 0.0.0.0, ::1, [::1], ::, [::],
 * expanded IPv6 loopback/unspecified, or IPv4-mapped IPv6 loopback (::ffff:127.0.0.0/8, ::ffff:0.0.0.0).
 */
export function isLoopbackHostname(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase().replace(/\.+$/, "");
  if (!host) return false;

  if (host === "localhost" || host.endsWith(".localhost")) {
    return true;
  }

  const normalizedIp = normalizeIp(host);
  if (normalizedIp) {
    if (
      normalizedIp === "0.0.0.0" ||
      normalizedIp.startsWith("127.") ||
      normalizedIp === "::1" ||
      normalizedIp === "::"
    ) {
      return true;
    }
    return false;
  }

  return (
    host === "0.0.0.0" ||
    host.startsWith("127.") ||
    host === "::1" ||
    host === "[::1]" ||
    host === "::" ||
    host === "[::]"
  );
}

/**
 * Returns true for any http: or https: origin pointing to a loopback host.
 */
export function isLoopbackOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    return isLoopbackHostname(parsed.hostname);
  } catch {
    return false;
  }
}

export interface AllowedOriginOptions {
  nodeEnv?: string;
  appOrigin?: string;
  allowedOrigins?: string;
  allowedWebOrigins?: string;
  allowedExtensionIds?: string;
  requestUrl?: string;
}

/**
 * Strict CORS origin allowlist:
 * - In production (NODE_ENV === "production"):
 *   - Unconditionally rejects ALL loopback origins (localhost, *.localhost, 127.*,
 *     0.0.0.0, ::1, [::1], expanded/IPv4-mapped loopback, [::]) across BOTH http:
 *     and https:, taking precedence over explicit allowlists and same-origin checks.
 *   - Never allows wildcard chrome-extension://* when ALLOWED_EXTENSION_IDS is unset/empty;
 *     only allows extension IDs explicitly listed in ALLOWED_EXTENSION_IDS.
 *   - Allows explicitly configured non-loopback APP_ORIGIN / ALLOWED_ORIGINS /
 *     ALLOWED_WEB_ORIGINS and non-loopback exact same-origin requests.
 * - In development/test (NODE_ENV !== "production"):
 *   - Allows http://localhost:* and http://127.0.0.1:*.
 *   - Allows valid 32-char chrome-extension:// origins (or strictly ALLOWED_EXTENSION_IDS if set).
 */
export function isAllowedOrigin(
  origin: string | null,
  options: AllowedOriginOptions = {}
): boolean {
  if (!origin) return false;

  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV ?? "development";
  const isProd = nodeEnv === "production";

  // Chrome / Chromium extension origins
  const extMatch = origin.match(CHROME_EXTENSION_ORIGIN_REGEX);
  if (extMatch) {
    const extId = extMatch[1].toLowerCase();
    const configuredExtIds = parseCsvEnv(
      options.allowedExtensionIds ?? process.env.ALLOWED_EXTENSION_IDS
    ).map((id) => id.toLowerCase());

    if (isProd) {
      if (configuredExtIds.length === 0) return false;
      return configuredExtIds.includes(extId);
    }

    if (configuredExtIds.length === 0) return true;
    return configuredExtIds.includes(extId);
  }

  // Production loopback denial takes highest precedence over explicit allowlists & same-origin
  if (isProd && isLoopbackOrigin(origin)) {
    return false;
  }

  // Localhost origins in development/test
  if (!isProd && isLocalhostOrigin(origin)) {
    return true;
  }

  const configuredOrigins = new Set<string>();
  const rawList = [
    ...parseCsvEnv(options.appOrigin ?? process.env.APP_ORIGIN),
    ...parseCsvEnv(options.allowedOrigins ?? process.env.ALLOWED_ORIGINS),
    ...parseCsvEnv(options.allowedWebOrigins ?? process.env.ALLOWED_WEB_ORIGINS),
  ];

  for (const item of rawList) {
    const norm = normalizeOrigin(item);
    if (!norm) continue;
    if (isProd && isLoopbackOrigin(norm)) continue;
    configuredOrigins.add(norm);
  }

  const normalizedIncoming = normalizeOrigin(origin);
  if (!normalizedIncoming) return false;

  if (configuredOrigins.has(normalizedIncoming)) {
    return true;
  }

  // Exact same-origin check (non-loopback in production)
  if (options.requestUrl) {
    const reqOrigin = normalizeOrigin(options.requestUrl);
    if (reqOrigin && reqOrigin === normalizedIncoming) {
      if (isProd && isLoopbackOrigin(reqOrigin)) {
        return false;
      }
      return true;
    }
  }

  return false;
}

export function isJsonContentType(contentTypeHeader: string | null): boolean {
  if (!contentTypeHeader) return false;
  const mediaType = contentTypeHeader.split(";")[0]?.trim().toLowerCase() ?? "";
  return mediaType === "application/json";
}

export function buildCorsHeaders(
  request: Request,
  options: AllowedOriginOptions = {}
): Record<string, string> {
  const origin = request.headers.get("origin");
  const headers: Record<string, string> = {
    Vary: "Origin",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, x-owner-token",
    "Access-Control-Max-Age": "600",
  };

  if (
    origin &&
    isAllowedOrigin(origin, { ...options, requestUrl: options.requestUrl ?? request.url })
  ) {
    headers["Access-Control-Allow-Origin"] = origin;
  }

  return headers;
}

export function corsJson(
  request: Request,
  body: unknown,
  init: { status?: number } = {},
  options: AllowedOriginOptions = {}
): NextResponse {
  return NextResponse.json(body, {
    status: init.status ?? 200,
    headers: buildCorsHeaders(request, options),
  });
}

export function corsOptions(
  request: Request,
  options: AllowedOriginOptions = {}
): NextResponse {
  const origin = request.headers.get("origin");
  if (
    origin &&
    !isAllowedOrigin(origin, { ...options, requestUrl: options.requestUrl ?? request.url })
  ) {
    const requestId = createRequestId();
    return NextResponse.json(
      createFixedErrorPayload({
        code: "FORBIDDEN_ORIGIN",
        message: "请求来源未被允许",
        requestId,
      }),
      {
        status: 403,
        headers: { Vary: "Origin" },
      }
    );
  }

  return new NextResponse(null, {
    status: 204,
    headers: buildCorsHeaders(request, options),
  });
}

/**
 * Enforces cross-origin allowlist (403 without ACAO on mismatch) and, for JSON
 * write endpoints, strict application/json Content-Type (415 on mismatch).
 */
export function guardApiRequest(
  request: Request,
  requestId: string,
  config: { requireJsonContentType?: boolean } = {},
  originOptions: AllowedOriginOptions = {}
): NextResponse | null {
  const origin = request.headers.get("origin");
  if (
    origin &&
    !isAllowedOrigin(origin, {
      ...originOptions,
      requestUrl: originOptions.requestUrl ?? request.url,
    })
  ) {
    return NextResponse.json(
      createFixedErrorPayload({
        code: "FORBIDDEN_ORIGIN",
        message: "请求来源未被允许",
        requestId,
      }),
      {
        status: 403,
        headers: { Vary: "Origin" },
      }
    );
  }

  if (config.requireJsonContentType && !isJsonContentType(request.headers.get("content-type"))) {
    return corsJson(
      request,
      createFixedErrorPayload({
        code: "UNSUPPORTED_MEDIA_TYPE",
        message: "请求头 Content-Type 必须为 application/json",
        requestId,
      }),
      { status: 415 },
      originOptions
    );
  }

  return null;
}
