// Shared composer `@` file picker and `/` local command popup menu (P2.5).
// Reused across Desktop Composer, SplitPane Composer, NewThread, MobileComposer, and Mobile NewThreadScreen.
import {
  type Bounds,
  cleanup,
  computed,
  effect,
  type InputRef,
  keyboardFrame,
  keymap,
  Overlay,
  platform,
  reduceMotion,
  safeArea,
  Scroll,
  signal,
  Text,
  untracked,
  View,
  type ViewRef,
  windowSize,
} from "nsh";
import {
  buildFileMenuEntries,
  clearCommandTrigger,
  collectDirectoryPaths,
  type ComposerTrigger,
  decideMenuEnter,
  detectComposerTrigger,
  fileListErrorMessage,
  type FileMenuEntry,
  type FilteredCommand,
  filterLocalCommands,
  firstEnabledIndex,
  inferCursorAfterEdit,
  insertDirectoryPrefix,
  insertFileMention,
  type LocalCommand,
  type LocalCommandId,
  type MatchRange,
  type MentionToken,
  navigateParentDirectoryPrefix,
  nextEnabledIndex,
  reconcileMentionEdit,
  removeMentionToken,
  sanitizeFileTree,
  splitHighlightSegments,
} from "../data/composer-menu";
import type { FileNode } from "../data/files";
import type { ConnectionState } from "../data/types";
import { Button, Chip, Icon, ink } from "./kit";
import { recentFilesStore } from "./recentFiles";

export type ComposerFileProvider = {
  /** True only when live `@` file listing is supported (non-scratch, non-readOnly thread with listFiles). */
  enabled: () => boolean;
  threadId: () => string | null;
  /** Device-local recents grouping key (machineId:projectId or machineId:path or threadId). */
  scopeKey: () => string;
  machineName: () => string;
  machineOnline: () => boolean;
  connection: () => ConnectionState;
  listFiles: (threadId: string, signal?: AbortSignal, path?: string) => Promise<FileNode[]>;
};

export type ComposerMenuOptions = {
  draft: () => string;
  setDraft: (value: string) => void;
  getInput: () => InputRef | undefined;
  files?: ComposerFileProvider;
  commands?: () => LocalCommand[];
  onCommand?: (id: LocalCommandId) => void;
  /** Suppresses menu display and keybindings when settings or another modal covers this composer. */
  covered?: () => boolean;
  /** True when plain Enter inserts a newline (e.g. `command_enter` mode or mobile multiline input):
   * lets Enter insert a newline instead of being swallowed when `@` has 0 selectable matches. */
  enterInsertsNewline?: () => boolean;
  testIDPrefix?: string;
};

type FileLoadState = {
  status: "idle" | "loading" | "loaded" | "error";
  threadId: string | null;
  tree: FileNode[];
  subtrees: Map<string, FileNode[]>;
  error?: { message: string; retryable: boolean };
};

type SubtreeError = {
  dir: string;
  message: string;
  retryable: boolean;
};

const LOADING_DELAY_MS = 300;
const SLOW_LOADING_MS = 10_000;
const MAX_VISIBLE_ROWS = 8;

