import {
  accountKey, buildGrant, DeviceList, deviceSigner, entryHash, exportDevice, importDevice, keyActiveEntry, keyEntry,
  openGrant, parseCheckpoint, parseDeviceEntry, parseGrant, prepareFirstDevice, type Checkpoint, type DeviceEntry,
  type DeviceIdentity, type GrantEnvelope, type KeyEntry, type StoredDevice,
} from "@bosun/identity";
import { b64u } from "@bosun/protocol";
import type { FetchDeviceList } from "../identity";
import { EnrollmentFailure, type PendingFirstDevice, type VerifiedEnrollment } from "./adapter";

export interface FirstDeviceBinding {
  readonly userId: string;
  readonly accountId: string | null;
  bind(genesis: string, account: string, signal: AbortSignal): Promise<void>;
}

export interface ProvisioningSocket {
  devices: FetchDeviceList;
  append(entry: DeviceEntry): Promise<void>;
  grant(envelope: GrantEnvelope): Promise<void>;
  close(): void;
}

export interface EnrollmentJournal {
  read(): Promise<string | null>;
  save(value: string): Promise<void>;
  clear(): Promise<void>;
}

type Step = "confirmed" | "bound" | "key_committed" | "granted";
const steps: readonly Step[] = ["confirmed", "bound", "key_committed", "granted"];

interface EnrollmentStage {
  v: 0;
  step: Step;
  userId: string;
  relay: string;
  genesis: string;
  device: StoredDevice;
  commit: KeyEntry;
  committedAt?: Checkpoint;
  grants: GrantEnvelope[];
  /** False when enrolled seamlessly via completeDirectly without a user-confirmed recovery code screen. */
  recoveryConfirmed?: boolean;
}

type Ports<Result extends Pick<VerifiedEnrollment, "close">> = {
  relay: string;
  journal: EnrollmentJournal;
  hasIdentity(): Promise<boolean>;
  /** Removes a leftover identity of another device before the staged one is installed; repeatable, so an
   * interrupted replacement resumes cleanly. */
  settleOldIdentity?(device: string, account: string, signal: AbortSignal): Promise<void>;
  connect(account: string, device: DeviceIdentity, signal: AbortSignal): Promise<ProvisioningSocket>;
  restore(device: DeviceIdentity, checkpoint: Checkpoint, signal: AbortSignal): Promise<Result | null>;
  finish(device: DeviceIdentity, list: DeviceList, signal: AbortSignal, recoveryConfirmed?: boolean): Promise<Result>;
  /** Optional L1 sync hook invoked with the generated recovery code before memory is erased. */
  onRecoveryCode?(account: string, recoveryCode: string): Promise<void> | void;
  now?: () => number;
};

const failed = () => new EnrollmentFailure("failed");
const checkpointOf = (entry: DeviceEntry): Checkpoint => ({
  account: entry.account, seq: entry.seq, hash: b64u(entryHash(entry)),
});

function erase(device: DeviceIdentity) {
  device.sign.seed.fill(0);
  device.box.secretKey.fill(0);
}

