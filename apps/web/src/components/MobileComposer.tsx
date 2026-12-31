import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import {
  addQuote,
  withQuotes,
  type DraftQuote,
  buildFileMenuEntries,
  buildLocalCommands,
  dispatchDraft,
  clearCommandTrigger,
  collectDirectoryPaths,
  composerPlaceholder,
  createPendingAttachmentFromFile,
  tooLargeText,
  detectComposerTrigger,
  filterLocalCommands,
  firstEnabledIndex,
  inferCursorAfterEdit,
  insertDirectoryPrefix,
  insertFileMention,
  navigateParentDirectoryPrefix,
  nextEnabledIndex,
  processPastedText,
  reconcileMentionEdit,
  removeMentionToken,
  runtimeCatalogs,
  modeCeiling,
  type DispatchMachine,
  type FileMenuEntry,
  type FilteredCommand,
  type LocalCommandId,
  type Machine,
  type MentionToken,
  type ModelChoice,
  type PendingAttachment,
  type PermissionMode,
  type WorkspaceMode,
} from "@bosun/client-core";
import { composes } from "./composing.ts";
import { QuoteChips } from "./ComposerDrafts.tsx";
import { usePreferences } from "../state/preferences.tsx";
import { shortcutHint } from "../state/shortcuts.ts";
import type { UploadAttachment } from "../state/attachment-uploads.ts";
import { recentFiles, recordRecentFile } from "../state/recent-files.ts";
import { AttachmentTray } from "./AttachmentTray.tsx";
import { caretPosition } from "./caretPosition.ts";
import { ComposerMentionChips, ComposerMenuPopup } from "./ComposerMenu.tsx";
import { DispatchMenu, useDispatchPicker } from "./DispatchPicker.tsx";
import { Icon } from "./Icon.tsx";
import { RuntimeLogo } from "./RuntimeLogo.tsx";
import { Button } from "./kit.tsx";
import { ModePicker } from "./ModePicker.tsx";
import { ModelPicker } from "./ModelPicker.tsx";
import { ChoiceSheet } from "./Sheets.tsx";
import { useProjectFiles, type ProjectFiles } from "./useProjectFiles.ts";
import { VoiceBar, VoiceButton, VoiceText } from "./VoiceInput.tsx";
import { insertText } from "../voice/insertText.ts";
import { canListen } from "../voice/microphone.ts";
import { useVoiceInput } from "../voice/useVoiceInput.ts";

import "../styles/composer.css";

type ActionMode = "send" | "steer" | "queue" | "stop";

const ACTION_ICON: Record<ActionMode, string> = { send: "arrow-up", steer: "arrow-right", queue: "queue", stop: "stop" };
const ACTION_MODES = Object.keys(ACTION_ICON) as ActionMode[];

const ACTION_LABEL: Record<ActionMode, string> = {
  send: "发送",
  steer: "插话发送",
  queue: "排队发送",
  stop: "中断",
};

/**
 * Exact faithful port of original `ActionSlot` (`apps/client/src/ui/Composer.tsx:41-78`
 * & `apps/client/src/ui/mobile/MobileComposer.tsx:350-371`):
 * ONE round 32×32px icon button switching seamlessly between `send`, `stop`, `steer`, and `queue`
 * based on run state, draft content, and user's `duringRun` preference.
 * Long-press / context-menu while running with content opens the alternate send choice sheet.
 */
function ActionSlot({
  mode,
  ready,
  submitLabel,
  hasAlternate,
  stopPending,
  onPrimary,
  onStop,
  onOpenChoices,
}: {
  mode: ActionMode;
  ready: boolean;
  submitLabel?: string;
  hasAlternate: boolean;
  stopPending: boolean;
  onPrimary: () => void;
  onStop: () => void;
  onOpenChoices: () => void;
}) {
  const longPressRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressedRef = useRef(false);

  const stopping = mode === "stop";
  const disabled = stopping ? stopPending : !ready;
  const testId =
    mode === "stop"
      ? "interrupt-btn"
      : mode === "steer"
        ? "steer-btn"
        : mode === "queue"
          ? "queue-btn"
          : "send-btn";
  const label = stopping && stopPending ? "正在停止" : mode === "send" && submitLabel ? submitLabel : ACTION_LABEL[mode];
  const alternate = shortcutHint("alternate-send", { modEnter: usePreferences().sendKey === "mod_enter" });
  const tooltip =
    mode === "steer"
      ? `插话 · 立即参考（${alternate} 排队）`
      : mode === "queue"
        ? hasAlternate ? `排队 · 本轮后发（${alternate} 插话）` : label
        : label;

  const clearTimer = () => {
    if (longPressRef.current !== null) {
      clearTimeout(longPressRef.current);
      longPressRef.current = null;
    }
  };

  return (
    <button
      type="button"
      data-testid={testId}
      data-action-mode={mode}
      aria-label={label}
      title={tooltip}
      disabled={disabled}
      aria-busy={stopping && stopPending}
      className={`bosun-action-slot${stopping ? " bosun-action-slot--stop" : ready ? " bosun-action-slot--primary" : " bosun-action-slot--idle"}`}
      onPointerDown={() => {
        longPressedRef.current = false;
        if (!hasAlternate || disabled) return;
        clearTimer();
        longPressRef.current = setTimeout(() => {
          longPressedRef.current = true;
          onOpenChoices();
        }, 450);
      }}
      onPointerUp={clearTimer}
      onPointerCancel={clearTimer}
      onPointerLeave={clearTimer}
      onContextMenu={e => {
        if (!hasAlternate || disabled) return;
        e.preventDefault();
        onOpenChoices();
      }}
      onClick={() => {
        if (longPressedRef.current) {
          longPressedRef.current = false;
          return;
        }
        if (stopping) onStop();
        else if (ready) onPrimary();
      }}
    >
      {ACTION_MODES.map(face => (
        <span key={face} className={`bosun-action-slot__face${face === mode ? " bosun-action-slot__face--shown" : ""}`}>
          {face === "stop" && stopPending
            ? <Loader2 size={16} strokeWidth={2} className="bosun-spin" aria-hidden="true" />
            : <Icon name={ACTION_ICON[face]} />}
        </span>
      ))}
    </button>
  );
}

