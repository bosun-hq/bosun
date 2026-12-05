// What a failed sign-in, join or recovery step means for the person, decided in one place and in plain
// code (no nsh, no adapter), so every dialog explains the same cause the same way and the table is
// covered by bun tests. The wording is this client's own: nothing the server, the network layer or the
// runtime said is ever put on screen, and a message never carries an address, a code, a token or a URL —
// with one exception: `ungrantedHostMessage` names the account host this build was configured with (never
// one a server or an error supplied), so a development run pointed at another service says which host its
// network capability is missing.
import { ProtocolError } from "@bosun/protocol";

/** `unknown` is the last resort: an error this client cannot place. */
export type KnownProblem =
  | "network" | "server" | "rate_limited" | "blocked" | "invalid_code" | "code_attempts"
  | "invalid_email" | "registration_closed" | "account_disabled" | "fixture_only";
export type ProblemKind = KnownProblem | "unknown";

export interface EnrollmentProblem {
  kind: ProblemKind;
  userMessage: string;
  /** Whether the retry action stays offered. It always does: a person fixes the network, updates the app or waits, then retries. */
  retryable: boolean;
  /** How long the server said to wait, in milliseconds. Only ever a value the server gave. */
  afterMs?: number;
}

export const unknownMessage = "操作未完成，请重试。";

/** A response the account service sent that was not a success. Only the status, a short machine code
 * and the wait the server asked for are kept; the body text and headers are never copied. */
export class HttpFailure extends Error {
  constructor(readonly status: number, readonly code?: string, readonly retryAfterMs?: number) {
    super(`http ${status}${code ? ` ${code}` : ""}`);
    this.name = "HttpFailure";
  }
}

const maxWaitMs = 24 * 60 * 60 * 1000;

/** The wait a `Retry-After` value gives: whole seconds or an HTTP date. Missing, malformed or absurd values give nothing. */
export function retryAfterMs(value: string | null | undefined, now = Date.now()): number | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  const ms = /^\d{1,9}$/.test(text) ? Number(text) * 1_000 : Date.parse(text) - now;
  return Number.isFinite(ms) && ms > 0 && ms <= maxWaitMs ? ms : undefined;
}

