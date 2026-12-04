import { effect, signal } from "nsh";
import type { ConnectionState } from "./data/types";
import { isImported } from "./data/t3";
import { threadDisplayTitle } from "./data/threadTitle";
import type { Store } from "./store";

export type WindowTitleMode = "thread" | "status";

// #54 stores device chat settings together in this record.
const CHAT_SETTINGS = "chat.v1";
const APP_TITLE = "Bosun";

export interface WindowTitleStorage {
  getSetting(account: null, key: string): Promise<unknown>;
  setSetting(account: null, key: string, value: unknown): Promise<void>;
}

function settingsObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function createWindowTitlePreference(storage?: WindowTitleStorage) {
  if (!storage) {
    const mode = signal<WindowTitleMode | null>("thread");
    return { mode, ready: Promise.resolve(), set: async (next: WindowTitleMode) => { mode.set(next); } };
  }
  const mode = signal<WindowTitleMode | null>(null);
  let saves = Promise.resolve();
  const ready = Promise.resolve().then(() => storage.getSetting(null, CHAT_SETTINGS)).then((value) => {
    if (mode() === null) mode.set(settingsObject(value).windowTitle === "status" ? "status" : "thread");
  }).catch(() => {
    // Keep the app title when the saved preference could not be read.
  });
  const set = (next: WindowTitleMode) => {
    mode.set(next);
    saves = saves.catch(() => {}).then(async () => {
      const current = settingsObject(await storage.getSetting(null, CHAT_SETTINGS));
      await storage.setSetting(null, CHAT_SETTINGS, { ...current, windowTitle: next });
    });
    return saves;
  };
  return { mode, ready, set };
}

export type WindowTitlePreference = ReturnType<typeof createWindowTitlePreference>;

const connectionStatus: Record<ConnectionState, string> = {
  connecting: "正在连接",
  reconnecting: "重新连接中",
  needs_recovery: "需要恢复同步",
  offline: "离线",
  connected: "端到端加密",
};

export function windowTitle(store: Pick<Store, "view" | "summary" | "connection" | "waiting" | "threads">, mode: WindowTitleMode): string {
  if (mode === "thread") {
    const summary = store.view() === "thread" ? store.summary() : null;
    // An id is never a name: an untitled thread reads as its first prompt or the placeholder.
    const title = summary && threadDisplayTitle({ title: summary.title, id: summary.id });
    return title ? `${title} · ${APP_TITLE}` : APP_TITLE;
  }

  const connection = store.connection();
  let status = connectionStatus[connection];
  // Only live state is authoritative when the connection is healthy.
  if (connection === "connected") {
    const waiting = store.waiting().length;
    if (waiting) status = `等你处理 · ${waiting}`;
    else if (store.threads().some((thread) => !isImported(thread) &&
      (thread.badge === "running" || thread.subtasks.some((task) => task.state === "running")))) {
      status = "运行中";
    }
  }
  return `${APP_TITLE} · ${status}`;
}

export function bindWindowTitle(store: Store, preference: WindowTitlePreference, setTitle: (title: string) => void) {
  let previous: string | undefined;
  effect(() => {
    const mode = preference.mode();
    const title = mode ? windowTitle(store, mode) : APP_TITLE;
    if (title === previous) return;
    previous = title;
    setTitle(title);
  });
}
