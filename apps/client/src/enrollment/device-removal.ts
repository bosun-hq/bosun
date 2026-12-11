import {
  buildCommand, buildGrant, openCommand, committedAccountKey, DeviceList, deviceSigner, keyActiveEntry, keyEntry, keyIdOf, keyNumber,
  newKey, openGrant, parseCheckpoint, parseDeviceEntry, revokeEntry,
  type Checkpoint, type CommittedKey, type CutoffItem, type DeviceEntry, type DeviceIdentity,
} from "@bosun/identity";
import {
  b64u, checkMachineSettingsDeadline, commandDigest, fromB64u, MACHINE_SETTINGS_TTL_MS,
  parseMachineSettingsCommand, ProtocolError, type CommandEnvelope,
} from "@bosun/protocol";
import type { EnrollmentSocket } from "./provisioning-relay";

export const removalJournalSlot = (account: string, device: string) => `device-removal-v0-${account}-${device}`;

export interface RemovalTarget { account: string; device: string }
export interface RemovalResult { revokedSeq: number; rotation: "pending" | "complete" }
export type MachineRemovalResult = ({ kind: "revoked" } & RemovalResult) | { kind: "pending" };

type MachineIntent = { envelope: CommandEnvelope; digest: string; checkpoint: Checkpoint };

interface Journal {
  checkpoint?: Checkpoint;
  forked?: boolean;
  target?: string;
  machineIntent?: MachineIntent;
  obligation?: number;
  candidate?: { key: string; secret: string };
}

export interface DeviceRemovalOptions {
  account: string;
  device: DeviceIdentity;
  trustedList(): DeviceList;
  connect(signal: AbortSignal): Promise<EnrollmentSocket>;
  vault: { get(slot: string): Promise<string | null>; set(slot: string, value: string): Promise<void>; delete(slot: string): Promise<void> };
  cutoff<T>(writer: string, sign: (cutoff: CutoffItem[]) => T): Promise<T>;
  observe(entry: DeviceEntry): Promise<void>;
  now?: () => number;
}

const abandonedAfter = 10 * 60 * 1000;
const cutoffError = () => new ProtocolError("cutoff_unrepresentable", "The verified history does not fit in the device removal cutoff");

function validateCutoff(list: DeviceList, target: string, at: number, cutoff: CutoffItem[], author: string) {
  // Validate the unsigned shape and full wire size before using the signing key.
  const head = list.checkpoint();
  const draft = {
    v: 0, t: "dev", account: list.account, seq: head.seq + 1, prev: head.hash,
    op: "revoke", device: target, author, at, sig: b64u(new Uint8Array(64)),
    cutoff: [...cutoff].sort((a, b) => a.thread < b.thread ? -1 : a.thread > b.thread ? 1 : 0),
  };
  try { parseDeviceEntry(draft); }
  catch { throw cutoffError(); }
  if (new TextEncoder().encode(JSON.stringify(draft)).length > 1024 * 1024) throw cutoffError();
}

const conflict = (error: unknown) => error instanceof ProtocolError &&
  ["seq_conflict", "prev_mismatch", "superseded", "revoked_device", "stale_recovery_generation"].includes(error.code);

