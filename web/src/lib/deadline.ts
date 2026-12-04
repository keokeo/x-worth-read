/**
 * Shared bounded-time helpers for the /api/rate pipeline and the storage layer.
 * Every stage (FxTwitter, Replies, model + retries, DB reads/writes, quota
 * refunds) is raced against an explicit timer so a slow upstream or a slow Neon
 * Postgres can never hold the function past Vercel maxDuration = 60s.
 */

/** A pipeline stage ran out of the shared absolute deadline. HTTP 503, refundable. */
export class PipelineTimeoutError extends Error {
  readonly code = "UPSTREAM_TIMEOUT";
  readonly statusCode = 503;
  readonly stage: string;

  constructor(stage: string, message = "评级服务响应超时，请稍后重试") {
    super(message);
    this.name = "PipelineTimeoutError";
    this.stage = stage;
  }
}

/** A Postgres/SQLite connection or query exceeded its bound. HTTP 503, refundable. */
export class DatabaseTimeoutError extends Error {
  readonly code = "DB_TIMEOUT";
  readonly statusCode = 503;
  readonly operation: string;

  constructor(operation: string, message = "数据存储响应超时，请稍后重试") {
    super(message);
    this.name = "DatabaseTimeoutError";
    this.operation = operation;
  }
}

/**
 * Races `promise` against a timer of `timeoutMs` (floored at 0). The timer is
 * always cleared, and a late rejection of the original promise is swallowed so
 * it never surfaces as an unhandled rejection.
 */
export function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => Error
): Promise<T> {
  const ms = Number.isFinite(timeoutMs) ? Math.max(0, Math.floor(timeoutMs)) : 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  promise.catch(() => undefined);
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(onTimeout()), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
