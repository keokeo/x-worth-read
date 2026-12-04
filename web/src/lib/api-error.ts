import crypto from "node:crypto";

export const API_ERROR_CODES = {
  CLIENT_IP_UNAVAILABLE: "CLIENT_IP_UNAVAILABLE",
} as const;

export const API_ERROR_MESSAGES = {
  CLIENT_IP_UNAVAILABLE:
    "服务未正确配置可信代理 IP，当前无法进行匿名评分，请稍后再试或联系站点管理员",
} as const;

export interface FixedErrorPayload {
  error: string;
  code: string;
  message: string;
  requestId: string;
  limit?: number;
}

export function createRequestId(): string {
  return crypto.randomUUID();
}

export function createFixedErrorPayload(params: {
  code: string;
  message: string;
  requestId: string;
  limit?: number;
}): FixedErrorPayload {
  const payload: FixedErrorPayload = {
    error: params.code,
    code: params.code,
    message: params.message,
    requestId: params.requestId,
  };
  if (typeof params.limit === "number") {
    payload.limit = params.limit;
  }
  return payload;
}

/**
 * Logs only safe structured metadata for server-side troubleshooting.
 * Never logs raw upstream bodies, raw error messages, stack traces, URLs, or headers.
 */
export function logSafeApiError(params: {
  requestId: string;
  route: string;
  service: string;
  code: string;
  status: number;
}): void {
  console.error(
    JSON.stringify({
      level: "error",
      requestId: params.requestId,
      route: params.route,
      service: params.service,
      code: params.code,
      status: params.status,
    })
  );
}