/** Owns one enrollment's serialized removal and rotation work. */
export class DeviceRemoval {
  private tail: Promise<unknown> = Promise.resolve();
  private readonly abort = new AbortController();
  private retryCount = 0;
  private readonly slot: string;
  private readonly now: () => number;
  private retryTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly options: DeviceRemovalOptions) {
    this.slot = removalJournalSlot(options.account, options.device.device);
    this.now = options.now ?? Date.now;
  }

  remove(target: RemovalTarget, options?: { requireOtherActiveClient?: boolean }): Promise<RemovalResult> {
    return this.enqueue(async () => {
      const result = await this.runWithRetry(target, undefined, options?.requireOtherActiveClient === true);
      if (!result) throw new ProtocolError("list_behind", "The removal has yet to be verified");
      return result;
    });
  }

  removeMachine(machine: string): Promise<MachineRemovalResult> {
    return this.enqueue(async () => {
      const { account, device, vault } = this.options;
      const list = this.options.trustedList();
      if (list.account !== account) throw new ProtocolError("wrong_account", "Machine belongs to another account");
      list.requireOpen();
      list.requireActive(device.device, "client");
      if (list.get(machine)?.role !== "machine") throw new ProtocolError("not_target", "No such machine in the verified list");
      const operation = parseMachineSettingsCommand({ op: "machine_remove", machine, expiresAt: this.now() + MACHINE_SETTINGS_TTL_MS });
      const checkpoint = list.checkpoint();
      const envelope = buildCommand({
        list, from: device, to: device.device, id: `cmd_${b64u(crypto.getRandomValues(new Uint8Array(24)))}`, body: operation,
      });
      const intent = { envelope, digest: commandDigest(operation), checkpoint };
      try {
        const revoked = await this.runWithRetry({ account, device: machine }, intent);
        if (revoked) return { kind: "revoked", ...revoked };
      } catch (error) {
        const revokedSeq = this.options.trustedList().get(machine)?.revokedSeq;
        if (revokedSeq !== undefined) return { kind: "revoked", revokedSeq, rotation: "pending" };
        const raw = await vault.get(this.slot);
        const journal: Journal | null = raw === null ? null : JSON.parse(raw);
        if (journal?.target !== machine || !journal.machineIntent ||
            (error instanceof ProtocolError && error.code !== "list_behind" && error.code !== "seq_conflict")) throw error;
        return { kind: "pending" };
      }
      return { kind: "pending" };
    });
  }

  private machineIntent(intent: MachineIntent, list: DeviceList, target: string) {
    const { account, device } = this.options;
    const opened = openCommand(intent.envelope, { list, me: device });
    const parsed = parseMachineSettingsCommand(opened.body);
    const checkpoint = parseCheckpoint(opened.body.ckpt);
    if (parsed.op !== "machine_remove" || checkpoint.account !== account || opened.sender.device !== device.device ||
        checkpoint.seq !== intent.checkpoint.seq || checkpoint.hash !== intent.checkpoint.hash ||
        checkpoint.account !== intent.checkpoint.account || parsed.machine !== target || commandDigest(parsed) !== intent.digest) {
      throw new ProtocolError("invalid", "Invalid signed machine removal intent");
    }
    if (list.get(target)?.role !== "machine") throw new ProtocolError("not_target", "No such machine in the verified list");
    return parsed;
  }

  resume(): Promise<RemovalResult | undefined> { return this.enqueue(() => this.runWithRetry()); }

  async close(): Promise<void> {
    this.abort.abort();
    clearTimeout(this.retryTimer);
    await this.tail;
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const task = this.tail.then(() => {
      this.abort.signal.throwIfAborted();
      return work();
    });
    this.tail = task.catch(() => {});
    return task;
  }

  private async runWithRetry(confirmed?: RemovalTarget, intent?: MachineIntent, requireOtherActiveClient = false): Promise<RemovalResult | undefined> {
    try {
      const result = await this.run(confirmed, intent, requireOtherActiveClient);
      this.retryCount = 0;
      return result;
    } catch (error) {
      const transient = !(error instanceof ProtocolError) || error.code === "list_behind";
      if (transient && !this.abort.signal.aborted && this.retryCount < 6) {
        const journal = await this.options.vault.get(this.slot);
        if (journal !== null || this.options.trustedList().accountKeyPublicationSuspended) {
          this.scheduleResume(Math.min(250 * 2 ** this.retryCount++, 8_000));
        }
      }
      throw error;
    }
  }

  private scheduleResume(delay: number): void {
    if (this.abort.signal.aborted) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => { void this.resume().catch(() => {}); }, delay);
  }

  private async run(confirmed?: RemovalTarget, intent?: MachineIntent, requireOtherActiveClient = false): Promise<RemovalResult | undefined> {
    const { account, device, vault } = this.options;
    if (confirmed && confirmed.account !== account) throw new ProtocolError("wrong_account", "Removal confirmation belongs to another account");
    const raw = await vault.get(this.slot);
    const journal: Journal = raw === null ? {} : JSON.parse(raw);
    if (journal.forked) throw new ProtocolError("fork", "Removal is paused after a verified device list fork");
    if (confirmed && journal.target && confirmed.device !== journal.target) {
      throw new ProtocolError("removal_pending", "A different device removal is awaiting verification");
    }
    const signer = deviceSigner(device);
    const trusted = this.options.trustedList();
    trusted.requireOpen();
    if (trusted.account !== account) throw new ProtocolError("wrong_account", "Device list belongs to another account");
    if (!confirmed && !journal.target && !trusted.accountKeyPublicationSuspended && !journal.obligation) return;
    const target = confirmed?.device ?? journal.target;
    if (intent && !journal.machineIntent && target) {
      const command = this.machineIntent(intent, trusted, target);
      checkMachineSettingsDeadline(command.expiresAt, this.now());
      journal.machineIntent = intent;
    }
    const socket = await this.options.connect(this.abort.signal);
    const save = async (list: DeviceList) => {
      this.abort.signal.throwIfAborted();
      journal.checkpoint = list.checkpoint();
      await vault.set(this.slot, JSON.stringify(journal));
    };
    const refresh = async () => {
      const page = await socket.devices(account, 0);
      this.abort.signal.throwIfAborted();
      const current = this.options.trustedList();
      current.requireOpen();
      const list = DeviceList.verify(page.entries, { account });
      for (const pin of [trusted.checkpoint(), current.checkpoint(), journal.checkpoint]) {
        if (!pin) continue;
        const checkpoint = parseCheckpoint(pin);
        if (checkpoint.account !== account) throw new ProtocolError("wrong_account", "Removal checkpoint belongs to another account");
        try { list.acceptCheckpoint(checkpoint); }
        catch (error) {
          if (error instanceof ProtocolError && error.code === "fork") journal.checkpoint = checkpoint;
          throw error;
        }
      }
      if (list.checkRemoteHead(page.head)) throw new ProtocolError("list_behind", "The relay has not supplied its announced list head");
      for (const entry of list.entriesAfter(current.head?.seq ?? 0)) {
        this.abort.signal.throwIfAborted();
        await this.options.observe(entry);
      }
      return list;
    };

    try {
      for (let attempt = 0; attempt < 8; attempt++) {
        this.abort.signal.throwIfAborted();
        try {
          let list = await refresh();
          let revokedSeq = target ? list.requireKnown(target).revokedSeq : undefined;
          if (target && revokedSeq === undefined) {
            list.requireActive(device.device, "client");
            if (requireOtherActiveClient && target === device.device &&
                !list.active("client").some(member => member.device !== device.device)) {
              throw new ProtocolError("last_active_client", "Cannot self-revoke the last active client device");
            }
            const command = journal.machineIntent && this.machineIntent(journal.machineIntent, list, target);
            const checkDeadline = () => {
              if (command) checkMachineSettingsDeadline(command.expiresAt, this.now());
            };
            if (command) {
              try { checkDeadline(); }
              catch (error) {
                delete journal.target;
                delete journal.machineIntent;
                await save(list);
                throw error;
              }
              journal.target = target;
              await save(list);
            }
            const sign = (cutoff: CutoffItem[]) => {
              this.requireCurrent(list);
              checkDeadline();
              const at = this.now();
              validateCutoff(list, target, at, cutoff, device.device);
              return revokeEntry(list, signer, target, at, cutoff);
            };
            const entry = list.get(target)?.role === "machine" ? await this.options.cutoff(target, sign) : sign([]);
            journal.target = target;
            await save(list);
            this.requireCurrent(list);
            checkDeadline();
            await socket.append(entry);
            if (target === device.device) {
              // The relay closes all of this device's sockets after the durable append receipt.
              list.append(entry);
              journal.obligation = entry.seq;
              delete journal.target;
              await save(list);
              await this.options.observe(entry);
              return { revokedSeq: entry.seq, rotation: "pending" };
            }
            list = await refresh();
            revokedSeq = list.get(target)?.revokedSeq;
            if (revokedSeq === undefined) throw new ProtocolError("list_behind", "The signed revoke is missing from the refreshed list");
          }

          if (list.accountKeyPublicationSuspended) journal.obligation = list.revocationSeq;
          const obligation = journal.obligation;
          if (!list.accountKeyPublicationSuspended) {
            this.abort.signal.throwIfAborted();
            clearTimeout(this.retryTimer);
            if (raw !== null || journal.target || obligation) await vault.delete(this.slot);
            const seq = revokedSeq ?? obligation;
            return seq === undefined ? undefined : { revokedSeq: seq, rotation: "complete" };
          }
          delete journal.target;
          delete journal.machineIntent;
          await save(list);
          if (!list.isActive(device.device)) return { revokedSeq: revokedSeq ?? list.revocationSeq, rotation: "pending" };
          list.requireActive(device.device, "client");
          if (!await this.rotate(socket, list, journal, save, refresh)) {
            return { revokedSeq: revokedSeq ?? list.revocationSeq, rotation: "pending" };
          }
          // Resolve only against a signed activation read from the relay.
        } catch (error) {
          if (error instanceof ProtocolError && error.code === "fork") {
            journal.forked = true;
            await vault.set(this.slot, JSON.stringify(journal));
          }
          if (!conflict(error)) throw error;
        }
      }
      throw new ProtocolError("seq_conflict", "The account list changed while processing device removal");
    } finally {
      socket.close();
    }
  }

  private requireCurrent(list: DeviceList): void {
    this.abort.signal.throwIfAborted();
    const current = this.options.trustedList();
    current.requireOpen();
    if (current.account !== list.account) throw new ProtocolError("wrong_account", "Device list belongs to another account");
    if ((current.head?.seq ?? 0) > (list.head?.seq ?? 0)) {
      current.acceptCheckpoint(list.checkpoint());
      throw new ProtocolError("seq_conflict", "The verified device list advanced");
    }
    list.acceptCheckpoint(current.checkpoint());
  }

  private async rotate(
    socket: EnrollmentSocket, list: DeviceList, journal: Journal,
    save: (list: DeviceList) => Promise<void>, refresh: () => Promise<DeviceList>,
  ): Promise<boolean> {
    const { account, device } = this.options;
    const newest = list.entries.findLast(entry => entry.op === "key");
    const signer = deviceSigner(device);
    if (newest?.op === "key" && newest.seq > list.revocationSeq) {
      const material = await this.pendingMaterial(socket, list, journal);
      if (material) {
        try {
          const machines = list.active("machine").map(member => member.device);
          for (const recipient of list.recipients({ machines })) {
            this.requireCurrent(list);
            await socket.grant(buildGrant(material, recipient, device, list));
          }
          const current = await refresh();
          if (current.checkpoint().hash !== list.checkpoint().hash) return true;
          this.requireCurrent(current);
          await socket.append(keyActiveEntry(current, signer, material.key, this.now()));
          return true;
        } finally {
          material.secret.fill(0);
        }
      }
      const remaining = newest.at + abandonedAfter - this.now();
      if (remaining > 0) {
        this.abort.signal.throwIfAborted();
        this.scheduleResume(Math.min(remaining, abandonedAfter));
        return false;
      }
    }

    const next = keyIdOf(newest?.op === "key" ? keyNumber(newest.key) + 1 : 1);
    const material = newKey(account, { key: next });
    try {
      const entry = keyEntry(list, signer, next, committedAccountKey(account, material).commit, this.now());
      journal.candidate = { key: next, secret: b64u(material.secret) };
      await save(list);
      this.requireCurrent(list);
      await socket.append(entry);
      return true;
    } finally {
      material.secret.fill(0);
    }
  }

  private async pendingMaterial(socket: EnrollmentSocket, list: DeviceList, journal: Journal): Promise<CommittedKey | undefined> {
    const { account, device } = this.options;
    const candidate = journal.candidate;
    if (candidate && candidate.key === list.currentAccountKey) {
      const secret = fromB64u(candidate.secret);
      const committed = committedAccountKey(account, { scope: account, key: candidate.key, fromEpoch: 0, secret });
      if (secret.length === 32 && committed.commit === list.accountKeyCommit(candidate.key)) return committed;
      secret.fill(0);
    }
    for (const raw of await socket.grants()) {
      let material: CommittedKey;
      try { material = openGrant(raw, { list, reader: device }); }
      catch (error) {
        if (!(error instanceof ProtocolError) || list.frozen || error.code === "list_behind") throw error;
        continue;
      }
      if (material.scope === account && material.key === list.currentAccountKey) return material;
      material.secret.fill(0);
    }
    return undefined;
  }
}