export function createComposerMenu(options: ComposerMenuOptions) {
  const prefix = options.testIDPrefix ?? "composer-menu";
  const mentions = signal<MentionToken[]>([]);
  const cursor = signal<number | null>(null);
  const selStart = signal<number | null>(null);
  const rangeSelected = signal(false);
  const focused = signal(false);
  const composing = signal(false);
  const caretBounds = signal<Bounds | null>(null);
  const dismissed = signal<{ kind: ComposerTrigger["kind"]; start: number; query: string } | null>(null);
  const activeFileStart = signal<number | null>(null);
  const highlight = signal(0);
  const recentMap = signal<Record<string, string[]>>(recentFilesStore.snapshot());
  const fileState = signal<FileLoadState>({ status: "idle", threadId: null, tree: [], subtrees: new Map() });
  const subtreeLoading = signal<string | null>(null);
  const subtreeError = signal<SubtreeError | null>(null);
  const showSkeleton = signal(false);
  const slowWait = signal(false);

  let lastDraft = untracked(options.draft);
  let lastThreadId = untracked(() => options.files?.threadId() ?? null);
  let inputFocused = false;
  let popupFocused = false;
  let popupPointerDown = false;
  let activeFetch: AbortController | undefined;
  let subtreeFetch: AbortController | undefined;
  let skeletonTimer: ReturnType<typeof setTimeout> | undefined;
  let slowTimer: ReturnType<typeof setTimeout> | undefined;
  let acceptedThisTick = false;
  let disposed = false;

  // Subscribe to the shared device-local recent-files store (never synced to relay).
  const unsubscribeRecents = recentFilesStore.subscribe((next) => {
    if (!disposed) recentMap.set(next);
  });

  const clearTimers = () => {
    if (skeletonTimer !== undefined) { clearTimeout(skeletonTimer); skeletonTimer = undefined; }
    if (slowTimer !== undefined) { clearTimeout(slowTimer); slowTimer = undefined; }
  };

  const settleBlur = () => {
    queueMicrotask(() => {
      if (!disposed && !inputFocused && !popupFocused && !popupPointerDown) {
        focused.set(false);
      }
    });
  };

  cleanup(() => {
    disposed = true;
    unsubscribeRecents();
    clearTimers();
    activeFetch?.abort();
    subtreeFetch?.abort();
  });

  // Keep mention tokens synchronized when draft changes externally (e.g. send or thread switch).
  effect(() => {
    const current = options.draft();
    if (current === lastDraft) return;
    lastDraft = current;
    untracked(() => {
      if (mentions().length > 0) {
        const retained = mentions().filter((t) => current.slice(t.start, t.end) === `@${t.path}`);
        if (retained.length !== mentions().length) mentions.set(retained);
      }
      if (current === "") {
        cursor.set(0);
        selStart.set(0);
        rangeSelected.set(false);
        dismissed.set(null);
        activeFileStart.set(null);
      } else if (cursor() !== null && cursor()! > current.length) {
        cursor.set(current.length);
        selStart.set(Math.min(selStart() ?? current.length, current.length));
      }
    });
  });

  // Reset popup state and cached file tree when thread changes or file mentions become unavailable.
  effect(() => {
    const tid = options.files?.threadId() ?? null;
    const enabled = options.files?.enabled() ?? false;
    untracked(() => {
      const switchedThread = tid !== lastThreadId;
      if (switchedThread) {
        lastThreadId = tid;
        inputFocused = false;
        popupFocused = false;
        popupPointerDown = false;
        focused.set(false);
        composing.set(false);
        cursor.set(null);
        selStart.set(null);
        rangeSelected.set(false);
        caretBounds.set(null);
        dismissed.set(null);
        activeFileStart.set(null);
        mentions.set([]);
      }
      if (switchedThread || fileState().threadId !== tid || !enabled) {
        activeFetch?.abort();
        activeFetch = undefined;
        subtreeFetch?.abort();
        subtreeFetch = undefined;
        clearTimers();
        showSkeleton.set(false);
        slowWait.set(false);
        subtreeLoading.set(null);
        subtreeError.set(null);
        fileState.set({ status: "idle", threadId: tid, tree: [], subtrees: new Map() });
      }
    });
  });

  const allCommands = computed(() => options.commands?.() ?? []);
  const canMentionFiles = computed(() => options.files?.enabled() ?? false);
  const canSlashCommands = computed(() => allCommands().some((cmd) => !cmd.disabled));
  const knownDirectories = computed(() => {
    const st = fileState();
    return st.tree.length > 0 || st.subtrees.size > 0 ? collectDirectoryPaths(st.tree, st.subtrees) : [];
  });

  const rawTrigger = computed((): ComposerTrigger | null => {
    if (!focused() || composing() || rangeSelected() || options.covered?.()) return null;
    const text = options.draft();
    const pos = cursor();
    if (!text || pos === null) return null;
    return detectComposerTrigger(text, Math.min(pos, text.length), {
      allowFiles: canMentionFiles(),
      allowCommands: allCommands().length > 0,
      mentions: mentions(),
      activeFileStart: activeFileStart(),
      knownDirectories: knownDirectories(),
    });
  });

  // Clear dismissal and active space-dir span as soon as the trigger leaves or changes text/position.
  effect(() => {
    const trig = rawTrigger();
    untracked(() => {
      const d = dismissed();
      if (d && (!trig || trig.kind !== d.kind || trig.start !== d.start || trig.query !== d.query)) {
        dismissed.set(null);
      }
      const span = activeFileStart();
      if (span !== null && (!trig || trig.kind !== "file" || trig.start !== span)) {
        activeFileStart.set(null);
      }
    });
  });

  const activeTrigger = computed((): ComposerTrigger | null => {
    const trig = rawTrigger();
    if (!trig) return null;
    const d = dismissed();
    if (d && d.kind === trig.kind && d.start === trig.start && d.query === trig.query) return null;
    return trig;
  });

  const filteredCommands = computed((): FilteredCommand[] => {
    const trig = activeTrigger();
    if (!trig || trig.kind !== "command") return [];
    return filterLocalCommands(allCommands(), trig.query);
  });

  const recentFiles = computed(() => {
    const scope = options.files?.scopeKey() ?? "";
    return scope ? (recentMap()[scope] ?? []) : [];
  });

  const fileListing = computed(() => {
    const trig = activeTrigger();
    if (!trig || trig.kind !== "file") {
      return { mode: "browse" as const, directory: "", items: [] as FileMenuEntry[], needsSubtreeFetch: false };
    }
    const state = fileState();
    return buildFileMenuEntries(state.tree, trig.query, recentFiles(), state.subtrees);
  });

  const open = computed(() => {
    const trig = activeTrigger();
    if (!trig) return false;
    // Unknown `/code-review` with 0 local command matches closes the menu so Enter sends straight through.
    if (trig.kind === "command") return filteredCommands().length > 0;
    return true;
  });

  const mode = computed(() => activeTrigger()?.kind ?? null);

  // Single source of truth for popup visibility and global keymap activation:
  // never draw or capture global keys during the quiet 0-300ms initial loading window or when covered.
  const visiblePopup = computed(() =>
    open() &&
    !options.covered?.() &&
    !(mode() === "file" && fileState().status === "loading" && !showSkeleton() && fileListing().items.length === 0),
  );

  const visibleItems = computed((): { disabled?: boolean }[] => {
    const m = mode();
    if (m === "command") return filteredCommands().map((entry) => ({ disabled: entry.command.disabled }));
    if (m === "file") return fileListing().items.map(() => ({ disabled: false }));
    return [];
  });

  const selectableCount = computed(() => visibleItems().filter((item) => !item.disabled).length);

  // Reset highlight whenever the list identity changes.
  effect(() => {
    const m = mode();
    const items = visibleItems();
    const trig = activeTrigger();
    void trig?.query;
    untracked(() => {
      if (!m || items.length === 0) highlight.set(-1);
      else highlight.set(firstEnabledIndex(items));
    });
  });

  const loadFiles = (force = false) => {
    const files = options.files;
    if (!files || !files.enabled()) return;
    const tid = files.threadId();
    if (!tid) return;
    const current = untracked(fileState);
    if (!force && current.threadId === tid && (current.status === "loading" || current.status === "loaded")) return;

    activeFetch?.abort();
    subtreeFetch?.abort();
    subtreeFetch = undefined;
    clearTimers();
    const controller = activeFetch = new AbortController();
    showSkeleton.set(false);
    slowWait.set(false);
    subtreeLoading.set(null);
    subtreeError.set(null);
    fileState.set({
      status: "loading",
      threadId: tid,
      tree: force || current.threadId !== tid ? [] : current.tree,
      subtrees: new Map(),
    });

    skeletonTimer = setTimeout(() => {
      if (!controller.signal.aborted && untracked(fileState).status === "loading") showSkeleton.set(true);
    }, LOADING_DELAY_MS);
    slowTimer = setTimeout(() => {
      if (!controller.signal.aborted && untracked(fileState).status === "loading") slowWait.set(true);
    }, SLOW_LOADING_MS);

    void files.listFiles(tid, controller.signal).then(
      (nodes) => {
        if (controller.signal.aborted || disposed) return;
        clearTimers();
        showSkeleton.set(false);
        slowWait.set(false);
        fileState.set({ status: "loaded", threadId: tid, tree: sanitizeFileTree(nodes), subtrees: new Map() });
      },
      (error: unknown) => {
        if (controller.signal.aborted || disposed) return;
        clearTimers();
        showSkeleton.set(false);
        slowWait.set(false);
        fileState.set({
          status: "error",
          threadId: tid,
          tree: [],
          subtrees: new Map(),
          error: fileListErrorMessage(error, {
            machineName: files.machineName(),
            machineOnline: files.machineOnline(),
            connection: files.connection(),
          }),
        });
      },
    );
  };

  const loadSubtree = (tid: string, dir: string) => {
    const files = options.files;
    if (!files || !files.enabled()) return;
    subtreeFetch?.abort();
    const controller = subtreeFetch = new AbortController();
    subtreeLoading.set(dir);
    subtreeError.set(null);
    void files.listFiles(tid, controller.signal, dir).then(
      (nodes) => {
        if (controller.signal.aborted || disposed) return;
        if (untracked(subtreeLoading) === dir) subtreeLoading.set(null);
        if (untracked(subtreeError)?.dir === dir) subtreeError.set(null);
        fileState.update((prev) => {
          if (prev.threadId !== tid) return prev;
          const nextMap = new Map(prev.subtrees);
          nextMap.set(dir, sanitizeFileTree(nodes));
          return { ...prev, subtrees: nextMap };
        });
      },
      (error: unknown) => {
        if (controller.signal.aborted || disposed) return;
        if (untracked(subtreeLoading) === dir) subtreeLoading.set(null);
        subtreeError.set({
          dir,
          ...fileListErrorMessage(error, {
            machineName: files.machineName(),
            machineOnline: files.machineOnline(),
            connection: files.connection(),
          }),
        });
      },
    );
  };

  // Track reachability unconditionally so offline/disconnected -> online/connected transitions
  // auto-retry once, while keystrokes after an online error (denied/busy/expired) never storm RPCs.
  let prevReachable: boolean | undefined;
  effect(() => {
    const online = options.files?.machineOnline() ?? true;
    const conn = options.files?.connection() ?? "connected";
    const reachable = online && conn === "connected";
    const becameReachable = prevReachable === false && reachable;
    prevReachable = reachable;

    const trig = activeTrigger();
    const tid = options.files?.threadId() ?? null;
    const st = untracked(fileState);

    if (becameReachable && st.status === "error" && st.error?.retryable) {
      if (trig && trig.kind === "file" && tid) {
        untracked(() => loadFiles(true));
      } else if (st.threadId === tid) {
        untracked(() => fileState.set({ status: "idle", threadId: tid, tree: [], subtrees: new Map() }));
      }
      return;
    }

    if (!trig || trig.kind !== "file" || !tid) return;
    if (st.status === "idle" || st.threadId !== tid) {
      untracked(() => loadFiles(false));
    }
  });

  // Lazily fetch a truncated subdirectory when user drills into `@dir/`.
  effect(() => {
    const files = options.files;
    const listing = fileListing();
    const st = fileState();
    const dir = listing.directory;
    untracked(() => {
      if (!dir || !listing.needsSubtreeFetch || st.status !== "loaded" || !st.threadId || !files) {
        if (subtreeLoading() && subtreeLoading() !== dir) {
          subtreeFetch?.abort();
          subtreeFetch = undefined;
          subtreeLoading.set(null);
        }
        if (subtreeError() && subtreeError()!.dir !== dir) {
          subtreeError.set(null);
        }
        return;
      }
      if (subtreeLoading() === dir || subtreeError()?.dir === dir) return;
      loadSubtree(st.threadId, dir);
    });
  });

  const markSubmitSuppressed = () => {
    acceptedThisTick = true;
    queueMicrotask(() => { acceptedThisTick = false; });
  };

  const commitDraft = (nextText: string, nextCursor: number, nextTokens: MentionToken[]) => {
    lastDraft = nextText;
    mentions.set(nextTokens);
    cursor.set(nextCursor);
    selStart.set(nextCursor);
    rangeSelected.set(false);
    inputFocused = true;
    focused.set(true);
    options.setDraft(nextText);
    const input = options.getInput();
    if (input) {
      input.setSelection(nextCursor);
      input.focus();
    }
  };

  const recordRecent = (relPath: string) => {
    const scope = options.files?.scopeKey() ?? "";
    if (!scope) return;
    void recentFilesStore.record(scope, relPath).catch(() => {});
  };

  const acceptFile = (entry: FileMenuEntry, fromKeyboard = false) => {
    const trig = untracked(activeTrigger);
    if (!trig || trig.kind !== "file") return;
    if (fromKeyboard) markSubmitSuppressed();
    if (entry.kind === "directory") {
      const next = insertDirectoryPrefix(untracked(options.draft), trig, entry.path, untracked(mentions));
      activeFileStart.set(trig.start);
      commitDraft(next.text, next.cursor, next.tokens);
      return;
    }
    const next = insertFileMention(untracked(options.draft), trig, entry.path, untracked(mentions));
    activeFileStart.set(null);
    recordRecent(entry.path);
    commitDraft(next.text, next.cursor, next.tokens);
  };

  const acceptCommand = (entry: FilteredCommand, fromKeyboard = false) => {
    if (entry.command.disabled) return;
    const trig = untracked(activeTrigger);
    if (!trig || trig.kind !== "command") return;
    if (fromKeyboard) markSubmitSuppressed();
    const next = clearCommandTrigger(untracked(options.draft), trig, untracked(mentions));
    activeFileStart.set(null);
    commitDraft(next.text, next.cursor, next.tokens);
    options.onCommand?.(entry.command.id);
  };

  const accept = (index?: number, fromKeyboard = false): boolean => {
    const m = untracked(mode);
    if (!m) return false;
    const idx = index ?? untracked(highlight);
    if (m === "command") {
      const list = untracked(filteredCommands);
      const item = list[idx];
      if (!item || item.command.disabled) return false;
      acceptCommand(item, fromKeyboard);
      return true;
    }
    const list = untracked(fileListing).items;
    const item = list[idx];
    if (!item) return false;
    acceptFile(item, fromKeyboard);
    return true;
  };

  const navigateParentDir = () => {
    const trig = untracked(activeTrigger);
    if (!trig || trig.kind !== "file") return;
    const dir = untracked(fileListing).directory;
    if (!dir) return;
    const next = navigateParentDirectoryPrefix(untracked(options.draft), trig, dir, untracked(mentions));
    activeFileStart.set(next.parentDir ? trig.start : null);
    commitDraft(next.text, next.cursor, next.tokens);
  };

  const dismiss = () => {
    const trig = untracked(activeTrigger);
    if (trig) dismissed.set({ kind: trig.kind, start: trig.start, query: trig.query });
  };

  const move = (delta: 1 | -1) => {
    const items = untracked(visibleItems);
    const next = nextEnabledIndex(items, untracked(highlight), delta);
    if (next >= 0) highlight.set(next);
  };

  const enterAction = computed(() => decideMenuEnter({
    open: visiblePopup(),
    kind: mode(),
    selectableCount: selectableCount(),
    visibleCount: visibleItems().length,
    composing: composing(),
  }));

  // Bind ↑ / ↓ / Tab / Esc (and Enter unless newline-mode has nothing selectable)
  // ONLY while the popup is actually visible (never during the quiet 0-300ms loading window) and uncovered.
  effect(() => {
    if (!visiblePopup() || composing() || options.covered?.()) return;
    const action = enterAction();
    const bindEnter = action === "accept" || (action === "block" && !options.enterInsertsNewline?.());
    const unbindNav = keymap.bind({ up: () => move(-1), down: () => move(1) }, { when: "always", repeat: true });
    const unbindAct = keymap.bind({
      tab: () => { if (untracked(selectableCount) > 0) accept(undefined, true); },
      ...(bindEnter ? {
        enter: () => {
          const current = untracked(enterAction);
          if (current === "accept") accept(undefined, true);
          else if (current === "block") markSubmitSuppressed();
        },
      } : {}),
      escape: () => dismiss(),
    }, { when: "always" });
    return () => { unbindNav(); unbindAct(); };
  });

  /** Handles `<Input onChange>` with atomic `@rel/path` Backspace collapse and caret tracking. */
  const onChange = (value: string) => {
    acceptedThisTick = false;
    inputFocused = true;
    focused.set(true);
    const prev = lastDraft;
    const prevCursor = untracked(rangeSelected) ? null : untracked(cursor);
    const reconciled = reconcileMentionEdit(prev, value, untracked(mentions), {
      composing: untracked(composing),
      prevCursor,
    });
    if (reconciled.collapsed && reconciled.cursor !== undefined) {
      activeFileStart.set(null);
      commitDraft(reconciled.text, reconciled.cursor, reconciled.tokens);
      return;
    }
    const inferred = inferCursorAfterEdit(prev, reconciled.text, prevCursor);
    lastDraft = reconciled.text;
    mentions.set(reconciled.tokens);
    cursor.set(inferred);
    selStart.set(inferred);
    rangeSelected.set(false);
    options.setDraft(reconciled.text);
  };

  const onSelectionChange = (e: { start: number; end: number }) => {
    const lo = Math.min(e.start, e.end);
    const hi = Math.max(e.start, e.end);
    selStart.set(lo);
    cursor.set(hi);
    rangeSelected.set(lo !== hi);
  };

  /** Inserts plain pasted text at the tracked selection range (controlled fallback for platforms where
   * native `InputRef.insertText` is unsupported, e.g. macOS AppKit), preserving mention offsets and caret. */
  const insertText = (text: string) => {
    if (!text) return;
    const current = untracked(options.draft);
    const rawEnd = untracked(cursor);
    const rawStart = untracked(selStart);
    const to = rawEnd === null ? current.length : Math.max(0, Math.min(rawEnd, current.length));
    const from = rawStart === null ? to : Math.max(0, Math.min(rawStart, to));
    const nextText = current.slice(0, from) + text + current.slice(to);
    const nextCursor = from + text.length;
    const delta = text.length - (to - from);
    const nextTokens = untracked(mentions)
      .filter((t) => t.end <= from || t.start >= to)
      .map((t) => (t.start >= to ? { ...t, start: t.start + delta, end: t.end + delta } : t));
    activeFileStart.set(null);
    commitDraft(nextText, nextCursor, nextTokens);
  };

  const onCaretMove = (e: { pageBounds: Bounds }) => {
    if (e.pageBounds.size.height > 0) caretBounds.set(e.pageBounds);
  };

  const onFocus = () => {
    inputFocused = true;
    focused.set(true);
  };

  const onBlur = () => {
    inputFocused = false;
    composing.set(false);
    settleBlur();
  };

  const onPopupFocus = () => {
    popupFocused = true;
    focused.set(true);
  };

  const onPopupBlur = () => {
    popupFocused = false;
    settleBlur();
  };

  const onPopupPointerDown = () => {
    popupPointerDown = true;
  };

  const onPopupPointerUp = () => {
    popupPointerDown = false;
    settleBlur();
  };

  const setComposing = (active: boolean) => {
    composing.set(active);
  };

  const removeMention = (token: MentionToken) => {
    const next = removeMentionToken(untracked(options.draft), untracked(mentions), token);
    commitDraft(next.text, next.cursor, next.tokens);
  };

  const retryFiles = () => {
    inputFocused = true;
    focused.set(true);
    options.getInput()?.focus();
    loadFiles(true);
  };

  const retrySubtree = () => {
    const tid = untracked(fileState).threadId ?? options.files?.threadId() ?? null;
    const dir = untracked(fileListing).directory;
    if (!tid || !dir) return;
    inputFocused = true;
    focused.set(true);
    options.getInput()?.focus();
    loadSubtree(tid, dir);
  };

  /** Called by the host composer's submit / `mod+enter`. Returns `true` if the menu or IME intercepted (do NOT send). */
  const handleSubmitKey = (): boolean => {
    if (acceptedThisTick) return true;
    const action = decideMenuEnter({
      open: untracked(visiblePopup),
      kind: untracked(mode),
      selectableCount: untracked(selectableCount),
      visibleCount: untracked(visibleItems).length,
      composing: untracked(composing),
    });
    if (action === "submit") return false;
    if (action === "accept") accept(undefined, true);
    return true;
  };

  return {
    prefix,
    open,
    visiblePopup,
    mode,
    activeTrigger,
    canMentionFiles,
    canSlashCommands,
    focused,
    composing,
    caretBounds,
    mentions,
    highlight,
    fileState,
    subtreeLoading,
    subtreeError,
    showSkeleton,
    slowWait,
    fileListing,
    filteredCommands,
    selectableCount,
    onChange,
    onSelectionChange,
    insertText,
    onCaretMove,
    onFocus,
    onBlur,
    onPopupFocus,
    onPopupBlur,
    onPopupPointerDown,
    onPopupPointerUp,
    setComposing,
    accept,
    acceptFile,
    acceptCommand,
    navigateParentDir,
    dismiss,
    move,
    retryFiles,
    retrySubtree,
    removeMention,
    handleSubmitKey,
  };
}

