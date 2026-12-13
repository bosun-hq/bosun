import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { type Checkpoint, type DeviceIdentity, type JoinRequest, DeviceList, isAccountId, joinRequest, openGrant } from "@bosun/identity";
import { b64u, ProtocolError } from "@bosun/protocol";
import { bosunPaths, type BosunPaths } from "./config.ts";
import { slotLock } from "./enrollment.ts";
import { SqliteEventLog } from "./eventlog.ts";
import { loadMachineKey, MachineIdentity, pairedRelay, persistMachinePair, pinnedAccount, readStoredDeviceList } from "./identity.ts";
import { RuntimePreferences } from "./machine-settings.ts";
import { readPairDeviceList, withPairDevice } from "./pair-relay.ts";
import { relayEndpoint, type RelaySettings } from "./relay-client.ts";
import { DaemonStore } from "./store.ts";

export type LocalAccountUpgrade = { account: string; relay: string; daemonInstanceId: string } & (
  | { action: "prepare" }
  | { action: "detach" }
  | { action: "commit"; checkpoint: Checkpoint; local: { account: string; device: string } }
);

export interface LocalAccountUpgradeResult {
  device?: string;
  joinRequest?: JoinRequest;
}

interface AccountSlot {
  account: string;
  paths: BosunPaths;
  store: DaemonStore;
  machine: DeviceIdentity;
  close(): void;
}

interface RunningAccount {
  slot: AccountSlot;
  relay: string;
  stop(signingOut?: boolean, revoked?: boolean): Promise<void>;
}

export interface LocalAccountAttachmentOptions {
  home: string;
  db: Database;
  settings(relay: string): RelaySettings;
  start(input: {
    paths: BosunPaths;
    store: DaemonStore;
    identity: MachineIdentity;
    relay: RelaySettings;
    onRevoked(verified: boolean): void;
  }): Promise<Pick<RunningAccount, "stop">>;
  onError?(): void;
}

export function localUpgradeRelay(raw: string): string {
  try {
    const url = new URL(relayEndpoint(raw));
    if (url.username || url.password || url.search || url.hash || raw !== raw.trim()) throw new Error();
    return url.href;
  } catch {
    throw new ProtocolError("invalid", "invalid account relay endpoint");
  }
}

async function requireAccountGrant(relay: string, list: DeviceList, machine: DeviceIdentity, signal: AbortSignal) {
  const key = list.accountKeyForPublication();
  if (!key) throw new ProtocolError("missing_key", "account key is not active");
  await withPairDevice(relay, list.account, machine, signal, async socket => {
    let after = 0;
    for (let page = 0; page < 1_000; page++) {
      socket.send({ v: 0, t: "grants", to: machine.device, scope: list.account, after });
      for (;;) {
        const message = await socket.receive(["grant", "grants_end"]);
        if (message.t === "grant") {
          if (message.key !== key || message.scope !== list.account || message.to !== machine.device) continue;
          const material = openGrant(message, { list, reader: machine });
          material.secret.fill(0);
          return;
        }
        if (message.to !== machine.device || message.scope !== list.account || typeof message.more !== "boolean") {
          throw new ProtocolError("invalid", "invalid account grant page");
        }
        if (!message.more) throw new ProtocolError("missing_key", "machine did not receive its account key");
        if (typeof message.next !== "number" || !Number.isSafeInteger(message.next) || message.next <= after) {
          throw new ProtocolError("invalid", "account grant page made no progress");
        }
        after = message.next;
        break;
      }
    }
    throw new ProtocolError("pair_limit", "account grant page limit reached");
  });
}

/** The local core keeps its original identity, records and running adapters during both operations. */
export class LocalAccountAttachment {
  private running: RunningAccount | undefined;
  private resumeTimer: ReturnType<typeof setTimeout> | undefined;
  private tail = Promise.resolve();
  private readonly lifetime = new AbortController();

