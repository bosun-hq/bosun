import { Keyring, openGrant, openThreadRecord, type ThreadDeletionHead } from "@bosun/identity";
import { b64u, fromB64u, parseRecordEnvelope, ThreadCursor, type RecordBody } from "@bosun/protocol";
import type { IdentityProvider } from "../identity.ts";
import { RelayClient, type RelayMessage, type RelaySettings } from "../relay-client.ts";

const MAX_THREADS = 128;
const MAX_RECORDS = 100_000;
export const MAX_REMOTE_BYTES = 32 * 1024 * 1024;

/** A short-lived device-authenticated connection with no mailbox or write handlers. */
export class RemoteRecall {
  private readonly relay: RelayClient;
  private receiver: ((message: RelayMessage) => void) | undefined;
  private readonly abort = new AbortController();
  readonly signal: AbortSignal;

  private constructor(settings: RelaySettings, private readonly identity: IdentityProvider, signal: AbortSignal,
    ready: () => void) {
    this.signal = AbortSignal.any([signal, this.abort.signal, AbortSignal.timeout(15_000)]);
    this.relay = new RelayClient({
      url: settings.url, deviceId: identity.machine.device,
      deviceAuth: { account: identity.account, device: identity.machine },
      log: () => {},
      onSession: ready,
      onDisconnect: () => this.abort.abort(),
      onMessage: message => {
        // A foreign machine receives an intentionally unscoped terminal error. Invalidate
        // the whole read if any of this connection's live subscriptions was fenced.
        if (message.t === "thread_deleted" || (message.t === "error" && message.code === "thread_deleted")) this.abort.abort();
        else this.receiver?.(message);
      },
    });
    this.signal.addEventListener("abort", () => this.relay.stop(), { once: true });
  }

  static connect(settings: RelaySettings, identity: IdentityProvider, signal: AbortSignal): Promise<RemoteRecall> {
    return new Promise((resolve, reject) => {
      const connection = new RemoteRecall(settings, identity, signal, () => {
        connection.signal.removeEventListener("abort", fail);
        resolve(connection);
      });
      const fail = () => reject(new Error("Recall connection unavailable"));
      if (connection.signal.aborted) return fail();
      connection.signal.addEventListener("abort", fail, { once: true });
      connection.relay.start();
    });
  }

  close(): void {
    this.abort.abort();
  }

  private exchange<T>(send: object, receive: (message: RelayMessage, done: (result: T) => void) => void): Promise<T> {
    return new Promise((resolve, reject) => {
      const finish = () => {
        this.receiver = undefined;
        this.signal.removeEventListener("abort", fail);
      };
      const fail = () => {
        finish();
        reject(new Error("Recall fetch unavailable"));
      };
      if (this.signal.aborted || this.receiver) return reject(new Error("Recall connection unavailable"));
      this.signal.addEventListener("abort", fail, { once: true });
      this.receiver = message => {
        try {
          receive(message, result => {
            finish();
            resolve(result);
          });
        } catch {
          fail();
        }
      };
      if (!this.relay.send(send)) fail();
    });
  }

  async grants(scope?: string): Promise<Map<string, Keyring>> {
    const rings = new Map<string, Keyring>();
    let after = 0;
    let scanned = 0;
    try {
      return await this.exchange({ v: 0, t: "grants", after, ...(scope && { scope }) }, (msg, done) => {
        const { identity } = this;
        if (msg.t === "grant" && msg.to === identity.machine.device && ++scanned > 4096) {
          throw new Error("Recall grant budget exceeded");
        }
        if (msg.t === "grant" && msg.to === identity.machine.device && msg.writer !== identity.machine.device &&
            typeof msg.scope === "string" && msg.scope !== identity.account && (!scope || scope === msg.scope)) {
          let grant;
          try {
            grant = openGrant(msg, { list: identity.list, reader: identity.machine });
          } catch (error) {
            identity.persist();
            // Concurrent list updates must settle before using the key. Reject the call on fork evidence.
            identity.list.requireOpen();
            if (error instanceof Error && "code" in error && error.code === "list_behind") throw error;
            return;
          }
          try {
            if (!grant.authority || !identity.list.isActive(grant.authority.writer)) return;
            const ring = rings.get(grant.scope) ?? new Keyring(grant.scope);
            if (!rings.has(grant.scope) && rings.size >= MAX_THREADS) throw new Error("Recall thread budget exceeded");
            ring.add(grant);
            rings.set(grant.scope, ring);
          } finally {
            grant.secret.fill(0);
          }
        }
        if (msg.t === "grants_end" && msg.to === identity.machine.device && msg.scope === scope) {
          if (msg.more === false) return done(rings);
          if (msg.more !== true || typeof msg.next !== "number" || !Number.isSafeInteger(msg.next) || msg.next <= after) {
            throw new Error("Invalid recall grant page");
          }
          after = msg.next;
          if (!this.relay.send({ v: 0, t: "grants", after, ...(scope && { scope }) })) {
            throw new Error("Recall grant fetch unavailable");
          }
        }
      });
    } catch (error) {
      clearRecallKeys(rings);
      throw error;
    }
  }