export type ComposerMenuController = ReturnType<typeof createComposerMenu>;

/** Renders text with fuzzy-matched segments emphasized cleanly using existing typography tokens. */
function HighlightedText(props: { text: string; ranges: readonly MatchRange[]; mono?: boolean; dim?: boolean }) {
  const segments = () => splitHighlightSegments(props.text, props.ranges);
  return (
    <Text class={`min-w-0 truncate ${props.mono ? "font-mono text-xs" : "text-sm"} ${props.dim ? "text-helper" : "text-subtitle"}`}>
      <Each of={segments()} key="index">
        {(seg) => (
          <Text class={seg().match ? "font-semibold text-title" : props.dim ? "text-helper" : "text-body"}>
            {seg().text}
          </Text>
        )}
      </Each>
    </Text>
  );
}

/** Removable neutral chips for tracked `@rel/path` mentions in the active draft. */
export function ComposerMentionChips(props: { controller: ComposerMenuController; compact?: boolean }) {
  return (
    <If when={props.controller.mentions().length > 0}>
      <View testID={`${props.controller.prefix}-mentions`} class={`flex-row flex-wrap gap-1.5 ${props.compact ? "px-2.5 pt-2" : "px-3 pt-2.5"}`}>
        <Each of={props.controller.mentions()} key={(t) => `${t.start}:${t.path}`}>
          {(token) => (
            <Chip
              testID={`composer-mention:${token().path}`}
              onRemove={() => props.controller.removeMention(token())}
              removeLabel={`移除 @${token().path}`}
            >
              <Icon name="file" size={12} color={ink.description} />
              <Text class="max-w-[220px] truncate font-mono text-xs text-title">{`@${token().path}`}</Text>
            </Chip>
          )}
        </Each>
      </View>
    </If>
  );
}

