// What the account page shows and can do, apart from the page (nsh-free, so the host composition and its tests can use it).
import type { ConnectionState } from "../../data/types";
import type { RecoveryBackupPort, SignOutOptions } from "../../enrollment/account";
import type { LoginMethodsPort } from "../../enrollment/login-methods";
import type { RemovalOutcome } from "../../enrollment/removal-outcome";
import type { RemovalTracker } from "./removal-model";

/** Verified account and device facts. A field that is absent is not shown; nothing is made up. */
export type SettingsDevice = {
  id: string; name: string; rawName?: string; kind: "client" | "machine"; platform?: string;
  machine?: boolean; current?: boolean; online?: boolean; lastSeen?: string;
  added?: string; removed?: string; writtenThreads?: number;
  /** The name was typed on this client; a directory name must not replace it. */
  renamed?: boolean;
};
/** Every action is optional and a missing one is not drawn (never disabled). */
export type SettingsAccount = {
  name?: string; email?: string; loginMethods?: string;
  relay?: string; connection?: ConnectionState; recoverySaved?: string;
  devices?: SettingsDevice[];
  /** Resolves to whether the code is this account's recovery code. */
  testRecovery?: (code: string) => Promise<boolean>;
  rename?: (device: string, name: string) => Promise<void>;
  securityCode?: (device: string) => string[] | undefined;
  /**
   * Signed revocation. While it is absent the menu item and the confirmation dialog are not drawn. It resolves with what the removal
   * came to (never rejects): the row says 正在移除… until the verified roster lists the device removed, or why it did not finish.
   */
  removeDevice?: (device: SettingsDevice) => Promise<RemovalOutcome>;
  /** Where each device's removal state is kept. The host owns it so leaving this page does not drop a "may already be removed" line. */
  removals?: RemovalTracker;
  signOut?: (options?: SignOutOptions) => Promise<void>;
  /**
   * The account service's sign-in methods (list, passkeys, GitHub, change email, recovery code). Absent: 管理登录方式 and its page are
   * not drawn (the profile header still names the methods in `loginMethods`).
   */
  loginMethodsPort?: LoginMethodsPort;
  /** Live backup & recovery readiness, passphrase recovery vault, and local-only mode. */
  recoveryBackup?: RecoveryBackupPort;
  /**
   * Moves this client to the relay at this address. Signs this device out first (the dialog says so), so it
   * resolves only after the identity is gone. Rejects with a `RelayChangeFailure` when nothing was changed.
   */
  changeRelay?: (address: string) => Promise<void>;
};
