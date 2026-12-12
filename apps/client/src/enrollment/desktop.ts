import { sha256 } from "@bosun/crypto";
import { b64u, ProtocolError } from "@bosun/protocol";
import { DeviceRemoval, removalJournalSlot, type DeviceRemovalOptions, type MachineRemovalResult } from "./device-removal";
import { accountData } from "./account-data";
import { isAccountId, isDeviceId, parseRecoveryCode, recoveryCodeOf, restoreAccount, sealPassphraseRecoveryVault, validateRecoveryPassphrase, waitForPair, type PairInvitationClaim } from "@bosun/identity";
import type { DataSource } from "../data/source";
import { CachedDataSource } from "../data/cached";
import { RecordProjection, type ProjectionStore } from "../data/record-projection";
import { ClientIdentity, relayRevocationSlot, type IdentitySettings } from "../identity";
import { checkStoredDeviceKeys } from "../identity/device-keys";
import { accountDetails, clearProfile, updateProfile, type RecoveryBackupPort, type RecoveryBackupState } from "./account";
import { enrollmentError, EnrollmentFailure, type EnrollmentAdapter, type OAuthProvider, type SponsorAdapter, type VerifiedEnrollment } from "./adapter";
import type { StagingLocalServicePort } from "./staging-local-service";
import { firstDevice } from "./first-device";
import { eraseMaterials, joinedKeysWithCursorFromSocket, joinedSlot, recoverJoinedDevice, stagedJoiner, type EnrollmentRelay } from "./joined-device";
import { existingAccount, pairingSponsor } from "./pairing";
import type { PasskeyPlatform } from "./login-methods-port";
import type { RelayBinding } from "./provisioning-relay";
import { computeRecoveryReadiness, recoverySyncStore, type RecoverySyncStorage } from "./recovery-sync";
import { localDeviceRecoveryProblem, localProblem, stage, storeUnreadable } from "./diagnostics";
import { enrollmentStoreFence } from "./store-fence";
import { bindRecoveryAuthorization, recoveryRotation } from "./recovery-rotation";
import { classifyEnrollmentError } from "./errors";
import { relayRetryDelay } from "../net/relay-backoff";
import { wipeAllPreviewCaches } from "../data/preview-cache";
import { clearAllRecentFiles } from "../data/recent-files";

const wipeSlot = "local-enrollment-wipe-v0";
type Wipe = { account: string; device: string };

const stageSlot = "first-device-enrollment-v0";
const projectionAccountSlot = "projection-account-v0";
const recoveryRotationSlot = (account: string, device: string) => `pending-recovery-rotation-v0:${account}:${device}`;
const localOnlyRecoveryKey = (account: string) => `recovery-backup-local-only-v1:${account}`;
const bannerSnoozeKey = (account: string) => `recovery-backup-banner-snoozed-until-v1:${account}`;
const BANNER_SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;

function canonicalizeRecoveryCode(code: string, expectedAccount?: string): string {
  const keys = restoreAccount(code, expectedAccount);
  try {
    const entropy = parseRecoveryCode(code);
    try {
      return recoveryCodeOf(entropy, keys.recoveryVersion === 1 ? keys.account : undefined);
    } finally {
      entropy.fill(0);
    }
  } finally {
    keys.root.seed.fill(0);
    keys.rbox.secretKey.fill(0);
  }
}

