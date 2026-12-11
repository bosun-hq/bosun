const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const MESSAGING_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const DEADLINE_MS = 6_000;
const MAX_REPLY_BYTES = 16_384;
const MAX_DATA_BYTES = 4_096;

export type FcmMessage = {
  token: string;
  kind: "wake" | "approval" | "task" | "usage_limited" | "usage_resumed" | "usage_stopped" | "device_join" | "account_recovery";
} | { token: string; kind: "activity"; sealed: string };

export type FcmResult = "accepted" | "invalid_token" | "unavailable" | { retryAfterSeconds: number };
export type FcmTransport = (message: FcmMessage) => Promise<FcmResult>;

function base64url(bytes: ArrayBuffer | string): string {
  return (typeof bytes === "string" ? Buffer.from(bytes, "utf8") : Buffer.from(bytes)).toString("base64url");
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

async function readReply(response: Response): Promise<Record<string, unknown> | undefined> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const bytes = new Uint8Array(MAX_REPLY_BYTES);
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (length + value.byteLength > bytes.byteLength) {
        void reader.cancel().catch(() => {});
        return;
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
    return object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length))));
  } finally {
    reader.releaseLock();
  }
}

function retryAfter(response: Response, now: number): number {
  const header = response.headers.get("retry-after") ?? "";
  const seconds = /^\d{1,10}$/.test(header) ? Number(header) : (Date.parse(header) - now) / 1_000;
  return Number.isFinite(seconds) ? Math.max(60, Math.min(3_600, Math.ceil(seconds))) : 60;
}

export async function createFcmTransport(
  config: unknown,
  { http = fetch, now = Date.now, onAuthorizationFailure = () => {} }: {
    http?: (url: string, init: RequestInit) => Promise<Response>;
    now?: () => number;
    onAuthorizationFailure?: () => void;
  } = {},
): Promise<FcmTransport> {
  const fields = object(config);
  const project = fields?.project_id;
  const email = fields?.client_email;
  const pem = fields?.private_key;
  const invalid = () => new Error("Invalid FCM service-account identity");
  if (fields?.type !== "service_account" || typeof project !== "string" || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project) ||
      typeof email !== "string" || email.length > 254 || !/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+\.iam\.gserviceaccount\.com$/.test(email) ||
      typeof pem !== "string" || pem.length > 8_192) throw invalid();
  const pkcs8 = /^-----BEGIN PRIVATE KEY-----\r?\n([A-Za-z0-9+/=\r\n]+)-----END PRIVATE KEY-----\s*$/.exec(pem)?.[1];
  if (!pkcs8) throw invalid();
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey("pkcs8", Buffer.from(pkcs8, "base64"),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  } catch { throw invalid(); }
  const endpoint = `https://fcm.googleapis.com/v1/projects/${project}/messages:send`;
  const header = base64url('{"alg":"RS256","typ":"JWT"}');
  type Access = { token: string; issuedAt: number; refreshAt: number };
  let access: Access | undefined;
  let refresh: Promise<Access> | undefined;
  let lastAuthorizationSignal = -Infinity;

  function signalAuthorizationFailure(): void {
    const at = performance.now();
    if (at - lastAuthorizationSignal < 60_000) return;
    lastAuthorizationSignal = at;
    onAuthorizationFailure();
  }

  async function authorize(): Promise<Access> {
    const at = now();
    const issued = Math.floor(at / 1_000);
    const claims = base64url(JSON.stringify({
      iss: email, scope: MESSAGING_SCOPE, aud: TOKEN_ENDPOINT, iat: issued, exp: issued + 3_600,
    }));
    const unsigned = `${header}.${claims}`;
    const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
    const response = await http(TOKEN_ENDPOINT, {
      method: "POST",
      redirect: "error",
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: `${unsigned}.${base64url(signature)}`,
      }),
      signal: AbortSignal.timeout(DEADLINE_MS),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      if (response.status >= 400 && response.status < 500 && response.status !== 429) signalAuthorizationFailure();
      throw new Error("FCM authorization failed");
    }
    const body = await readReply(response);
    const token = body?.access_token;
    const lifetime = body?.expires_in;
    if (typeof token !== "string" || !/^[!-~]{1,8192}$/.test(token) || typeof lifetime !== "number" ||
        !Number.isSafeInteger(lifetime) || lifetime <= 0) throw new Error("FCM authorization failed");
    return {
      token, issuedAt: at,
      refreshAt: at + Math.max(0, Math.min(3_600, lifetime) - 60) * 1_000,
    };
  }

  return async message => {
    const start = performance.now();
    const data = message.kind === "activity"
      ? { v: "0", kind: message.kind, sealed: message.sealed }
      : { v: "0", kind: message.kind };
    if (Buffer.byteLength(JSON.stringify(data)) > MAX_DATA_BYTES) return "unavailable";
    const priority = message.kind === "wake" || message.kind === "activity" ? "NORMAL" : "HIGH";
    const ttl = message.kind === "approval" || message.kind === "task" || message.kind === "device_join" || message.kind === "account_recovery" ? "60s" : "0s";
    const android = { ttl, priority, ...(message.kind === "activity" && { collapse_key: "bosun-activity" }) };
    try {
      const at = now();
      if (!access || at < access.issuedAt || at >= access.refreshAt) {
        // Concurrent pushes share one exchange. A rejected exchange can retry.
        refresh ??= authorize().finally(() => { refresh = undefined; });
        access = await refresh;
      }
      const used = access;
      const remaining = Math.floor(DEADLINE_MS - (performance.now() - start));
      if (remaining <= 0) return "unavailable";
      const response = await http(endpoint, {
        method: "POST",
        redirect: "error",
        headers: { authorization: `Bearer ${used.token}`, "content-type": "application/json" },
        body: JSON.stringify({ message: { token: message.token, data, android } }),
        signal: AbortSignal.timeout(remaining),
      });
      if (response.ok || response.status === 429 || response.status >= 500) {
        void response.body?.cancel().catch(() => {});
        if (response.ok) return "accepted";
        if (response.status === 429) return { retryAfterSeconds: retryAfter(response, now()) };
        return "unavailable";
      }
      const error = object((await readReply(response).catch(() => undefined))?.error);
      const details = Array.isArray(error?.details) ? error.details.map(object) : [];
      const code = details.find(detail => detail?.["@type"] === "type.googleapis.com/google.firebase.fcm.v1.FcmError")?.errorCode;
      if (code === "UNREGISTERED" || code === "SENDER_ID_MISMATCH") return "invalid_token";
      if (code === "INVALID_ARGUMENT" && response.status === 400) {
        const violations = details.find(detail => detail?.["@type"] === "type.googleapis.com/google.rpc.BadRequest")?.fieldViolations;
        if (Array.isArray(violations) && violations.length > 0 &&
            violations.every(value => object(value)?.field === "message.token")) return "invalid_token";
      }
      if (code === "QUOTA_EXCEEDED") return { retryAfterSeconds: retryAfter(response, now()) };
      if (response.status === 401 || response.status === 403) {
        if (response.status === 401 && access === used) access = undefined;
        signalAuthorizationFailure();
      }
    } catch {
      // Errors from HTTP or response parsing can contain credentials and tokens.
    }
    return "unavailable";
  };
}