/** "30 秒", "5 分钟", "2 小时": rounded up, so the person never retries early. */
export function waitText(ms: number): string {
  const seconds = Math.max(1, Math.ceil(ms / 1_000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.ceil(seconds / 60);
  return minutes < 60 ? `${minutes} 分钟` : `${Math.ceil(minutes / 60)} 小时`;
}

export function problemMessage(kind: KnownProblem, afterMs?: number): string {
  switch (kind) {
    case "network": return "无法连接账号服务。请检查网络后重试。";
    case "server": return "账号服务暂时出了问题。请稍后再试。";
    case "rate_limited":
      return afterMs !== undefined && afterMs > 0 && afterMs <= maxWaitMs
        ? `尝试次数过多。请 ${waitText(afterMs)}后再试。`
        : "尝试次数过多。请稍后再试。";
    case "blocked": return "当前版本无法连接账号服务。请更新 Bosun 后重试。";
    case "invalid_code": return "验证码不正确或已过期。请检查后重试，或重新获取。";
    // Waiting does not help here: the code is spent, a new one is needed.
    case "code_attempts": return "验证码尝试次数过多。请重新获取验证码。";
    case "invalid_email": return "邮箱地址无法使用。请检查后重试。";
    case "registration_closed": return "这个服务器暂不开放新账号注册。";
    case "account_disabled": return "这个账号已被停用。";
    case "fixture_only": return "这个环境只允许测试邮箱登录。";
  }
}

/** The configured account host is not in this build's network capability (`capabilities.network.hosts`): the build
 * cannot reach it at all, which updating to a release of the same configuration does not change. */
export function ungrantedHostMessage(host?: string): string {
  const name = host && /^[A-Za-z0-9.:[\]-]{1,260}$/.test(host) ? host : "";
  return name
    ? `此版本的网络权限不包含 ${name}，无法连接账号服务。`
    : "此版本的网络权限不包含所配置的账号服务地址，无法连接。";
}

const knownKinds = new Set<string>([
  "network", "server", "rate_limited", "blocked", "invalid_code", "code_attempts",
  "invalid_email", "registration_closed", "account_disabled", "fixture_only",
]);
/** Codes the account service sends in a body (`code` from Better Auth, `error` from the relay's own routes), lower-cased. */
const httpCodes: Record<string, KnownProblem> = {
  rate_limit: "rate_limited", rate_limited: "rate_limited", too_many_requests: "rate_limited",
  too_many_attempts: "code_attempts",
  invalid_otp: "invalid_code", otp_expired: "invalid_code",
  invalid_email: "invalid_email",
  registration_unavailable: "registration_closed",
  disabled: "account_disabled", account_disabled: "account_disabled",
  fixture_email_required: "fixture_only",
};
/** Better Auth hooks in apps/account throw these with a message and no code. Matched exactly, never shown. */
export const knownMessages: Record<string, string> = {
  "Registration unavailable": "registration_unavailable",
  "Account disabled": "account_disabled",
  "Fixture email required": "fixture_email_required",
};
const serverProtocolCodes = new Set(["busy", "unavailable", "internal_error", "going_away", "internal"]);
const networkProtocolCodes = new Set(["pair_closed", "closed"]);
const rateProtocolCodes = new Set(["rate_limit", "rate_limited"]);

const networkSystemCodes = /^(?:ECONN\w+|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ENETUNREACH|ENETDOWN|ENETRESET|EHOSTUNREACH|EHOSTDOWN|EPIPE|CERT_\w+|UNABLE_TO_\w+|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|ERR_TLS_\w+|ERR_SSL_\w+|ERR_CERT_\w+|ERR_NETWORK\w*|ERR_INTERNET_DISCONNECTED|ERR_CONNECTION_\w+|ERR_NAME_NOT_RESOLVED|ERR_TIMED_OUT|ERR_NSH_NETWORK\w*)$/;
// Phrases a transport failure uses. Deliberately not bare words ("dns", "offline", "timed out"): a local
// store or keychain error says "timed out" too, and must not read as the account service being unreachable.
const networkText = /fetch failed|failed to fetch|load failed|network ?error|network (?:request )?failed|network (?:is )?(?:unreachable|down|offline)|network connection|you are offline|internet connection|getaddrinfo|dns (?:lookup|resolution|error|failure)|unable to connect|could not connect|connection (?:refused|reset|closed|lost|aborted|timed out)|socket hang up|(?:tls|ssl) handshake|certificate (?:has|is|verify|verification|not)|request timed out|ENOTFOUND|ECONN\w+/i;
const localText = /keychain|secure ?store|credential|STORE_|secret service|database|sqlite|biometric|touch id/i;
const networkCapability = /capabilities\.network|network\.(?:hosts|sockets|http)/i;
const networkWord = /\b(?:network|hosts?|sockets?|https?|url)\b/i;

interface Shape { name: string; code: string; message: string; permission: string; cause: unknown }

function shape(error: unknown): Shape | null {
  if (typeof error === "string") return { name: "", code: "", message: error, permission: "", cause: undefined };
  if (!error || typeof error !== "object") return null;
  const value = error as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown; permission?: unknown };
  return {
    name: typeof value.name === "string" ? value.name : "",
    code: typeof value.code === "string" ? value.code : "",
    message: typeof value.message === "string" ? value.message : "",
    permission: typeof value.permission === "string" ? value.permission : "",
    cause: value.cause,
  };
}

function chain(error: unknown): Shape[] {
  const nodes: Shape[] = [];
  let current = error;
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth++) {
    const found = shape(current);
    if (!found) break;
    nodes.push(found);
    if (found.cause === current) break;
    current = found.cause;
  }
  return nodes;
}

/** Whether the native layer refused a network request because this build's `capabilities.network` does not
 * grant the host. A denial of another capability (files, pickers, sharing, notifications) shares the code and
 * is not one. `inNetworkCall`: the caller knows the denied operation was a network request. */
export function isNetworkDenial(error: unknown, inNetworkCall = false): boolean {
  const nodes = chain(error);
  // A bare denial with no permission named counts when a network request is what failed around it.
  const networkContext = inNetworkCall || nodes.some(node => networkWord.test(node.message) || networkText.test(node.message));
  return nodes.some(node => {
    if (networkCapability.test(node.message)) return true;
    if (node.code !== "ERR_ACCESS_DENIED") return false;
    return node.permission ? /^(?:network|sockets?|http|hosts?)/i.test(node.permission) : networkContext;
  });
}

