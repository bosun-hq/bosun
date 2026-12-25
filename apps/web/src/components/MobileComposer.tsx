import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowRight,
  ArrowUp,
  FileText,
  Folder,
  GitBranch,
  Image as ImageIcon,
  ListEnd,
  Paperclip,
  Plus,
  Square,
  X,
} from "lucide-react";
import {
  buildLocalCommands,
  clearCommandTrigger,
  createPendingAttachmentFromFile,
  detectComposerTrigger,
  filterFileMenuEntries,
  filterLocalCommands,
  formatBytes,
  insertFileMention,
  processPastedText,
  runtimeCatalogs,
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
import { usePreferences } from "../state/preferences.tsx";
import { ComposerMentionChips, ComposerMenuPopup } from "./ComposerMenu.tsx";
import { ModePicker } from "./ModePicker.tsx";
import { ModelPicker } from "./ModelPicker.tsx";
import { ChoiceSheet } from "./Sheets.tsx";

type ActionMode = "send" | "steer" | "queue" | "stop";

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
  onPrimary,
  onStop,
  onOpenChoices,
}: {
  mode: ActionMode;
  ready: boolean;
  submitLabel?: string;
  hasAlternate: boolean;
  onPrimary: () => void;
  onStop: () => void;
  onOpenChoices: () => void;
}) {
  const longPressRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressedRef = useRef(false);

  const stopping = mode === "stop";
  const disabled = !stopping && !ready;
  const testId =
    mode === "stop"
      ? "interrupt-btn"
      : mode === "steer"
        ? "steer-btn"
        : mode === "queue"
          ? "queue-btn"
          : "send-btn";
  const label = mode === "send" && submitLabel ? submitLabel : ACTION_LABEL[mode];
  const tooltip =
    mode === "steer"
      ? "插话 · 立即参考（⇧⌘↵ 排队）"
      : mode === "queue"
        ? "排队 · 本轮后发（⇧⌘↵ 插话）"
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
      {mode === "stop" ? (
        <Square size={11} fill="currentColor" strokeWidth={0} />
      ) : mode === "steer" ? (
        <ArrowRight size={16} strokeWidth={2} />
      ) : mode === "queue" ? (
        <ListEnd size={15} strokeWidth={2} />
      ) : (
        <ArrowUp size={16} strokeWidth={2} />
      )}
    </button>
  );
}

