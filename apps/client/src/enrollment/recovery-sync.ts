// L1 recovery key sync slot and recovery readiness calculation.
// Kept strictly separate from local-only device signing keys.

export const recoverySyncSlot = (account: string) => `recovery-sync-v1:${account}`;

export interface RecoverySyncStorage {
  get(slot: string): Promise<string | null>;
  set(slot: string, value: string): Promise<void>;
  delete(slot: string): Promise<void>;
}

export type RecoveryReadiness =
  | "protected_auto"
  | "protected_vault"
  | "multi_device"
  | "single_device_unbacked";

export interface RecoverySyncPort {
  read(account: string): Promise<string | null>;
  save(account: string, recoveryCode: string): Promise<boolean>;
  clear(account: string): Promise<void>;
}

export function recoverySyncStore(storage: RecoverySyncStorage): RecoverySyncPort {
  return {
    async read(account) {
      try {
        const value = await storage.get(recoverySyncSlot(account));
        return value && value.trim() ? value.trim() : null;
      } catch {
        return null;
      }
    },
    async save(account, recoveryCode) {
      try {
        await storage.set(recoverySyncSlot(account), recoveryCode);
        return true;
      } catch {
        // Unsigned builds or unavailable cloud sync degrade gracefully to L2/L3.
        return false;
      }
    },
    async clear(account) {
      try {
        await storage.delete(recoverySyncSlot(account));
      } catch {
        // Best-effort cleanup.
      }
    },
  };
}

export function computeRecoveryReadiness(input: {
  hasSyncedRecovery: boolean;
  hasPassphraseVault: boolean;
  activeClientCount: number;
}): RecoveryReadiness {
  if (input.hasSyncedRecovery) return "protected_auto";
  if (input.hasPassphraseVault) return "protected_vault";
  if (input.activeClientCount >= 2) return "multi_device";
  return "single_device_unbacked";
}

export function shouldShowRecoveryBackupBanner(input: {
  readiness: RecoveryReadiness;
  loaded: boolean;
  localOnly: boolean;
  bannerSnoozed: boolean;
  recoveryConfirmed: boolean;
  threadCount: number;
  activeMachineCount: number;
}): boolean {
  if (!input.loaded || input.localOnly || input.bannerSnoozed || input.recoveryConfirmed) return false;
  if (input.readiness !== "single_device_unbacked") return false;
  return input.threadCount > 0 || input.activeMachineCount > 0;
}
