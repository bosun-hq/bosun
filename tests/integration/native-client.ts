// The desktop and mobile client without its windows, signed in to a relay in this process.
import { LiveSession } from "../../apps/client/src/data/live-session.ts";
import type { ProjectionStore } from "../../apps/client/src/data/record-projection.ts";
import { desktopEnrollment } from "../../apps/client/src/enrollment/desktop.ts";
import type { PasskeyPlatform } from "../../apps/client/src/enrollment/login-methods-port.ts";
import { provisioningRelay } from "../../apps/client/src/enrollment/provisioning-relay.ts";
import type { RecoverySyncStorage } from "../../apps/client/src/enrollment/recovery-sync.ts";
import type { ClientIdentity } from "../../apps/client/src/identity";
import { testFrameReplayStore } from "../../packages/identity/src/frame-replay.fixture.ts";

export function memoryVault(): RecoverySyncStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    async get(slot) { return map.get(slot) ?? null; },
    async set(slot, value) { map.set(slot, value); },
    async delete(slot) { map.delete(slot); },
  };
}

export function makeClient(
  wsUrl: string, origin: string, sharedSync?: RecoverySyncStorage,
  presentation?: { name: string; platform: string }, passkeys?: PasskeyPlatform,
) {
  const credentials = memoryVault();
  const settings = new Map<string, string | boolean>();
  const acceptFrame = testFrameReplayStore();
  let boundAccount: string | null = null;
  const relay = provisioningRelay(wsUrl, (url, init) => {
    const headers = new Headers(init?.headers);
    headers.set("Origin", origin);
    return fetch(url, { ...init, headers });
  });
  const store: ProjectionStore = {
    async applyProjection() {},
    async listThreads() { return []; },
    async threadState() { return { cursors: [] }; },
    async timeline() { return []; },
    async timelineAfter() { return []; },
    async timelineAround() { return null; },
    async search() { return []; },
    async searchThread() { return []; },
  };
  const mounted: ClientIdentity[] = [];
  const adapter = desktopEnrollment({
    relay,
    stores: {
      secureStore: credentials,
      localStore: {
        async getSetting(_acc, key) { return settings.get(key) ?? null; },
        async setSetting(_acc, key, value) {
          if (value === null) settings.delete(key);
          else settings.set(key, value);
        },
        async bindAccount(account) {
          if (boundAccount !== null && boundAccount !== account) return false;
          boundAccount = account;
          return true;
        },
        async purgeAccount() { boundAccount = null; },
        async acceptFrame(thread, author, boot, n, at, now) {
          return acceptFrame({ thread, author, boot, n, at, now });
        },
      },
    },
    ...(sharedSync && { recoverySync: sharedSync }),
    ...(presentation && { presentation }),
    ...(passkeys && { passkeys }),
    async mount(identity, onJoinAnnouncement, _signal, guard) {
      const live = new LiveSession({
        identity, store: guard(store), url: wsUrl, allowInsecureLoopback: true, onJoinAnnouncement,
      });
      mounted.push(identity);
      live.start();
      return {
        source: live.source,
        close() { live.stop(); },
      };
    },
  });
  return { adapter, relay, credentials, settings, mounted };
}
