// Desktop notifications over the store (BOS-408): data events become signals, the policy decides,
// and the result goes to the system's notification center, or to in-app banners while the system
// one is unavailable (an unsigned dev build, permission not given). Presses deep-link to the
// thread and item. Settings are this device's own.
import { runtimeByLabel } from "../data/runtime-registry";
import { batch, effect, lifecycle, platform, signal, Storage, untracked } from "nsh";
import { targetPlace } from "../data/subtask-target";
import { notifiableTitle } from "../data/threadTitle";
import type { ThreadId } from "../data/types";
import type { Store } from "../store";
import { setAndroidActivityPreferences } from "./android-activity";
import { setAndroidFcmPreferences } from "./android-fcm";
import { parseLink } from "./deeplink";
import { type Focus, type Notification, NotificationPolicy, type NotifySettings, type PolicyOptions } from "./policy";
import { itemNotificationKind, type NotifyInput, SignalTracker } from "./signals";
import { type NotificationSink, nshSink, type Permission } from "./sink";

export type SettingsStore = { load(): Promise<string | null>; save(value: string): Promise<void> };

const SETTINGS_KEY = "bosun.notifications.v1";

/** This device's storage (`Storage` of "nsh"). */
export function nshSettingsStore(): SettingsStore {
  return {
    load: async () => {
      try {
        return await Storage.getItem(SETTINGS_KEY);
      } catch {
        return null;
      }
    },
    save: async (value) => {
      try {
        await Storage.setItem(SETTINGS_KEY, value);
      } catch {
        // a full or missing store keeps the settings for this run only
      }
    },
  };
}

const DESKTOP = new Set(["macos", "linux", "windows"]);

/** Notifications on; content shown on desktops (rendered on the device after decryption) and
 * hidden elsewhere, where a lock screen shows them to anyone. */
export function defaultSettings(os: string = platform.os): NotifySettings {
  return { enabled: true, showContent: DESKTOP.has(os), muted: [] };
}

function parseSettings(raw: string | null, fallback: NotifySettings): NotifySettings {
  if (!raw) return fallback;
  try {
    const v = JSON.parse(raw) as Partial<NotifySettings>;
    return {
      enabled: typeof v.enabled === "boolean" ? v.enabled : fallback.enabled,
      showContent: typeof v.showContent === "boolean" ? v.showContent : fallback.showContent,
      ...(typeof v.liveProgress === "boolean" && { liveProgress: v.liveProgress }),
      muted: Array.isArray(v.muted) ? v.muted.filter((m): m is string => typeof m === "string") : fallback.muted,
    };
  } catch {
    return fallback;
  }
}

export type NotifierOptions = {
  sink?: NotificationSink;
  settingsStore?: SettingsStore;
  /** For the defaults (`platform.os`). */
  os?: string;
  /** Whether the app is in front (`lifecycle()`). */
  active?: () => boolean;
  policy?: Pick<PolicyOptions, "windowMs" | "maxDelayMs" | "mergeMs" | "limitMergeMs" | "now">;
};

/** At most this many in-app banners at once, newest first. */
const MAX_BANNERS = 3;

