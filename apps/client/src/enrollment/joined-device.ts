import {
  accountKey, accountSigner, addEntry, buildGrant, createDevice, DeviceList, deviceSigner, exportDevice, importDevice,
  joinRequest, keyActiveEntry, openGrant, RecoveryHistory, restoreAccount, verifyRecoveryKeys,
  type Checkpoint, type CommittedKey, type DeviceIdentity, type GrantReader,
} from "@bosun/identity";
import { b64u, ProtocolError } from "@bosun/protocol";
import { EnrollmentFailure } from "./adapter";
import type { EnrollmentSocket, provisioningRelay } from "./provisioning-relay";

export type EnrollmentRelay = ReturnType<typeof provisioningRelay>;
type DeviceVault = {
  get(slot: string): Promise<string | null>;
  set(slot: string, value: string): Promise<void>;
};

export const joinedSlot = (account: string) => `pending-enrollment-${account}`;

export async function stagedJoiner(vault: DeviceVault, relay: string, account: string): Promise<DeviceIdentity> {
  const slot = joinedSlot(account);
  const saved = await vault.get(slot);
  if (saved !== null) {
    const stage = JSON.parse(saved);
    if (stage.relay !== relay || stage.account !== account) throw new EnrollmentFailure("different_account");
    const device = importDevice(stage.device);
    if (device.role !== "client") throw new EnrollmentFailure("failed");
    return device;
  }
  const device = createDevice("client");
  try {
    await vault.set(slot, JSON.stringify({ relay, account, device: exportDevice(device) }));
    return device;
  } catch (error) {
    device.sign.seed.fill(0);
    device.box.secretKey.fill(0);
    throw error;
  }
}

export async function verifiedList(socket: EnrollmentSocket, account: string, trusted?: Checkpoint): Promise<DeviceList> {
  const page = await socket.devices(account, 0);
  const list = DeviceList.verify(page.entries, { account, trusted: trusted ?? null });
  if (!list.head || list.checkRemoteHead(page.head)) throw new EnrollmentFailure("failed");
  return list;
}

function requireAccountKey(list: DeviceList, materials: readonly CommittedKey[]) {
  const active = list.activeAccountKey;
  if (!active || !materials.some(key => key.scope === list.account && key.key === active)) {
    throw new ProtocolError("missing_key", "Enrollment requires the verified active account key");
  }
}

export function eraseMaterials(materials: readonly CommittedKey[]): void {
  for (const material of materials) material.secret.fill(0);
}

async function readKeys(
  socket: EnrollmentSocket, list: DeviceList, reader: GrantReader, recoveryHistory?: RecoveryHistory, allowInitialEmpty = false,
): Promise<{ materials: CommittedKey[]; grantCursor: number }> {
  const materials = new Map<string, CommittedKey>();
  let skippedUnverifiable = false;
  try {
    const entries = await socket.grants();
    for (const grant of entries) {
      let key: CommittedKey;
      try { key = openGrant(grant, { list, reader, ...(recoveryHistory && { recoveryHistory }) }); }
      catch (error) {
        if (!(error instanceof ProtocolError) || list.frozen || error.code === "list_behind" || error.code === "recovery_integrity") throw error;
        // An unverifiable grant is unusable. Another sealer may have supplied this key.
        skippedUnverifiable = true;
        continue;
      }
      const id = `${key.scope}:${key.key}`;
      const prior = materials.get(id);
      if (prior) {
        key.secret.fill(0);
        if (prior.commit !== key.commit || prior.fromEpoch !== key.fromEpoch) {
          throw new ProtocolError("key_conflict", "Conflicting enrollment grants");
        }
      } else materials.set(id, key);
    }
    const result = [...materials.values()];
    if (!allowInitialEmpty || list.entries.some(entry => entry.op === "key")) {
      requireAccountKey(list, result);
    }
    return { materials: result, grantCursor: skippedUnverifiable ? 0 : (socket.lastGrantCursor?.() ?? 0) };
  } catch (error) {
    eraseMaterials([...materials.values()]);
    throw error;
  }
}

export async function joinedKeysWithCursorFromSocket(
  socket: EnrollmentSocket, list: DeviceList, device: DeviceIdentity,
): Promise<{ materials: CommittedKey[]; grantCursor: number }> {
  requireJoinedDevice(list, device);
  return await readKeys(socket, list, device);
}

export async function joinedKeysFromSocket(
  socket: EnrollmentSocket, list: DeviceList, device: DeviceIdentity,
): Promise<CommittedKey[]> {
  return (await joinedKeysWithCursorFromSocket(socket, list, device)).materials;
}

export async function joinedKeys(
  relay: EnrollmentRelay, list: DeviceList, device: DeviceIdentity, signal: AbortSignal,
): Promise<CommittedKey[]> {
  requireJoinedDevice(list, device);
  const socket = await relay.connect(list.account, device, signal);
  try { return (await readKeys(socket, list, device)).materials; }
  finally { socket.close(); }
}

