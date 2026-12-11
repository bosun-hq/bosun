import type { LiveSession } from "../data/live-session";
import type { DataSource } from "../data/source";
import { EnrollmentFailure } from "../enrollment/adapter";
import type { ClientIdentity } from "../identity";
import type { SignActivityKey } from "./live-activity";

export const ANDROID_FCM_CHANNEL = "bosun.android.fcm";
const INTERVAL_MS = 30_000;
const RENEW_BEFORE_MS = 15 * 60_000;
const activityKey = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

export type FcmPushRegistration = {
  v: 0;
  t: "push_register_fcm";
  token: string | null;
  notices: boolean;
  activity: ReturnType<SignActivityKey> | null;
};
type FcmPreferences = { notices: boolean; activity: boolean; showContent: boolean; requestPromotion: boolean };
type Scope = { account: string; device: string };
type FcmCommand = ({ command: "configure"; writers: Readonly<Record<string, string>> } & FcmPreferences & Scope) |
  ({ command: "clear" } & Scope);
const clearRegistration: FcmPushRegistration = {
  v: 0, t: "push_register_fcm", token: null, notices: false, activity: null,
};

let preferences: FcmPreferences | undefined;
const listeners = new Set<() => void>();

export function setAndroidFcmPreferences(next: FcmPreferences): void {
  preferences = next;
  for (const listener of listeners) listener();
}

export function bindAndroidFcm(
  live: Pick<LiveSession, "supportsFcm" | "registerPush"> & { source: Pick<DataSource, "subscribe" | "connection"> },
  identity: Pick<ClientIdentity, "account" | "deviceId" | "status" | "activityWriters" | "roster" |
    "onChange" | "signActivityRegistrationKey">,
  call: (command: FcmCommand) => Promise<unknown>,
  storage: { registered: boolean; setRegistered(value: boolean): Promise<void> },
) {
  const scope = { account: identity.account, device: identity.deviceId };
  let epoch = 0;
  let paused = false;
  let closed = false;
  let mayBeRegistered = storage.registered;
  let acknowledged = "";
  let proof: FcmPushRegistration | undefined;
  let lastIssued = -1;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let work: Promise<void> | undefined;
  let clearing: Promise<void> | undefined;
  let cleared = false;
  const revoked = () => identity.roster().some(device => device.current && device.revokedAt !== undefined);
  const authorityLost = () => identity.status === "fork" || revoked() || live.source.connection() === "needs_recovery";
  const disabled = () => preferences !== undefined && !preferences.notices && !preferences.activity;

  function clearNative(): Promise<void> {
    if (cleared) return Promise.resolve();
    clearing ??= call({ command: "clear", ...scope }).then(() => {
      cleared = true;
      acknowledged = "";
      proof = undefined;
    }).finally(() => { clearing = undefined; });
    return clearing;
  }

  async function clearServer(): Promise<boolean> {
    if (!mayBeRegistered) return true;
    if (!revoked() && await live.registerPush(clearRegistration) !== "registered") return false;
    await storage.setRegistered(false);
    mayBeRegistered = false;
    return true;
  }

  async function refresh() {
    const observed = epoch;
    const current = () => !closed && !paused && observed === epoch;
    if (authorityLost()) {
      await clearNative();
      return;
    }
    const wanted = preferences;
    if (!wanted) return;
    if (!wanted.notices && !wanted.activity) {
      await clearNative();
      if (current() && live.supportsFcm()) await clearServer();
      return;
    }
    await clearing;
    if (!current() || identity.status !== "ready" || !live.supportsFcm()) return;
    const writers = identity.activityWriters();
    // Mark this before the call. Clearing native state must also work when the
    // app has been interrupted during asynchronous token acquisition.
    cleared = false;
    const value = await call({ command: "configure", ...scope, writers, ...wanted });
    if (!current() || !live.supportsFcm() || identity.status !== "ready") return;
    if (!value || typeof value !== "object" || !("token" in value) ||
        typeof value.token !== "string" || !value.token || value.token.length > 2_048 || /[^!-~]/.test(value.token)) return;
    const token = value.token;
    const key = wanted.activity && "key" in value && typeof value.key === "string" && activityKey.test(value.key)
      ? value.key : null;
    if (!wanted.notices && !key) return;
    const now = Date.now();
    const previous = proof?.activity;
    let activity = null;
    if (key) {
      if (proof?.token === token && proof.notices === wanted.notices && previous?.key === key &&
          previous.expires - now > RENEW_BEFORE_MS) {
        activity = previous;
      } else {
        const issued = Math.max(now, lastIssued + 1);
        activity = identity.signActivityRegistrationKey(key, issued);
        lastIssued = issued;
      }
    }
    proof = { v: 0, t: "push_register_fcm", token, notices: wanted.notices, activity };
    const encoded = JSON.stringify(proof);
    if (encoded === acknowledged) return;
    if (!mayBeRegistered) {
      await storage.setRegistered(true);
      mayBeRegistered = true;
      if (!current()) return;
    }
    const result = await live.registerPush(proof);
    if (result === "stale_push_key") proof = undefined;
    if (result === "registered" && current()) acknowledged = encoded;
  }

  function schedule(delay: number): void {
    if (closed || paused || timer || work) return;
    timer = setTimeout(() => {
      timer = undefined;
      const observed = epoch;
      work = refresh().catch(() => {}).finally(() => {
        work = undefined;
        schedule(epoch === observed ? INTERVAL_MS : 0);
      });
    }, delay);
  }

  function changed(): void {
    epoch++;
    clearTimeout(timer);
    timer = undefined;
    if (!closed && (authorityLost() || disabled())) void clearNative().catch(() => {});
    schedule(0);
  }

  const unobserve = identity.onChange(changed);
  const unsubscribe = live.source.subscribe(event => {
    if (event.type !== "connection") return;
    acknowledged = "";
    changed();
  });
  listeners.add(changed);
  schedule(0);

  return {
    nativeChanged: changed,
    async signOut(options?: { force?: boolean }) {
      paused = true;
      changed();
      try {
        await clearNative().catch(() => {});
        await work;
        if (options?.force) {
          if (mayBeRegistered) {
            await storage.setRegistered(false).catch(() => {});
            mayBeRegistered = false;
          }
          return;
        }
        if (!await clearServer()) throw new EnrollmentFailure("push_unregister");
      } catch (error) {
        paused = false;
        acknowledged = "";
        changed();
        throw error;
      }
    },
    close() {
      closed = true;
      changed();
      listeners.delete(changed);
      unobserve();
      unsubscribe();
    },
  };
}
