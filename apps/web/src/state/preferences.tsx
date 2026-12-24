import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import {
  DEFAULT_RELAY_URL,
  type SendKeyPreference,
  type ThemePreference,
  type ThreadId,
  type UsageChartStyle,
} from "@bosun/client-core";

export type DuringRunPreference = "queue" | "steer";

export interface UiPreferences {
  theme: ThemePreference;
  resolvedTheme: "light" | "dark";
  usageChartStyle: UsageChartStyle;
  sendKey: SendKeyPreference;
  duringRun: DuringRunPreference;
  relayUrl: string;
  /** Account-scoped in-app alert preview opt-in (defaults to false); push notifications never carry plaintext. */
  notifyShowContentForAccount: (accountKey: string) => boolean;
  setNotifyShowContentForAccount: (accountKey: string, show: boolean) => void;
  setTheme: (theme: ThemePreference) => void;
  setUsageChartStyle: (style: UsageChartStyle) => void;
  setSendKey: (key: SendKeyPreference) => void;
  setDuringRun: (mode: DuringRunPreference) => void;
  setRelayUrl: (url: string) => void;
  mutedThreadsForAccount: (accountKey: string) => ThreadId[];
  isThreadMuted: (accountKey: string, threadId: ThreadId) => boolean;
  toggleThreadMuted: (accountKey: string, threadId: ThreadId) => void;
}

const STORAGE_KEY = "bosun.web.ui-prefs.v1";

interface StoredPrefs {
  theme?: ThemePreference;
  usageChartStyle?: UsageChartStyle;
  sendKey?: SendKeyPreference;
  duringRun?: DuringRunPreference;
  relayUrl?: string;
  notifyShowContentByAccount?: Record<string, boolean>;
  mutedByAccount?: Record<string, ThreadId[]>;
}

function readStoredPrefs(): StoredPrefs {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as StoredPrefs;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveStoredPrefs(prefs: StoredPrefs): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota errors.
  }
}

function systemPrefersDark(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

const PreferencesContext = createContext<UiPreferences | null>(null);

export function PreferencesProvider({ children }: { children: React.ReactNode }) {
  const initial = useMemo(() => readStoredPrefs(), []);
  const [theme, setThemeState] = useState<ThemePreference>(initial.theme ?? "system");
  const [systemDark, setSystemDark] = useState<boolean>(() => systemPrefersDark());
  const [usageChartStyle, setUsageChartStyleState] = useState<UsageChartStyle>(
    initial.usageChartStyle ?? "swimlanes",
  );
  const [sendKey, setSendKeyState] = useState<SendKeyPreference>(initial.sendKey ?? "enter");
  const [duringRun, setDuringRunState] = useState<DuringRunPreference>(initial.duringRun ?? "queue");
  const [relayUrl, setRelayUrlState] = useState<string>(initial.relayUrl ?? DEFAULT_RELAY_URL);
  const [notifyShowContentByAccount, setNotifyShowContentByAccount] = useState<Record<string, boolean>>(() => {
    const raw = initial.notifyShowContentByAccount;
    if (!raw || typeof raw !== "object") return {};
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (k && v === true) out[k] = true;
    }
    return out;
  });
  const [mutedByAccount, setMutedByAccount] = useState<Record<string, ThreadId[]>>(() => {
    const raw = initial.mutedByAccount;
    if (!raw || typeof raw !== "object") return {};
    const out: Record<string, ThreadId[]> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (k && Array.isArray(v)) {
        out[k] = v.filter((id): id is string => typeof id === "string" && id.length > 0);
      }
    }
    return out;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const handler = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, []);

  const resolvedTheme: "light" | "dark" = theme === "system" ? (systemDark ? "dark" : "light") : theme;

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.dataset.theme = resolvedTheme;
    }
  }, [resolvedTheme]);

  useEffect(() => {
    saveStoredPrefs({
      theme,
      usageChartStyle,
      sendKey,
      duringRun,
      relayUrl,
      notifyShowContentByAccount,
      mutedByAccount,
    });
  }, [theme, usageChartStyle, sendKey, duringRun, relayUrl, notifyShowContentByAccount, mutedByAccount]);

  const notifyShowContentForAccount = useCallback(
    (accountKey: string): boolean => Boolean(accountKey && notifyShowContentByAccount[accountKey] === true),
    [notifyShowContentByAccount],
  );

  const setNotifyShowContentForAccount = useCallback((accountKey: string, show: boolean) => {
    if (!accountKey) return;
    setNotifyShowContentByAccount(prev => {
      if (!show) {
        if (!(accountKey in prev)) return prev;
        const copy = { ...prev };
        delete copy[accountKey];
        return copy;
      }
      return { ...prev, [accountKey]: true };
    });
  }, []);

  const mutedThreadsForAccount = useCallback(
    (accountKey: string): ThreadId[] => (accountKey ? mutedByAccount[accountKey] ?? [] : []),
    [mutedByAccount],
  );

  const isThreadMuted = useCallback(
    (accountKey: string, threadId: ThreadId) =>
      Boolean(accountKey && (mutedByAccount[accountKey] ?? []).includes(threadId)),
    [mutedByAccount],
  );

  const toggleThreadMuted = useCallback((accountKey: string, threadId: ThreadId) => {
    if (!accountKey) return;
    setMutedByAccount(prev => {
      const current = prev[accountKey] ?? [];
      const next = current.includes(threadId)
        ? current.filter(id => id !== threadId)
        : [...current, threadId];
      if (next.length === 0) {
        const copy = { ...prev };
        delete copy[accountKey];
        return copy;
      }
      return { ...prev, [accountKey]: next };
    });
  }, []);

  const value = useMemo<UiPreferences>(
    () => ({
      theme,
      resolvedTheme,
      usageChartStyle,
      sendKey,
      duringRun,
      relayUrl,
      notifyShowContentForAccount,
      setNotifyShowContentForAccount,
      setTheme: setThemeState,
      setUsageChartStyle: setUsageChartStyleState,
      setSendKey: setSendKeyState,
      setDuringRun: setDuringRunState,
      setRelayUrl: setRelayUrlState,
      mutedThreadsForAccount,
      isThreadMuted,
      toggleThreadMuted,
    }),
    [
      theme,
      resolvedTheme,
      usageChartStyle,
      sendKey,
      duringRun,
      relayUrl,
      notifyShowContentForAccount,
      setNotifyShowContentForAccount,
      mutedThreadsForAccount,
      isThreadMuted,
      toggleThreadMuted,
    ],
  );

  return <PreferencesContext.Provider value={value}>{children}</PreferencesContext.Provider>;
}

export function usePreferences(): UiPreferences {
  const ctx = useContext(PreferencesContext);
  if (!ctx) throw new Error("usePreferences must be used within PreferencesProvider");
  return ctx;
}
