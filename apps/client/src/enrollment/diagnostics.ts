// What went wrong during enrollment, for the app log and for choosing the right recovery. The
// messages come from errors this client and its native modules throw (store and credential codes,
// protocol error classes); response bodies and server text are never read into an error, and no
// key, code, token or email is ever part of one.
import { ProtocolError } from "@bosun/protocol";
import { classifyEnrollmentError, isCancelled, redactForLog } from "./errors";

/** Distinguish a temporarily locked store from an unreadable local store or identity. */
export type LocalProblem = "locked" | "busy" | "unreadable";

const unreadableDeviceKeys = new Set(["missing_device_key", "invalid_device_key", "wrong_device_key"]);

function textOf(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === "string" ? error : "";
}

export function linuxCredentialProblem(error: unknown): "locked" | "unavailable" | undefined {
  const text = textOf(error);
  if (text.includes("LINUX_CREDENTIAL_LOCKED")) return "locked";
  if (text.includes("LINUX_CREDENTIAL_UNAVAILABLE")) return "unavailable";
}

export function localProblem(error: unknown): LocalProblem | null {
  const text = textOf(error);
  if (/\bSTORE_BUSY\b/.test(text)) return "busy";
  if (/STORE_CREDENTIAL_LOCKED|DEVICE_CREDENTIAL_LOCKED|LINUX_CREDENTIAL_LOCKED|STORE_OPENING|credential store is locked|was cancelled/.test(text)) return "locked";
  if (/STORE_CREDENTIAL_MISSING|STORE_UNREADABLE/.test(text)) return "unreadable";
  if (error instanceof ProtocolError && (unreadableDeviceKeys.has(error.code) || error.code === "invalid_identity_state")) return "unreadable";
  return null;
}

/** A native storage error or a damaged local key, as distinct from a healthy identity on another relay. */
export function localDeviceRecoveryProblem(error: unknown): "unreadable" | "pending" | null {
  const text = textOf(error);
  if (/\bSTORE_RECOVERY_PENDING\b/.test(text)) return "pending";
  if (/\b(?:STORE_CREDENTIAL_UNREADABLE|STORE_CREDENTIAL_MISSING|STORE_UNREADABLE|DEVICE_CREDENTIAL_UNREADABLE)\b/.test(text)) return "unreadable";
  if (error instanceof ProtocolError && unreadableDeviceKeys.has(error.code)) return "unreadable";
  return null;
}

/** True when the unreadable part is the database itself, which only the native reset can replace. */
export function storeUnreadable(error: unknown): boolean {
  return /STORE_CREDENTIAL_MISSING|STORE_UNREADABLE/.test(textOf(error));
}

function oneError(error: Error): string {
  const code = (error as { code?: unknown }).code;
  return `${redactForLog(error.name).slice(0, 60)}${typeof code === "string" ? ` code=${redactForLog(code).slice(0, 60)}` : ""}: ${redactForLog(error.message).slice(0, 200)}`;
}

export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return `non-error: ${redactForLog(textOf(error)).slice(0, 200)}`;
  // A failure this client raised keeps the transport or server error behind it, one level deep.
  const cause = (error as { cause?: unknown }).cause;
  return cause instanceof Error ? `${oneError(error)} cause=${oneError(cause)}` : oneError(error);
}

/** One line per failure: the stage, the real cause (no addresses, URLs, codes or tokens), then the class the person is told. */
export function logEnrollmentError(stage: string, error: unknown): void {
  // A cancelled action is not a failure; a timeout is.
  if (isCancelled(error)) return;
  console.error(`enrollment ${stage} failed: ${describeError(error)} class=${classifyEnrollmentError(error).kind}`);
}

export async function stage<T>(name: string, work: () => Promise<T>): Promise<T> {
  try { return await work(); } catch (error) { logEnrollmentError(name, error); throw error; }
}