  constructor(private readonly opts: LocalAccountAttachmentOptions) {}

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.tail.then(work);
    this.tail = next.then(() => undefined, () => undefined);
    return next;
  }

  private attached(): string | null {
    return this.opts.db.query<{ v: string }, []>("SELECT v FROM identity_state WHERE k = 'local_attached_account'").get()?.v ?? null;
  }

  private remember(account: string | null): void {
    this.opts.db.run("PRAGMA synchronous = FULL");
    try {
      if (account) this.opts.db.run("INSERT OR REPLACE INTO identity_state (k, v) VALUES ('local_attached_account', ?)", [account]);
      else this.opts.db.run("DELETE FROM identity_state WHERE k = 'local_attached_account'");
    } finally {
      this.opts.db.run("PRAGMA synchronous = NORMAL");
    }
  }

  private async open(account: string): Promise<AccountSlot> {
    if (!isAccountId(account)) throw new ProtocolError("invalid", "invalid account id");
    const paths = bosunPaths(join(this.opts.home, "signed-in", account));
    const release = slotLock(paths, "daemon");
    if (!release) throw new ProtocolError("busy", "account daemon is already running");
    try {
      const machine = await loadMachineKey(paths);
      const store = new DaemonStore(new SqliteEventLog(paths.stateDb));
      return { account, paths, machine, store, close() { try { store.close(); } finally { release(); } } };
    } catch (error) {
      release();
      throw error;
    }
  }

  private async start(slot: AccountSlot, relay: RelaySettings) {
    const identity = new MachineIdentity(slot.machine, slot.account, slot.store.log.db);
    identity.list.requireActive(slot.machine.device, "machine");
    if (identity.enrollmentFenced) throw new ProtocolError("revoked_device", "machine enrollment is fenced");
    const core = await this.opts.start({ paths: slot.paths, store: slot.store, identity, relay,
      onRevoked: verified => {
        void this.serialize(async () => {
          if (this.running?.slot !== slot) return;
          try { identity.fenceEnrollment(); }
          finally {
            try { this.remember(null); }
            finally { await this.stopRunning(true, verified); }
          }
        }).catch(() => this.opts.onError?.());
      },
    });
    return { slot, relay: relay.url, stop: (signingOut?: boolean, revoked?: boolean) => core.stop(signingOut, revoked) };
  }

  private async stopRunning(signingOut: boolean, revoked?: boolean) {
    const running = this.running;
    this.running = undefined;
    if (running) {
      try { await running.stop(signingOut, revoked); }
      finally { running.slot.close(); }
    }
  }

  /** Resume a durably attached account after service restart. Signed-out startup opens no network route. */
  resume(): Promise<void> {
    return this.serialize(async () => {
      const account = this.attached();
      if (!account || this.running || this.lifetime.signal.aborted) return;
      const slot = await this.open(account);
      try {
        const relay = pairedRelay(slot.store.log.db);
        if (!relay || pinnedAccount(slot.store.log.db) !== account) throw new ProtocolError("wrong_account", "account state is not paired");
        this.lifetime.signal.throwIfAborted();
        this.running = await this.start(slot, this.opts.settings(relay));
      } finally {
        if (this.running?.slot !== slot) slot.close();
      }
    });
  }

  resumeAfterRestart(): void {
    let delay = 1_000;
    const attempt = () => {
      void this.resume().catch(error => {
        if (this.lifetime.signal.aborted) return;
        this.opts.onError?.();
        if (error instanceof ProtocolError && ["wrong_account", "revoked_device"].includes(error.code)) return;
        this.resumeTimer = setTimeout(attempt, delay);
        this.resumeTimer.unref();
        delay = Math.min(delay * 2, 30_000);
      });
    };
    attempt();
  }

  upgrade(request: LocalAccountUpgrade, signal: AbortSignal): Promise<LocalAccountUpgradeResult> {
    const active = AbortSignal.any([signal, this.lifetime.signal]);
    return this.serialize(async () => {
      active.throwIfAborted();
      const { account, action } = request;
      const attached = this.attached();
      const existing = this.running;
      if (action === "detach") {
        if (attached !== account) return {};
        if (existing && existing.relay !== localUpgradeRelay(request.relay)) {
          throw new ProtocolError("wrong_account", "account relay changed");
        }
        this.remember(null);
        await this.stopRunning(true);
        return existing ? { device: existing.slot.machine.device } : {};
      }
      if (attached && attached !== account) throw new ProtocolError("wrong_account", "another account is attached");
      const relay = this.opts.settings(localUpgradeRelay(request.relay));
      if (existing && existing.relay !== relay.url) throw new ProtocolError("wrong_account", "account relay changed");

      const slot = existing?.slot ?? await this.open(account);
      try {
        active.throwIfAborted();
        const { db } = slot.store.log;
        const trustedRelay = pairedRelay(db);
        if (trustedRelay && (trustedRelay !== relay.url || pinnedAccount(db) !== account)) {
          throw new ProtocolError("wrong_account", "stored account enrollment does not match the relay");
        }
        const proof = joinRequest(slot.machine, account);
        if (action === "prepare") return { device: proof.device, joinRequest: proof };
        if (request.checkpoint.account !== account) throw new ProtocolError("wrong_account", "checkpoint is for another account");
        const entries = await readPairDeviceList(relay.url, account, slot.machine, request.checkpoint, active);
        const list = DeviceList.verify(entries, { account, trusted: request.checkpoint });
        const member = list.requireActive(proof.device, "machine");
        if (member.addedSeq > request.checkpoint.seq || b64u(member.sign) !== proof.sign || b64u(member.box) !== proof.box) {
          throw new ProtocolError("bad_add", "checkpoint does not include this machine's keys");
        }
        if (trustedRelay) list.checkTrusted(readStoredDeviceList(db, account).checkpoint());
        await requireAccountGrant(relay.url, list, slot.machine, active);
        active.throwIfAborted();
        if (!trustedRelay) {
          const { local } = request;
          persistMachinePair(db, { account, relay: relay.url, ckpt: request.checkpoint, list }, () => {
            // Onboarding configures the local identity before sign-in. Only carry its opt-outs
            // into a fresh slot. Existing preferences (including explicit enables) belong to that slot.
            if (pinnedAccount(this.opts.db) !== local.account || pairedRelay(this.opts.db)) return;
            const target = new RuntimePreferences(db, account, proof.device);
            if (target.snapshot().revision !== 0) return;
            const source = new RuntimePreferences(this.opts.db, local.account, local.device);
            for (const [revision, runtime] of source.snapshot().disabled.entries()) target.set(runtime, false, revision);
          });
        }
        if (!existing) {
          const started = await this.start(slot, relay);
          try {
            active.throwIfAborted();
            this.remember(account);
            this.running = started;
          } catch (error) {
            await started.stop(true);
            throw error;
          }
        }
        return { device: proof.device };
      } finally {
        if (this.running?.slot !== slot) slot.close();
      }
    });
  }

  close(signingOut = false): Promise<void> {
    this.lifetime.abort();
    clearTimeout(this.resumeTimer);
    return this.serialize(() => this.stopRunning(signingOut));
  }
}