function ComposerCommandRow(props: {
  controller: ComposerMenuController;
  entry: () => FilteredCommand;
  index: () => number;
  rowHeight: () => number;
}) {
  const c = props.controller;
  const selected = () => c.highlight() === props.index() && !props.entry().command.disabled;
  const disabled = () => !!props.entry().command.disabled;
  let rowRef: ViewRef | undefined;
  effect(() => {
    if (!selected()) return;
    const frame = requestAnimationFrame(() => {
      if (untracked(selected)) rowRef?.reveal({ vertical: "nearest", animated: false });
    });
    return () => cancelAnimationFrame(frame);
  });
  return (
    <View
      ref={(view) => { rowRef = view; }}
      role="menuitem"
      testID={`${c.prefix}-cmd:${props.entry().command.id}`}
      accessibilityLabel={`${props.entry().command.command}，${props.entry().command.description}`}
      accessibilityState={{ selected: selected(), disabled: disabled() }}
      disabled={disabled()}
      onMouseEnter={() => { if (!disabled()) c.highlight.set(props.index()); }}
      onPress={() => c.acceptCommand(props.entry())}
      class="flex-row items-center gap-2 rounded-lg px-2"
      classList={{
        "bg-fill-weak": selected(),
        "opacity-50": disabled(),
        "active:bg-fill": !disabled(),
      }}
      style={{ minHeight: props.rowHeight() }}
    >
      <View class="w-5 shrink-0 items-center">
        <Icon name={props.entry().command.icon} size={16} color={disabled() ? ink.helper : selected() ? ink.title : ink.subtitle} />
      </View>
      <View class="min-w-0 flex-1 flex-row items-center gap-2">
        <HighlightedText text={props.entry().command.command} ranges={props.entry().ranges} mono dim={disabled()} />
        <Text class="min-w-0 flex-1 truncate text-xs text-description">{props.entry().command.description}</Text>
      </View>
    </View>
  );
}