  /** A new future-epoch subscription checks terminal state at the account service without replaying content. */
  assertLive(thread: string, writer: string, expected?: ThreadDeletionHead): Promise<void> {
    const epoch = Number.MAX_SAFE_INTEGER;
    return this.exchange({ v: 0, t: "sub", thread, epoch, after: 0 }, (msg, done) => {
      if (msg.t === "error") throw new Error("Recall target unavailable");
      if (msg.t !== "page_end" || msg.thread !== thread || msg.epoch !== epoch) return;
      const head = msg.head as Partial<ThreadDeletionHead> | null | undefined;
      if (msg.v !== 0 || msg.after !== 0 || msg.count !== 0 || msg.more !== false || !head ||
          !Number.isSafeInteger(head.epoch) || head.epoch! < 0 || head.epoch! >= epoch ||
          !Number.isSafeInteger(head.seq) || head.seq! <= 0 ||
          typeof head.hash !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(head.hash) ||
          b64u(fromB64u(head.hash)) !== head.hash || this.identity.list.frozen || !this.identity.list.isActive(writer) ||
          (expected && (head.epoch !== expected.epoch || head.seq !== expected.seq || head.hash !== expected.hash))) {
        throw new Error("Recall target unavailable");
      }
      done(undefined);
    });
  }

  /** `each` sees every verified record of the chain at its position, with no body for a kind this build lacks. */
  async history(keyring: Keyring, apply: (body: RecordBody, offset: number) => void,
    each?: (record: { epoch: number; seq: number; hash: string; body?: RecordBody }) => void): Promise<ThreadDeletionHead | null> {
    const thread = keyring.scope;
    const cursor = new ThreadCursor(0);
    let records = 0;
    let bytes = 0;
    return this.exchange({ v: 0, t: "sub", thread, epoch: 0, after: 0 }, (msg, done) => {
      if (msg.thread !== thread) return;
      if (msg.t === "error") throw new Error("Recall history unavailable");
      if (msg.t === "rec") {
        const envelope = parseRecordEnvelope(msg);
        if (++records > MAX_RECORDS || (bytes += envelope.ct.length) > MAX_REMOTE_BYTES) {
          throw new Error("Recall history budget exceeded");
        }
        const opened = openThreadRecord(envelope, { list: this.identity.list, keyring });
        const action = cursor.classify(envelope).action;
        if (action === "apply") cursor.applied(envelope.seq, opened.hash);
        else if (action !== "enter_epoch" || !cursor.enterEpoch(opened).entered) throw new Error("Recall history gap");
        if (opened.supported) apply(opened.body, records);
        if (action === "apply" || action === "enter_epoch") {
          each?.({ epoch: envelope.epoch, seq: envelope.seq, hash: b64u(opened.hash), ...(opened.supported && { body: opened.body }) });
        }
      }
      if (msg.t === "page_end" && msg.more === false) {
        if (!records && msg.head === null) return done(null);
        const head = msg.head as { epoch?: unknown; seq?: unknown; hash?: unknown } | undefined;
        if (head?.epoch !== cursor.epoch || head.seq !== cursor.lastAppliedSeq || head.hash !== b64u(cursor.headHash)) {
          throw new Error("Recall history head mismatch");
        }
        done({ epoch: cursor.epoch, seq: cursor.lastAppliedSeq, hash: b64u(cursor.headHash) });
      }
    });
  }
}

export function clearRecallKeys(rings: Map<string, Keyring>): void {
  for (const ring of rings.values()) for (const key of ring.list()) key.secret.fill(0);
  rings.clear();
}
