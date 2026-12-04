import {
  ProxyAgent,
  fetch as undiciFetch,
  type RequestInit as UndiciRequestInit,
} from "undici";

const proxyAgents = new Map<string, ProxyAgent>();

export function getConfiguredProxyUrl(): string | null {
  const raw =
    process.env.HTTPS_PROXY ||
    process.env.HTTP_PROXY ||
    process.env.https_proxy ||
    process.env.http_proxy ||
    "";
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function getProxyAgent(proxyUrl: string): ProxyAgent {
  let agent = proxyAgents.get(proxyUrl);
  if (!agent) {
    agent = new ProxyAgent(proxyUrl);
    proxyAgents.set(proxyUrl, agent);
  }
  return agent;
}

export function sanitizeErrorText(text: string): string {
  return text
    .replace(/([?&](?:key|api_key|token|secret)=)[^&\s"']+/gi, "$1[REDACTED]")
    .replace(
      /((?:x-goog-api-key|x-api-key|x-owner-token|authorization)\s*[:=]\s*)[^\s,"';]+/gi,
      "$1[REDACTED]"
    );
}

export class UpstreamRedirectBlockedError extends Error {
  readonly code = "UPSTREAM_REDIRECT_BLOCKED";

  constructor() {
    super("Upstream redirect is forbidden");
    this.name = "UpstreamRedirectBlockedError";
  }
}

/**
 * Thrown when an outbound request exceeds its AbortSignal.timeout budget.
 * Callers classify it as a transient upstream failure (refundable 503), never 500.
 */
export class UpstreamTimeoutError extends Error {
  readonly code = "UPSTREAM_TIMEOUT";

  constructor() {
    super("Upstream request timed out");
    this.name = "UpstreamTimeoutError";
  }
}

/**
 * True for AbortSignal.timeout() rejections (DOMException "TimeoutError"),
 * plain aborts ("AbortError") and our own UpstreamTimeoutError.
 */
export function isUpstreamTimeoutError(err: unknown): boolean {
  if (err instanceof UpstreamTimeoutError) return true;
  if (typeof err !== "object" || err === null) return false;
  const name = (err as { name?: unknown }).name;
  return name === "TimeoutError" || name === "AbortError";
}

/**
 * Outbound allowlist (fail closed): the backend only ever talks to FxTwitter and
 * the Gemini endpoints (Vertex AI / AI Studio), over HTTPS. Anything else —
 * including the removed twitterapi.io replies source — is refused before any
 * network I/O.
 */
export const ALLOWED_UPSTREAM_HOSTS: ReadonlySet<string> = new Set([
  "api.fxtwitter.com",
  "aiplatform.googleapis.com",
  "generativelanguage.googleapis.com",
]);

export class UpstreamHostNotAllowedError extends Error {
  readonly code = "UPSTREAM_HOST_NOT_ALLOWED";

  constructor() {
    super("Upstream host is not allowlisted");
    this.name = "UpstreamHostNotAllowedError";
  }
}

export function isAllowedUpstreamUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "https:" &&
      parsed.username === "" &&
      parsed.password === "" &&
      parsed.port === "" &&
      ALLOWED_UPSTREAM_HOSTS.has(parsed.hostname)
    );
  } catch {
    return false;
  }
}

export interface ProxyFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  fetchImpl?: typeof undiciFetch;
}

/**
 * Outbound HTTP helper that:
 * - Refuses any host outside ALLOWED_UPSTREAM_HOSTS (https only) before network I/O
 * - Automatically routes through HTTPS_PROXY/HTTP_PROXY when configured
 * - Strictly enforces redirect: "error" to prevent credential exfiltration and redirect SSRF
 * - Rejects any 3xx response defensively
 */
export async function proxyFetch(
  url: string,
  options: ProxyFetchOptions = {}
): Promise<Response> {
  if (!isAllowedUpstreamUrl(url)) {
    throw new UpstreamHostNotAllowedError();
  }
  const proxyUrl = getConfiguredProxyUrl();
  const timeoutMs = options.timeoutMs ?? 20_000;
  const fetchFn = options.fetchImpl ?? undiciFetch;

  const init: UndiciRequestInit = {
    method: options.method ?? "GET",
    headers: options.headers,
    body: options.body,
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  };

  if (proxyUrl && !options.fetchImpl) {
    init.dispatcher = getProxyAgent(proxyUrl);
  }

  let res: Response;
  try {
    res = (await fetchFn(url, init)) as unknown as Response;
  } catch (err) {
    if (err instanceof UpstreamRedirectBlockedError) {
      throw err;
    }
    if (isUpstreamTimeoutError(err)) {
      throw new UpstreamTimeoutError();
    }
    const rawMsg = err instanceof Error ? err.message : "";
    if (/redirect/i.test(rawMsg)) {
      throw new UpstreamRedirectBlockedError();
    }
    throw new Error("Upstream network request failed");
  }

  if (res.status >= 300 && res.status < 400) {
    throw new UpstreamRedirectBlockedError();
  }

  return res;
}
