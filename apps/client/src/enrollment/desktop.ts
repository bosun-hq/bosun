import { ProtocolError } from "@bosun/protocol";
import { DeviceRemoval, removalJournalSlot, type DeviceRemovalOptions, type MachineRemovalResult } from "./device-removal";
import { accountData } from "./account-data";
import { isAccountId, isDeviceId, type PairInvitationClaim } from "@bosun/identity";
import type { DataSource } from "../data/source";
import { CachedDataSource } from "../data/cached";
import { RecordProjection, type ProjectionStore } from "../data/record-projection";
import { ClientIdentity, relayRevocationSlot, type IdentitySettings } from "../identity";
import { checkStoredDeviceKeys } from "../identity/device-keys";
import { accountDetails, clearProfile, updateProfile } from "./account";
import { enrollmentError, EnrollmentFailure, type EnrollmentAdapter, type SponsorAdapter, type VerifiedEnrollment } from "./adapter";
import type { StagingLocalServicePort } from "./staging-local-service";
import { firstDevice } from "./first-device";
import { eraseMaterials, joinedKeys, joinedSlot, stagedJoiner, type EnrollmentRelay } from "./joined-device";
import { existingAccount, pairingSponsor } from "./pairing";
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
      beforeSignOut?(): Promise<void>; cutoff?: DeviceRemovalOptions["cutoff"] }>;
  local?: Parameters<typeof pairingSponsor>[0]["local"];
  localUpgrade?: boolean;
  stagingLocal?: Parameters<typeof pairingSponsor>[0]["local"];
  stagingService?(identity: ClientIdentity, pairing: SponsorAdapter, signal: AbortSignal, source: DataSource): StagingLocalServicePort;
  presentation?: Parameters<typeof existingAccount>[0]["presentation"];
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
    const pairing = pairingSponsor({ relay, identity, claim: claimFor(localStore), ...(local && { local }) });
    const stagingLifetime = new AbortController();
    const slot = recoveryRotationSlot(identity.account, device.device);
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
      let closed = false;
      const loginMethods = relay.loginMethods?.(identity.account);
      const details = await accountDetails({
        identity, relay: relay.socketUrl, storage: localStore, ...(loginMethods && { loginMethods }),
        async removeDevice(target) {
          if (closed || !removal) throw new EnrollmentFailure("unavailable");
          return removal.remove(target);
        },
        recoveryRotation: rotation,
        async signOut() {
          if (current !== scope) return;
          if (!closed && live.beforeSignOut) await live.beforeSignOut();
          const releaseLocal = closed ? undefined : live.prepareSignOut?.().catch(() => {});
          close();
          void current.fence.drain();
          retiring ??= async () => {
            await releaseLocal;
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
      return {
        kind: "verified", source: live.source, pairing: { ...pairing, canPairLocal: !!input.local }, offerLocalMachine: offerLocalMachine && !!input.local, details,
        ...(stagingService && { stagingLocalService: stagingService }),
        ...(input.localUpgrade && { localAttachment: {
          account: identity.account,
          relay: relay.socketUrl,
          enrollMachine: pairing.enrollLocalMachine,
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
      if (localProblem(error) === "locked") throw new EnrollmentFailure("store_locked");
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
      if (localProblem(error) === "locked") throw new EnrollmentFailure("store_locked");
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
      if (localProblem(error) === "locked") throw error;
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
      async restore(device, checkpoint, signal) {
        const identity = await ClientIdentity.loadProvisioned(stores, relay.socketUrl, {
          device: device.device, checkpoint,
        });
        return identity ? open(identity, true, signal, current) : null;
      },
      async finish(device, list, signal) {
        await bindAccount(localStore, list.account);
        const identity = await ClientIdentity.installFirstDevice(stores, device, list, relay.socketUrl);
        // The recovery code was confirmed on screen before the account was created.
        return open(identity, true, signal, current, true);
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
      const materials = await joinedKeys(relay, list, device, active);
      try { identity.hydrateEnrollmentKeys(materials); }
      finally { eraseMaterials(materials); }
    } finally { socket.close(); }
    await current.stores.secureStore.delete(joinedSlot(identity.account));
  }

  return {
    sendSignInCode: (email, signal) => stage("relay.sendCode", () => relay.sendCode(email, signal)),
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
      const { stores } = current;
      const { secureStore, localStore } = stores;
      const provisioning = provisioningFor(current);
      signingIn = { email: credentials.email };
      const binding = await stage("relay.signIn", () => relay.signIn(credentials.email, credentials.otp, signal));
      try {
        const resumed = await withLocalRecovery(() => stage("journal.resume", () => provisioning.resumeWith(binding, signal)), true);
        if (resumed) {
          binding.close();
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
            binding.close();
            return verified;
          }
          const owner = await localAccount(localStore);
          if (owner !== null && owner !== account) throw new EnrollmentFailure("different_account");
          if (resetNative) await stage("identity.credentials", () => checkStoredDeviceKeys(secureStore));
          return existingAccount({
            relay, binding, claim: claimFor(localStore),
            ...(input.presentation && { presentation: input.presentation }),
            device: () => withLocalRecovery(() => stagedJoiner(secureStore, relay.socketUrl, account)),
            finish: (device, list, materials, abort, how) => withLocalRecovery(async () => {
              await bindAccount(localStore, list.account);
              const identity = await ClientIdentity.installJoined(stores, device, list, relay.socketUrl, materials);
              await secureStore.delete(joinedSlot(account));
              return open(identity, false, abort, current, how?.recovered === true);
            }),
          });
        }
        return {
          kind: "first",
          async prepare(abort) {
            const owner = await localAccount(localStore);
            const draft = await withLocalRecovery(() => provisioning.prepare(binding, abort));
            return { ...draft, replacesLocalData: owner !== null, confirm: (group, signal) => withLocalRecovery(async () => {
              if (await localAccount(localStore) !== owner) throw new EnrollmentFailure("different_account");
              return draft.confirm(group, signal);
            }) };
          },
          close: binding.close,
        };
      } catch (error) {
        binding.close();
        throw localFailure(error);
      }
    },
  };
}