function classifyHttp(error: HttpFailure): ProblemKind {
  const mapped = httpCodes[error.code?.toLowerCase() ?? ""];
  if (error.status === 429) return "rate_limited";
  if (mapped) return mapped;
  // 503 with `rate_limited` is the relay shedding load (it also sends Retry-After): mapped above.
  if (error.status >= 500 || error.status === 404 || error.status === 405) return "server";
  return "unknown";
}

function kindOf(error: unknown, depth = 0): { kind: ProblemKind; afterMs?: number } {
  if (error instanceof HttpFailure) {
    const kind = classifyHttp(error);
    return kind === "rate_limited" && error.retryAfterMs !== undefined ? { kind, afterMs: error.retryAfterMs } : { kind };
  }
  if (error instanceof ProtocolError) {
    const code = error.code.toLowerCase();
    if (rateProtocolCodes.has(code)) return { kind: "rate_limited" };
    if (serverProtocolCodes.has(code)) return { kind: "server" };
    if (networkProtocolCodes.has(code)) return { kind: "network" };
    return { kind: "unknown" };
  }
  const found = shape(error);
  if (!found) return { kind: "unknown" };
  const { name, code, message } = found;
  // This client's own failure: its code says what it is, and its message is just the code.
  if (name === "EnrollmentFailure") {
    // A host this build does not grant is a denial too: callers that only ask "may this build reach it" see `blocked`.
    if (code === "host_not_granted") return { kind: "blocked" };
    const wait = (error as { afterMs?: unknown }).afterMs;
    const kind = knownKinds.has(code) ? code as KnownProblem : "unknown";
    return kind === "rate_limited" && typeof wait === "number" ? { kind, afterMs: wait } : { kind };
  }
  if (name === "TimeoutError" || networkSystemCodes.test(code)) return { kind: "network" };
  if (name !== "AbortError" && !localText.test(`${code} ${message}`) && networkText.test(message)) return { kind: "network" };
  if (depth < 3 && found.cause !== undefined && found.cause !== error) return kindOf(found.cause, depth + 1);
  return { kind: "unknown" };
}

/** Pure: what happened and what to tell the person. The caller decides what to log. */
export function classifyEnrollmentError(error: unknown): EnrollmentProblem {
  // A denial anywhere in the cause chain wins: `TypeError: fetch failed` wrapping it is not "offline".
  const { kind, afterMs } = isNetworkDenial(error) ? { kind: "blocked" as const, afterMs: undefined } : kindOf(error);
  if (kind === "unknown") return { kind, userMessage: unknownMessage, retryable: true };
  return { kind, userMessage: problemMessage(kind, afterMs), retryable: true, ...(afterMs !== undefined && { afterMs }) };
}

/** What a closed enrollment socket means, from its close code and the relay's fixed reason string (apps/account). */
export function closeKind(code: number, reason = ""): KnownProblem | "unknown" {
  if (code === 1013) return "rate_limited";
  if (code === 1011 || code === 1012 || code === 1009) return "server";
  if (code === 4403) return reason === "disabled" ? "account_disabled" : "unknown";
  // 4401: the relay did not accept this device's proof. Not a network problem, and retrying cannot fix it.
  if (code === 4401) return "unknown";
  return "network";
}

/** True for what a transport call throws when the person or the app cancelled it, not for a timeout. */
export function isCancelled(error: unknown): boolean {
  const found = shape(error);
  return found?.name === "AbortError";
}

/** Best effort: strips what a log line should not carry (addresses, URLs, hosts and IPs with ports, recovery-code
 * groups, six-digit codes, long opaque strings). It cannot recognise every secret; callers also log no bodies. */
export function redactForLog(text: string): string {
  return text
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'`)>]+/gi, "[url]")
    .replace(/[^\s@"'`<>]+@[^\s@"'`<>]+\.[^\s@"'`<>]+/g, "[email]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g, "[ip]")
    .replace(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d{1,5})?\b/gi, "[host]")
    .replace(/\b[A-Z0-9]{4}(?:-[A-Z0-9]{4}){2,7}\b/g, "[code]")
    .replace(/\b\d{6}\b/g, "[digits]")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, "[id]");
}