async function waitForRelayRetry(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

export function desktopEnrollment(input: {
  relay: EnrollmentRelay;
  cache?: ProjectionStore;
  stores: {
    secureStore: { get(slot: string): Promise<string | null>; set(slot: string, value: string): Promise<void>; delete(slot: string): Promise<void> };
    localStore: IdentitySettings & {
      setSetting(account: null, key: string, value: string | boolean | null): Promise<void>;
      bindAccount(account: string, legacy?: { device: string; writers: string[] }): Promise<boolean>;
      purgeAccount(account: string, discardDrafts?: boolean, replacementAccount?: string): Promise<void>;
      /** Replaces a database that cannot be opened with the stored key (native only). */
      resetUnreadable?(): Promise<void>;
    };
  };
  mount(identity: ClientIdentity, announce: (raw: Record<string, unknown>) => void, signal: AbortSignal, guard: ReturnType<typeof enrollmentStoreFence>["guard"],
    removeMachine: (machine: string) => Promise<MachineRemovalResult>):
    Promise<{ source: DataSource; close(): void; settled?(): Promise<void>; prepareSignOut?(): Promise<void>;
      beforeSignOut?(options?: { force?: boolean }): Promise<void>; cutoff?: DeviceRemovalOptions["cutoff"] }>;
  local?: Parameters<typeof pairingSponsor>[0]["local"];
  localUpgrade?: boolean;
  stagingLocal?: Parameters<typeof pairingSponsor>[0]["local"];
  stagingService?(identity: ClientIdentity, pairing: SponsorAdapter, signal: AbortSignal, source: DataSource): StagingLocalServicePort;
  presentation?: Parameters<typeof existingAccount>[0]["presentation"];
  /** Optional synced cloud storage (e.g. iCloud Keychain / Android Block Store), strictly separate from local device keys. */
  recoverySync?: RecoverySyncStorage;
  /** Optional platform WebAuthn bridge for native passkey sign-in, reauth, and registration. */
  passkeys?: PasskeyPlatform;
  /** Optional native OAuth browser flow (opens system browser and awaits bosun://auth/callback). */
  openOAuth?: (
    url: string,
    expectedState: string,
    signal: AbortSignal,
    onReopenReady?: (reopen: () => void) => void,
  ) => Promise<{ code: string; state: string }>;
  /** Optional hook invoked when native OAuth finishes (e.g. brings desktop window to foreground). */
  onOAuthComplete?: () => void;
  /** Optional override for OAuth poll interval (ms), primarily for tests. */
  oauthPollIntervalMs?: number;
  resetLocalDevice?(): Promise<void>;
  clearPreviousAccount?(identity: ClientIdentity | null, account: string, signal: AbortSignal): Promise<void>;
  clearDesktopNotifications?(): Promise<void>;
  clearArtifactCache?(account: string | null): void;
}): EnrollmentAdapter {
  const { relay, resetLocalDevice: resetNative } = input;
  const { secureStore, localStore } = input.stores;
  function newScope() {
    const fence = enrollmentStoreFence();
    return { fence, stores: {
      secureStore: fence.guard(secureStore), localStore: fence.guard(localStore),
    } };
  }
  let scope = newScope();
  let wipe: Wipe | undefined;
  let retiring: (() => Promise<void>) | undefined;
  let cleaning: Promise<void> | undefined;
  let recoveryRequired = false;
  let resetting: Promise<void> | undefined;
  let session: { close(): void; drain(): Promise<void>; identity: ClientIdentity } | undefined;
  let cachedPreview: { close(): void; drain(): Promise<void> } | undefined;

  async function bindAccount(store: typeof localStore, account: string, identity?: ClientIdentity): Promise<void> {
    const legacy = identity && {
      device: identity.deviceId,
      // This list has already passed signature and local-device verification. Revoked writers
      // still own the history this client had verified before their cutoff.
      writers: identity.roster().filter(device => device.role === "machine").map(device => device.device),
    };
    if (!await store.bindAccount(account, legacy)) throw new EnrollmentFailure("different_account");
  }

  async function localAccount(store: typeof localStore): Promise<string | null> {
    const owner = await store.getSetting(null, projectionAccountSlot);
    if (owner === null) return ClientIdentity.storedAccount(store);
    if (!isAccountId(owner)) throw new EnrollmentFailure("different_account");
    return owner;
  }

  function finishWipe(): Promise<void> {
    if (cleaning) return cleaning;
    cleaning = (async () => {
      // Acquire the native process lock before inspecting the shared journal.
      const locking = await localStore.getSetting(null, "device-identity-v0").then(
        snapshot => ({ ok: true as const, snapshot }), error => ({ ok: false as const, error }),
      );
      const saved = wipe ? null : await secureStore.get(wipeSlot);
      if (!wipe && saved === null) return;
      if (!locking.ok) throw locking.error;
      if (wipe) await secureStore.set(wipeSlot, JSON.stringify(wipe));
      else {
        if (saved === null) return;
        let marker: Partial<Wipe> | null;
        try { marker = JSON.parse(saved); } catch { throw new EnrollmentFailure("failed"); }
        if (!marker || !isAccountId(marker.account) || !isDeviceId(marker.device)) {
          throw new EnrollmentFailure("failed");
        }
        wipe = { account: marker.account, device: marker.device };
      }
      cachedPreview?.close();
      await cachedPreview?.drain();
      cachedPreview = undefined;
      await scope.fence.drain();
      await retiring?.();
      retiring = undefined;
      // Identity metadata may already be gone after an interrupted purge.
      if (locking.snapshot !== null) {
        let installed: Partial<Wipe> | null;
        try { installed = JSON.parse(String(locking.snapshot)); } catch { throw new EnrollmentFailure("failed"); }
        if (!installed || installed.account !== wipe.account || installed.device !== wipe.device) {
          throw new EnrollmentFailure("failed");
        }
      }
      await input.clearDesktopNotifications?.();
      await ClientIdentity.discard(input.stores);
      await secureStore.delete(removalJournalSlot(wipe.account, wipe.device));
      await secureStore.delete(recoveryRotationSlot(wipe.account, wipe.device));
      await secureStore.delete(stageSlot);
      await secureStore.delete(joinedSlot(wipe.account));
      await clearProfile(localStore);
      await localStore.setSetting(null, localOnlyRecoveryKey(wipe.account), null);
      await localStore.setSetting(null, bannerSnoozeKey(wipe.account), null);
      await localStore.purgeAccount(wipe.account);
      await localStore.setSetting(null, relayRevocationSlot(wipe.device), null);
      wipeAllPreviewCaches(wipe.account);
      input.clearArtifactCache?.(wipe.account);
      await clearAllRecentFiles();
      await secureStore.delete(wipeSlot);
      wipe = undefined;
      signingIn = null;
      scope = newScope();
    })().finally(() => { cleaning = undefined; });
    return cleaning;
  }

  // The native database holds the exclusive process lock. Serialize the claim's
  // read/write within that process and persist it before any handshake shares.
  let claims = Promise.resolve();
  const claimFor = (localStore: typeof input.stores.localStore): PairInvitationClaim => (id) => {
    const key = `pair-invitation-${id}`;
    const result = claims.then(async () => {
      if (await localStore.getSetting(null, key) !== null) return false;
      await localStore.setSetting(null, key, true);
      return true;
    });
    claims = result.then(() => {}, () => {});
    return result;
  };

  // The address typed on the sign-in screen of this attempt. A resumed identity has none.
  let signingIn: { email: string } | null = null;

  function maskEmailHint(email?: string): string | undefined {
    const trimmed = email?.trim();
    if (!trimmed) return undefined;
    const at = trimmed.indexOf("@");
    if (at <= 0 || at === trimmed.length - 1) return undefined;
    return `${trimmed[0]}***${trimmed.slice(at)}`;
  }

  const recoverySync = input.recoverySync ? recoverySyncStore(input.recoverySync) : undefined;

  async function open(
    identity: ClientIdentity, offerLocalMachine: boolean, signal: AbortSignal, current: typeof scope, recoveryConfirmed = false,
  ): Promise<VerifiedEnrollment> {
    signal.throwIfAborted();
    if (current !== scope || wipe) throw new EnrollmentFailure("unavailable");
    identity.requireCachedAccess();
    const { localStore } = current.stores;
    await bindAccount(localStore, identity.account);
    signal.throwIfAborted();
    const liveFence = enrollmentStoreFence();
    const device = identity.enrollmentDevice();
    const local = input.stagingLocal ?? input.local;
    const hint = maskEmailHint(signingIn?.email);
    const pairing = pairingSponsor({ relay, identity, claim: claimFor(localStore), ...(hint && { accountHint: hint }), ...(local && { local }) });
    const stagingLifetime = new AbortController();
    const slot = recoveryRotationSlot(identity.account, device.device);
    let closed = false;
    let backupHasSynced = false;
    let backupHasVault = false;
    let backupVaultRev = 0;
    let backupLocalOnly = false;
    let backupSnoozedUntil = 0;
    let backupLoaded = false;
    const backupListeners = new Set<() => void>();
    const emitBackup = () => {
      for (const listener of backupListeners) {
        try { listener(); } catch { /* ignore listener errors */ }
      }
    };
    const backupSnapshot = (): RecoveryBackupState => {
      const activeClientCount = identity.roster().filter(entry => entry.role === "client" && entry.revokedAt === undefined).length;
      const effectiveSynced = !backupLocalOnly && backupHasSynced;
      return {
        readiness: computeRecoveryReadiness({
          hasSyncedRecovery: effectiveSynced,
          hasPassphraseVault: backupHasVault,
          activeClientCount,
        }),
        hasSyncedRecovery: effectiveSynced,
        hasPassphraseVault: backupHasVault,
        activeClientCount,
        localOnly: backupLocalOnly,
        bannerSnoozed: backupSnoozedUntil > Date.now(),
        loaded: backupLoaded,
      };
    };
    const refreshBackup = async (): Promise<RecoveryBackupState> => {
      if (closed) return backupSnapshot();
      const [rawLocalOnly, rawSnooze] = await Promise.all([
        localStore.getSetting(null, localOnlyRecoveryKey(identity.account)).catch(() => null),
        localStore.getSetting(null, bannerSnoozeKey(identity.account)).catch(() => null),
      ]);
      backupLocalOnly = rawLocalOnly === true;
      const parsedSnooze = typeof rawSnooze === "string" ? Number(rawSnooze) : typeof rawSnooze === "number" ? rawSnooze : 0;
      backupSnoozedUntil = Number.isFinite(parsedSnooze) ? parsedSnooze : 0;
      if (!backupLocalOnly && recoverySync) {
        const synced = await recoverySync.read(identity.account).catch(() => null);
        backupHasSynced = !!synced && identity.checkRecoveryCode(synced);
      } else {
        backupHasSynced = false;
      }
      if (!closed && relay.listVaultsWithDevice) {
        try {
          const vaults = await relay.listVaultsWithDevice(
            identity.account,
            device,
            AbortSignal.any([stagingLifetime.signal, AbortSignal.timeout(10_000)]),
          );
          const generation = identity.recoveryGeneration();
          const passphrase = vaults.find(item => item.slot === "passphrase" && item.generation === generation);
          backupHasVault = !!passphrase;
          backupVaultRev = passphrase?.rev ?? (passphrase ? Math.max(1, backupVaultRev) : 0);
        } catch {
          // Offline or legacy server without vault listing: keep last known state.
        }
      }
      backupLoaded = true;
      if (!closed) emitBackup();
      return backupSnapshot();
    };
    const recoveryBackup: RecoveryBackupPort = {
      state: backupSnapshot,
      subscribe(listener) {
        backupListeners.add(listener);
        return () => { backupListeners.delete(listener); };
      },
      refresh: refreshBackup,
      async setPassphraseVault(currentRecoveryCode, passphrase) {
        if (closed) throw new EnrollmentFailure("unavailable");
        const check = validateRecoveryPassphrase(passphrase);
        if (!check.ok) throw new ProtocolError(`passphrase_${check.reason}`, "Recovery passphrase does not meet strength requirements");
        let candidate = currentRecoveryCode.trim();
        if (!candidate && !backupLocalOnly && recoverySync) {
          candidate = (await recoverySync.read(identity.account).catch(() => null)) ?? "";
        }
        if (!candidate || !identity.checkRecoveryCode(candidate)) throw new EnrollmentFailure("invalid_recovery");
        if (!relay.putVaultWithDevice) throw new EnrollmentFailure("unavailable");
        const canonical = canonicalizeRecoveryCode(candidate, identity.account);
        const generation = identity.recoveryGeneration();
        const upload = async (rev: number) => {
          const envelope = await sealPassphraseRecoveryVault({
            account: identity.account, generation, rev, recoveryCode: canonical, passphrase, signer: device,
          });
          await relay.putVaultWithDevice(
            identity.account, device, envelope,
            AbortSignal.any([stagingLifetime.signal, AbortSignal.timeout(30_000)]),
          );
        };
        let nextRev = backupVaultRev + 1;
        try {
          await upload(nextRev);
        } catch (error) {
          // If another device incremented the vault rev, refresh once and retry with the higher rev.
          if (relay.listVaultsWithDevice && !stagingLifetime.signal.aborted) {
            const vaults = await relay.listVaultsWithDevice(
              identity.account, device, AbortSignal.any([stagingLifetime.signal, AbortSignal.timeout(10_000)]),
            ).catch(() => null);
            const fresh = vaults?.find(item => item.slot === "passphrase" && item.generation === generation);
            if (fresh && (fresh.rev ?? 0) >= nextRev) {
              nextRev = (fresh.rev ?? 0) + 1;
              await upload(nextRev);
            } else {
              throw error;
            }
          } else {
            throw error;
          }
        }
        backupHasVault = true;
        backupVaultRev = nextRev;
        if (backupLocalOnly) {
          backupLocalOnly = false;
          await localStore.setSetting(null, localOnlyRecoveryKey(identity.account), false).catch(() => {});
        }
        backupLoaded = true;
        emitBackup();
      },
      async clearPassphraseVault() {
        if (closed || !relay.deleteVaultWithDevice) throw new EnrollmentFailure("unavailable");
        await relay.deleteVaultWithDevice(
          identity.account, device, "passphrase",
          AbortSignal.any([stagingLifetime.signal, AbortSignal.timeout(15_000)]),
        );
        backupHasVault = false;
        backupVaultRev = 0;
        backupLoaded = true;
        emitBackup();
      },
      async setLocalOnlyMode(enabled) {
        if (closed) throw new EnrollmentFailure("unavailable");
        if (enabled) {
          if (relay.deleteVaultWithDevice) {
            await relay.deleteVaultWithDevice(
              identity.account, device, undefined,
              AbortSignal.any([stagingLifetime.signal, AbortSignal.timeout(15_000)]),
            );
          }
          await recoverySync?.clear(identity.account);
          await localStore.setSetting(null, localOnlyRecoveryKey(identity.account), true);
          backupLocalOnly = true;
          backupHasSynced = false;
          backupHasVault = false;
          backupVaultRev = 0;
        } else {
          await localStore.setSetting(null, localOnlyRecoveryKey(identity.account), false);
          backupLocalOnly = false;
        }
        backupLoaded = true;
        emitBackup();
      },
      async snoozeBanner() {
        const until = Date.now() + BANNER_SNOOZE_MS;
        backupSnoozedUntil = until;
        await localStore.setSetting(null, bannerSnoozeKey(identity.account), String(until));
        emitBackup();
      },
    };
    const rotation = recoveryRotation({
      account: identity.account,
      relay: relay.socketUrl,
      device,
      journal: {
        read: () => current.stores.secureStore.get(slot),
        save: value => current.stores.secureStore.set(slot, value),
        clear: () => current.stores.secureStore.delete(slot),
      },
      trustedList: () => identity.pairingState().list,
      connect: signal => relay.connect(identity.account, device, signal),
      abort: (payload, abortSignal) => relay.abortRecoveryRotation(payload, abortSignal),
      async onCommitted(replacementCode) {
        if (!backupLocalOnly && recoverySync) {
          try {
            const canonical = canonicalizeRecoveryCode(replacementCode, identity.account);
            await recoverySync.save(identity.account, canonical);
          } catch { /* best-effort sync update after rotation */ }
        }
        await refreshBackup().catch(() => {});
      },
      reauthenticate: {
        begin: (email, signal) => relay.sendCode(email, signal),
        finish: (email, otp, signal) => bindRecoveryAuthorization(identity.account, relay.signIn(email, otp, signal)),
      },
      observeFork: entry => identity.applyDeviceEntry(entry),
    });
    try {
      const change = { ...(signingIn && { email: signingIn.email }), ...(recoveryConfirmed && { recoveryConfirmedAt: Date.now() }) };
      if (Object.keys(change).length) await updateProfile(localStore, identity.account, change).catch(() => {});
      let removal: DeviceRemoval | undefined;
      const loginMethods = relay.loginMethods?.(identity.account);
      const details = await accountDetails({
        identity, relay: relay.socketUrl, storage: localStore,
        ...(loginMethods && { loginMethods }),
        ...(input.passkeys && { passkeys: input.passkeys }),
        async removeDevice(target) {
          if (closed || !removal) throw new EnrollmentFailure("unavailable");
          return removal.remove(target);
        },
        recoveryRotation: rotation,
        recoveryBackup,
        async signOut(options) {
          if (current !== scope) return;
          if (!closed && live.beforeSignOut) await live.beforeSignOut(options?.forceOffline ? { force: true } : undefined);
          if (options?.revokeDevice && !options.forceOffline && !closed && removal && identity.status === "ready") {
            const hasOtherActiveClient = identity.roster().some(
              entry => entry.role === "client" && !entry.current && entry.revokedAt === undefined,
            );
            if (hasOtherActiveClient) {
              const pending = removal
                .remove({ account: identity.account, device: identity.deviceId }, { requireOtherActiveClient: true })
                .catch(() => {});
              let timer: ReturnType<typeof setTimeout> | undefined;
              try {
                await Promise.race([
                  pending,
                  new Promise<void>(resolve => { timer = setTimeout(resolve, 3_000); }),
                ]);
              } finally {
                if (timer !== undefined) clearTimeout(timer);
              }
            }
          }
          const releaseLocal = closed ? undefined : live.prepareSignOut?.().catch(() => {});
          const revokeWebSession = loginMethods?.revokeSession(AbortSignal.timeout(3_000)).catch(() => {});
          close();
          void current.fence.drain();
          retiring ??= async () => {
            await releaseLocal;
            await revokeWebSession;
            await removal?.close();
            await identity.retire();
          };
          wipe ??= { account: identity.account, device: identity.deviceId };
          if (cleaning) await cleaning;
          if (wipe) await finishWipe();
        },
      });
      const live = await input.mount(identity, pairing.announce, signal, store => liveFence.guard(current.fence.guard(store)), machine => {
        if (closed || !removal) return Promise.reject(new EnrollmentFailure("unavailable"));
        return removal.removeMachine(machine);
      });
      if (signal.aborted || current !== scope || wipe) {
        live.close();
        signal.throwIfAborted();
        throw new EnrollmentFailure("unavailable");
      }
      const stagingService = input.stagingService?.(identity, pairing, stagingLifetime.signal, live.source);
      removal = new DeviceRemoval({
        account: identity.account,
        device,
        trustedList: () => identity.pairingState().list,
        connect: signal => relay.connect(identity.account, device, signal),
        vault: current.stores.secureStore,
        cutoff: live.cutoff ?? (async () => {
          throw new ProtocolError("cutoff_unrepresentable", "Verified writer history is unavailable");
        }),
        async observe(entry) {
          try { await identity.applyDeviceEntry(entry); }
          catch (error) {
            if (!(error instanceof ProtocolError && error.code === "revoked_device" &&
              entry.op === "revoke" && entry.device === device.device)) throw error;
          }
        },
      });
      let resumeQueued = false;
      const resumeRemoval = () => {
        if (closed || resumeQueued || identity.status !== "ready" || live.source.connection() !== "connected") return;
        resumeQueued = true;
        void removal?.resume().catch(() => {}).finally(() => { resumeQueued = false; });
      };
      const unobserve = identity.onChange(resumeRemoval);
      const unsubscribe = live.source.subscribe(event => {
        if (event.type === "connection" && event.state === "connected") resumeRemoval();
      });
      resumeRemoval();
      const close = () => {
        if (closed) return;
        closed = true;
        stagingLifetime.abort();
        loginMethods?.dispose();
        unobserve();
        unsubscribe();
        void removal?.close();
        pairing.close();
        rotation.close();
        live.close();
        void liveFence.drain();
      };
      session = { close, identity, async drain() {
        await liveFence.drain();
        await live.settled?.();
      } };
      if (!input.localUpgrade) void stagingService?.update();
      void refreshBackup().catch(() => {});
      return {
        kind: "verified", source: live.source, pairing: { ...pairing, canPairLocal: !!input.local }, offerLocalMachine: offerLocalMachine && !!input.local, details,
        ...(stagingService && { stagingLocalService: stagingService }),
        ...(input.localUpgrade && { localAttachment: {
          account: identity.account,
          relay: relay.socketUrl,
          async enrollMachine(request, signal, check) {
            if (live.source.connection() !== "connected") {
              let unsubscribe: (() => void) | undefined;
              try {
                await waitForPair(new Promise<void>(resolve => {
                  unsubscribe = live.source.subscribe(event => {
                    if (event.type === "connection" && event.state === "connected") resolve();
                  });
                  if (live.source.connection() === "connected") resolve();
                }), signal);
              } finally { unsubscribe?.(); }
            }
            return stage("local.enrollMachine", () => pairing.enrollLocalMachine(request, signal, check));
          },
        } }),
        accountLabel: identity.account, deviceLabel: identity.deviceId,
        readRelayHealth(signal) {
          if (closed) return Promise.reject(new EnrollmentFailure("unavailable"));
          return relay.health(signal);
        },
        async readAccountData() {
          if (closed) throw new EnrollmentFailure("unavailable");
          const machines = await live.source.machines();
          if (closed) throw new EnrollmentFailure("unavailable");
          return accountData(relay.socketUrl, live.source.connection(), identity.accountDevices(), machines);
        },
        close,
      };
    } catch (error) {
      stagingLifetime.abort();
      rotation.close();
      pairing.close();
      throw error;
    }
  }

  function localFailure(error: unknown, legacy = false): unknown {
    if (resetNative) {
      const problem = localDeviceRecoveryProblem(error);
      if (problem !== null) {
        recoveryRequired = true;
        return new EnrollmentFailure(problem === "pending" ? "local_recovery_pending" : "local_recovery_required");
      }
    } else if (legacy && localProblem(error) === "unreadable") {
      return new EnrollmentFailure("local_unreadable");
    }
    return error;
  }

  async function withLocalRecovery<T>(work: () => T | Promise<T>, legacy = false): Promise<T> {
    try { return await work(); } catch (error) { throw localFailure(error, legacy); }
  }

  async function beforeEnrollment() {
    if (resetting) throw new EnrollmentFailure("local_recovery_pending");
    // Only a still-current failed inspection can authorize a reset.
    recoveryRequired = false;
    await withLocalRecovery(finishWipe);
    if (resetting) throw new EnrollmentFailure("local_recovery_pending");
    return scope;
  }

  async function recheckRecovery() {
    try {
      // Keep the native store's process lock during inspection and recovery.
      await localStore.getSetting(null, "device-identity-v0");
      await secureStore.get(wipeSlot);
      await secureStore.get(stageSlot);
      const identity = await ClientIdentity.loadProvisioned(input.stores, relay.socketUrl);
      if (identity) await identity.retire();
      else await checkStoredDeviceKeys(secureStore);
    } catch (error) {
      if (localDeviceRecoveryProblem(error) !== null) {
        recoveryRequired = true;
        return;
      }
      const problem = localProblem(error);
      if (problem === "busy") throw new EnrollmentFailure("store_busy");
      if (problem === "locked") throw new EnrollmentFailure("store_locked");
    }
    throw new EnrollmentFailure("local_recovery_changed");
  }

  function resetLocalDevice(): Promise<void> {
    if (resetting) return resetting;
    if (!resetNative || !recoveryRequired) return Promise.reject(new EnrollmentFailure("failed"));
    recoveryRequired = false;
    resetting = (async () => {
      cachedPreview?.close();
      await cachedPreview?.drain();
      cachedPreview = undefined;
      await scope.fence.drain();
      await recheckRecovery();
      await retiring?.();
      retiring = undefined;
      await stage("store.backup-and-reset", resetNative);
      wipeAllPreviewCaches();
      wipe = undefined;
      signingIn = null;
      recoveryRequired = false;
    })().catch(error => {
      if (error instanceof EnrollmentFailure) throw error;
      const problem = localProblem(error);
      if (problem === "busy") throw new EnrollmentFailure("store_busy");
      if (problem === "locked") throw new EnrollmentFailure("store_locked");
      const message = error instanceof Error ? error.message : String(error);
      if (/\bSTORE_RESET_NOT_ALLOWED\b/.test(message)) throw new EnrollmentFailure("local_recovery_changed");
      if (/\bSTORE_RECOVERY_OTHER_KEYCHAIN\b/.test(message)) {
        throw new EnrollmentFailure("local_recovery_other_keychain");
      }
      if (localDeviceRecoveryProblem(error) === "pending") throw new EnrollmentFailure("local_recovery_pending");
      throw new EnrollmentFailure("local_recovery_failed");
    }).finally(() => {
      scope = newScope();
      resetting = undefined;
    });
    return resetting;
  }

  /** Clears the unreadable local state, only on the person's explicit request. Only local state goes:
   * the account, its keys and its other devices on the relay are untouched. */
  async function discardLocal() {
    if (resetNative && recoveryRequired) throw new EnrollmentFailure("local_recovery_required");
    if (wipe || await secureStore.get(wipeSlot) !== null) return finishWipe();
    let store = false;
    try { await ClientIdentity.hasIdentity(localStore); }
    catch (error) {
      const problem = localProblem(error);
      if (problem === "locked" || problem === "busy") throw error;
      store = storeUnreadable(error);
    }
    console.error(`enrollment clearing unreadable local ${store ? "store" : "identity"} on request`);
    if (store) await stage("store.reset", async () => { await localStore.resetUnreadable?.(); });
    else await stage("identity.discard", () => ClientIdentity.discard({ secureStore, localStore }));
    wipeAllPreviewCaches();
    input.clearArtifactCache?.(null);
    await secureStore.delete(stageSlot).catch(() => {});
    await clearAllRecentFiles();
  }

  const provisioningFor = (current: typeof scope) => {
    const { stores } = current;
    const { localStore, secureStore } = stores;
    return firstDevice({
      relay: relay.socketUrl,
      journal: {
        async read() {
          // The native database holds its exclusive process lock for the session.
          // Acquire it before reading or replacing the shared credential journal.
          await ClientIdentity.hasIdentity(localStore);
          return secureStore.get(stageSlot);
        },
        save: value => secureStore.set(stageSlot, value),
        clear: () => secureStore.delete(stageSlot),
      },
      hasIdentity: async () => (await localAccount(localStore)) !== null,
      // Creating an account while this device holds another identity replaces it. It runs only when the
      // person confirms the new recovery code, never when they merely sign in.
      async settleOldIdentity(device, account, signal) {
        cachedPreview?.close();
        await cachedPreview?.drain();
        cachedPreview = undefined;
        const previous = await localAccount(localStore);
        if (previous && previous !== account) {
          session?.close();
          await session?.drain();
          await session?.identity.retire();
          session = undefined;
          if (input.clearPreviousAccount) {
            const identity = await ClientIdentity.loadProvisioned(stores, relay.socketUrl);
            try {
              if (identity && identity.account !== previous) throw new EnrollmentFailure("different_account");
              await input.clearPreviousAccount(identity, previous, signal);
            } finally { await identity?.retire(); }
          }
          await clearAllRecentFiles();
          // The confirmed journal survives this transaction and any interrupted key deletion.
          // A new identity is installed only after old account data has been removed.
          signal.throwIfAborted();
          await localStore.purgeAccount(previous, true, account);
          wipeAllPreviewCaches(previous);
          input.clearArtifactCache?.(previous);
        }
        await ClientIdentity.discardUnlessDevice({ secureStore, localStore }, device);
      },
      connect: relay.connect,
      ...(recoverySync && { onRecoveryCode: async (account: string, code: string) => {
        if (await localStore.getSetting(null, localOnlyRecoveryKey(account)).catch(() => null) === true) return;
        await recoverySync.save(account, code);
      } }),
      async restore(device, checkpoint, signal) {
        const identity = await ClientIdentity.loadProvisioned(stores, relay.socketUrl, {
          device: device.device, checkpoint,
        });
        return identity ? open(identity, true, signal, current) : null;
      },
      async finish(device, list, signal, recoveryConfirmed = true) {
        await bindAccount(localStore, list.account);
        const identity = await ClientIdentity.installFirstDevice(stores, device, list, relay.socketUrl);
        return open(identity, true, signal, current, recoveryConfirmed);
      },
    });
  };

  async function resumeJoined(identity: ClientIdentity, signal: AbortSignal, current: typeof scope, refreshCache?: () => Promise<void>) {
    if (!identity.joined) return;
    const device = identity.enrollmentDevice();
    const active = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
    const socket = await relay.connect(identity.account, device, active);
    try {
      await identity.syncDeviceList(socket.devices);
      await refreshCache?.();
      const { list } = identity.pairingState();
      const { materials, grantCursor } = await joinedKeysWithCursorFromSocket(socket, list, device);
      try { identity.hydrateEnrollmentKeys(materials, grantCursor); }
      finally { eraseMaterials(materials); }
    } finally { socket.close(); }
    await current.stores.secureStore.delete(joinedSlot(identity.account));
  }

  async function resolveSignInBinding(
    binding: RelayBinding, current: typeof scope, signal: AbortSignal,
  ) {
    const { stores } = current;
    const { secureStore, localStore } = stores;
    const provisioning = provisioningFor(current);
    try {
      const resumed = await withLocalRecovery(() => stage("journal.resume", () => provisioning.resumeWith(binding, signal)), true);
      if (resumed) {
        void binding.signOut(AbortSignal.timeout(3_000));
        return resumed;
      }
      const account = binding.accountId;
      if (account !== null) {
        const installed = await withLocalRecovery(() => stage("identity.load", () => ClientIdentity.loadProvisioned(stores, relay.socketUrl)), true);
        if (installed) {
          if (installed.account !== account) throw new EnrollmentFailure("different_account");
          installed.requireCachedAccess();
          await bindAccount(localStore, account, installed);
          await stage("identity.resumeJoined", () => resumeJoined(installed, signal, current));
          const verified = await stage("session.open", () => open(installed, false, signal, current));
          void binding.signOut(AbortSignal.timeout(3_000));
          return verified;
        }
        const owner = await localAccount(localStore);
        if (owner !== null && owner !== account) throw new EnrollmentFailure("different_account");
        if (resetNative) await stage("identity.credentials", () => checkStoredDeviceKeys(secureStore));
        if (binding.email && !signingIn) signingIn = { email: binding.email };
        // Priority 1: Cloud-managed encrypted recovery key sync (0 prompts, works across all platforms).
        // Priority 2: L1 OS synced storage (iCloud Keychain), which also backfills cloud-managed sync.
        const managedCode = binding.hasManagedKey ? await binding.getManagedKey(signal).catch(() => null) : null;
        const syncedCode = managedCode ?? (recoverySync ? await recoverySync.read(account) : null);
        if (syncedCode) {
          const device = await withLocalRecovery(() => stagedJoiner(secureStore, relay.socketUrl, account));
          let installedJoined = false;
          try {
            const recovered = await recoverJoinedDevice(relay, account, device, syncedCode, signal);
            try {
              await bindAccount(localStore, recovered.list.account);
              const identity = await ClientIdentity.installJoined(stores, device, recovered.list, relay.socketUrl, recovered.materials);
              installedJoined = true;
              await secureStore.delete(joinedSlot(account));
              if (!managedCode) {
                await binding.putManagedKey(syncedCode, signal).catch(() => {});
              } else if (recoverySync && await localStore.getSetting(null, localOnlyRecoveryKey(account)).catch(() => null) !== true) {
                await recoverySync.save(account, syncedCode).catch(() => {});
              }
              const verified = await open(identity, false, signal, current, true);
              void binding.signOut(AbortSignal.timeout(3_000));
              return verified;
            } finally { eraseMaterials(recovered.materials); }
          } catch (error) {
            if (signal.aborted || installedJoined) throw error;
            const code = enrollmentError(error);
            if (code === "invalid_recovery" || (error instanceof ProtocolError && (error.code === "wrong_account" || error.code === "stale_recovery_generation"))) {
              // Stale or rotated entry: clear local mirror and seamlessly fall through.
              if (!managedCode) await recoverySync?.clear(account);
            } else {
              throw error;
            }
          } finally {
            device.sign.seed.fill(0);
            device.box.secretKey.fill(0);
          }
        }
        const pendingAccount = existingAccount({
          relay, binding, claim: claimFor(localStore),
          ...(input.presentation && { presentation: input.presentation }),
          device: () => withLocalRecovery(() => stagedJoiner(secureStore, relay.socketUrl, account)),
          finish: (device, list, materials, abort, how) => withLocalRecovery(async () => {
            await bindAccount(localStore, list.account);
            const identity = await ClientIdentity.installJoined(stores, device, list, relay.socketUrl, materials);
            await secureStore.delete(joinedSlot(account));
            const verified = await open(identity, false, abort, current, how?.recovered === true);
            void binding.signOut(AbortSignal.timeout(3_000));
            return verified;
          }),
          ...(binding.resetBind && {
            resetSync: (abort: AbortSignal) => withLocalRecovery(async () => {
              const verified = await provisioning.completeDirectly(
                { userId: binding.userId, accountId: null, bind: binding.resetBind! },
                abort,
                {
                  allowReplace: true,
                  onBound: async (_acc, rawCode, boundSignal) => {
                    await binding.putManagedKey(rawCode, boundSignal).catch(() => {});
                  },
                },
              );
              void binding.signOut(AbortSignal.timeout(3_000));
              return verified;
            }),
          }),
        });
        const resetBind = binding.resetBind;
        if (resetBind) pendingAccount.resetByEmail = abort => withLocalRecovery(async () => {
          const verified = await provisioning.completeDirectly(
            { userId: binding.userId, accountId: null, bind: resetBind },
            abort,
            {
              onBound: async (_acc, rawCode, boundSignal) => {
                await binding.putManagedKey(rawCode, boundSignal).catch(() => {});
              },
            },
          );
          void binding.signOut(AbortSignal.timeout(3_000));
          return verified;
        });
        return pendingAccount;
      }
      if (binding.email && !signingIn) signingIn = { email: binding.email };
      const initialOwner = await localAccount(localStore);
      return {
        kind: "first" as const,
        ...(initialOwner === null && {
          completeAutomatically: (abort: AbortSignal) => withLocalRecovery(async () => {
            if (await localAccount(localStore) !== null) throw new EnrollmentFailure("different_account");
            const verified = await provisioning.completeDirectly(binding, abort, {
              onBound: async (_acc, rawCode, boundSignal) => {
                await binding.putManagedKey(rawCode, boundSignal).catch(() => {});
              },
            });
            void binding.signOut(AbortSignal.timeout(3_000));
            return verified;
          }),
        }),
        async prepare(abort: AbortSignal) {
          const owner = await localAccount(localStore);
          const draft = await withLocalRecovery(() => provisioning.prepare(binding, abort));
          return { ...draft, replacesLocalData: owner !== null, confirm: (group: string, confirmSignal: AbortSignal) => withLocalRecovery(async () => {
            if (await localAccount(localStore) !== owner) throw new EnrollmentFailure("different_account");
            const verified = await draft.confirm(group, confirmSignal);
            void binding.signOut(AbortSignal.timeout(3_000));
            return verified;
          }) };
        },
        close() {
          void binding.signOut(AbortSignal.timeout(3_000));
        },
      };
    } catch (error) {
      void binding.signOut(AbortSignal.timeout(3_000));
      throw localFailure(error);
    }
  }

  return {
    sendSignInCode: (email, signal) => stage("relay.sendCode", () => relay.sendCode(email, signal)),
    authProviders: (signal) => relay.providers(signal),
    ...(input.openOAuth && {
      async signInWithOAuth(provider: OAuthProvider, signal: AbortSignal, options?: { onReopenReady?: (reopen: () => void) => void }) {
        const current = await beforeEnrollment();
        signingIn = null;
        const pollSecretBytes = crypto.getRandomValues(new Uint8Array(32));
        const pollSecret = b64u(pollSecretBytes);
        const state = b64u(sha256(new TextEncoder().encode("bosun/oauth-state/v1"), pollSecretBytes));
        pollSecretBytes.fill(0);
        const url = relay.oauthStartUrl(provider, state);
        const raceAbort = new AbortController();
        const deepLinkAbort = new AbortController();
        const pollAbort = new AbortController();
        const deadline = AbortSignal.timeout(300_000);
        const deepLinkSignal = AbortSignal.any([signal, raceAbort.signal, deepLinkAbort.signal, deadline]);
        const pollSignal = AbortSignal.any([signal, raceAbort.signal, pollAbort.signal, deadline]);
        const pollIntervalMs = input.oauthPollIntervalMs ?? 1_500;

        // Channel A: Instant deep-link callback (bosun://auth/callback).
        const viaDeepLink = (async (): Promise<RelayBinding> => {
          let result: { code: string; state: string };
          try {
            result = await stage("relay.oauth", () => input.openOAuth!(url, state, deepLinkSignal, options?.onReopenReady));
          } catch (error) {
            // Browser failed to launch or deep-link reported an explicit OAuth error: stop polling too.
            pollAbort.abort(error);
            throw error;
          }
          try {
            return await stage("relay.exchangeOAuth", () => relay.exchangeOAuth(result.code, result.state, deepLinkSignal));
          } catch (error) {
            // If poll won the race and consumed the single-use code first, let viaPoll win Promise.any.
            if (enrollmentError(error) !== "invalid_code") pollAbort.abort(error);
            throw error;
          }
        })();

        // Channel B: Zero-port server poll fallback (handles dev builds, Linux, or browser-blocked custom URL schemes).
        const viaPoll = (async (): Promise<RelayBinding> => {
          await waitForRelayRetry(Math.min(1_000, pollIntervalMs), pollSignal);
          for (;;) {
            pollSignal.throwIfAborted();
            try {
              const polled = await relay.pollOAuth(pollSecret, pollSignal);
              if (polled.status === "ok") return polled.binding;
            } catch (error) {
              if (pollSignal.aborted) throw error;
              const code = enrollmentError(error);
              // Surface terminal OAuth failures immediately; tolerate transient network blips while user is in browser.
              if (code === "oauth_failed" || code === "account_disabled" || code === "expired") {
                deepLinkAbort.abort(error);
                throw error;
              }
            }
            await waitForRelayRetry(pollIntervalMs, pollSignal);
          }
        })();

        let binding: RelayBinding;
        try {
          binding = await Promise.any([viaDeepLink, viaPoll]);
        } catch (error) {
          if (deadline.aborted && !signal.aborted) throw new EnrollmentFailure("expired");
          if (error instanceof AggregateError) {
            const meaningful = error.errors.find(err => err instanceof EnrollmentFailure && err.code !== "cancelled")
              ?? error.errors[0];
            throw meaningful ?? new EnrollmentFailure("oauth_failed");
          }
          throw error;
        } finally {
          raceAbort.abort();
        }
        input.onOAuthComplete?.();
        if (binding.email) signingIn = { email: binding.email };
        return resolveSignInBinding(binding, current, signal);
      },
    }),
    ...(input.passkeys && {
      async signInWithPasskey(signal: AbortSignal) {
        const current = await beforeEnrollment();
        signingIn = null;
        const binding = await stage("relay.signInPasskey", () => relay.signInWithPasskey(input.passkeys!, signal));
        return resolveSignInBinding(binding, current, signal);
      },
    }),
    async recoverDirectly(code, signal) {
      let account: string;
      let canonicalCode: string;
      let keys: ReturnType<typeof restoreAccount>;
      try { keys = restoreAccount(code); }
      catch (error) {
        if (error instanceof ProtocolError && error.code === "recovery_upgrade_required") throw new EnrollmentFailure("recovery_upgrade_required");
        throw new EnrollmentFailure("invalid_recovery");
      }
      try {
        account = keys.account;
        const entropy = parseRecoveryCode(code);
        try {
          canonicalCode = recoveryCodeOf(entropy, keys.recoveryVersion === 1 ? keys.account : undefined);
        } finally {
          entropy.fill(0);
        }
      } finally {
        keys.root.seed.fill(0);
        keys.rbox.secretKey.fill(0);
      }
      const current = await beforeEnrollment();
      const { stores } = current;
      const { secureStore, localStore } = stores;
      signingIn = null;
      return withLocalRecovery(async () => {
        const provisioning = provisioningFor(current);
        const resumed = await stage("journal.resume", () => provisioning.resume(signal));
        if (resumed) {
          if (resumed.accountLabel !== account) {
            resumed.close();
            throw new EnrollmentFailure("different_account");
          }
          return resumed;
        }
        const installed = await stage("identity.load", () => ClientIdentity.loadProvisioned(stores, relay.socketUrl));
        if (installed) {
          if (installed.account !== account) {
            await installed.retire();
            throw new EnrollmentFailure("different_account");
          }
          installed.requireCachedAccess();
          await bindAccount(localStore, account, installed);
          await stage("identity.resumeJoined", () => resumeJoined(installed, signal, current));
          return await stage("session.open", () => open(installed, false, signal, current, true));
        }
        const owner = await localAccount(localStore);
        if (owner !== null && owner !== account) throw new EnrollmentFailure("different_account");
        if (resetNative) await stage("identity.credentials", () => checkStoredDeviceKeys(secureStore));
        const device = await stagedJoiner(secureStore, relay.socketUrl, account);
        try {
          const recovered = await recoverJoinedDevice(relay, account, device, canonicalCode, signal);
          try {
            await bindAccount(localStore, recovered.list.account);
            const identity = await ClientIdentity.installJoined(stores, device, recovered.list, relay.socketUrl, recovered.materials);
            await secureStore.delete(joinedSlot(account));
            if (await localStore.getSetting(null, localOnlyRecoveryKey(account)).catch(() => null) !== true) {
              await recoverySync?.save(account, canonicalCode).catch(() => {});
            }
            return await open(identity, false, signal, current, true);
          } finally { eraseMaterials(recovered.materials); }
        } finally {
          device.sign.seed.fill(0);
          device.box.secretKey.fill(0);
        }
      }, true);
    },
    discardLocal,
    ...(resetNative && { resetLocalDevice }),
    async resume(signal, showCached) {
      const current = await beforeEnrollment();
      return withLocalRecovery(async () => {
        const { stores } = current;
        const provisioning = provisioningFor(current);
        signingIn = null;
        const resumed = await stage("resume.journal", () => provisioning.resume(signal));
        if (resumed) return resumed;
        const identity = await stage("resume.identity", () => ClientIdentity.loadProvisioned(stores, relay.socketUrl));
        if (!identity) {
          if (resetNative) await stage("resume.credentials", () => checkStoredDeviceKeys(stores.secureStore));
          return null;
        }
        identity.requireCachedAccess();
        await bindAccount(stores.localStore, identity.account, identity);
        // A pending join still needs the original online resume before exposing an account.
        if (identity.joined && showCached && input.cache && await stores.secureStore.get(joinedSlot(identity.account)) === null) {
          signal.throwIfAborted();
          cachedPreview?.close();
          const lifetime = enrollmentStoreFence();
          const cachedAbort = new AbortController();
          const resumeSignal = AbortSignal.any([signal, cachedAbort.signal]);
          const store = lifetime.guard(current.fence.guard(input.cache));
          const projection = new RecordProjection(store, undefined, (thread, writer) => identity.writerRevocation(thread, writer));
          let readable = true;
          const preview = {
            close() {
              readable = false;
              cachedAbort.abort(new EnrollmentFailure("unavailable"));
            },
            drain: () => lifetime.drain(),
          };
          cachedPreview = preview;
          try {
            showCached(CachedDataSource.fromProjection(store, projection, () => {
              if (!readable || current !== scope || wipe) throw new Error("Enrollment is closed");
              resumeSignal.throwIfAborted();
              identity.requireCachedAccess();
            }, identity.account));
            await stage("resume.joined", async () => {
              for (let attempt = 0; ; attempt++) {
                try {
                  await resumeJoined(identity, resumeSignal, current, () => projection.refreshRevocations());
                  resumeSignal.throwIfAborted();
                  return;
                } catch (error) {
                  resumeSignal.throwIfAborted();
                  if (enrollmentError(error) === "revoked_device") {
                    readable = false;
                    await identity.rememberRelayRevocation();
                    throw new EnrollmentFailure("revoked_device", { cause: error });
                  }
                  const { kind, afterMs } = classifyEnrollmentError(error);
                  if (kind !== "network" && kind !== "server" && kind !== "rate_limited") throw error;
                  await waitForRelayRetry(Math.max(afterMs ?? 0, relayRetryDelay(attempt, 1006, Math.random())), resumeSignal);
                }
              }
            });
          } finally {
            readable = false;
            if (cachedPreview === preview) cachedPreview = undefined;
            await lifetime.drain();
          }
        } else {
          await stage("resume.joined", () => resumeJoined(identity, signal, current));
        }
        return stage("resume.open", () => open(identity, false, signal, current));
      });
    },
    async signIn(signal, credentials) {
      if (!credentials) throw new EnrollmentFailure("failed");
      const current = await beforeEnrollment();
      signingIn = { email: credentials.email };
      const binding = await stage("relay.signIn", () => relay.signIn(credentials.email, credentials.otp, signal));
      return resolveSignInBinding(binding, current, signal);
    },
  };
}