function ComposerFileRow(props: {
  controller: ComposerMenuController;
  item: () => FileMenuEntry;
  index: () => number;
  rowHeight: () => number;
}) {
  const c = props.controller;
  const selected = () => c.highlight() === props.index();
  const isDir = () => props.item().kind === "directory";
  const displayPath = () => isDir() ? `${props.item().path}/` : props.item().path;
  let rowRef: ViewRef | undefined;
  effect(() => {
    if (!selected()) return;
    const frame = requestAnimationFrame(() => {
      if (untracked(selected)) rowRef?.reveal({ vertical: "nearest", animated: false });
    });
    return () => cancelAnimationFrame(frame);
  });
  return (
    <View
      ref={(view) => { rowRef = view; }}
      role="menuitem"
      testID={`${c.prefix}-file:${props.item().path}`}
      accessibilityLabel={`${isDir() ? "目录" : "文件"} ${displayPath()}${props.item().recent ? "，最近引用" : ""}`}
      accessibilityState={{ selected: selected() }}
      onMouseEnter={() => c.highlight.set(props.index())}
      onPress={() => c.acceptFile(props.item())}
      class="flex-row items-center gap-2 rounded-lg px-2 active:bg-fill"
      classList={{ "bg-fill-weak": selected() }}
      style={{ minHeight: props.rowHeight() }}
    >
      <View class="w-5 shrink-0 items-center">
        <Icon name={isDir() ? "folder" : "file"} size={15} color={selected() ? ink.title : ink.description} />
      </View>
      <View class="min-w-0 flex-1">
        <HighlightedText text={displayPath()} ranges={props.item().ranges} mono />
      </View>
      <If when={props.item().recent}>
        <Text class="shrink-0 text-[11px] text-description">最近</Text>
      </If>
      <If when={isDir()}>
        <View class="shrink-0"><Icon name="chevronRight" size={13} color={ink.description} /></View>
      </If>
    </View>
  );
}