export function createNotifier(store: Store, options: NotifierOptions = {}) {
  const os = options.os ?? platform.os;
  const sink = options.sink ?? nshSink(options.os);
  const settingsStore = options.settingsStore ?? nshSettingsStore();
  const active = options.active ?? (() => lifecycle() === "active");
  const defaults = defaultSettings(options.os);
  const settings = signal<NotifySettings>(defaults);
  const loaded = signal(false);
  const permissionLoaded = signal(false);
  const permission = signal<Permission>("default");
  const banners = signal<Notification[]>([]);
  const deliveries = new Map<string, Promise<void>>();
  let disposed = false;

  const focus = (): Focus => ({ threadId: store.view() === "thread" ? store.loadedId() : null, active: active() });
  const removeBanner = (pred: (b: Notification) => boolean) => banners.update((list) => (list.some(pred) ? list.filter((b) => !pred(b)) : list));
  const toBanner = (n: Notification) =>
    banners.update((list) => [n, ...list.filter((b) => b.key !== n.key)].slice(0, MAX_BANNERS));

  /** Host show and close are asynchronous. Order them per key, including same-id replacements. */
  function deliver(key: string, action: () => Promise<void>) {
    const next = (deliveries.get(key) ?? Promise.resolve()).then(action).catch(() => {});
    deliveries.set(key, next);
    void next.then(() => { if (deliveries.get(key) === next) deliveries.delete(key); });
  }

  const policy = new NotificationPolicy({
    ...options.policy,
    settings: () => untracked(loaded) ? untracked(settings) : { ...defaults, enabled: false },
    focus: () => untracked(focus),
    show: (n, replaces) => {
      const granted = untracked(permission) === "granted";
      removeBanner((b) => b.key === n.key);
      if (!granted) toBanner(n);
      if (!granted && !replaces) return;
      deliver(n.key, async () => {
        if (replaces) await sink.close(replaces);
        if (!granted || disposed || !policy.isShowing(n)) return;
        const ok = await sink.show({ id: n.id, title: n.title, body: n.body }).catch(() => false);
        if (ok && disposed) await sink.close(n.id);
        if (!ok && !disposed && policy.isShowing(n)) toBanner(n);
      });
    },
    close: (id, key) => {
      removeBanner((b) => b.id === id);
      deliver(key, () => sink.close(id));
    },
  });

  // The names are the ones the screens show (the store's machines and registered projects), read when a signal is taken.
  const tracker = new SignalTracker({
    titleOf: (id) => {
      const thread = untracked(store.threads).find((t) => t.id === id);
      return thread && notifiableTitle(thread);
    },
    machine: (id) => untracked(() => store.machineLabel(id)),
    place: (item) => untracked(() => targetPlace(item, store.registeredProjects(), (id) => store.machine(id)?.homeDirectory)),
  });
  const ingest = (e: NotifyInput) => {
    if (disposed) return;
    if (e.type === "thread-deleted") {
      tracker.retireThread(e.threadId);
      policy.acknowledge(e.threadId);
      return;
    }
    if (e.type === "item") policy.updateWaiting(e.threadId, e.item.id, itemNotificationKind(e.item));
    for (const s of tracker.take(e)) {
      if (e.type === "limit") policy.updateLimit(s);
      const thread = untracked(store.threads).find(row => row.id === s.threadId);
      const rt = runtimeByLabel(thread?.location.runtime);
      if (thread && rt && store.machine(thread.location.machineId)?.machineSettings?.runtimePreferences?.disabled.includes(rt.id)) continue;
      policy.offer(s);
    }
  };
  const unsubscribe = store.source.subscribe(ingest);

  effect(() => {
    const f = focus();
    if (!disposed && f.active && f.threadId) untracked(() => policy.acknowledge(f.threadId!));
  });

  effect(() => {
    const count = loaded() && settings().enabled ? store.waiting().length : 0;
    if (!disposed && permission() === "granted") deliver("badge", () => sink.setBadge(count));
  });

  effect(() => {
    if (!loaded() || disposed) return;
    const { enabled, showContent, liveProgress } = settings();
    void store.source.setActivityContentVisibility?.(showContent).catch(() => {});
    if (os === "android") {
      setAndroidActivityPreferences({ enabled, showContent, requestPromotion: liveProgress ?? false });
      if (permissionLoaded()) {
        const allowed = enabled && permission() === "granted";
        setAndroidFcmPreferences({ notices: allowed, activity: allowed, showContent, requestPromotion: liveProgress ?? false });
      }
    }
  });

  let navigation = 0;
  const pendingThread = signal<{ url: string; id: ThreadId } | null>(null);
  const clearPending = () => pendingThread.set(null);
  const openedRoute = signal<{ kind: "thread"; id: ThreadId; sequence: number } | { kind: "threads"; sequence: number } | null>(null);
  /** Opens a link from a banner or a system notification, including cold-start presses. */
  const open = async (url: string): Promise<boolean> => {
    const link = parseLink(url);
    if (!link || disposed) return false;
    const current = ++navigation;
    clearPending();
    if (link.kind === "threads") {
      openedRoute.set({ kind: "threads", sequence: current });
      return true;
    }
    if (link.kind === "usage") {
      policy.dismiss(url);
      store.view.set("usage");
      return true;
    }
    try {
      const known = untracked(store.threads);
      const exists = known.some(thread => thread.id === link.threadId) ||
        (await store.source.threads()).some(thread => thread.id === link.threadId);
      if (disposed || current !== navigation) return false;
      if (!exists) {
        if (os !== "ios" && os !== "android") return false;
        pendingThread.set({ url, id: link.threadId });
        return true;
      }
      policy.dismiss(url);
      if (link.itemId) await store.revealMatch({ threadId: link.threadId, itemId: link.itemId, snippet: "" });
      else await store.select(link.threadId);
      if (disposed || current !== navigation || store.loadedId() !== link.threadId) return false;
      if (os === "ios" && link.itemId) store.focusMainItem(link.itemId);
      openedRoute.set({ kind: "thread", id: link.threadId, sequence: current });
      return true;
    } catch {
      return false;
    }
  };
  effect(() => {
    const pending = pendingThread();
    if (pending && store.threads().some(thread => thread.id === pending.id)) {
      untracked(() => { void open(pending.url); });
    }
  });
  const unpress = sink.onPress((id) => void open(id));

  type Edit = (settings: NotifySettings) => NotifySettings;
  const earlyEdits: Edit[] = [];
  let saves = Promise.resolve();
  const persist = (next: NotifySettings) => {
    const value = JSON.stringify(next);
    saves = saves.then(() => settingsStore.save(value)).catch(() => {});
  };
  const update = (edit: Edit) => {
    settings.update(edit);
    if (untracked(loaded)) persist(untracked(settings));
    else earlyEdits.push(edit);
  };
  const patch = (change: Partial<NotifySettings>) => update((s) => ({ ...s, ...change }));

  let permissionRequest = 0;
  const settingsReady = settingsStore.load().catch(() => null).then((raw) => {
    if (disposed) return;
    const next = earlyEdits.reduce((current, edit) => edit(current), parseSettings(raw, defaults));
    batch(() => {
      settings.set(next);
      loaded.set(true);
    });
    if (earlyEdits.length) persist(next);
    earlyEdits.length = 0;
  });
  const permissionReady = sink.permission().catch((): Permission => "unavailable").then((result) => {
    if (disposed) return;
    batch(() => {
      if (permissionRequest === 0) permission.set(result);
      permissionLoaded.set(true);
    });
  });
  const ready = Promise.all([settingsReady, permissionReady]).then(() => {});

  return {
    settings,
    permission,
    banners,
    ready,
    ingest,
    open,
    openedRoute,
    policy,
    isMuted: (id: ThreadId) => settings().muted.includes(id),
    setEnabled: (enabled: boolean) => {
      patch({ enabled });
      if (!enabled) policy.retract(() => true);
    },
    setShowContent: (showContent: boolean) => {
      patch({ showContent });
      policy.refreshContent();
    },
    setLiveProgress: (liveProgress: boolean) => patch({ liveProgress }),
    toggleMute: (id: ThreadId) => {
      const muting = !untracked(settings).muted.includes(id);
      update((s) => ({ ...s, muted: muting ? [...new Set([...s.muted, id])] : s.muted.filter((m) => m !== id) }));
      if (muting) policy.acknowledge(id);
    },
    requestPermission: async () => {
      const current = ++permissionRequest;
      const result = await sink.requestPermission().catch((): Permission => "unavailable");
      if (!disposed && current === permissionRequest) permission.set(result);
      return result;
    },
    dismissBanner: (id: string) => policy.dismiss(id),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      clearPending();
      policy.cancelPending();
      unsubscribe();
      unpress();
    },
  };
}

export type Notifier = ReturnType<typeof createNotifier>;
