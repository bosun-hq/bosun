import { Notifications, platform, type NotificationPermission } from "nsh";

export type Permission = NotificationPermission;

export type SystemNotification = { id: string; title: string; body: string };

export interface NotificationSink {
  permission(): Promise<Permission>;
  requestPermission(): Promise<Permission>;
  show(n: SystemNotification): Promise<boolean>;
  close(id: string): Promise<void>;
  closeAll(): Promise<void>;
  setBadge(count: number): Promise<void>;
  /** The user pressed the notification `id`; returns a function that stops listening. */
  onPress(listener: (id: string) => void): () => void;
}

/** NSH owns the native IDs and press events. On Linux it talks to the freedesktop service on
 * the session bus. Its permission check probes that service, which has no permission prompt. */
export function nshSink(os: string = platform.os, api = Notifications): NotificationSink {
  const guard = async <T>(fn: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await fn();
    } catch {
      return fallback;
    }
  };
  return {
    permission: () => guard(() => api.permission(), "unavailable" as Permission),
    requestPermission: () => guard(() => os === "linux" ? api.permission() : api.requestPermission(), "unavailable" as Permission),
    show: (n) => guard(() => api.show(n), false),
    close: (id) => guard(() => api.close(id), undefined),
    closeAll: () => guard(() => api.closeAll(), undefined),
    setBadge: (count) => guard(() => api.setBadge(count), undefined),
    onPress: (listener) => {
      try {
        const off = api.on("press", (press) => listener(press.id));
        return typeof off === "function" ? off : () => {};
      } catch {
        return () => {};
      }
    },
  };
}

/** A sink that records what it is asked, for tests. `press` plays the user pressing one. */
export function memorySink(initial: Permission = "granted") {
  let permission: Permission = initial;
  const listeners = new Set<(id: string) => void>();
  const log: { op: "show" | "close" | "closeAll" | "badge"; id?: string; title?: string; body?: string; count?: number }[] = [];
  const visible = new Map<string, SystemNotification>();
  const sink: NotificationSink & {
    log: typeof log;
    visible: () => SystemNotification[];
    press: (id: string) => void;
    setPermission: (p: Permission) => void;
  } = {
    log,
    visible: () => [...visible.values()],
    press: (id) => {
      visible.delete(id);
      for (const l of listeners) l(id);
    },
    setPermission: (p) => {
      permission = p;
    },
    permission: async () => permission,
    requestPermission: async () => {
      if (permission === "default") permission = "granted";
      return permission;
    },
    show: async (n) => {
      if (permission !== "granted") return false;
      log.push({ op: "show", id: n.id, title: n.title, body: n.body });
      visible.set(n.id, n);
      return true;
    },
    close: async (id) => {
      log.push({ op: "close", id });
      visible.delete(id);
    },
    closeAll: async () => {
      log.push({ op: "closeAll" });
      visible.clear();
    },
    setBadge: async (count) => {
      log.push({ op: "badge", count });
    },
    onPress: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return sink;
}