const NO_QUOTES: readonly DraftQuote[] = [];

/** What a box had when it could not be sent. */
export interface UnsentDraft {
  text: string;
  attachments: PendingAttachment[];
  quotes: DraftQuote[];
  message: string;
  /** The person has gone somewhere else since. */
  late: boolean;
}

export interface MobileComposerProps {
  machine: Machine | null | undefined;
  modelChoice: ModelChoice | null;
  permissionMode: PermissionMode;
  /** Highest allowed mode by machine/runtime policy cap. */
  permissionCeiling?: PermissionMode;
  /** True inside an existing thread (runtime switch shows handover confirmation). */
  inThread?: boolean;
  /** False while the thread has no message, so that there is nothing to hand to another runtime. */
  started?: boolean;
  /** True on desktop workspace layout (>= 900px). */
  desktop?: boolean;
  /** Optional metadata shown in the quiet row beneath the desktop composer card. */
  meta?: {
    machineName: string;
    machineOnline: boolean;
    projectName: string;
    projectPath?: string | undefined;
    /** The directory the thread works in, instead of the branch alone. */
    workspace?: React.ReactNode;
    branch?: string;
    workspaceMode?: WorkspaceMode;
  };
  /** The project's files for the `@` menu. Absent where there is no project to read. */
  files?: ProjectFiles | undefined;
  /** The thread was started by another thread. */
  subtask?: boolean;
  /** Pending approval count shown as informational note in ModePicker. */
  pendingApprovalCount?: number;
  running?: boolean;
  /** Optional override for placeholder text. */
  placeholder?: string;
  /** Accessible label for the round send ActionSlot when starting a new thread (never widens the button). */
  submitLabel?: string;
  /** Where a new thread will work. The row stands under the card on the desktop and above it on a phone, with the permission mode at its end. */
  location?: React.ReactNode;
  /** Keeps the text as a task that is started later. Rejects with what to tell the person. */
  onSaveTodo?: ((text: string) => Promise<void>) | undefined;
  /** Disables submitting a draft (e.g. when no machine or usable runtime is available). */
  submitDisabled?: boolean;
  /** Takes back what could not be sent, also after this box is gone. Without it, the text comes back here. */
  onRestore?: ((unsent: UnsentDraft) => void) | undefined;
  /** Optional externally controlled draft text so navigation never drops unsent text. */
  draft?: string;
  onDraftChange?: (next: string) => void;
  /** Optional externally controlled unsent attachments so navigation never drops pending files. */
  attachments?: PendingAttachment[];
  onAttachmentsChange?: React.Dispatch<React.SetStateAction<PendingAttachment[]>>;
  /** Pieces of the conversation that go before the text. */
  quotes?: readonly DraftQuote[];
  onQuotesChange?: React.Dispatch<React.SetStateAction<DraftQuote[]>>;
  /** The message goes to a subtask instead of this thread. */
  replyTo?: { runtime: string; label: string; onRemove: () => void } | undefined;
  /** Shown at the top of the box, about what was typed earlier or elsewhere. */
  drafts?: React.ReactNode;
  /** Use paperclip icon on desktop NewThread matching `apps/client/src/ui/NewThread.tsx:509`. */
  attachIcon?: "plus" | "paperclip";
  /** False where the session cannot send files. The composer then takes text only. */
  sendsFiles?: boolean;
  /** Stores a file as soon as it is added. Without it, files go along with the message. */
  onUpload?: UploadAttachment | undefined;
  /** Minimum input rows on desktop (NewThread uses taller 64px input). */
  tallInput?: boolean;
  /** Focus composer input automatically on initial mount (used by NewThread). */
  autoFocusOnMount?: boolean;
  /** Monotonic trigger bumped on every "New Thread" click/shortcut/palette action to visibly focus composer even when already on draft. */
  focusRequest?: number;
  onModelChange: (choice: ModelChoice) => void | Promise<void>;
  onModeChange: (mode: PermissionMode) => void | Promise<void>;
  /** The message is shown elsewhere while it is sent. If that fails, it comes back here. */
  clearsAtOnce?: boolean;
  onSend: (text: string, attachments: PendingAttachment[]) => Promise<void>;
  onSteer?: (text: string, attachments: PendingAttachment[]) => Promise<void>;
  onQueue?: (text: string, attachments: PendingAttachment[]) => Promise<void>;
  onInterrupt?: () => Promise<void>;
  onNewThread?: () => void;
  onToggleTerminal?: () => void;
  /** The thread has no project: `/terminal` only shows what the agent ran. */
  terminalHistoryOnly?: boolean;
  onOpenMachineSettings?: () => void;
  /** Lets the machine look again whether its agents are signed in. */
  onRecheckRuntimes?: (() => Promise<void>) | undefined;
  /** Offers `/dispatch` with these machines. */
  dispatchTo?: readonly DispatchMachine[] | undefined;
  /** A mode that was asked for and waits for the thread to stop. */
  pendingMode?: PermissionMode | undefined;
  /** Something that went wrong with the settings below the text. */
  notice?: string | undefined;
  /** Joined to the top edge of the box. */
  strip?: React.ReactNode;
  /** Shown in the box above the text. */
  above?: React.ReactNode;
  /** Set while the machine keeps every message for later. What waits is shown in the box. */
  held?: { placeholder: string; queue: React.ReactNode } | undefined;
}