/** Runs the first-device protocol. The journal is one atomic platform credential. */
export function firstDevice<Result extends Pick<VerifiedEnrollment, "close">>(ports: Ports<Result>) {
  const now = ports.now ?? Date.now;
  let tail = Promise.resolve();

  function serialize<T>(work: () => Promise<T>): Promise<T> {
    const result = tail.then(work);
    tail = result.then(() => {}, () => {});
    return result;
  }

  async function read(): Promise<EnrollmentStage | null> {
    const raw = await ports.journal.read();
    if (raw === null) return null;
    const stage = JSON.parse(raw) as EnrollmentStage;
    if (stage.v !== 0 || stage.relay !== ports.relay || !steps.includes(stage.step) ||
        typeof stage.userId !== "string" || !stage.userId || typeof stage.genesis !== "string" ||
        !Array.isArray(stage.grants) || stage.grants.length !== 2) throw failed();
    return stage;
  }

  async function clear(verified: Result) {
    try {
      await ports.journal.clear();
      return verified;
    } catch (error) {
      verified.close();
      throw error;
    }
  }

  async function complete(stage: EnrollmentStage, binding: FirstDeviceBinding | undefined, signal: AbortSignal) {
    signal.throwIfAborted();
    const genesis = parseDeviceEntry(JSON.parse(stage.genesis));
    const stagedList = DeviceList.verify([genesis, stage.commit], { account: genesis.account });
    const device = importDevice(stage.device);
    let socket: ProvisioningSocket | undefined;
    try {
      const member = stagedList.requireActive(device.device, "client");
      if (device.role !== "client" || b64u(member.box) !== b64u(device.box.publicKey) ||
          stage.commit.author !== device.device || stage.commit.key !== "k1") throw failed();
      const grants = stage.grants.map(parseGrant);
      const local = grants.find(grant => grant.to === device.device);
      const escrow = grants.find(grant => grant.to === genesis.account);
      if (!local || !escrow || grants.some(grant => grant.account !== genesis.account ||
          grant.scope !== genesis.account || grant.key !== "k1" || grant.author !== device.device ||
          grant.commit !== stage.commit.commit)) throw failed();
      openGrant(local, { list: stagedList, reader: device }).secret.fill(0);

      async function advance(step: Step, committedAt = stage.committedAt) {
        signal.throwIfAborted();
        await ports.journal.save(JSON.stringify({ ...stage, step, committedAt }));
        stage.step = step;
        if (committedAt) stage.committedAt = committedAt;
      }

      if (binding && (binding.userId !== stage.userId ||
          (binding.accountId !== null && binding.accountId !== genesis.account))) {
        throw new EnrollmentFailure("different_account");
      }
      const needsCheckpoint = stage.step === "key_committed" || stage.step === "granted";
      const committedAt = needsCheckpoint ? parseCheckpoint(stage.committedAt) : undefined;
      if (committedAt && committedAt.account !== genesis.account) throw failed();
      if (stage.step === "confirmed") {
        if (!binding) throw failed();
        await binding.bind(stage.genesis, genesis.account, signal);
        await advance("bound");
      }

      signal.throwIfAborted();
      // A competing first device may win the server binding. Only its winner
      // can retire the previous local identity or reserve an empty store.
      await ports.settleOldIdentity?.(device.device, genesis.account, signal);
      if (stage.step === "granted" && committedAt) {
        const installed = await ports.restore(device, committedAt, signal);
        if (installed) return await clear(installed);
      }

      signal.throwIfAborted();
      socket = await ports.connect(genesis.account, device, signal);
      const remote = await socket.devices(genesis.account, 0);
      const list = DeviceList.verify(remote.entries, { account: genesis.account, trusted: checkpointOf(genesis) });
      if (list.checkRemoteHead(remote.head)) throw failed();
      list.requireActive(device.device, "client");
      if (committedAt) list.checkTrusted(committedAt);
      let committed = list.entries.find((entry): entry is KeyEntry => entry.op === "key" && entry.key === "k1");
      if (committed && (committed.commit !== stage.commit.commit || list.currentAccountKey !== "k1")) throw failed();

      // Reconcile a lost key append acknowledgement against the signed list before replaying it.
      // A concurrent recovery add may have moved the head. Keep the original key commitment.
      if (!committed) {
        if (stage.step !== "bound") throw failed();
        committed = list.entries.length === 1 ? stage.commit :
          keyEntry(list, deviceSigner(device), "k1", stage.commit.commit, stage.commit.at);
        await socket.append(committed);
        list.append(committed);
      }
      if (stage.step === "bound") await advance("key_committed", checkpointOf(committed));
      if (list.activeAccountKey === undefined) {
        if (stage.step === "key_committed") {
          await socket.grant(local);
          await socket.grant(escrow);
        }
        // If a recovery client joined during provisioning, cover it before signing activation.
        const additional = list.active().filter(peer => peer.device !== device.device);
        if (additional.length) {
          const material = openGrant(local, { list: stagedList, reader: device });
          let missing: GrantEnvelope[];
          try {
            missing = additional.map(peer => buildGrant(material, { id: peer.device, box: peer.box }, device, list));
          } finally {
            material.secret.fill(0);
          }
          for (const grant of missing) await socket.grant(grant);
        }
        if (stage.step === "key_committed") await advance("granted");
        const active = keyActiveEntry(list, deviceSigner(device), "k1", now());
        list.append(active); // Reject a locally superseded key before submitting it.
        await socket.append(active);
      }
      if (list.activeAccountKey !== "k1" || list.accountKeyPublicationSuspended) throw failed();
      if (stage.step === "key_committed") await advance("granted");
      signal.throwIfAborted();
      return await clear(await ports.finish(device, list, signal, stage.recoveryConfirmed !== false));
    } finally {
      socket?.close();
      erase(device);
    }
  }

  return {
    resume(signal: AbortSignal): Promise<Result | null> {
      return serialize(async () => {
        const stage = await read();
        if (!stage) return null;
        if ((stage.step === "confirmed" || stage.step === "bound") && await ports.hasIdentity()) {
          throw new EnrollmentFailure("replacement_pending");
        }
        return stage.step === "confirmed" ? null : complete(stage, undefined, signal);
      });
    },
    resumeWith(binding: FirstDeviceBinding, signal: AbortSignal): Promise<Result | null> {
      return serialize(async () => {
        const stage = await read();
        if (!stage) return null;
        signal.throwIfAborted();
        if (stage.step === "confirmed" && binding.userId === stage.userId && binding.accountId !== null) {
          const genesis = parseDeviceEntry(JSON.parse(stage.genesis));
          if (binding.accountId !== genesis.account) {
            // A different device won the race before this journal reached binding.
            await ports.journal.clear();
            return null;
          }
        }
        return complete(stage, binding, signal);
      });
    },
    prepare(binding: FirstDeviceBinding, signal: AbortSignal): Omit<PendingFirstDevice, "confirm"> & {
      confirm(group: string, signal: AbortSignal): Promise<Result>;
    } {
      signal.throwIfAborted();
      if (binding.accountId !== null) throw failed();
      const first = prepareFirstDevice(now());
      first.keys.root.seed.fill(0);
      first.keys.rbox.secretKey.fill(0);
      let rawCode = first.recoveryCode;
      let groups: string[] | undefined = rawCode.split("-");
      first.recoveryCode = "";
      let closed = false;
      function close() {
        closed = true;
        rawCode = "";
        groups = undefined;
        erase(first.device);
      }
      return {
        challengeGroup: first.confirmationGroup,
        revealRecoveryCode() {
          const revealed = groups ?? [];
          groups = undefined;
          return revealed;
        },
        close,
        confirm(group, abort) {
          return serialize(async () => {
            abort.throwIfAborted();
            if (closed) throw failed();
            if (!first.confirmGroup(group)) throw new EnrollmentFailure("recovery_group");
            try {
              if (await read()) throw failed();
              // Another identity on this device is replaced only after the new journal is durable.
              const replacing = await ports.hasIdentity();
              if (replacing && !ports.settleOldIdentity) throw failed();
              abort.throwIfAborted();
              if (closed) throw failed();
              if (rawCode) await ports.onRecoveryCode?.(first.genesis.account, rawCode);
              const genesis = JSON.stringify(first.genesis);
              const list = DeviceList.verify([first.genesis], { account: first.genesis.account });
              const { material, entry, grants } = accountKey({ list, author: first.device, at: now() });
              material.secret.fill(0);
              const stage: EnrollmentStage = {
                v: 0, step: "confirmed", userId: binding.userId, relay: ports.relay, genesis,
                device: exportDevice(first.device), commit: entry, grants,
              };
              await ports.journal.save(JSON.stringify(stage));
              return await complete(stage, binding, abort);
            } finally {
              close();
            }
          });
        },
      };
    },
    /** Seamless first-device enrollment without mandatory recovery-code confirmation exam. */
    completeDirectly(
      binding: FirstDeviceBinding,
      signal: AbortSignal,
      options?: {
        allowReplace?: boolean;
        onBound?: (account: string, recoveryCode: string, signal: AbortSignal) => Promise<void>;
      },
    ): Promise<Result> {
      return serialize(async () => {
        signal.throwIfAborted();
        if (binding.accountId !== null) throw failed();
        if (await read()) throw failed();
        // Seamless auto-completion only replaces an existing local identity when explicitly permitted.
        const replacing = await ports.hasIdentity();
        if (replacing && (!options?.allowReplace || !ports.settleOldIdentity)) throw new EnrollmentFailure("different_account");
        const first = prepareFirstDevice(now());
        first.keys.root.seed.fill(0);
        first.keys.rbox.secretKey.fill(0);
        const rawCode = first.recoveryCode;
        first.recoveryCode = "";
        try {
          signal.throwIfAborted();
          await ports.onRecoveryCode?.(first.genesis.account, rawCode);
          const genesis = JSON.stringify(first.genesis);
          const list = DeviceList.verify([first.genesis], { account: first.genesis.account });
          const { material, entry, grants } = accountKey({ list, author: first.device, at: now() });
          material.secret.fill(0);
          const stage: EnrollmentStage = {
            v: 0, step: "confirmed", userId: binding.userId, relay: ports.relay, genesis,
            device: exportDevice(first.device), commit: entry, grants, recoveryConfirmed: false,
          };
          await ports.journal.save(JSON.stringify(stage));
          const wrappedBinding: FirstDeviceBinding = options?.onBound
            ? {
                userId: binding.userId,
                accountId: binding.accountId,
                async bind(genesisJson, account, abort) {
                  await binding.bind(genesisJson, account, abort);
                  await options.onBound!(account, rawCode, abort);
                },
              }
            : binding;
          return await complete(stage, wrappedBinding, signal);
        } finally {
          erase(first.device);
        }
      });
    },
  };
}