export interface MobileComposerProps {
  machine: Machine | null | undefined;
  modelChoice: ModelChoice | null;
  permissionMode: PermissionMode;
  /** Highest allowed mode by machine/runtime policy cap. */
  permissionCeiling?: PermissionMode;
  /** When true (e.g. `agy` native profile `agy_native_default`), locks mode to `approval_required`. */
  nativeProfileLocked?: boolean;
  /** True inside an existing thread (runtime switch shows handover confirmation). */
  inThread?: boolean;
  /** True on desktop workspace layout (>= 900px). */
  desktop?: boolean;
  /** Optional metadata shown in the quiet row beneath the desktop composer card. */
  meta?: {
    machineName: string;
    machineOnline: boolean;
    projectName: string;
    branch?: string;
    workspaceMode?: WorkspaceMode;
  };
  /** Optional files for `@` mention popup. */
  mentionFiles?: readonly string[];
  /** Pending approval count shown as informational note in ModePicker. */
  pendingApprovalCount?: number;
  running?: boolean;
  /** Optional override for placeholder text. */
  placeholder?: string;
  /** Accessible label for the round send ActionSlot when starting a new thread (never widens the button). */
  submitLabel?: string;
  /** Disables submitting a draft (e.g. when no machine or usable runtime is available). */
  submitDisabled?: boolean;
  /** Optional externally controlled draft text so navigation never drops unsent text. */
  draft?: string;
  onDraftChange?: (next: string) => void;
  /** Optional externally controlled unsent attachments so navigation never drops pending files. */
  attachments?: PendingAttachment[];
  onAttachmentsChange?: React.Dispatch<React.SetStateAction<PendingAttachment[]>>;
  /** Use paperclip icon on desktop NewThread matching `apps/client/src/ui/NewThread.tsx:509`. */
  attachIcon?: "plus" | "paperclip";
  /** False where the session cannot send files. The composer then takes text only. */
  sendsFiles?: boolean;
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
  onOpenMachineSettings?: () => void;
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
  nativeProfileLocked = false,
  inThread = false,
  desktop = false,
  meta,
  mentionFiles = [],
  pendingApprovalCount = 0,
  running = false,
  placeholder,
  submitLabel,
  submitDisabled = false,
  draft,
  onDraftChange,
  attachments: controlledAttachments,
  onAttachmentsChange,
  attachIcon = "plus",
  sendsFiles = true,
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
  onOpenMachineSettings,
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
  const [modelOpenReq, setModelOpenReq] = useState(0);
  const [modeOpenReq, setModeOpenReq] = useState(0);
  const [sendChoicesOpen, setSendChoicesOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const latestText = useRef(text);
  latestText.current = text;
  const [focusPulse, setFocusPulse] = useState(false);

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
    if (nativeProfileLocked) return "approval_required";
    if (permissionCeiling) return permissionCeiling;
    const rtId = modelChoice?.runtimeId;
    const rtCap = rtId ? machine?.permissionCaps?.[rtId] : undefined;
    return rtCap ?? machine?.permissionCap ?? "full_access";
  }, [nativeProfileLocked, permissionCeiling, modelChoice?.runtimeId, machine]);

  const localCommands = useMemo(
    () =>
      buildLocalCommands({
        canModel: hasVisibleRuntimes,
        canMode: !nativeProfileLocked,
        canNew: Boolean(onNewThread),
        stopState: inThread ? (running ? "running" : "idle") : "omit",
        canTerminal: desktop && Boolean(onToggleTerminal),
      }),
    [hasVisibleRuntimes, nativeProfileLocked, onNewThread, inThread, running, desktop, onToggleTerminal],
  );

  const canMentionFiles = mentionFiles.length > 0;
  const rawTrigger = useMemo(() => {
    if (!focused || !text) return null;
    return detectComposerTrigger(text, cursor, {
      allowFiles: canMentionFiles,
      allowCommands: localCommands.length > 0,
      mentions,
    });
  }, [focused, text, cursor, canMentionFiles, localCommands.length, mentions]);

  const triggerSignature = rawTrigger ? `${rawTrigger.kind}:${rawTrigger.start}:${rawTrigger.query}` : null;
  const activeTrigger = triggerSignature && triggerSignature !== dismissedTrigger ? rawTrigger : null;

  const filteredCommands = useMemo<FilteredCommand[]>(
    () => (activeTrigger?.kind === "command" ? filterLocalCommands(localCommands, activeTrigger.query) : []),
    [activeTrigger, localCommands],
  );
  const filteredFiles = useMemo<FileMenuEntry[]>(
    () => (activeTrigger?.kind === "file" ? filterFileMenuEntries(mentionFiles, activeTrigger.query) : []),
    [activeTrigger, mentionFiles],
  );

  const menuMode = activeTrigger
    ? activeTrigger.kind === "command"
      ? filteredCommands.length > 0
        ? "command"
        : null
      : "file"
    : null;

  const menuItemCount = menuMode === "command" ? filteredCommands.length : menuMode === "file" ? filteredFiles.length : 0;

  // Exact original placeholders (`apps/client/src/data/composer-menu.ts`)
  const resolvedPlaceholder =
    placeholder ??
    (desktop
      ? [
          inThread ? "回复" : "描述任务",
          ...(canMentionFiles ? ["@ 引用文件"] : []),
          ...(localCommands.length > 0 ? ["/ 命令"] : []),
        ].join("，")
      : inThread
        ? "回复"
        : "描述任务");

  const hasContent = text.trim().length > 0 || attachments.length > 0;
  const canSubmit = hasContent && !sending && !submitDisabled;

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
    running && onQueue && onSteer
      ? primaryRunningAction === "queue"
        ? "steer"
        : "queue"
      : null;

  const actionMode: ActionMode =
    running && !hasContent && onInterrupt
      ? "stop"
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
        void onInterrupt?.();
        break;
      case "terminal":
        onToggleTerminal?.();
        break;
    }
  };

  const acceptCommand = (entry: FilteredCommand) => {
    if (entry.command.disabled || !activeTrigger || activeTrigger.kind !== "command") return;
    const next = clearCommandTrigger(text, activeTrigger);
    setText(next.text);
    setCursor(next.cursor);
    setDismissedTrigger(null);
    setHighlightIdx(0);
    runLocalCommand(entry.command.id);
  };

  const acceptFile = (entry: FileMenuEntry) => {
    if (!activeTrigger || activeTrigger.kind !== "file") return;
    const next = insertFileMention(text, activeTrigger, entry.path, mentions);
    setText(next.text);
    setCursor(next.cursor);
    setMentions(next.tokens);
    setDismissedTrigger(null);
    setHighlightIdx(0);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(next.cursor, next.cursor);
    });
  };

  const removeMention = (token: MentionToken) => {
    const before = text.slice(0, token.start);
    const after = text.slice(token.end).replace(/^ /, "");
    const nextText = `${before}${after}`;
    setText(nextText);
    setMentions(prev =>
      prev.filter(t => !(t.start === token.start && t.path === token.path)),
    );
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const dt = e.clipboardData;
    if (!dt) return;

    if (dt.files && dt.files.length > 0) {
      e.preventDefault();
      if (!sendsFiles) {
        setPasteNotice("这里暂时不能附带文件");
        return;
      }
      const added: PendingAttachment[] = [];
      for (const file of Array.from(dt.files)) {
        added.push(createPendingAttachmentFromFile(file, "clipboard-image.png"));
      }
      setAttachments(prev => [...prev, ...added]);
      setPasteNotice(`已添加 ${added.length} 个剪贴板附件`);
      return;
    }

    const pasted = dt.getData("text/plain");
    if (!pasted || !sendsFiles) return;
    const processed = processPastedText(pasted);
    if (processed.converted) {
      e.preventDefault();
      setAttachments(prev => [...prev, processed.attachment]);
      setPasteNotice(processed.notice);
    }
  };

  const handlePickFiles = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    const added = Array.from(files).map(f => createPendingAttachmentFromFile(f));
    setAttachments(prev => [...prev, ...added]);
    e.target.value = "";
  };

  const dispatch = async (kind: "send" | "steer" | "queue") => {
    if (!canSubmit) return;
    setSending(true);
    setSendError(null);
    const body = text.trim();
    const files = [...attachments];
    const clear = () => {
      setText("");
      setCursor(0);
      setMentions([]);
      setAttachments([]);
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
      // The draft stays, so the user can send it again.
      if (clearsAtOnce) {
        setText([body, latestText.current].filter(part => part.trim()).join("\n\n"));
        setAttachments(prev => [...files, ...prev]);
      }
      setSendError(err instanceof Error && err.message ? err.message : "请稍后重试。");
    } finally {
      setSending(false);
    }
  };

  const handlePrimarySubmit = () => {
    if (!running) {
      void dispatch("send");
    } else {
      void dispatch(primaryRunningAction);
    }
  };

  const handleAlternateSubmit = () => {
    if (!running) {
      void dispatch("send");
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
    if (e.nativeEvent.isComposing) return;

    if (menuMode) {
      if (e.key === "Escape") {
        e.preventDefault();
        setDismissedTrigger(triggerSignature);
        return;
      }
      if (e.key === "ArrowDown" && menuItemCount > 0) {
        e.preventDefault();
        setHighlightIdx(prev => (prev + 1) % menuItemCount);
        return;
      }
      if (e.key === "ArrowUp" && menuItemCount > 0) {
        e.preventDefault();
        setHighlightIdx(prev => (prev - 1 + menuItemCount) % menuItemCount);
        return;
      }
      if ((e.key === "Tab" || e.key === "Enter") && menuItemCount > 0) {
        const idx = Math.min(highlightIdx, menuItemCount - 1);
        if (menuMode === "command") {
          const item = filteredCommands[idx];
          if (item && !item.command.disabled) {
            e.preventDefault();
            acceptCommand(item);
            return;
          }
        } else if (menuMode === "file") {
          const item = filteredFiles[idx];
          if (item) {
            e.preventDefault();
            acceptFile(item);
            return;
          }
        }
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

  return (
    <div
      className={desktop ? "composer-wrap composer-wrap--desktop" : "composer-wrap"}
      data-testid="mobile-composer"
    >
      <div className="composer-inner">
        {sendError && (
          <div role="alert" className="bosun-paste-notice">
            <span>发送未完成：{sendError}</span>
            <button
              type="button"
              aria-label="关闭提示"
              style={{ color: "var(--info-fg)", padding: 4 }}
              onClick={() => setSendError(null)}
            >
              <X size={14} strokeWidth={1.8} />
            </button>
          </div>
        )}
        {pasteNotice && (
          <div data-testid="paste-notice" className="bosun-paste-notice">
            <span>{pasteNotice}</span>
            <button
              type="button"
              aria-label="关闭提示"
              style={{ color: "var(--info-fg)", padding: 4 }}
              onClick={() => setPasteNotice(null)}
            >
              <X size={14} strokeWidth={1.8} />
            </button>
          </div>
        )}

        <div className="composer-box-wrap">
          <ComposerMenuPopup
            mode={menuMode}
            commands={filteredCommands}
            files={filteredFiles}
            highlightIndex={highlightIdx}
            query={activeTrigger?.query ?? ""}
            onHover={setHighlightIdx}
            onSelectCommand={acceptCommand}
            onSelectFile={acceptFile}
          />

          <div
            className={`${desktop ? "composer-box composer-box--desktop" : "composer-box"}${focused ? " composer-box--focused" : ""}${focusPulse ? " composer-box--focus-pulse" : ""}`}
            data-testid="composer-card"
            data-focused={focused ? "true" : "false"}
            data-focus-pulse={focusPulse ? "true" : "false"}
          >
            <ComposerMentionChips mentions={mentions} onRemove={removeMention} />

            {attachments.length > 0 && (
              <div
                data-testid="attachment-tray"
                style={{ display: "flex", gap: 8, overflowX: "auto", padding: "6px 12px 2px" }}
              >
                {attachments.map(att => (
                  <div
                    key={att.id}
                    data-testid={`attachment-chip:${att.name}`}
                    className="bosun-att-chip"
                  >
                    {att.kind === "image" && att.previewUrl ? (
                      <img
                        src={att.previewUrl}
                        alt={att.name}
                        style={{ width: 26, height: 26, borderRadius: 6, objectFit: "cover" }}
                      />
                    ) : att.kind === "image" ? (
                      <ImageIcon size={15} strokeWidth={1.8} style={{ color: "var(--description)" }} />
                    ) : (
                      <FileText size={15} strokeWidth={1.8} style={{ color: "var(--description)" }} />
                    )}
                    <div style={{ minWidth: 0 }}>
                      <div className="truncate mono" style={{ fontSize: 12, color: "var(--title)" }}>
                        {att.name}
                      </div>
                      <div className="tabular" style={{ fontSize: 11, color: "var(--description)" }}>
                        {formatBytes(att.bytes)}
                      </div>
                    </div>
                    <button
                      type="button"
                      aria-label={`移除附件 ${att.name}`}
                      style={{ padding: 4, color: "var(--description)" }}
                      onClick={() => setAttachments(prev => prev.filter(a => a.id !== att.id))}
                    >
                      <X size={13} strokeWidth={1.8} />
                    </button>
                  </div>
                ))}
              </div>
            )}

            <div className={desktop ? "composer-input-wrap composer-input-wrap--desktop" : "composer-input-wrap"}>
              <textarea
                ref={textareaRef}
                className={`composer-textarea${tallInput ? " composer-textarea--tall" : ""}`}
                data-testid="composer-input"
                rows={tallInput ? 3 : desktop ? 2 : 1}
                placeholder={resolvedPlaceholder}
                value={text}
                onFocus={() => setFocused(true)}
                onBlur={() => setFocused(false)}
                onPaste={handlePaste}
                onKeyDown={handleKeyDown}
                onSelect={e => setCursor(e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
                onChange={e => {
                  const nextVal = e.target.value;
                  setText(nextVal);
                  setCursor(e.target.selectionStart ?? nextVal.length);
                  setDismissedTrigger(null);
                  setHighlightIdx(0);
                  setMentions(prev => prev.filter(m => nextVal.slice(m.start, m.end) === `@${m.path}`));
                  autoResize(e.target);
                }}
              />
            </div>

            {/* Single flat flex row (`apps/client/src/ui/Composer.tsx:493`):
                `[+] [Mode] (spacer on desktop) [Model (only remaining space on mobile)] [ActionSlot]` */}
            <div className={desktop ? "composer-toolbar composer-toolbar--desktop" : "composer-toolbar composer-toolbar--mobile"}>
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
                      <Paperclip size={15} strokeWidth={1.8} />
                    ) : (
                      <Plus size={desktop ? 17 : 20} strokeWidth={1.8} />
                    )}
                  </button>
                </>
              )}

              <ModePicker
                value={nativeProfileLocked ? "approval_required" : permissionMode}
                ceiling={effectiveCeiling}
                {...(modelChoice ? { runtime: modelChoice.runtimeId } : {})}
                nativeProfileLocked={nativeProfileLocked}
                pendingApprovalCount={pendingApprovalCount}
                openRequest={modeOpenReq}
                compact={!desktop}
                onSelect={onModeChange}
              />

              {(desktop || !machine) && <div className="composer-toolbar__spacer" />}

              <ModelPicker
                machine={machine}
                value={modelChoice}
                inThread={inThread}
                compact={!desktop}
                openRequest={modelOpenReq}
                onSelect={onModelChange}
                {...(onOpenMachineSettings ? { onOpenMachineSettings } : {})}
              />

              <ActionSlot
                mode={actionMode}
                ready={canSubmit}
                {...(submitLabel ? { submitLabel } : {})}
                hasAlternate={Boolean(alternateRunningAction)}
                onPrimary={handlePrimarySubmit}
                onStop={() => void onInterrupt?.()}
                onOpenChoices={() => setSendChoicesOpen(true)}
              />
            </div>
          </div>
        </div>

        {/* Quiet metadata strip directly below desktop composer card (`apps/client/src/ui/Composer.tsx:545-578`) */}
        {desktop && meta && (
          <div className="bosun-composer-meta" data-testid="composer-meta">
            <span className="bosun-composer-meta__item">
              <span
                className="status-dot"
                style={{ background: meta.machineOnline ? "var(--success)" : "var(--helper)" }}
              />
              <span>{meta.machineName}</span>
            </span>
            <span className="bosun-composer-meta__item">
              <Folder size={13} strokeWidth={1.8} />
              <span className="truncate">{meta.projectName}</span>
            </span>
            {meta.branch && (
              <span className="bosun-composer-meta__item mono">
                <GitBranch size={13} strokeWidth={1.8} />
                <span className="truncate">{meta.branch}</span>
                {meta.workspaceMode && (
                  <span style={{ color: "var(--helper)", fontFamily: "var(--font-sans)" }}>
                    · {workspaceModeLabel}
                  </span>
                )}
              </span>
            )}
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