/**
 * Shared Composer for BOTH desktop (`apps/client/src/ui/Composer.tsx` & `NewThread.tsx`)
 * and mobile (`apps/client/src/ui/mobile/MobileComposer.tsx` & `NewThreadScreen.tsx`).
 *
 * - Single flat toolbar row (`[+] [Mode] (spacer on desktop) [Model] [ActionSlot]`) where
 *   `[+]`, `[Mode]`, and `[ActionSlot]` are `flex: 0 0 auto` and on narrow widths `[Model]`
 *   occupies strictly the remaining width (`flex: 1 1 0; min-width: 0; overflow: hidden`) so
 *   triggers NEVER overlap at 320 / 375 / 390 / 430px.
 * - ONE round 32×32px `ActionSlot` switching between `send`, `stop`, `steer`, and `queue`
 *   matching original Bosun (zero simultaneous text buttons).
 */
export function MobileComposer({
  machine,
  modelChoice,
  permissionMode,
  permissionCeiling,
  inThread = false,
  started = true,
  desktop = false,
  meta,
  files,
  subtask = false,
  pendingApprovalCount = 0,
  running = false,
  placeholder,
  submitLabel,
  location,
  onSaveTodo,
  submitDisabled = false,
  draft,
  onDraftChange,
  onRestore,
  attachments: controlledAttachments,
  onAttachmentsChange,
  quotes = NO_QUOTES,
  onQuotesChange,
  replyTo,
  drafts,
  attachIcon = "plus",
  sendsFiles = true,
  onUpload,
  tallInput = false,
  autoFocusOnMount = false,
  focusRequest = 0,
  onModelChange,
  onModeChange,
  clearsAtOnce = false,
  onSend,
  onSteer,
  onQueue,
  onInterrupt,
  onNewThread,
  onToggleTerminal,
  terminalHistoryOnly = false,
  onOpenMachineSettings,
  onRecheckRuntimes,
  dispatchTo,
  pendingMode,
  notice,
  strip,
  above,
  held,
}: MobileComposerProps) {
  const { sendKey, duringRun } = usePreferences();
  const [internalText, setInternalText] = useState("");
  const text = draft !== undefined ? draft : internalText;
  const setText = (next: string) => {
    if (draft === undefined) setInternalText(next);
    onDraftChange?.(next);
  };
  const [cursor, setCursor] = useState<number>(0);
  const [focused, setFocused] = useState(false);
  const [mentions, setMentions] = useState<MentionToken[]>([]);
  const [dismissedTrigger, setDismissedTrigger] = useState<string | null>(null);
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [internalAttachments, setInternalAttachments] = useState<PendingAttachment[]>([]);
  const attachments = controlledAttachments !== undefined ? controlledAttachments : internalAttachments;
  const setAttachments: React.Dispatch<React.SetStateAction<PendingAttachment[]>> = next => {
    if (controlledAttachments === undefined) {
      setInternalAttachments(next);
    }
    onAttachmentsChange?.(next);
  };
  const [pasteNotice, setPasteNotice] = useState<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [stopPending, setStopPending] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  const [modelOpenReq, setModelOpenReq] = useState(0);
  const [modeOpenReq, setModeOpenReq] = useState(0);
  const [sendChoicesOpen, setSendChoicesOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const latestText = useRef(text);
  latestText.current = text;
  const [focusPulse, setFocusPulse] = useState(false);

  // The run ends a moment after the machine takes the request. One that goes on can be stopped again.
  useEffect(() => {
    if (!running) {
      setStopPending(false);
      setStopError(null);
    } else if (stopPending) {
      const timer = setTimeout(() => setStopPending(false), 15_000);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [running, stopPending]);
  const stopRun = async () => {
    if (!onInterrupt || stopPending) return;
    setStopPending(true);
    setStopError(null);
    try {
      await onInterrupt();
    } catch (err) {
      setStopPending(false);
      setStopError(err instanceof Error && err.message ? err.message : "请重试。");
    }
  };

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastFocusRequestRef = useRef<number>(focusRequest);

  const focusComposerInput = (withPulse: boolean) => {
    const focusNow = () => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      const end = el.value.length;
      try {
        el.setSelectionRange(end, end);
      } catch {
        // Ignore selection errors on unsupported environments.
      }
      el.scrollIntoView?.({ block: "nearest" });
    };
    focusNow();
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(focusNow);
    }
    if (withPulse) {
      setFocusPulse(true);
      if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current);
      pulseTimerRef.current = setTimeout(() => {
        setFocusPulse(false);
        pulseTimerRef.current = null;
      }, 280);
    }
  };

  useEffect(() => {
    if (autoFocusOnMount) {
      focusComposerInput(false);
    }
    return () => {
      if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current);
    };
  }, [autoFocusOnMount]);

  useEffect(() => {
    if (focusRequest > 0 && focusRequest !== lastFocusRequestRef.current) {
      lastFocusRequestRef.current = focusRequest;
      focusComposerInput(true);
    }
  }, [focusRequest]);

  const catalogs = useMemo(() => runtimeCatalogs(machine), [machine]);
  const hasVisibleRuntimes = catalogs.length > 0;

  const effectiveCeiling = useMemo<PermissionMode>(() => {
    if (permissionCeiling) return permissionCeiling;
    const rtId = modelChoice?.runtimeId;
    return rtId ? modeCeiling(machine, rtId) : machine?.permissionCap ?? "full_access";
  }, [permissionCeiling, modelChoice?.runtimeId, machine]);

  const localCommands = useMemo(
    () =>
      buildLocalCommands({
        canModel: hasVisibleRuntimes,
        canMode: true,
        canNew: Boolean(onNewThread),
        stopState: inThread ? (running ? "running" : "idle") : "omit",
        canTerminal: desktop && Boolean(onToggleTerminal),
        terminalHistoryOnly,
        canDispatch: dispatchTo !== undefined,
      }),
    [hasVisibleRuntimes, onNewThread, inThread, running, desktop, onToggleTerminal, terminalHistoryOnly, dispatchTo !== undefined],
  );

  const canMentionFiles = files !== undefined;
  const [composing, setComposing] = useState(false);
  /** Where the `@` of the directory that is being browsed stands. Its name can contain spaces. */
  const [browsedFrom, setBrowsedFrom] = useState<number | null>(null);
  const [directories, setDirectories] = useState<readonly string[]>([]);
  const rawTrigger = useMemo(() => {
    if (!focused || composing || !text) return null;
    return detectComposerTrigger(text, Math.min(cursor, text.length), {
      allowFiles: canMentionFiles,
      allowCommands: localCommands.length > 0,
      mentions,
      activeFileStart: browsedFrom,
      knownDirectories: directories,
    });
  }, [focused, composing, text, cursor, canMentionFiles, localCommands.length, mentions, browsedFrom, directories]);

  const triggerSignature = rawTrigger ? `${rawTrigger.kind}:${rawTrigger.start}:${rawTrigger.query}` : null;
  const activeTrigger = triggerSignature && triggerSignature !== dismissedTrigger ? rawTrigger : null;
  const fileQuery = activeTrigger?.kind === "file" ? activeTrigger.query : null;

  const filteredCommands = useMemo<FilteredCommand[]>(
    () => (activeTrigger?.kind === "command" ? filterLocalCommands(localCommands, activeTrigger.query) : []),
    [activeTrigger, localCommands],
  );
  const browsed = fileQuery?.endsWith("/") ? fileQuery.slice(0, -1) : "";
  const [cutShort, setCutShort] = useState<string | null>(null);
  const projectFiles = useProjectFiles(files, fileQuery !== null, browsed && cutShort === browsed ? browsed : null);
  const listing = useMemo(
    () => buildFileMenuEntries(projectFiles.tree, fileQuery ?? "", files ? recentFiles(files.scope) : [], projectFiles.subtrees),
    // The list of recent files is read again whenever the menu opens or its text changes.
    [projectFiles.tree, projectFiles.subtrees, fileQuery, files?.scope],
  );
  const needsDirectory = listing.needsSubtreeFetch ? listing.directory : null;
  useEffect(() => setCutShort(needsDirectory), [needsDirectory]);
  useEffect(
    () => setDirectories(collectDirectoryPaths(projectFiles.tree, projectFiles.subtrees)),
    [projectFiles.tree, projectFiles.subtrees],
  );

  const menuItems =
    activeTrigger?.kind === "command"
      ? filteredCommands.map(entry => ({ disabled: Boolean(entry.command.disabled) }))
      : fileQuery !== null
        ? listing.items.map(() => ({ disabled: false }))
        : [];
  const quiet = projectFiles.status === "idle" || (projectFiles.status === "loading" && !projectFiles.waited);
  const menuMode = !activeTrigger
    ? null
    : activeTrigger.kind === "command"
      ? filteredCommands.length > 0
        ? "command"
        : null
      : quiet
        ? null
        : "file";
  const firstChoice = firstEnabledIndex(menuItems);
  useEffect(() => setHighlightIdx(firstChoice), [triggerSignature, firstChoice, menuItems.length]);

  const boxRef = useRef<HTMLDivElement | null>(null);
  const [menuPosition, setMenuPosition] = useState<React.CSSProperties>({});
  const menuStart = menuMode && activeTrigger ? activeTrigger.start : null;
  // On a desktop the menu stands above the line that is typed, else it is as wide as the composer.
  useLayoutEffect(() => {
    const field = textareaRef.current;
    const box = boxRef.current;
    if (menuStart === null || !field || !box) return;
    const outer = box.getBoundingClientRect();
    if (!desktop) return setMenuPosition({ width: outer.width });
    const inner = field.getBoundingClientRect();
    const caret = caretPosition(field, cursor);
    const width = Math.max(220, Math.min(380, outer.width));
    const left = Math.min(inner.left - outer.left + caret.left, window.innerWidth - 8 - width - outer.left);
    setMenuPosition({ width, left: Math.max(8 - outer.left, left), bottom: outer.bottom - inner.top - Math.max(0, caret.top) + 6 });
  }, [menuStart, cursor, desktop, text]);

  const resolvedPlaceholder =
    held?.placeholder ??
    placeholder ??
    composerPlaceholder({
      kind: desktop ? (inThread ? (subtask ? "subtask" : "thread") : "new") : inThread ? "mobile" : "mobile-new",
      canMentionFiles,
      canSlashCommands: localCommands.length > 0,
      working: running,
    });

  const hasContent = text.trim().length > 0 || attachments.length > 0 || quotes.length > 0;
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const canSubmit = hasContent && !attachments.some(a => a.lost) && !sending && !saving && !submitDisabled;
  /** Set at once, for a second click before the page has drawn the first one. */
  const busy = useRef(false);
  const saveTodo = async () => {
    if (busy.current) return;
    busy.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      await onSaveTodo!(text.trim());
    } catch (err) {
      setSaveError(err instanceof Error && err.message ? err.message : "待做任务保存结果未确认，请先查看任务列表。");
    } finally {
      busy.current = false;
      setSaving(false);
    }
  };

  // Exact original `ActionSlot` mode rule (`apps/client/src/ui/Composer.tsx:533-534`)
  const primaryRunningAction: "queue" | "steer" =
    duringRun === "queue"
      ? onQueue
        ? "queue"
        : "steer"
      : onSteer
        ? "steer"
        : "queue";

  const alternateRunningAction: "queue" | "steer" | null =
    running && !held && onQueue && onSteer
      ? primaryRunningAction === "queue"
        ? "steer"
        : "queue"
      : null;

  const actionMode: ActionMode =
    running && !hasContent && onInterrupt
      ? "stop"
      : held
        ? "queue"
        : !running
          ? "send"
          : primaryRunningAction;

  const autoResize = (el: HTMLTextAreaElement | null) => {
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 176)}px`;
  };

  const runLocalCommand = (id: LocalCommandId) => {
    switch (id) {
      case "model":
        setModelOpenReq(n => n + 1);
        break;
      case "mode":
        setModeOpenReq(n => n + 1);
        break;
      case "new":
        onNewThread?.();
        break;
      case "stop":
        void stopRun();
        break;
      case "terminal":
        onToggleTerminal?.();
        break;
      case "dispatch":
        dispatchPicker.open();
        break;
    }
  };

  const commitDraft = (next: { text: string; cursor: number; tokens: MentionToken[] }, focus = true) => {
    setText(next.text);
    setCursor(next.cursor);
    setMentions(next.tokens);
    setDismissedTrigger(null);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (focus) {
        el?.focus();
        el?.setSelectionRange(next.cursor, next.cursor);
      }
      autoResize(el);
    });
  };

  // Speech goes to the cursor, or to the end while nobody has been in the box.
  const [insertAt, setInsertAt] = useState<number | null>(null);
  const placeForVoice = () => Math.min(insertAt ?? text.length, text.length);
  const voice = useVoiceInput((said, { focus } = { focus: true }) => {
    const next = insertText(text, placeForVoice(), said);
    const edited = reconcileMentionEdit(text, next.text, mentions, { composing: false, prevCursor: placeForVoice() });
    commitDraft({ ...next, tokens: edited.tokens }, focus);
    setInsertAt(next.cursor);
  });
  const speaking = voice.view !== "idle" && voice.view !== "setup";
  const offersVoice = useMemo(canListen, []);

  // Edits in front of the instruction keep the `@` names where they are.
  const dispatchPicker = useDispatchPicker(dispatchTo ?? [], choice => {
    const next = dispatchDraft(text, choice);
    commitDraft({ text: next, cursor: next.length, tokens: mentions });
  });

  const acceptCommand = (entry: FilteredCommand) => {
    if (entry.command.disabled || activeTrigger?.kind !== "command") return;
    commitDraft(clearCommandTrigger(text, activeTrigger, mentions));
    runLocalCommand(entry.command.id);
  };

  const acceptFile = (entry: FileMenuEntry) => {
    if (activeTrigger?.kind !== "file") return;
    if (entry.kind === "directory") {
      setBrowsedFrom(activeTrigger.start);
      commitDraft(insertDirectoryPrefix(text, activeTrigger, entry.path, mentions));
      return;
    }
    setBrowsedFrom(null);
    if (files) recordRecentFile(files.scope, entry.path);
    commitDraft(insertFileMention(text, activeTrigger, entry.path, mentions));
  };

  const openParentDirectory = () => {
    if (activeTrigger?.kind !== "file" || !listing.directory) return;
    const { parentDir, ...next } = navigateParentDirectoryPrefix(text, activeTrigger, listing.directory, mentions);
    setBrowsedFrom(parentDir ? activeTrigger.start : null);
    commitDraft(next);
  };

  const removeMention = (token: MentionToken) => commitDraft(removeMentionToken(text, mentions, token));

  const handleChange = (el: HTMLTextAreaElement) => {
    setDismissedTrigger(null);
    const edited = reconcileMentionEdit(text, el.value, mentions, { composing, prevCursor: cursor });
    // Deleting into a file name removes the whole name.
    if (edited.collapsed && edited.cursor !== undefined) {
      commitDraft({ text: edited.text, tokens: edited.tokens, cursor: edited.cursor });
      return;
    }
    setText(edited.text);
    setMentions(edited.tokens);
    setCursor(el.selectionStart ?? inferCursorAfterEdit(text, edited.text, cursor));
    autoResize(el);
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const dt = e.clipboardData;
    if (!dt) return;

    // Some web views hand a copied picture out only as an item.
    const pastedFiles = dt.files?.length ? Array.from(dt.files)
      : Array.from(dt.items ?? []).flatMap(item => (item.kind === "file" ? item.getAsFile() ?? [] : []));
    if (pastedFiles.length > 0) {
      e.preventDefault();
      if (!sendsFiles) {
        setPasteNotice("这里暂时不能附带文件");
        return;
      }
      const added: PendingAttachment[] = [];
      const { fits, notice: over } = tooLargeText(pastedFiles);
      setPasteNotice(over);
      for (const file of pastedFiles.filter(fits)) {
        added.push(createPendingAttachmentFromFile(file, "clipboard-image.png"));
      }
      setAttachments(prev => [...prev, ...added]);
      return;
    }

    const pasted = dt.getData("text/plain");
    if (!pasted || !sendsFiles) return;
    const processed = processPastedText(pasted);
    if (processed.converted) {
      e.preventDefault();
      setAttachments(prev => [...prev, processed.attachment]);
    }
  };

  const handlePickFiles = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    const { fits, notice: over } = tooLargeText(Array.from(files));
    setPasteNotice(over);
    const added = Array.from(files).filter(fits).map(f => createPendingAttachmentFromFile(f));
    setAttachments(prev => [...prev, ...added]);
    e.target.value = "";
  };

  const dispatch = async (kind: "send" | "steer" | "queue") => {
    if (!canSubmit || busy.current) return;
    busy.current = true;
    setSending(true);
    setSendError(null);
    const typed = text.trim();
    const quoted = [...quotes];
    const body = withQuotes(quoted, typed);
    const files = [...attachments];
    const clear = () => {
      setText("");
      setCursor(0);
      setMentions([]);
      setAttachments([]);
      onQuotesChange?.([]);
      setPasteNotice(null);
      if (textareaRef.current) textareaRef.current.style.height = "auto";
    };
    if (clearsAtOnce) clear();
    try {
      if (kind === "steer" && onSteer) {
        await onSteer(body, files);
      } else if (kind === "queue" && onQueue) {
        await onQueue(body, files);
      } else {
        await onSend(body, files);
      }
      if (!clearsAtOnce) clear();
    } catch (err) {
      const message = err instanceof Error && err.message ? err.message : "请稍后重试。";
      // The draft stays, so the user can send it again.
      if (clearsAtOnce && onRestore) {
        onRestore({ text: typed, attachments: files, quotes: quoted, message, late: !mounted.current });
      } else if (clearsAtOnce) {
        setText([typed, latestText.current].filter(part => part.trim()).join("\n\n"));
        setAttachments(prev => [...files, ...prev]);
        if (quoted.length > 0) onQuotesChange?.(prev => prev.reduce(addQuote, quoted));
      }
      setSendError(message);
    } finally {
      busy.current = false;
      setSending(false);
    }
  };

  const handlePrimarySubmit = () => {
    if (held) {
      void dispatch("queue");
    } else if (!running) {
      void dispatch("send");
    } else {
      void dispatch(primaryRunningAction);
    }
  };

  const handleAlternateSubmit = () => {
    if (held || !running) {
      handlePrimarySubmit();
    } else if (alternateRunningAction) {
      void dispatch(alternateRunningAction);
    } else {
      void dispatch(primaryRunningAction);
    }
  };

  // Exact original keyboard behavior (`apps/client/src/ui/Composer.tsx:358-364`):
  // - `sendKey === "enter"`: Enter = primary, Shift+Enter = newline, Mod+Enter / Mod+Shift+Enter = alternate (queue <-> steer)
  // - `sendKey === "mod+enter"`: Enter = newline, Mod+Enter = primary, Mod+Shift+Enter = alternate
  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (composes(e) || dispatchPicker.onKey(e)) return;

    if (menuMode) {
      if (e.key === "Escape") {
        e.preventDefault();
        setDismissedTrigger(triggerSignature);
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setHighlightIdx(idx => nextEnabledIndex(menuItems, idx, e.key === "ArrowDown" ? 1 : -1));
        return;
      }
      const choice = menuItems[highlightIdx]?.disabled === false;
      if ((e.key === "Tab" || e.key === "Enter") && choice) {
        e.preventDefault();
        if (menuMode === "command") acceptCommand(filteredCommands[highlightIdx]!);
        else acceptFile(listing.items[highlightIdx]!);
        return;
      }
      // Nothing to pick: Enter must not send a half-typed name, but it may still start a new line.
      if (e.key === "Enter" && !e.shiftKey && (sendKey === "enter" || e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        return;
      }
    }

    if (e.key !== "Enter") return;
    const modPressed = e.metaKey || e.ctrlKey;
    if (modPressed && e.shiftKey) {
      e.preventDefault();
      handleAlternateSubmit();
      return;
    }
    if (modPressed) {
      e.preventDefault();
      if (sendKey !== "enter") {
        handlePrimarySubmit();
      } else {
        handleAlternateSubmit();
      }
      return;
    }
    if (sendKey === "enter" && !e.shiftKey) {
      e.preventDefault();
      handlePrimarySubmit();
    }
  };

  const workspaceModeLabel =
    meta?.workspaceMode === "worktree"
      ? "隔离工作树"
      : meta?.workspaceMode === "scratch"
        ? "临时对话"
        : "主目录";

  const modePicker = (
    <ModePicker
      value={permissionMode}
      ceiling={effectiveCeiling}
      {...(modelChoice ? { runtime: modelChoice.runtimeId } : {})}
      pendingApprovalCount={pendingApprovalCount}
      {...(pendingMode ? { pending: pendingMode } : {})}
      openRequest={modeOpenReq}
      compact={!desktop}
      below={desktop && Boolean(location)}
      onSelect={onModeChange}
    />
  );
  const locationRow = location && (
    <div className="nt-row">
      {location}
      {modePicker}
    </div>
  );

  return (
    <div
      className={desktop ? "composer-wrap composer-wrap--desktop" : "composer-wrap"}
      data-testid="mobile-composer"
    >
      <div className="composer-inner">
        {!desktop && locationRow}
        <div className="composer-box-wrap">
          <ComposerMenuPopup
            mode={menuMode}
            commands={filteredCommands}
            files={projectFiles}
            listing={listing}
            highlightIndex={highlightIdx}
            query={activeTrigger?.query ?? ""}
            onHover={setHighlightIdx}
            onSelectCommand={acceptCommand}
            onSelectFile={acceptFile}
            onUp={openParentDirectory}
            position={menuPosition}
          />
          <DispatchMenu picker={dispatchPicker} width={boxRef.current?.offsetWidth} />

          {strip}
          <div
            ref={boxRef}
            className={`${desktop ? "composer-box composer-box--desktop" : "composer-box"}${focused ? " composer-box--focused" : ""}${focusPulse ? " composer-box--focus-pulse" : ""}`}
            data-testid="composer-card"
            data-focused={focused ? "true" : "false"}
            data-focus-pulse={focusPulse ? "true" : "false"}
          >
            {drafts}
            {held?.queue}
            {above}
            {replyTo && (
              <div className="bosun-composer-chips">
                <span className="bosun-chip" data-testid="reply-target">
                  <RuntimeLogo runtime={replyTo.runtime} size={14} />
                  <span className="truncate" style={{ fontSize: 12, color: "var(--subtitle)" }}>{replyTo.label}</span>
                  <button type="button" className="bosun-chip__remove" aria-label="改为回复主线程" onClick={replyTo.onRemove}>
                    <Icon name="x" size={12} />
                  </button>
                </span>
              </div>
            )}
            <QuoteChips quotes={quotes} desktop={desktop} onRemove={id => onQuotesChange?.(prev => prev.filter(q => q.id !== id))} />
            <AttachmentTray
              attachments={attachments}
              state={sending ? "sending" : sendError ? "failed" : "idle"}
              upload={onUpload}
              onRemove={id => setAttachments(prev => prev.filter(a => a.id !== id))}
            />
            {pasteNotice && <p className="bosun-composer-note" role="status">{pasteNotice}</p>}
            <ComposerMentionChips mentions={mentions} onRemove={removeMention} />

            <div className={desktop ? "composer-input-wrap composer-input-wrap--desktop" : "composer-input-wrap"}>
              <textarea
                ref={textareaRef}
                className={`composer-textarea${tallInput ? " composer-textarea--tall" : ""}`}
                hidden={speaking}
                data-testid="composer-input"
                rows={tallInput ? 3 : desktop ? 2 : 1}
                placeholder={resolvedPlaceholder}
                value={text}
                onFocus={() => setFocused(true)}
                onBlur={() => setFocused(false)}
                onPaste={handlePaste}
                onKeyDown={handleKeyDown}
                onSelect={e => {
                  const at = e.currentTarget.selectionStart ?? e.currentTarget.value.length;
                  setCursor(at);
                  setInsertAt(at);
                }}
                onCompositionStart={() => setComposing(true)}
                onCompositionEnd={() => setComposing(false)}
                onChange={e => handleChange(e.currentTarget)}
              />
              {speaking && <VoiceText voice={voice} before={text.slice(0, placeForVoice())} after={text.slice(placeForVoice())} tall={tallInput} />}
            </div>

            {/* Single flat flex row (`apps/client/src/ui/Composer.tsx:493`):
                `[+] [Mode] (spacer on desktop) [Model (only remaining space on mobile)] [ActionSlot]` */}
            {speaking && <VoiceBar voice={voice} desktop={desktop} />}
            <div className={desktop ? "composer-toolbar composer-toolbar--desktop" : "composer-toolbar composer-toolbar--mobile"} hidden={speaking}>
              {sendsFiles && (
                <>
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    style={{ display: "none" }}
                    onChange={handlePickFiles}
                  />
                  <button
                    type="button"
                    data-testid="composer-attach-btn"
                    className={`bosun-icon-btn bosun-icon-btn--round${desktop ? "" : " bosun-icon-btn--compact"}`}
                    aria-label="添加附件"
                    title="添加附件"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    {attachIcon === "paperclip" ? (
                      <Icon name="paperclip" />
                    ) : (
                      <Icon name="plus" size={desktop ? 16 : 20} />
                    )}
                  </button>
                </>
              )}

              {!location && modePicker}

              {(desktop || !machine) && <div className="composer-toolbar__spacer" />}

              {notice && <span className="composer-toolbar__notice" role="status">{notice}</span>}

              <ModelPicker
                machine={machine}
                value={modelChoice}
                inThread={inThread && started}
                running={running}
                compact={!desktop}
                openRequest={modelOpenReq}
                onSelect={onModelChange}
                {...(onOpenMachineSettings ? { onOpenMachineSettings } : {})}
                onRecheck={onRecheckRuntimes}
              />

              {onSaveTodo && (saving || (hasContent && attachments.length === 0)) && (
                <Button testId="save-todo-thread" compact variant="tertiary" label="存为待做" busyLabel="保存中…" busy={saving} disabled={submitDisabled || sending} onClick={() => saveTodo()} />
              )}

              {offersVoice && <VoiceButton voice={voice} desktop={desktop} />}

              <ActionSlot
                mode={actionMode}
                ready={canSubmit}
                {...(submitLabel ? { submitLabel } : {})}
                hasAlternate={Boolean(alternateRunningAction)}
                onPrimary={handlePrimarySubmit}
                stopPending={stopPending}
                onStop={() => void stopRun()}
                onOpenChoices={() => setSendChoicesOpen(true)}
              />
            </div>
          </div>
        </div>

        {voice.error && <p role="alert" data-testid="voice-error" className="bosun-composer-error">{voice.error}</p>}
        {saveError && <p role="alert" data-testid="composer-save-error" className="bosun-composer-error">{saveError}</p>}
        {desktop && locationRow}
        {stopError && (
          <p role="alert" data-testid="composer-stop-error" className="bosun-composer-error">没有停下来。{stopError}</p>
        )}
        {sendError && (
          <p role="alert" data-testid="composer-send-error" className="bosun-composer-error">
            消息发送失败。{sendError}
          </p>
        )}

        {/* Quiet metadata strip directly below desktop composer card (`apps/client/src/ui/Composer.tsx:545-578`) */}
        {desktop && meta && (
          <div className="bosun-composer-meta" data-testid="composer-meta">
            <span className="bosun-composer-meta__item">
              <span
                className="status-dot"
                style={{ background: meta.machineOnline ? "var(--success)" : "var(--fill-strong)" }}
              />
              <span>{meta.machineName}</span>
            </span>
            {meta.workspaceMode !== "scratch" && (
              <span className="bosun-composer-meta__item" title={meta.projectPath || undefined}>
                <Icon name="folder" size={13} />
                <span className="truncate">{meta.projectName}</span>
              </span>
            )}
            {meta.workspace ?? (meta.branch && (
              <span className="bosun-composer-meta__item">
                <Icon name="branch" size={13} />
                <span className="truncate">{meta.branch}</span>
                {meta.workspaceMode && (
                  <span className="bosun-composer-meta__mode">· {workspaceModeLabel}</span>
                )}
              </span>
            ))}
          </div>
        )}
      </div>

      {/* Long-press / context send mode choice sheet while a run is active (`apps/client/src/ui/mobile/MobileComposer.tsx:455`) */}
      <ChoiceSheet
        open={sendChoicesOpen}
        title="发送方式"
        selected={primaryRunningAction}
        choices={[
          ...(onQueue ? [{ id: "queue", label: "排队发送", subtitle: "本轮结束后依次发送" }] : []),
          ...(onSteer ? [{ id: "steer", label: "立即插话", subtitle: "中断或引导当前运行参考" }] : []),
        ]}
        onSelect={id => {
          setSendChoicesOpen(false);
          if (id === "queue" || id === "steer") {
            void dispatch(id);
          }
        }}
        onClose={() => setSendChoicesOpen(false)}
      />
    </div>
  );
}
