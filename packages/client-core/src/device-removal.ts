import {
  buildGrant, committedAccountKey, DeviceList, deviceSigner, keyActiveEntry, keyEntry, keyIdOf, keyNumber, newKey, openGrant,
  parseCheckpoint, parseDeviceEntry, revokeEntry,
  type Checkpoint, type CommittedKey, type CutoffItem, type DeviceEntry, type DeviceIdentity, type GrantEnvelope,
} from "@bosun/identity";
import { b64u, ProtocolError } from "@bosun/protocol";
import type { DeviceRemovalOutcome } from "./types.ts";

/** What the removal needs of a connection that this device signed in to. */
export interface RemovalSocket {
  devices(): Promise<{ entries: unknown[]; head: { seq: number; hash: string } | null }>;
  grants(): Promise<unknown[]>;
  append(entry: DeviceEntry): Promise<void>;
  grant(envelope: GrantEnvelope): Promise<void>;
  close(): void;
}

/** What is left to do after a restart. It holds no key: one that was made and not yet granted is made again. */
interface Journal {
  checkpoint?: Checkpoint;
  /** The relay showed a second history. Nothing is signed on top of it. */
  forked?: boolean;
  target?: string;
}

export interface DeviceRemovalOptions {
  account: string;
  device: DeviceIdentity;
  trustedList(): DeviceList;
  connect(signal: AbortSignal): Promise<RemovalSocket>;
  loadJournal(): Promise<unknown>;
  saveJournal(journal: Journal | null): Promise<void>;
  /** The verified end of every thread that `writer` wrote. Throws when one cannot be named. */
  cutoff(writer: string): CutoffItem[];
  /** An entry of the verified list that `trustedList` may not have yet. */
  observe(entry: DeviceEntry): Promise<void>;
  now?: () => number;
}

/** Another device that made the next account key and never granted it has this long, then the key is made again. */
const ABANDONED_AFTER_MS = 10 * 60_000;
const MAX_REVOKE_BYTES = 1024 * 1024;

const cutoffError = () => new ProtocolError("cutoff_unrepresentable", "The verified history does not fit in the device removal cutoff");

/** Checks the entry before the signing key is used. */
function validateCutoff(list: DeviceList, target: string, at: number, cutoff: CutoffItem[], author: string) {
  const head = list.checkpoint();
  const draft = {
    v: 0, t: "dev", account: list.account, seq: head.seq + 1, prev: head.hash, op: "revoke", device: target, author, at,
    sig: b64u(new Uint8Array(64)), cutoff: [...cutoff].sort((a, b) => a.thread < b.thread ? -1 : a.thread > b.thread ? 1 : 0),
  };
  try { parseDeviceEntry(draft); } catch { throw cutoffError(); }
  if (new TextEncoder().encode(JSON.stringify(draft)).length > MAX_REVOKE_BYTES) throw cutoffError();
}

const codeOf = (error: unknown) => error instanceof ProtocolError ? error.code : undefined;
const isConflict = (error: unknown) =>
  ["seq_conflict", "prev_mismatch", "superseded", "revoked_device", "stale_recovery_generation"].includes(codeOf(error) ?? "");

/**
 * Removes devices from the account: a signed revoke, then a new account key that the removed device never gets. The second half also
 * finishes what another device left undone. One step at a time, and safe to repeat.
 */
export class DeviceRemoval {
  private tail: Promise<unknown> = Promise.resolve();
  private readonly abort = new AbortController();
  private readonly now: () => number;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private retries = 0;
  /** The next account key, made here and not yet active. */
  private candidate: CommittedKey | undefined;

  constructor(private readonly options: DeviceRemovalOptions) {
    this.now = options.now ?? Date.now;
  }

  remove(target: string): Promise<void> {
    return this.enqueue(() => this.runWithRetry(target));
  }