export function requireJoinedDevice(list: DeviceList, device: DeviceIdentity): void {
  const member = list.requireActive(device.device, "client");
  if (b64u(member.sign) !== b64u(device.sign.publicKey) || b64u(member.box) !== b64u(device.box.publicKey)) {
    throw new ProtocolError("wrong_device_key", "Enrollment device keys differ from the signed list");
  }
}

/** Recover the existing account and re-seal its escrowed keys so later signed sessions can read them. */
export async function recoverJoinedDevice(
  relay: EnrollmentRelay, account: string, device: DeviceIdentity, code: string, signal: AbortSignal,
): Promise<{ list: DeviceList; materials: CommittedKey[] }> {
  let root: ReturnType<typeof restoreAccount>;
  try { root = restoreAccount(code, account); }
  catch (error) {
    if (error instanceof ProtocolError && error.code === "recovery_upgrade_required") throw new EnrollmentFailure("recovery_upgrade_required");
    throw new EnrollmentFailure("invalid_recovery");
  }
  try {
    if (root.account !== account) throw new EnrollmentFailure("invalid_recovery");
    let checkpoint: Checkpoint | undefined;
    for (let i = 0; i < 4; i++) {
      let recovery: EnrollmentSocket;
      try { recovery = await relay.connect(account, root, signal); }
      catch (error) {
        if (error instanceof ProtocolError) {
          if (error.code === "recovery_upgrade_required") throw new EnrollmentFailure("recovery_upgrade_required");
          if (error.code === "unauthorized" || error.code === "stale_recovery_generation") throw new EnrollmentFailure("invalid_recovery");
        }
        throw error;
      }
      let escrow: CommittedKey[] = [];
      let history: RecoveryHistory | undefined;
      try {
        const list = await verifiedList(recovery, account, checkpoint);
        verifyRecoveryKeys(list, root, recovery.recoveryGeneration ?? 0);
        if (root.recoveryVersion === 1) history = new RecoveryHistory(list, root, recovery.recoveryGeneration);
        // Self-heal an interrupted first-device signup that stored genesis (or uncommitted k1) before activating k1.
        const needsInitialKey = list.activeAccountKey === undefined;
        // Verify usable escrow before committing a recovery add. Duplicate retries reuse the exact prior device.
        escrow = (await readKeys(recovery, list, root, history, needsInitialKey)).materials;
        if (!list.get(device.device)) {
          const entry = addEntry(list, accountSigner(root), joinRequest(device, account), Date.now());
          signal.throwIfAborted();
          try { await recovery.append(entry); }
          catch (error) {
            if (!(error instanceof ProtocolError) || error.code !== "seq_conflict") throw error;
            checkpoint = list.checkpoint();
            continue;
          }
          list.append(entry);
        }
        requireJoinedDevice(list, device);
        const enrolled = await relay.connect(account, device, signal);
        try {
          const current = await verifiedList(enrolled, account, list.checkpoint());
          requireJoinedDevice(current, device);
          if (current.activeAccountKey === undefined) {
            const committedK1 = current.entries.find(entry => entry.op === "key" && entry.key === "k1");
            const existingK1 = escrow.find(m => m.scope === current.account && m.key === "k1");
            if (committedK1 && existingK1) {
              // Recovery retry after k1 was appended and escrowed, before key_active landed.
              for (const peer of current.active()) {
                signal.throwIfAborted();
                await enrolled.grant(buildGrant(existingK1, { id: peer.device, box: peer.box }, device, current));
              }
              const active = keyActiveEntry(current, deviceSigner(device), "k1", Date.now());
              await enrolled.append(active);
              current.append(active);
            } else if (!current.entries.some(entry => entry.op === "key")) {
              const initial = accountKey({ list: current, author: device, at: Date.now() });
              try {
                await enrolled.append(initial.entry);
                current.append(initial.entry);
                for (const grant of initial.grants) {
                  signal.throwIfAborted();
                  await enrolled.grant(grant);
                }
                const active = keyActiveEntry(current, deviceSigner(device), initial.material.key, Date.now());
                await enrolled.append(active);
                current.append(active);
              } finally {
                initial.material.secret.fill(0);
              }
            } else {
              requireAccountKey(current, escrow);
            }
          } else {
            requireAccountKey(current, escrow);
            for (const material of escrow) {
              signal.throwIfAborted();
              await enrolled.grant(buildGrant(material, { id: device.device, box: device.box.publicKey }, device, current));
            }
          }
          // Read the durable recipient copies back. An acknowledgement alone is not proof of recoverable keys.
          return { list: current, materials: await joinedKeys(relay, current, device, signal) };
        } finally { enrolled.close(); }
      } catch (error) {
        if (error instanceof ProtocolError && error.code === "stale_recovery_generation") throw new EnrollmentFailure("invalid_recovery");
        throw error;
      } finally {
        history?.close();
        eraseMaterials(escrow);
        recovery.close();
      }
    }
    throw new EnrollmentFailure("failed");
  } finally {
    root.root.seed.fill(0);
    root.rbox.secretKey.fill(0);
  }
}
