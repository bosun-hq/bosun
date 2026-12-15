// Pure mapping from verified account facts to what the account page shows. No signals, no native modules.
import type { AccountDetails, AccountProfile, SignOutOptions } from "../../enrollment/account";
import { removalOutcome } from "../../enrollment/removal-outcome";
import { hasOwnName } from "../../data/machine-name";
import { normalizeMachineName } from "../../data/machine-settings";
import type { ConnectionState, Machine } from "../../data/types";
import type { DeviceRosterEntry } from "../../identity";
import { shortDate } from "./short-date";
import type { SettingsAccount, SettingsDevice } from "./account-types";

export { shortDate };

/** `us***@example.test`. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at < 1) return email;
  const local = email.slice(0, at);
  return `${local.slice(0, Math.min(2, local.length))}***${email.slice(at)}`;
}

const thisDevice: Record<string, string> = { macos: "Mac", ios: "iPhone", android: "Android", linux: "Linux 客户端" };
const thisPlatform: Record<string, string> = { macos: "macOS", ios: "iOS", android: "Android", linux: "Linux" };

export type AccountActions = Pick<SettingsAccount, "testRecovery" | "rename" | "securityCode" | "signOut" | "removeDevice" | "loginMethodsPort" | "changeRelay" | "recoveryBackup">;

/**
 * The account page's actions over the verified account details, for every host (desktop and phone). Each action the details can
 * perform is passed on, so a host cannot leave one out by forgetting it: 移除设备 is drawn only while `removeDevice` exists, and no
 * host passed it until this became the one place that builds the actions. The removal is signed and verified by `DeviceRemoval`
 * (enrollment/device-removal.ts); the roster changes only when the signed list does, never from this call.
 */
export function accountActions(details: Pick<AccountDetails, "profile" | "roster" | "testRecovery" | "rename" | "securityCode" | "removeDevice" | "recoveryBackup">,
  signOut: (options?: SignOutOptions) => Promise<void>): AccountActions {
  return {
    testRecovery: details.testRecovery, rename: details.rename, securityCode: details.securityCode, signOut,
    ...(details.recoveryBackup && { recoveryBackup: details.recoveryBackup }),
    // The page shows what the removal came to (ui/settings/removal-model.ts): a finished revoke keeps 正在移除… until the verified
    // roster lists the device removed, a refusal says why, and a lost reply is never success. An interrupted removal resumes by itself
    // (desktop.ts `resumeRemoval`).
    removeDevice: device => {
      const me = details.roster().find(entry => entry.current);
      return removalOutcome(() => details.removeDevice({ account: details.profile().account, device: device.id }),
        me && { device: me.device, active: me.revokedAt === undefined && me.role === "client" });
    },
  };
}

export function settingsAccount(input: {
  profile: AccountProfile; roster: readonly DeviceRosterEntry[]; os: string; actions: AccountActions;
}): SettingsAccount {
  const { profile, roster, os } = input;
  const local = profile.email?.slice(0, profile.email.lastIndexOf("@")).trim();
  const devices: SettingsDevice[] = roster.map(entry => {
    const label = profile.labels[entry.device];
    const tail = entry.device.slice(-4);
    const kind = entry.role === "machine" ? "machine" : "client";
    const fallback = entry.current ? thisDevice[os] ?? "这台设备" : kind === "machine" ? `机器 ${tail}` : `客户端 ${tail}`;
    return {
      id: entry.device, kind, current: entry.current,
      name: label?.name ?? label?.announced ?? fallback,
      ...(label?.name && { renamed: true }),
      ...(entry.current ? { platform: thisPlatform[os] } : label?.platform && { platform: label.platform }),
      added: shortDate(entry.addedAt),
      ...(entry.revokedAt !== undefined && { removed: shortDate(entry.revokedAt) }),
    };
  });
  return {
    ...(local && { name: local }),
    ...(profile.email && { email: maskEmail(profile.email), loginMethods: "邮箱" }),
    ...(profile.recoveryConfirmedAt !== undefined && { recoverySaved: shortDate(profile.recoveryConfirmedAt) }),
    devices, ...input.actions,
  };
}

/** Presence the client really has: this device from the relay connection, machines from the verified directory.
 * When `renameMachine` is supplied, renaming an online machine from 账号与设备 signs `machine_rename` so the custom
 * device name propagates across both machines (tasks, quota, sidebar, settings) as the single display name. */
export function withLiveState(
  account: SettingsAccount,
  machines: readonly Machine[],
  connection: ConnectionState,
  renameMachine?: (machineId: string, name: string, ifRevision: number) => Promise<void>,
): SettingsAccount {
  const baseRename = account.rename;
  const syncedRename = baseRename && renameMachine
    ? async (deviceId: string, nextName: string) => {
        const machine = machines.find(item => item.id === deviceId);
        const revision = machine?.machineSettings?.labelRevision;
        const normalized = normalizeMachineName(nextName);
        if (connection === "connected" && machine?.online && !machine.presenceUnknown && revision !== undefined && normalized) {
          await renameMachine(deviceId, normalized, revision);
          // Clear any stale client-local alias so the authoritative signed machine name stays canonical.
          await baseRename(deviceId, "").catch(() => {});
          return;
        }
        await baseRename(deviceId, nextName);
      }
    : baseRename;
  return {
    ...account,
    ...(syncedRename && { rename: syncedRename }),
    connection,
    ...(account.devices && { devices: account.devices.map(device => {
      if (device.current) return { ...device, online: connection === "connected" };
      const machine = device.kind === "machine" ? machines.find(item => item.id === device.id) : undefined;
      if (!machine) return device;
      const named = hasOwnName(machine);
      const authoritativeMachine = machine.machineSettings?.labelRevision !== undefined;
      const signedRename = (machine.machineSettings?.labelRevision ?? 0) > 0;
      const useAuthoritativeName = named && (!device.renamed || signedRename || (authoritativeMachine && !!renameMachine && machine.online && !machine.presenceUnknown));
      return {
        ...device, ...(useAuthoritativeName && { name: machine.name, ...(machine.rawName && { rawName: machine.rawName }) }),
        ...(machine.os && { platform: machine.os }),
        ...(!machine.presenceUnknown && { online: machine.online }),
        ...(machine.lastSeen && !machine.online && { lastSeen: machine.lastSeen }),
      };
    }) }),
  };
}
