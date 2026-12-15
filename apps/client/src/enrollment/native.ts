import { createFencedArtifactHost, createNativeArtifactStorage, nativeArtifactHost } from "../net/native-artifact-host";
import { nativePreviewHost } from "../net/native-preview-host";
import { liveActivity } from "bosun/live-activity";
import { localStore } from "bosun/local-store";
import { nativePublishPlatform } from "./native-publish";
import { clearCryptoCaches, registerNativeCrypto } from "@bosun/crypto";
import { clearActivityKeyCache, clearVerifiedMetaCache } from "@bosun/identity";
import { accountHttp, localPair, nativeCrypto, secureStore } from "bosun/native";

if (typeof nativeCrypto?.ed25519Verify === "function") {
  registerNativeCrypto(nativeCrypto);
}
import { host, Notifications, platform, UrlScheme } from "nsh";
import { openOAuthSignIn } from "../oauth-browser";
import { Application, currentWindow } from "nsh/desktop";
import { LiveSession } from "../data/live-session";
import { ANDROID_ACTIVITY_CHANNEL, bindAndroidActivity } from "../notify/android-activity";
import { ANDROID_FCM_CHANNEL, bindAndroidFcm } from "../notify/android-fcm";
import { bindIosActivity } from "../notify/ios-session";
import { iosLiveActivity } from "../notify/live-activity";
import { rasterizePdf } from "../data/native-pdf-preview";
import type { ClientIdentity } from "../identity";
import { enrollmentError, EnrollmentFailure, unavailableEnrollment, type EnrollmentAdapter } from "./adapter";
import { desktopEnrollment } from "./desktop";
import type { watchIosRelay } from "./ios";
import { connectLocalPair } from "./local-pair";
import { localProjectRegistration } from "./local-project-registration";
import { nativeAccountFetch } from "./native-account-transport";
import { provisioningRelay } from "./provisioning-relay";
import { nativePrivatePermissionAvailable, openNativePrivateSocket } from "../net/native-private-socket";
import { createWriterLocalSessionGate } from "./local-mode";
import { hasStoredLocalSession, openNativeLocalSession } from "./local-session";
import { stagingLocalService } from "./staging-local-service";
import { recentFilesStore } from "../ui/recentFiles";
import { clearMarkdownCaches } from "../ui/charts/markdown";

const recoverySetting = "relay-chain-recovery-required";
const iosPushRegistration = "ios-push-registration-may-exist";
const androidPushRegistration = "android-push-registration-may-exist";

async function clearDesktopNotifications(): Promise<void> {
  await Notifications.closeAll();
  await Notifications.setBadge(0).catch(() => {});
}

