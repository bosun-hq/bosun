import type { Cluster } from "@bosun/cluster";
import type { RecoveryRotationSupportRequest } from "@bosun/identity";
import { RateWindow } from "@bosun/protocol";

const limits = {
  rotate: { account: 6, ip: 24 },
  abort: { account: 12, ip: 48 },
  request: { account: 6, ip: 24 },
  response: { account: 384, ip: 1536 },
  handshake: { account: 12, ip: 48 },
} as const;

type Operation = keyof typeof limits;
type Dimension = "account" | "ip";
type Awaitable<T> = T | Promise<T>;

export class RecoveryRateLimits {
  private readonly windows = new Map<string, RateWindow>();
  private at = 0;

  constructor(private readonly now: () => number, private readonly cluster?: Cluster) {
    for (const [operation, dimensions] of Object.entries(limits)) {
      for (const [name, quota] of Object.entries(dimensions)) this.windows.set(operation + ":" + name, new RateWindow(quota));
    }
  }

  /** Without using the window: when it next has room, or undefined if it has room now. */
  check(operation: Operation, dimension: Dimension, key: string): Awaitable<number | undefined> {
    if (this.cluster) return this.shared(operation, dimension).check(key).then(wait => wait ? this.now() + wait : undefined);
    return this.windows.get(operation + ":" + dimension)!.retryAt(key, this.time());
  }

  /** Undefined when admitted, or the time to retry at. */
  take(operation: Operation, dimension: Dimension, key: string): Awaitable<number | undefined> {
    if (this.cluster) return this.shared(operation, dimension).take(key).then(wait => wait ? this.now() + wait : undefined);
    const at = this.time();
    const window = this.windows.get(operation + ":" + dimension)!;
    return window.take(key, at) ? undefined : window.retryAt(key, at);
  }

  private shared(operation: Operation, dimension: Dimension) {
    return this.cluster!.window(`recovery-${operation}-${dimension}`, limits[operation][dimension]);
  }

  private time() { return this.at = Math.max(this.now(), this.at); }
}

interface Collection<Socket> {
  request: RecoveryRotationSupportRequest;
  requester: Socket;
  waiting: Set<string>;
}

/** Carries only signed support envelopes until expiry. No offline delivery. */
export class RecoverySupportCollections<Socket> {
  private readonly collections = new Map<string, Map<string, Collection<Socket>>>();

  start(request: RecoveryRotationSupportRequest, requester: Socket, recipients: readonly string[], now: number): boolean {
    this.prune(now);
    const account = request.ckpt.account;
    let sessions = this.collections.get(account);
    if (!sessions) this.collections.set(account, sessions = new Map());
    const key = request.client + ":" + request.nonce;
    if (sessions.has(key)) return false;
    sessions.set(key, { request, requester, waiting: new Set(recipients) });
    return true;
  }

  get(account: string, client: string, nonce: string, now: number) {
    this.prune(now);
    return this.collections.get(account)?.get(client + ":" + nonce);
  }

  clearAccount(account: string) { this.collections.delete(account); }

  disconnected(account: string, requester: Socket) {
    this.remove(account, session => session.requester === requester);
  }

  prune(now: number) {
    for (const account of this.collections.keys()) this.remove(account, session => now >= session.request.expiresAt);
  }

  private remove(account: string, predicate: (session: Collection<Socket>) => boolean) {
    const sessions = this.collections.get(account);
    if (!sessions) return;
    for (const [key, session] of sessions) if (predicate(session)) sessions.delete(key);
    if (sessions.size === 0) this.collections.delete(account);
  }
}

export const RECOVERY_ROTATE_PATH = "/v0/recovery/rotate";
export const RECOVERY_ROTATE_ABORT_PATH = "/v0/recovery/rotate/abort";
export const MAX_RECOVERY_BODY = 65_536;
export const MAX_RECOVERY_SUPPORT = 64;

export function recoveryError(code: string, status: number, retryAt?: number, now = Date.now()) {
  const headers = { "Cache-Control": "no-store", ...(retryAt !== undefined && {
    "Retry-After": String(Math.ceil(Math.max(0, retryAt - now) / 1000)),
  }) };
  return Response.json({ code, ...(retryAt !== undefined && { retryAt }) }, { status, headers });
}

async function readBoundedJsonObject(req: Request): Promise<Record<string, unknown> | Response> {
  if (req.headers.get("Content-Type")?.split(";")[0] !== "application/json" || !req.body) {
    return recoveryError("invalid", 400);
  }
  const reader = req.body.getReader();
  const buffer = new Uint8Array(MAX_RECOVERY_BODY);
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value.length + size > buffer.length) {
        void reader.cancel().catch(() => {});
        return recoveryError("too_large", 413);
      }
      buffer.set(value, size);
      size += value.length;
    }
    const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size))) as unknown;
    if (!data || typeof data !== "object" || Array.isArray(data)) return recoveryError("invalid", 400);
    return data as Record<string, unknown>;
  } catch {
    return recoveryError("invalid", 400);
  }
}

export async function readRecoveryBody(req: Request): Promise<{ entry: unknown; support: unknown[] } | Response> {
  const data = await readBoundedJsonObject(req);
  if (data instanceof Response) return data;
  if (Object.keys(data).length !== 2 || !Object.hasOwn(data, "entry") || !Array.isArray(data.support)) {
    return recoveryError("invalid", 400);
  }
  if (data.support.length > MAX_RECOVERY_SUPPORT) return recoveryError("support_limit", 400);
  return { entry: data.entry, support: data.support };
}

export async function readRecoveryAbortBody(req: Request): Promise<{ entry: unknown; sig: string } | Response> {
  const data = await readBoundedJsonObject(req);
  if (data instanceof Response) return data;
  if (Object.keys(data).length !== 2 || !Object.hasOwn(data, "entry") || typeof data.sig !== "string") {
    return recoveryError("invalid", 400);
  }
  return { entry: data.entry, sig: data.sig };
}
