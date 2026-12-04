import type { Failure, LimitWindow } from "@bosun/protocol";

export type UsageLimit = Extract<Failure, { class: "usage_limit" }>;

export function usageLimit(account: string | null | undefined, window: LimitWindow = { kind: "unknown" },
  resetAt: number | null = null, retryable = true): UsageLimit {
  return { class: "usage_limit", retryable, message: "Runtime usage limit reached", account: account || "unknown", window, resetAt };
}

export function resetSeconds(value: unknown): number | null {
  return typeof value === "number" && value >= 0 && Number.isSafeInteger(value * 1000) ? value * 1000 : null;
}

export function retryAfter(value: unknown, at: number): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value).trim();
  if (!text) return null;
  const time = /^\d+$/.test(text) ? at + Number(text) * 1000 : /GMT$/i.test(text) ? Date.parse(text) : NaN;
  return Number.isSafeInteger(time) && time >= 0 ? time : null;
}

export function httpFailure(status: unknown): Failure {
  switch (status) {
    case 401: case 403: return { class: "permission_error", retryable: false, message: "Provider denied the request" };
    case 400: case 422: return { class: "validation_error", retryable: false, message: "Provider rejected the request" };
    case 408: return { class: "transport_error", retryable: true, message: "Provider request timed out" };
  }
  if (typeof status === "number" && status >= 500) {
    return { class: "provider_error", retryable: true, message: "Provider unavailable" };
  }
  return { class: "unknown", retryable: false, message: "Runtime request failed" };
}