export function nativeEnrollment(
  endpoint: string | undefined,
  watchRelay?: ReturnType<typeof watchIosRelay>,
  liveRelayUrl?: string,
  localMachine = true,
  stagingApp = false,
  bundledService = true,
): EnrollmentAdapter {
  if (!endpoint) return unavailableEnrollment;
  let relay: ReturnType<typeof provisioningRelay>;
  try { relay = provisioningRelay(endpoint, nativeAccountFetch); } catch { return unavailableEnrollment; }

  const useLocalMachine = platform.os === "macos" && localMachine;
  const useStagingMachine = platform.os === "macos" && stagingApp && bundledService;
  const android = platform.os === "android";
  if (android && !relay.socketUrl.startsWith("wss:")) return unavailableEnrollment;
  const desktop = platform.os === "macos" || platform.os === "linux" || platform.os === "windows";
  const writerLocalSession = createWriterLocalSessionGate();
  const localUpgrade = (platform.os === "macos" || platform.os === "linux") && bundledService;
  const appleSync = platform.os === "macos" || platform.os === "ios"
    ? {
        get: (slot: string) => slot.startsWith("recovery-sync-v1:") ? secureStore.get(slot) : Promise.resolve(null),
        set: (slot: string, value: string) => slot.startsWith("recovery-sync-v1:") ? secureStore.set(slot, value) : Promise.reject(new Error("invalid recovery sync slot")),
        delete: (slot: string) => slot.startsWith("recovery-sync-v1:") ? secureStore.delete(slot) : Promise.resolve(),
      }
    : undefined;
  async function openNativeOAuth(
    startUrl: string,
    expectedState: string,
    signal: AbortSignal,
    onReopenReady?: (reopen: () => void) => void,
  ): Promise<{ code: string; state: string }> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      let done = false;
      const finish = (fn: () => void) => {
        if (done) return;
        done = true;
        stop();
        signal.removeEventListener("abort", onAbort);
        fn();
      };
      const onAbort = () => finish(() => reject(signal.reason ?? new EnrollmentFailure("oauth_cancelled")));
      const stop = UrlScheme.on("open", ({ url }) => {
        if (!url.startsWith("bosun://auth/callback")) return;
        const parsed = URL.parse(url);
        if (!parsed) return;
        const returnedState = parsed.searchParams.get("state");
        if (returnedState !== expectedState) return;
        const error = parsed.searchParams.get("error");
        if (error) {
          finish(() => reject(new EnrollmentFailure(error === "account_disabled" ? "account_disabled" : "oauth_failed")));
          return;
        }
        const code = parsed.searchParams.get("code");
        if (!code) {
          finish(() => reject(new EnrollmentFailure("oauth_failed")));
          return;
        }
        finish(() => resolve({ code, state: returnedState }));
      });
      signal.addEventListener("abort", onAbort, { once: true });
      const launch = () => {
        void openOAuthSignIn(startUrl).then(result => {
          if (!result.opened) finish(() => reject(new EnrollmentFailure("oauth_failed")));
        }).catch(() => finish(() => reject(new EnrollmentFailure("oauth_failed"))));
      };
      onReopenReady?.(launch);
      launch();
    });
  }

  const adapter = desktopEnrollment({
    relay, cache: localStore, stores: { secureStore, localStore }, localUpgrade,
    openOAuth: openNativeOAuth,
    ...(desktop && {
      onOAuthComplete() {
        try {
          const win = currentWindow();
          win.show();
          win.focus();
        } catch { /* Non-windowed test host or unsupported platform */ }
      },
    }),
    ...(appleSync && { recoverySync: appleSync }),
    ...(desktop && { clearDesktopNotifications }),
    clearArtifactCache(account) {
      try { nativeArtifactHost.clearCache(account); } catch { /* Best-effort local cache cleanup. */ }
    },
    async clearPreviousAccount(identity, account, signal) {
      const activity = iosLiveActivity(platform.os, () => liveActivity);
      const registration = activity ? iosPushRegistration : android ? androidPushRegistration : undefined;
      if (registration && await localStore.getSetting(account, registration) === true) {
        if (!identity) throw new EnrollmentFailure("replacement_push");
        try {
          const socket = await relay.connect(account, identity.enrollmentDevice(), signal);
          try {
            if (!socket.clearPush) throw new EnrollmentFailure("replacement_push");
            await socket.clearPush(android ? "fcm" : "apns");
          } finally { socket.close(); }
        } catch (error) {
          signal.throwIfAborted();
          if (enrollmentError(error) !== "revoked_device") throw new EnrollmentFailure("replacement_push", { cause: error });
        }
      }
      if (android && identity) await host.call(ANDROID_FCM_CHANNEL, { command: "clear", account, device: identity.deviceId });
      await activity?.reset();
      clearCryptoCaches();
      clearVerifiedMetaCache();
      clearActivityKeyCache();
      clearMarkdownCaches();
      await recentFilesStore.clear().catch(() => {});
      if (desktop || android) await clearDesktopNotifications();
    },
    ...(platform.os === "macos" && { async resetLocalDevice() {
      clearCryptoCaches();
      clearVerifiedMetaCache();
      clearActivityKeyCache();
      clearMarkdownCaches();
      try { nativeArtifactHost.clearCache(null); } catch { /* Best-effort local cache cleanup. */ }
      await localStore.backupAndReset();
      // The native shell caches its local preference values until the app restarts.
      try { Application.restart(); } catch { /* Development hosts may not support restart. */ }
    } }),
    ...(useLocalMachine && { local: (signal: AbortSignal) => connectLocalPair(localPair, signal) }),
    ...(useStagingMachine && {
      stagingLocal: (signal: AbortSignal) => connectLocalPair({
        connect: () => localPair.connectStaging(), send: (id, frame) => localPair.send(id, frame),
        receive: id => localPair.receive(id), check: id => localPair.check(id), close: id => localPair.close(id),
      }, signal, false),
      stagingService: (identity, pairing, signal, source) => stagingLocalService({
        account: identity.account, run: request => localPair.stagingService(request), pairing, signal,
        authorize: () => identity.requirePairing(),
        async online(device) {
          const machine = (await source.machines()).find(value => value.id === device);
          return source.connection() === "connected" && machine?.online === true && machine.inventorySeq !== undefined;
        },
        watchPresence: listener => source.subscribe(event => {
          if (event.type === "machines" || event.type === "connection") listener();
        }),
      }),
    }),
    ...(platform.os === "ios" && { presentation: { name: platform.idiom === "pad" ? "iPad" : "iPhone", platform: "ios" } }),
    ...(android && { presentation: { name: "Android", platform: "android" } }),
    ...(platform.os === "linux" && { presentation: { name: "Linux", platform: "linux" } }),
    async mount(identity, onJoinAnnouncement, signal, guard, removeMachine) {
      const store = guard(localStore);
      const required = await store.getSetting(identity.account, recoverySetting) === true;
      signal.throwIfAborted();
      const terminal = useLocalMachine ? nativeLocalTerminal(identity) : undefined;
      // Staging can register folders via its own socket without opting into local production pairing.
      const projectRegistration = platform.os === "macos" || platform.os === "linux"
        ? localProjectRegistration(identity, {
          connect: () => localPair.connectProjectAdd(),
          send: (id, frame) => localPair.send(id, frame),
          receive: id => localPair.receive(id),
          check: id => localPair.check(id),
          close: id => localPair.close(id),
          pickProjectDirectory: () => localPair.pickProjectDirectory(),
        }) : undefined;
      // This Mac's own paired bosund decides whether native Claude Code and Codex history is imported: an explicit, machine-local
      // choice over the same-UID control socket, never the relay. Staging does not opt in to the production local socket.
      const nativeHistoryConsent = useLocalMachine ? {
        read: () => localPair.getNativeHistoryConsent(identity.account),
        set: (device: string, enabled: boolean) => localPair.setNativeHistoryConsent(identity.account, device, enabled),
      } : undefined;
      const artifactHostSession = createFencedArtifactHost();
      const artifactStorage = createNativeArtifactStorage(store);
      const live = new LiveSession({
        removeMachine,
        ...(platform.os === "macos" && { publishPlatform: nativePublishPlatform(accountHttp, guard(secureStore), identity.account, identity.deviceId) }),
        identity, store, rasterizePdf, url: relay.socketUrl, allowInsecureLoopback: !android, onJoinAnnouncement,
        ...(desktop && { writerLocalAttachment: writerLocalSession.read }),
        previewPlatform: { host: nativePreviewHost },
        artifactPlatform: { host: artifactHostSession, storage: artifactStorage },
        openPrivateSocket: openNativePrivateSocket,
        initiallyUnconfirmedPrivatePermission: () => platform.os === "ios" && !nativePrivatePermissionAvailable(),
        ...(liveRelayUrl && { liveRelayUrl }),
        ...(terminal && { localTerminalAccess: terminal.access }),
        ...(projectRegistration && { desktopProjectPicker: projectRegistration.picker }),
        ...(nativeHistoryConsent && { nativeHistoryConsent }),
        recovery: { required,
          remember: () => store.setSetting(identity.account, recoverySetting, true),
          complete: () => store.setSetting(identity.account, recoverySetting, false),
        },
      });
      const unsubscribe = terminal && live.source.subscribe(event => {
        if (event.type === "connection" && event.state === "connected") void terminal.access.identify();
      });
      const nativeActivity = iosLiveActivity(platform.os, () => liveActivity);
      const iosActivity = nativeActivity && bindIosActivity(live, identity, nativeActivity, {
        registered: await store.getSetting(identity.account, iosPushRegistration) === true,
        setRegistered: value => store.setSetting(identity.account, iosPushRegistration, value),
      });
      const source = Object.assign(live.source, nativeActivity && { setActivityContentVisibility: nativeActivity.privacy });
      const stopAndroidActivity = android ? bindAndroidActivity(live.source, identity,
        command => host.call(ANDROID_ACTIVITY_CHANNEL, command)) : undefined;
      const androidFcm = android ? bindAndroidFcm(live, identity,
        command => host.call(ANDROID_FCM_CHANNEL, command, { timeout: 8_000 }), {
          registered: await store.getSetting(identity.account, androidPushRegistration) === true,
          setRegistered: value => store.setSetting(identity.account, androidPushRegistration, value),
        }) : undefined;
      const stopWatchingFcm = androidFcm && host.on("bosun.android.fcm.changed", androidFcm.nativeChanged);
      const stopWatching = watchRelay?.(foreground => {
        live.setRelayForeground(foreground);
        iosActivity?.foreground(foreground);
      });
      live.start();
      return { source,
        ...(iosActivity && { settled: iosActivity.settled }),
        close() {
          artifactHostSession.close();
          stopWatching?.();
          unsubscribe?.();
          terminal?.close();
          projectRegistration?.close();
          iosActivity?.close();
          stopWatchingFcm?.();
          androidFcm?.close();
          void stopAndroidActivity?.();
          live.stop();
        },
        ...((terminal || projectRegistration) && { async prepareSignOut() {
          projectRegistration?.close();
          await terminal?.prepareSignOut();
        } }),
        ...(iosActivity && { beforeSignOut: (options?: { force?: boolean }) => iosActivity.signOut(options) }),
        ...(stopAndroidActivity && { async beforeSignOut(options?: { force?: boolean }) {
          await androidFcm?.signOut(options);
          await stopAndroidActivity();
        } }),
        cutoff: (writer, sign) => live.verifiedRemovalCutoff(writer, sign) };
    },
  });
  return {
    ...adapter,
    ...(!bundledService && { withoutLocalService: true }),
    ...(desktop && {
      openLocalSession(signal: AbortSignal, options?: { existingOnly?: boolean }) {
        const attempt = async () => {
          const channel = stagingApp ? "staging" : "production";
          if (options?.existingOnly && !await hasStoredLocalSession(localStore, channel)) return null;
          signal.throwIfAborted();
          return openNativeLocalSession({
            bridge: localPair,
            secureStore,
            localStore,
            channel,
            ...(!bundledService && { bundledService }),
            ...(platform.os === "macos" && { publishPlatform: nativePublishPlatform.bind(null, accountHttp) }),
            rasterizePdf,
            previewPlatform: { host: nativePreviewHost },
            artifactPlatform: { host: createFencedArtifactHost(), storage: createNativeArtifactStorage(localStore) },
          }, signal);
        };
        return writerLocalSession.track(attempt());
      },
    }),
  };
}

