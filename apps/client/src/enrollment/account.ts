import type { RecoveryRotationPort } from "./recovery-rotation";
import type { RecoveryReadiness } from "./recovery-sync";
import type { RemovalResult, RemovalTarget } from "./device-removal";
import type { ClientIdentity, DeviceRosterEntry } from "../identity";
import type { LoginMethodsClient } from "./native-login-methods";
import type { PasskeyPlatform } from "./login-methods-port";

// What the account page shows and does, from the verified identity and a small local profile. Nothing
// here reaches the relay: the device list is the signed list this client already verified, and the
// profile (sign-in email, when the recovery code was last confirmed, names this device gave) is stored
// only in this client's encrypted local store. The recovery code itself is never stored or logged.

const PROFILE = "account-profile-v0";

export interface ProfileStorage {
  getSetting(account: null, key: string): Promise<unknown>;
  setSetting(account: null, key: string, value: string | null): Promise<void>;
}

/** `name` is what the user typed here; `announced` is what the device called itself when it was approved. */
export interface DeviceLabel { name?: string; announced?: string; platform?: string }

export interface AccountProfile {
  account: string;
  /** The address used to sign in on this client (email one-time code). */
  email?: string;
  /** When this client last confirmed the recovery code (ms). */
  recoveryConfirmedAt?: number;
  /** Names and platforms this client learned when it approved a device, or that the user typed. */
  labels: Record<string, DeviceLabel>;
}

export interface RecoveryBackupState {
  readiness: RecoveryReadiness;
  hasSyncedRecovery: boolean;
  hasPassphraseVault: boolean;
  activeClientCount: number;
  localOnly: boolean;
  bannerSnoozed: boolean;
  loaded: boolean;
}

export interface RecoveryBackupPort {
  state(): RecoveryBackupState;
  subscribe(listener: () => void): () => void;
  refresh(): Promise<RecoveryBackupState>;
  setPassphraseVault(currentRecoveryCode: string, passphrase: string): Promise<void>;
  clearPassphraseVault(): Promise<void>;
  setLocalOnlyMode(enabled: boolean): Promise<void>;
  snoozeBanner(): Promise<void>;
}

export interface SignOutOptions {
  /** Also sign and publish a self-revoke entry when online and another active client device exists. */
  revokeDevice?: boolean;
  /** Proceed with local sign-out even when offline and server push unregistration cannot be reached. */
  forceOffline?: boolean;
}

export interface AccountDetails {
  /** The relay's host name only. */
  readonly relayHost: string;
  /** The relay's WebSocket endpoint, as this client connects to it. */
  readonly relayEndpoint: string;
  /** Native account management (in-app, never a web page). The page owns and clears its short-lived session. */
  readonly loginMethods?: LoginMethodsClient;
  /** Optional platform WebAuthn bridge supplied by the host for passkey registration and reauth. */
  readonly passkeys?: PasskeyPlatform;
  profile(): AccountProfile;
  roster(): DeviceRosterEntry[];
  /** Roster or profile changed. Returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
  securityCode(device: string): string[] | undefined;
  /** Checks the code against the signed list. A match records the confirmation time. */
  testRecovery(code: string): Promise<boolean>;
  /** Preparing a rotation requires the account service's live capability and fresh authentication. */
  readonly recoveryRotation?: RecoveryRotationPort;
  /** Live backup & recovery readiness, passphrase recovery vault, and local-only mode. */
  readonly recoveryBackup?: RecoveryBackupPort;
  /** A name kept on this client only; account-wide names need a synced account setting. */
  rename(device: string, name: string): Promise<void>;
  remember(device: string, label: { name?: string; platform?: string }): Promise<void>;
  removeDevice(target: RemovalTarget): Promise<RemovalResult>;
  /** Closes the live session and discards this client's identity and local sign-in state. */
  signOut(options?: SignOutOptions): Promise<void>;
}

