import type { LiveSession } from "../data/live-session";
import type { DataSource } from "../data/source";
import { EnrollmentFailure } from "../enrollment/adapter";
import type { ClientIdentity } from "../identity";
import { ActivityRegistration, type iosLiveActivity } from "./live-activity";
import { readVerifiedActivitySnapshot } from "./activity-snapshot";

type NativeActivity = NonNullable<ReturnType<typeof iosLiveActivity>>;
const CLEAR = { v: 0, t: "push_register", notification: null, activity: null, update: null } as const;
const INTERVAL_MS = 5_000;

export function bindIosActivity(
  live: Pick<LiveSession, "supportsPush" | "registerPush"> & {
    source: Pick<DataSource, "connection" | "subscribe" | "threads" | "thread" | "machines" | "timeline">;
  },
  identity: Pick<ClientIdentity, "account" | "deviceId" | "activityWriters" | "roster" |
    "status" | "onChange" | "signActivityRegistrationKey">,
  activity: NativeActivity,
  storage: { registered: boolean; setRegistered(value: boolean): Promise<void> },
) {
  const registration = new ActivityRegistration((key, at) => identity.signActivityRegistrationKey(key, at));
  let foreground = true;
  let closed = false;
  let busy: Promise<void> | undefined;
  let lastMembership = "";
  let rosterWrite = Promise.resolve();
  let mayBeRegistered = storage.registered;
  let lastRegistration = "";
  let lastProjection = "";
  let lastProjectionAt = 0;
  let wasActive = false;
  let sessionEpoch = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const legacyReads = new Set<string>();

  function schedule(delay = 150) {
    if (closed || !foreground || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (closed || !foreground || busy || identity.status !== "ready" || live.source.connection() !== "connected") return;
      busy = refresh().catch(() => {}).finally(() => {
        busy = undefined;
        schedule(INTERVAL_MS);
      });
    }, delay);
  }

  async function refresh() {
    const epoch = sessionEpoch;
    const current = () => !closed && foreground && sessionEpoch === epoch && identity.status === "ready" && live.source.connection() === "connected";
    await updateRoster();
    if (!current()) return;
    const snapshot = await readVerifiedActivitySnapshot(live.source, Date.now(), legacyReads);
    if (!current()) return;
    const projection = JSON.stringify({ ...snapshot, lastSync: undefined });
    const active = snapshot.counts.running + snapshot.counts.waiting > 0;
    const age = Date.now() - lastProjectionAt;
    if (active !== wasActive || age >= 60_000 || (age >= INTERVAL_MS && lastProjection !== projection)) {
      await activity.publish(snapshot);
      if (!current()) return;
      lastProjection = projection;
      lastProjectionAt = Date.now();
      wasActive = active;
    }
    if (!live.supportsPush()) return;
    const [notification, tokens] = await Promise.all([activity.notificationToken(), activity.tokens()]);
    if (!current()) return;
    const replacement = registration.replacement(notification, tokens);
    const serialized = JSON.stringify(replacement);
    if (serialized === lastRegistration) return;
    const populated = !!(replacement.notification || replacement.activity);
    if (populated && !mayBeRegistered) {
      await storage.setRegistered(true);
      mayBeRegistered = true;
      if (!current()) return;
    }
    const outcome = await live.registerPush(replacement);
    if (outcome === "stale_push_key") {
      registration.invalidateProof();
      return;
    }
    if (outcome !== "registered" || !current()) return;
    if (!populated && mayBeRegistered) {
      await storage.setRegistered(false);
      mayBeRegistered = false;
    }
    lastRegistration = serialized;
  }

  const revoked = () => identity.status !== "fork" && identity.roster().some(device => device.current && device.revokedAt !== undefined);

  function updateRoster() {
    let membership: Parameters<NativeActivity["configure"]>[0];
    try {
      membership = { account: identity.account, device: identity.deviceId, writers: identity.activityWriters() };
    } catch {
      if (identity.status === "fork" || revoked()) {
        lastMembership = "";
        rosterWrite = rosterWrite.then(() => activity.reset()).catch(() => {});
      }
      return rosterWrite;
    }
    const key = JSON.stringify(membership);
    if (lastMembership !== key) {
      lastMembership = key;
      rosterWrite = rosterWrite.then(() => activity.configure(membership)).catch(async () => {
        if (lastMembership === key) lastMembership = "";
        await activity.reset().catch(() => {});
      });
    }
    return rosterWrite;
  }

  const unsubscribe = live.source.subscribe(event => {
    if (event.type === "connection") {
      sessionEpoch++;
      lastRegistration = "";
      lastProjection = "";
      if (event.state !== "connected") return;
    } else if (event.type !== "thread" && event.type !== "progress" && event.type !== "machines") return;
    clearTimeout(timer);
    timer = undefined;
    schedule();
  });
  const unobserve = identity.onChange(() => {
    if (closed) return;
    sessionEpoch++;
    // Capture the freshly verified roster now, even if this socket disconnects before native I/O finishes.
    void updateRoster();
    schedule();
  });
  void updateRoster();
  return {
    foreground(value: boolean) {
      foreground = value;
      if (!value) {
        sessionEpoch++;
        clearTimeout(timer);
        timer = undefined;
      } else schedule();
    },
    async signOut(options?: { force?: boolean }) {
      closed = true;
      clearTimeout(timer);
      await busy;
      if (mayBeRegistered) {
        if (options?.force) {
          await storage.setRegistered(false).catch(() => {});
          mayBeRegistered = false;
        } else {
          const outcome = revoked() ? "registered" : await live.registerPush(CLEAR);
          if (outcome !== "registered") {
            closed = false;
            schedule();
            throw new EnrollmentFailure("push_unregister");
          }
          await storage.setRegistered(false).catch(() => {});
          mayBeRegistered = false;
        }
      }
      await rosterWrite;
      await activity.reset().catch(() => {});
    },
    close() {
      closed = true;
      clearTimeout(timer);
      unsubscribe();
      unobserve();
    },
    async settled() {
      await busy;
      await rosterWrite;
    },
  };
}