function nativeLocalTerminal(identity: ClientIdentity) {
  const localLifetime = new AbortController();
  let signingOut = false;
  const requestLocalTerminal = async (selection: Parameters<typeof identity.signLocalTerminal>[1], machine?: string) => {
    if (signingOut && selection.action !== "forget") throw new Error("local enrollment is signing out");
    const deadline = AbortSignal.any([localLifetime.signal, AbortSignal.timeout(selection.action === "forget" ? 1_000 : 5_000)]);
    const link = await connectLocalPair(localPair, deadline, false);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    try {
      const challenge: unknown = JSON.parse(decoder.decode(await link.receive(deadline)));
      const signed = identity.signLocalTerminal(challenge, selection, machine);
      deadline.throwIfAborted();
      link.send(new TextEncoder().encode(JSON.stringify(signed.proof)));
      const result: unknown = JSON.parse(decoder.decode(await link.receive(deadline)));
      if (!result || typeof result !== "object" || !("t" in result) || result.t !== "terminal_access_ready") {
        throw new Error("local terminal access unavailable");
      }
      return signed.machine;
    } finally { link.close(); }
  };
  let requests = Promise.resolve();
  const localTerminal = (...args: Parameters<typeof requestLocalTerminal>) => {
    const result = requests.then(() => requestLocalTerminal(...args));
    requests = result.then(() => {}, () => {});
    return result;
  };
  let lookup: Promise<string | undefined> | undefined;
  const identify = () => lookup ??= localTerminal({ action: "identify" }).catch(() => undefined)
    .finally(() => { lookup = undefined; });
  return {
    access: {
      identify,
      async allow(machine: string, project: string) { await localTerminal({ action: "allow", project }, machine); },
    },
    close() { if (!signingOut) localLifetime.abort(); },
    prepareSignOut() {
      signingOut = true;
      return localTerminal({ action: "forget" }).then(() => {}).finally(() => localLifetime.abort());
    },
  };
}
