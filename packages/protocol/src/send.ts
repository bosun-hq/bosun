// Signed send deadline (§§3.3, 5.2, 5.4, #918).
// Evaluates sender deadlines strictly against the writer's UTC clock while bounding future admission
// deadlines to the 7-day mailbox retention plus clock-skew tolerance.
import { ProtocolError } from "./errors.ts";
import type { RecordBody } from "./types.ts";

/** Maximum sender-chosen deadline ahead of sender time (7 days, matching §9 mailbox retention). */
export const SEND_NOT_AFTER_MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Clock-skew tolerance added to the future admission horizon and recommended as client margin. */
export const SEND_CLOCK_SKEW_MS = 60_000;

export function parseSendNotAfter(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ProtocolError("invalid", "field notAfter must be a safe non-negative integer");
  }
  return value;
}

/** Admission check for a fresh `send` command (§5.2, #918). No-op when `notAfter` is omitted. */
export function checkSendNotAfterAdmission(notAfter: number | undefined, now: number): void {
  if (notAfter === undefined) return;
  if (typeof notAfter !== "number" || !Number.isSafeInteger(notAfter) || notAfter < 0) {
    throw new ProtocolError("invalid", "field notAfter must be a safe non-negative integer");
  }
  if (notAfter <= now) {
    throw new ProtocolError("expired", "send deadline has passed");
  }
  if (notAfter - now > SEND_NOT_AFTER_MAX_TTL_MS + SEND_CLOCK_SKEW_MS) {
    throw new ProtocolError("invalid", "send deadline is too far ahead");
  }
}

/** Pre-dispatch check for an admitted `send` or durably queued `user_message` (§5.4, #918). */
export function isSendNotAfterExpired(notAfter: number | undefined, now: number): boolean {
  return notAfter !== undefined && notAfter <= now;
}

/** Read a valid `notAfter` timestamp from `user_message.data`, or undefined if absent or malformed. */
export function readSendNotAfter(data: Record<string, unknown>): number | undefined {
  const value = data.notAfter;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Drop a malformed `user_message.data.notAfter` at the decrypted record boundary (§2, §3.3). */
export function sanitizeUserMessageNotAfter(body: RecordBody): RecordBody {
  if (body.kind !== "user_message" || !Object.hasOwn(body.data, "notAfter")) return body;
  if (readSendNotAfter(body.data) !== undefined) return body;
  const { notAfter: _dropped, ...rest } = body.data;
  return { ...body, data: rest };
}
