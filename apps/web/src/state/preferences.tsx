import React, { createContext, useContext, useEffect, useMemo, useState } from "react";
import {
  DEFAULT_RELAY_URL,
  type SendKeyPreference,
  type ThemePreference,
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
  setTheme: (theme: ThemePreference) => void;
  setUsageChartStyle: (style: UsageChartStyle) => void;
  setSendKey: (key: SendKeyPreference) => void;
  setDuringRun: (mode: DuringRunPreference) => void;
  setRelayUrl: (url: string) => void;
}

const STORAGE_KEY = "bosun.web.ui-prefs.v1";

interface StoredPrefs {
  theme?: ThemePreference;
  usageChartStyle?: UsageChartStyle;
  sendKey?: SendKeyPreference;
  duringRun?: DuringRunPreference;
  relayUrl?: string;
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
    saveStoredPrefs({ theme, usageChartStyle, sendKey, duringRun, relayUrl });
  }, [theme, usageChartStyle, sendKey, duringRun, relayUrl]);

  const value = useMemo<UiPreferences>(
    () => ({
      theme,
      resolvedTheme,
      usageChartStyle,
      sendKey,
      duringRun,
      relayUrl,
      setTheme: setThemeState,
      setUsageChartStyle: setUsageChartStyleState,
      setSendKey: setSendKeyState,
      setDuringRun: setDuringRunState,
      setRelayUrl: setRelayUrlState,
    }),
    [theme, resolvedTheme, usageChartStyle, sendKey, duringRun, relayUrl],
  );

  return <PreferencesContext.Provider value={value}>{children}</PreferencesContext.Provider>;
}

export function usePreferences(): UiPreferences {
  const ctx = useContext(PreferencesContext);
  if (!ctx) throw new Error("usePreferences must be used within PreferencesProvider");
  return ctx;
}