function ComposerFileMenuBody(props: {
  controller: ComposerMenuController;
  listMaxHeight: () => number;
  rowHeight: () => number;
  isSubtreeLoading: () => boolean;
  activeSubtreeError: () => SubtreeError | null;
}) {
  const c = props.controller;
  return (
    <>
      <If when={c.fileListing().directory}>
        {(dir) => (
          <View class="flex-row items-center gap-1.5 border-b border-hairline px-2 py-1.5">
            <View
              role="button"
              testID={`${c.prefix}-dir-up`}
              accessibilityLabel="返回上一级目录"
              onPress={() => c.navigateParentDir()}
              class="h-6 flex-row items-center gap-1 rounded-md px-1.5 hover:bg-fill-weak active:bg-fill"
            >
              <Icon name="chevronLeft" size={13} color={ink.subtitle} />
              <Text class="text-xs text-subtitle">上级</Text>
            </View>
            <Text testID={`${c.prefix}-dir-path`} class="min-w-0 flex-1 truncate font-mono text-xs text-description">{`${dir()}/`}</Text>
          </View>
        )}
      </If>

      {/* P4 loading state: quiet for first 300ms, then skeleton + status; >10s explains wait. */}
      <If when={c.fileState().status === "loading" && c.showSkeleton()}>
        <View testID={`${c.prefix}-loading`} class="gap-2 px-2 py-2.5">
          <View class="gap-2" accessibilityElementsHidden>
            <View class={`h-2.5 w-[55%] rounded-full bg-fill-weak ${reduceMotion() ? "" : "opacity-80"}`} />
            <View class={`h-2.5 w-[75%] rounded-full bg-fill-weak ${reduceMotion() ? "" : "opacity-60"}`} />
            <View class={`h-2.5 w-[45%] rounded-full bg-fill-weak ${reduceMotion() ? "" : "opacity-70"}`} />
          </View>
          <Text class="text-xs text-description">
            {c.slowWait() ? "仍在等待机器返回文件列表…" : "正在读取文件…"}
          </Text>
        </View>
      </If>

      {/* P4 error state: specific cause + retry action when retryable. */}
      <If when={c.fileState().status === "error" ? c.fileState().error : null}>
        {(err) => (
          <View testID={`${c.prefix}-error`} class="flex-row items-center justify-between gap-2 px-2.5 py-2.5">
            <Text class="min-w-0 flex-1 text-xs leading-4 text-danger">{err().message}</Text>
            <If when={err().retryable}>
              <Button
                testID={`${c.prefix}-retry`}
                label="重试"
                compact
                variant="secondary"
                onFocus={c.onPopupFocus}
                onBlur={c.onPopupBlur}
                onPress={() => c.retryFiles()}
              />
            </If>
          </View>
        )}
      </If>

      {/* Lazy truncated-directory subtree loading state (never flashes empty!). */}
      <If when={props.isSubtreeLoading()}>
        <View testID={`${c.prefix}-subtree-loading`} class="px-2.5 py-2">
          <Text class="text-xs text-description">正在读取目录…</Text>
        </View>
      </If>

      {/* Lazy truncated-directory subtree error state with retry action. */}
      <If when={props.activeSubtreeError()}>
        {(err) => (
          <View testID={`${c.prefix}-subtree-error`} class="flex-row items-center justify-between gap-2 px-2.5 py-2">
            <Text class="min-w-0 flex-1 text-xs leading-4 text-danger">{err().message}</Text>
            <If when={err().retryable}>
              <Button
                testID={`${c.prefix}-subtree-retry`}
                label="重试"
                compact
                variant="secondary"
                onFocus={c.onPopupFocus}
                onBlur={c.onPopupBlur}
                onPress={() => c.retrySubtree()}
              />
            </If>
          </View>
        )}
      </If>

      {/* P4 empty / no-match state (only after root and subtree load completed!). */}
      <If when={c.fileState().status === "loaded" && c.fileListing().items.length === 0 && !props.isSubtreeLoading() && !props.activeSubtreeError() && !c.fileListing().needsSubtreeFetch}>
        <View testID={`${c.prefix}-empty`} class="px-2.5 py-2.5">
          <Text class="text-xs text-description">
            {c.activeTrigger()?.query ? "没有匹配的文件" : "项目目录中没有可引用的文件"}
          </Text>
        </View>
      </If>

      {/* Loaded file & directory rows (max 8 visible, scrollable). */}
      <If when={c.fileListing().items.length > 0}>
        <Scroll testID={`${c.prefix}-list`} style={{ maxHeight: props.listMaxHeight() }} contentClass="gap-0.5">
          <Each of={c.fileListing().items} key={(item) => `${item.kind}:${item.path}`}>
            {(item, index) => <ComposerFileRow controller={c} item={item} index={index} rowHeight={props.rowHeight} />}
          </Each>
        </Scroll>
      </If>
    </>
  );
}

