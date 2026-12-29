import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import {
  DEFAULT_RELAY_URL,
  type PermissionMode,
  type SendKeyPreference,
  type ThemePreference,
  type ThreadId,
  type UsageChartStyle,
} from "@bosun/client-core";
import type { VoiceLanguageChoice } from "../voice/engine.ts";

export type DuringRunPreference = "queue" | "steer";
/** Which tool rows a thread shows: all of them, those that failed or still run, or none. */
export type ToolDisplayPreference = "all" | "failures" | "focus";
/** What a screen reader is told about the open thread. */
export type AnnouncePreference = "status" | "messages" | "off";

/** Settings of this device that are nothing but a value. */
/** Who gets the notes on a subtask's diff: the subtask itself, or the thread that started it. */
export type SubtaskReplyTarget = "child" | "parent";

export interface ChatPreferences {
  subtaskReplies: SubtaskReplyTarget;
  toolDisplay: ToolDisplayPreference;
  /** Shows the machine and the agent under an answer. */
  executionLocation: boolean;
  announce: AnnouncePreference;
  /** The window's title says what the agents are doing instead of which thread is open. */
  statusInTitle: boolean;
  /** Says above the composer that 90% of a usage limit is used. */
  remindLimit: boolean;
  /** Shows what is typed here and not sent on the account's other devices. */
  syncDrafts: boolean;
  /** What is spoken in the composer. */
  voiceLanguage: VoiceLanguageChoice;
}

export const DEFAULT_CHAT: ChatPreferences = { subtaskReplies: "child", toolDisplay: "all", executionLocation: true, announce: "status", statusInTitle: false, remindLimit: true, syncDrafts: false, voiceLanguage: "auto" };

function readChat(raw: Partial<ChatPreferences> | undefined): ChatPreferences {
  const { subtaskReplies, toolDisplay, executionLocation, announce, statusInTitle, remindLimit, syncDrafts, voiceLanguage } = raw && typeof raw === "object" ? raw : {};
  return {
    subtaskReplies: subtaskReplies === "parent" ? "parent" : "child",
    toolDisplay: toolDisplay === "failures" || toolDisplay === "focus" ? toolDisplay : "all",
    executionLocation: executionLocation !== false,
    announce: announce === "messages" || announce === "off" ? announce : "status",
    statusInTitle: statusInTitle === true,
    remindLimit: remindLimit !== false,
    syncDrafts: syncDrafts === true,
    voiceLanguage: voiceLanguage === "zh" || voiceLanguage === "en" ? voiceLanguage : "auto",
  };
}

export interface UiPreferences {
  chat: ChatPreferences;
  setChat: (change: Partial<ChatPreferences>) => void;
  theme: ThemePreference;
  resolvedTheme: "light" | "dark";
  usageChartStyle: UsageChartStyle;
  sendKey: SendKeyPreference;
  duringRun: DuringRunPreference;
  /** The mode a new thread starts in. */
  defaultMode: PermissionMode;
  setDefaultMode: (mode: PermissionMode) => void;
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

const MODES: readonly PermissionMode[] = ["read_only", "approval_required", "auto_edit", "full_access"];

const STORAGE_KEY = "bosun.web.ui-prefs.v1";

interface StoredPrefs {
  chat?: Partial<ChatPreferences>;
  theme?: ThemePreference;
  usageChartStyle?: UsageChartStyle;
  sendKey?: SendKeyPreference;
  duringRun?: DuringRunPreference;
  defaultMode?: PermissionMode;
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
  const [defaultMode, setDefaultMode] = useState<PermissionMode>(() => MODES.find(mode => mode === initial.defaultMode) ?? "auto_edit");
  const [chat, setChatState] = useState<ChatPreferences>(() => readChat(initial.chat));
  const setChat = useCallback((change: Partial<ChatPreferences>) => setChatState(prev => ({ ...prev, ...change })), []);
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
      chat,
      theme,
      usageChartStyle,
      sendKey,
      duringRun,
      defaultMode,
      relayUrl,
      notifyShowContentByAccount,
      mutedByAccount,
    });
  }, [chat, theme, usageChartStyle, sendKey, duringRun, defaultMode, relayUrl, notifyShowContentByAccount, mutedByAccount]);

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
      chat,
      setChat,
      theme,
      resolvedTheme,
      usageChartStyle,
      sendKey,
      duringRun,
      defaultMode,
      setDefaultMode,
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
      chat,
      setChat,
      theme,
      resolvedTheme,
      usageChartStyle,
      sendKey,
      duringRun,
      defaultMode,
      setDefaultMode,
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