  /** Continues a removal that was cut short, on this device or another. Does nothing when there is none. */
  resumeIn(delay: number): void {
    if (this.abort.signal.aborted) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => void this.enqueue(() => this.runWithRetry()).catch(() => {}), delay);
  }

  close(): void {
    this.abort.abort();
    clearTimeout(this.retryTimer);
    void this.tail.finally(() => this.forgetCandidate());
  }

  private enqueue(work: () => Promise<void>): Promise<void> {
    const task = this.tail.then(() => {
      this.abort.signal.throwIfAborted();
      return work();
    });
    this.tail = task.catch(() => {});
    return task;
  }

  private forgetCandidate(): void {
    this.candidate?.secret.fill(0);
    this.candidate = undefined;
  }

  private async runWithRetry(target?: string): Promise<void> {
    try {
      await this.run(target);
      this.retries = 0;
    } catch (error) {
      const passing = codeOf(error) === undefined || ["list_behind", "network"].includes(codeOf(error)!);
      if (passing && !this.abort.signal.aborted && this.retries < 6) {
        const waiting = await this.options.loadJournal() || this.options.trustedList().accountKeyPublicationSuspended;
        if (waiting) this.resumeIn(Math.min(250 * 2 ** this.retries++, 8_000));
      }
      throw error;
    }
  }

  private async run(confirmed?: string): Promise<void> {
    const { account, device } = this.options;
    const saved = await this.options.loadJournal();
    const journal = { ...(saved as Journal | null) };
    if (journal.forked) throw new ProtocolError("fork", "Removal is paused after a verified device list fork");
    if (confirmed && journal.target && confirmed !== journal.target) {
      throw new ProtocolError("removal_pending", "A different device removal is awaiting verification");
    }
    const trusted = this.options.trustedList();
    trusted.requireOpen();
    const target = confirmed ?? journal.target;
    if (!target && !trusted.accountKeyPublicationSuspended) return;
    const socket = await this.options.connect(this.abort.signal);
    const save = async (list: DeviceList) => {
      this.abort.signal.throwIfAborted();
      journal.checkpoint = list.checkpoint();
      await this.options.saveJournal(journal);
    };
    const refresh = async () => {
      const { entries, head } = await socket.devices();
      this.abort.signal.throwIfAborted();
      const current = this.options.trustedList();
      current.requireOpen();
      const list = DeviceList.verify(entries, { account });
      for (const pin of [trusted.checkpoint(), current.checkpoint(), journal.checkpoint]) {
        if (pin) list.acceptCheckpoint(parseCheckpoint(pin));
      }
      if (list.checkRemoteHead(head)) throw new ProtocolError("list_behind", "The relay has not supplied its announced list head");
      for (const entry of list.entriesAfter(current.head?.seq ?? 0)) await this.options.observe(entry);
      return list;
    };

    try {
      for (let attempt = 0; attempt < 8; attempt++) {
        this.abort.signal.throwIfAborted();
        try {
          let list = await refresh();
          if (target && list.requireKnown(target).revokedSeq === undefined) {
            list.requireActive(device.device, "client");
            const cutoff = list.get(target)!.role === "machine" ? this.options.cutoff(target) : [];
            const at = this.now();
            validateCutoff(list, target, at, cutoff, device.device);
            const entry = revokeEntry(list, deviceSigner(device), target, at, cutoff);
            journal.target = target;
            await save(list);
            this.requireCurrent(list);
            await socket.append(entry);
            list = await refresh();
            if (list.get(target)?.revokedSeq === undefined) {
              throw new ProtocolError("list_behind", "The signed revoke is missing from the refreshed list");
            }
          }
          if (!list.accountKeyPublicationSuspended) {
            clearTimeout(this.retryTimer);
            this.forgetCandidate();
            await this.options.saveJournal(null);
            return;
          }
          delete journal.target;
          await save(list);
          // A device that was removed itself cannot make the next key. Another one does.
          if (!list.isActive(device.device) || !await this.rotate(socket, list, refresh)) return;
        } catch (error) {
          if (codeOf(error) === "fork") await this.options.saveJournal({ ...journal, forked: true });
          if (!isConflict(error)) throw error;
        }
      }
      throw new ProtocolError("seq_conflict", "The account list changed while processing device removal");
    } finally {
      socket.close();
    }
  }

  /** Nothing is signed on a list that another entry has replaced meanwhile. */
  private requireCurrent(list: DeviceList): void {
    this.abort.signal.throwIfAborted();
    const current = this.options.trustedList();
    current.requireOpen();
    if ((current.head?.seq ?? 0) > (list.head?.seq ?? 0)) {
      current.acceptCheckpoint(list.checkpoint());
      throw new ProtocolError("seq_conflict", "The verified device list advanced");
    }
    list.acceptCheckpoint(current.checkpoint());
  }

  /** One step towards the next account key. `false` leaves it to the device that began. */
  private async rotate(socket: RemovalSocket, list: DeviceList, refresh: () => Promise<DeviceList>): Promise<boolean> {
    const { account, device } = this.options;
    const signer = deviceSigner(device);
    const newest = list.entries.findLast(entry => entry.op === "key");
    if (newest?.op === "key" && newest.seq > list.revocationSeq) {
      const material = await this.pendingKey(socket, list);
      if (material) {
        for (const recipient of list.recipients({ machines: list.active("machine").map(member => member.device) })) {
          this.requireCurrent(list);
          await socket.grant(buildGrant(material, recipient, device, list));
        }
        const current = await refresh();
        if (current.checkpoint().hash !== list.checkpoint().hash) return true;
        await socket.append(keyActiveEntry(current, signer, material.key, this.now()));
        return true;
      }
      const remaining = newest.at + ABANDONED_AFTER_MS - this.now();
      if (remaining > 0) {
        this.resumeIn(Math.min(remaining, ABANDONED_AFTER_MS));
        return false;
      }
    }
    this.forgetCandidate();
    const key = keyIdOf(newest?.op === "key" ? keyNumber(newest.key) + 1 : 1);
    const material = committedAccountKey(account, newKey(account, { key }));
    const entry = keyEntry(list, signer, key, material.commit, this.now());
    this.candidate = material;
    this.requireCurrent(list);
    await socket.append(entry);
    return true;
  }

  /** The secret of the account key that waits to become active: made here, or granted by the device that made it. */
  private async pendingKey(socket: RemovalSocket, list: DeviceList): Promise<CommittedKey | undefined> {
    const { account, device } = this.options;
    const key = list.currentAccountKey;
    if (key && this.candidate?.key === key && this.candidate.commit === list.accountKeyCommit(key)) return this.candidate;
    for (const raw of await socket.grants()) {
      let material: CommittedKey;
      try {
        material = openGrant(raw, { list, reader: device });
      } catch (error) {
        if (!(error instanceof ProtocolError) || list.frozen || error.code === "list_behind") throw error;
        continue;
      }
      if (material.scope === account && material.key === key) {
        this.forgetCandidate();
        this.candidate = material;
        return material;
      }
      material.secret.fill(0);
    }
    return undefined;
  }
}

