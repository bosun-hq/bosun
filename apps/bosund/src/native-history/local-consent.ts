import type { BosunPaths } from "../config.ts";
import { slotLock, wipePending } from "../enrollment.ts";
import { pairedRelay, pinnedAccount } from "../identity.ts";
import { serveLocalPairSocket } from "../local-pair.ts";
import type { DaemonStore } from "../store.ts";

type Scope = { account: string; device: string };

/** The private enrollment database is retired on local sign-out. A saved choice overrides the legacy flag. */
export class NativeHistoryConsent {
  constructor(private readonly store: DaemonStore, readonly scope: Scope, private readonly legacyEnabled: boolean) {
    store.log.db.run(`CREATE TABLE IF NOT EXISTS native_history_consent (
      account TEXT NOT NULL, device TEXT NOT NULL, enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      PRIMARY KEY (account, device)
    ) STRICT, WITHOUT ROWID`);
  }

  get enabled(): boolean {
    const row = this.store.log.db.query<{ enabled: number }, [string, string]>(
      "SELECT enabled FROM native_history_consent WHERE account = ? AND device = ?",
    ).get(this.scope.account, this.scope.device);
    return row === null ? this.legacyEnabled : row.enabled === 1;
  }

  set(enabled: boolean): void {
    this.store.durable(() => this.store.log.db.run(`INSERT INTO native_history_consent VALUES (?, ?, ?)
      ON CONFLICT (account, device) DO UPDATE SET enabled = excluded.enabled`,
      [this.scope.account, this.scope.device, Number(enabled)]));
  }

  isPaired(): boolean {
    return pinnedAccount(this.store.log.db) === this.scope.account && pairedRelay(this.store.log.db) !== null;
  }
}

/** One LF-delimited request per same-UID connection. Read the scope before writing so stale clients cannot change a new enrollment. */
export function serveNativeHistoryConsent(dir: string, paths: BosunPaths, consent: NativeHistoryConsent,
  onChange: (enabled: boolean) => void, onError: (error: unknown) => void,
) {
  if (!consent.isPaired()) throw new Error("native history consent requires a paired machine");
  const { account, device } = consent.scope;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  return serveLocalPairSocket(dir, {
    socketName: "native-history.sock",
    busyReply: '{"v":0,"t":"native_history_error","reason":"busy"}',
    onError,
    async handle(link, lifetime) {
      const signal = AbortSignal.any([lifetime, AbortSignal.timeout(5_000)]);
      const send = (body: object) => link.send(encoder.encode(JSON.stringify(body)));
      const invalid = () => send({ v: 0, t: "native_history_error", reason: "invalid" });
      const bytes = await link.receive(signal);
      signal.throwIfAborted();
      link.requireLive?.();
      if (bytes.length > 512) return invalid();
      let request: unknown;
      try { request = JSON.parse(decoder.decode(bytes)); } catch { return invalid(); }
      if (!request || typeof request !== "object" || Array.isArray(request)) return invalid();
      const row = request as Record<string, unknown>;
      const keys = Object.keys(row);
      const get = row.t === "native_history_get" && keys.length === 2;
      const set = row.t === "native_history_set" && keys.length === 5 &&
        row.account === account && row.device === device && typeof row.enabled === "boolean";
      if (row.v !== 0 || (!get && !set)) return invalid();
      const release = slotLock(paths, "operator");
      if (!release) return send({ v: 0, t: "native_history_error", reason: "busy" });
      let response: object;
      try {
        if (wipePending(paths) || !consent.isPaired()) {
          response = { v: 0, t: "native_history_error", reason: "unavailable" };
        } else {
          if (set) {
            const enabled = row.enabled === true;
            consent.set(enabled);
            onChange(enabled);
          }
          response = { v: 0, t: "native_history_status", account, device, enabled: consent.enabled };
        }
      } finally { release(); }
      // The caller can start another operator command as soon as it receives the reply.
      send(response);
    },
  });
}