function readProfile(raw: unknown, account: string): AccountProfile {
  const empty: AccountProfile = { account, labels: {} };
  if (typeof raw !== "string") return empty;
  try {
    const value = JSON.parse(raw) as Partial<AccountProfile> | null;
    if (!value || typeof value !== "object" || value.account !== account) return empty;
    const labels: Record<string, DeviceLabel> = {};
    for (const [id, label] of Object.entries(value.labels ?? {})) {
      if (!label || typeof label !== "object") continue;
      const { name, announced, platform } = label as DeviceLabel;
      labels[id] = {
        ...(typeof name === "string" && name && { name: name.slice(0, 64) }),
        ...(typeof announced === "string" && announced && { announced: announced.slice(0, 64) }),
        ...(typeof platform === "string" && platform && { platform: platform.slice(0, 64) }),
      };
    }
    return {
      account,
      ...(typeof value.email === "string" && value.email && { email: value.email }),
      ...(Number.isSafeInteger(value.recoveryConfirmedAt) && { recoveryConfirmedAt: value.recoveryConfirmedAt }),
      labels,
    };
  } catch { return empty; }
}

/** Stores the sign-in email and recovery confirmation for `account` (called while enrolling). */
export async function updateProfile(
  storage: ProfileStorage, account: string, change: Partial<Pick<AccountProfile, "email" | "recoveryConfirmedAt">>,
): Promise<AccountProfile> {
  const profile = readProfile(await storage.getSetting(null, PROFILE), account);
  const next = { ...profile, ...change };
  await storage.setSetting(null, PROFILE, JSON.stringify(next));
  return next;
}

export async function clearProfile(storage: ProfileStorage): Promise<void> {
  await storage.setSetting(null, PROFILE, null);
}

export async function accountDetails(input: {
  identity: ClientIdentity;
  relay: string;
  storage: ProfileStorage;
  loginMethods?: LoginMethodsClient;
  passkeys?: PasskeyPlatform;
  now?: () => number;
  removeDevice(target: RemovalTarget): Promise<RemovalResult>;
  signOut(options?: SignOutOptions): Promise<void>;
  recoveryRotation?: RecoveryRotationPort;
  recoveryBackup?: RecoveryBackupPort;
}): Promise<AccountDetails> {
  const { identity, storage } = input;
  const now = input.now ?? Date.now;
  let profile = readProfile(await storage.getSetting(null, PROFILE).catch(() => null), identity.account);
  const listeners = new Set<() => void>();
  const emit = () => { for (const listener of listeners) { try { listener(); } catch { /* A view must not break the account. */ } } };
  let unsubscribe: (() => void) | undefined;
  let unsubscribeBackup: (() => void) | undefined;

  async function save(next: AccountProfile) {
    profile = next;
    emit();
    await storage.setSetting(null, PROFILE, JSON.stringify(next));
  }

  let host = "";
  try { host = new URL(input.relay).host; } catch { /* the relay URL was validated when the adapter was built */ }

  return {
    relayHost: host,
    relayEndpoint: input.relay,
    ...(input.loginMethods && { loginMethods: input.loginMethods }),
    ...(input.passkeys && { passkeys: input.passkeys }),
    profile: () => profile,
    roster: () => identity.roster(),
    subscribe(listener) {
      listeners.add(listener);
      unsubscribe ??= identity.onChange(emit);
      unsubscribeBackup ??= input.recoveryBackup?.subscribe(emit);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          unsubscribe?.(); unsubscribe = undefined;
          unsubscribeBackup?.(); unsubscribeBackup = undefined;
        }
      };
    },
    securityCode: device => identity.securityCode(device),
    ...(input.recoveryRotation && { recoveryRotation: input.recoveryRotation }),
    ...(input.recoveryBackup && { recoveryBackup: input.recoveryBackup }),
    async testRecovery(code) {
      if (!identity.checkRecoveryCode(code)) return false;
      await save({ ...profile, recoveryConfirmedAt: now() });
      return true;
    },
    async rename(device, name) {
      const trimmed = name.trim().slice(0, 64);
      const labels = { ...profile.labels };
      const { name: _previous, ...rest } = labels[device] ?? {};
      if (trimmed) labels[device] = { ...rest, name: trimmed };
      else if (Object.keys(rest).length) labels[device] = rest;
      else delete labels[device];
      await save({ ...profile, labels });
    },
    async remember(device, label) {
      if (device === identity.deviceId || (!label.name && !label.platform)) return;
      const current = profile.labels[device] ?? {};
      await save({ ...profile, labels: { ...profile.labels, [device]: {
        ...current,
        ...(label.platform && { platform: label.platform.slice(0, 64) }),
        ...(label.name && { announced: label.name.slice(0, 64) }),
      } } });
    },
    removeDevice: input.removeDevice,
    signOut: input.signOut,
  };
}