const THIS_DEVICE = { text: "这台设备现在不能移除其他设备。请重新登录，或在另一台已登录的设备上移除", retry: false };
const REFUSALS: Readonly<Record<string, { text: string; retry: boolean }>> = {
  fork: { text: "设备列表和上次核对的不一致，已暂停移除。请重新登录后再试", retry: false },
  removal_pending: { text: "另一个设备的移除还在进行，完成后再试", retry: true },
  wrong_account: { text: "这个设备不属于当前账号，没有移除", retry: false },
  unknown_device: { text: "设备列表里没有这个设备，或它已被移除", retry: false },
  cutoff_unrepresentable: { text: "这台机器写入的历史还不能核对，暂时无法移除。连上这台机器后再试", retry: true },
  unavailable: { text: "这台设备的登录还没准备好，没有移除。稍后再试", retry: true },
  not_target: { text: "这是你正在使用的设备。要停用它，请退出登录", retry: false },
  revoked_device: THIS_DEVICE,
  not_client: THIS_DEVICE,
};

/** Says what a removal came to. A failure without a known reason may still have removed the device. */
export async function removalOutcome(run: () => Promise<void>): Promise<DeviceRemovalOutcome> {
  try {
    await run();
    return { kind: "done" };
  } catch (error) {
    const refusal = REFUSALS[codeOf(error) ?? ""];
    return refusal ? { kind: "refused", text: `移除未完成：${refusal.text}`, retry: refusal.retry } : { kind: "uncertain" };
  }
}