/** Shared anchored popup overlay for `@` files and `/` local commands.
 * Clamps within safe area and above the mobile keyboard, shows at most 8 scrollable rows,
 * and exposes honest P4 loading/empty/error states. */
export function ComposerMenuPopup(props: {
  controller: ComposerMenuController;
  anchorRef?: () => ViewRef | undefined;
  width?: () => number;
  mobile?: boolean;
}) {
  const c = props.controller;
  const isMobile = () => props.mobile ?? platform.os === "ios";
  const rowHeight = () => isMobile() ? 44 : 36;

  const anchor = () => {
    if (!isMobile()) {
      const caret = c.caretBounds();
      if (caret && caret.size.height > 0) return caret;
    }
    return props.anchorRef?.() ?? null;
  };

  const popupWidth = () => {
    const winW = windowSize().width;
    const hostW = props.width?.() ?? 0;
    if (isMobile()) return Math.max(220, Math.min(hostW > 0 ? hostW : winW - 24, winW - 16));
    const preferred = hostW > 0 ? Math.min(380, hostW) : 340;
    return Math.max(220, Math.min(preferred, winW - 16));
  };

  const listMaxHeight = () => {
    const winH = windowSize().height;
    const kbH = keyboardFrame().height;
    const topSafe = safeArea().top;
    // Leave room for header, composer bar, and margins so popup never clips off screen.
    const available = Math.max(120, winH - kbH - topSafe - (isMobile() ? 180 : 150));
    return Math.min(MAX_VISIBLE_ROWS * rowHeight(), available);
  };

  const isSubtreeLoading = () => {
    const dir = c.fileListing().directory;
    return Boolean(dir && c.subtreeLoading() === dir);
  };
  const activeSubtreeError = () => {
    const dir = c.fileListing().directory;
    const err = c.subtreeError();
    return dir && err && err.dir === dir ? err : null;
  };

  return (
    <If when={c.visiblePopup()}>
      <Overlay
        anchor={anchor()}
        placement="top"
        align="start"
        offset={6}
        margin={8}
        onPressOutside={() => c.dismiss()}
        onCancel={() => c.dismiss()}
      >
        <View
          role="menu"
          testID={c.prefix}
          accessibilityLabel={c.mode() === "file" ? "引用文件" : "本地命令"}
          onPressDown={c.onPopupPointerDown}
          onPressUp={c.onPopupPointerUp}
          onTouchStartCapture={c.onPopupPointerDown}
          onTouchEndCapture={c.onPopupPointerUp}
          onTouchCancelCapture={c.onPopupPointerUp}
          class="overflow-hidden rounded-xl border border-hairline bg-popover p-1 shadow-md"
          style={{ width: popupWidth() }}
        >
          <If when={c.mode() === "command"}>
            <Scroll testID={`${c.prefix}-list`} style={{ maxHeight: listMaxHeight() }} contentClass="gap-0.5">
              <Each of={c.filteredCommands()} key={(entry) => entry.command.id}>
                {(entry, index) => <ComposerCommandRow controller={c} entry={entry} index={index} rowHeight={rowHeight} />}
              </Each>
            </Scroll>
          </If>

          <If when={c.mode() === "file"}>
            <ComposerFileMenuBody
              controller={c}
              listMaxHeight={listMaxHeight}
              rowHeight={rowHeight}
              isSubtreeLoading={isSubtreeLoading}
              activeSubtreeError={activeSubtreeError}
            />
          </If>
        </View>
      </Overlay>
    </If>
  );
}
