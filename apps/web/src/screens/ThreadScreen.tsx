import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
  ArrowDown,
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Paperclip,
  X,
} from "lucide-react";
import {
  type ArtifactItem,
  addQuote,
  withQuotes,
  type DraftQuote,
  dispatchTargets,
  workspaceKind,
  taskEndText,
  type TaskEndText,
  formatBytes,
  isMachineOffline,
  formatClock,
  modeCeiling,
  type ApprovalDecision,
  type ApprovalItem,
  type BosunDataSource,
  type ModelChoice,
  type PendingAttachment,
  type QuestionItem,
  isThreadHandedOver,
  repliesOf,
  type SubtaskItem,
  type ThreadId,
  type TimelineItem,
  type UserItem,
  type WorkTaskTarget,
  withoutRepeatedQuestions,
  placeChanges,
  runtimeCatalogs,
  runStage,
  runStageText,
  type ThreadSummary,
  forkMachine, forkOrigin, forkPoints, provenFork,
  github, pullRequestsOpenedIn,
} from "@bosun/client-core";
import { composes } from "../components/composing.ts";
import { replacedBy } from "../state/machine-roster.ts";
import { ApprovalBatchBar, ApprovalReviewControl } from "../components/ApprovalControls.tsx";
import { ActiveBrowserShareBanner, ThreadWakeBar } from "../components/AutomationPanels.tsx";
import { ChoiceSelect, SearchInput } from "../components/FormControls.tsx";
import { FileChangesCard, TurnFiles } from "../components/FileChanges.tsx";
import { glideToEnd } from "../components/glide.ts";
import type { FollowText } from "../components/LiveMarkdown.tsx";
import { AssistantMessage, TaskResult, UserMessage } from "../components/Messages.tsx";
import { GeneratedImage } from "../components/GeneratedImage.tsx";
import { ThinkingLine, ThoughtLine, ToolRunRow } from "../components/ToolCalls.tsx";
import { ForkedCard, ForkLines, ForkUncertainCard } from "../components/Fork.tsx";
import { useThreadActions } from "../components/ThreadActions.tsx";
import { Notice, Warnings } from "../components/Notices.tsx";
import { ThreadChangeRow } from "../components/ThreadChangeRow.tsx";
import { firstRow, newestWindow, ROWS_AT_MOST, ROWS_MORE, windowFrom, type RowWindow } from "../timeline/row-window.ts";
import { RenderCache, sourceVersion } from "../state/render-cache.ts";
import { drawingState, drawnUnder, filterToolSteps, settleStops, stopTaken, timelineRows, waitsForImage, wentOn, turnAnswers, type TimelineRow } from "../timeline/work.ts";
import { PromptNav } from "../components/PromptNav.tsx";
import { type SubtaskReplyTarget, usePreferences } from "../state/preferences.tsx";
import { MessageItemContext, MessageLinksContext } from "../markdown/context.ts";
import { withoutProject } from "../state/terminals.ts";
import { canOpenLinkedFiles } from "../files/paths.ts";
import { usePanelOpeners } from "../state/panel-openers.ts";
import { machinesInUse } from "../state/machine-roster.ts";
import "../styles/timeline.css";
import type { ProjectTool } from "./TasksTab.tsx";
import { LinkedThreads } from "../components/ThreadLinks.tsx";
import { ThreadPullRequest, ThreadPullRequestFixes } from "../components/TaskRow.tsx";
import { rememberModel } from "../state/last-model.ts";
import { ThreadServers } from "../components/ThreadServers.tsx";
import { ThreadBriefBar } from "../components/ThreadBrief.tsx";
import { ThreadResultCard } from "../components/ThreadResultCard.tsx";
import { DispatchedTasks, groupDispatched } from "../components/DispatchedTasks.tsx";
import { DiffNotesBar } from "../components/DiffNotesBar.tsx";
import { SendingBubble, sendingState, StartingLine, usePreparing, useSendingMessages } from "../components/SendingMessages.tsx";
import { MachineOfflineNotice } from "../components/MachineOfflineNotice.tsx";
import { canMoveThread, EarlierPartLink, isThreadMovedOrMoving, ThreadMoveNotice } from "../components/MoveThread.tsx";
import { ThreadMobileHeader } from "../components/MobileHeader.tsx";
import { MobileComposer, type UnsentDraft } from "../components/MobileComposer.tsx";
import { LimitDivider, LimitNotice, LimitQueueChips, LimitStripBar, useLimitStrip } from "../components/UsageLimits.tsx";
import { useRuntimeSwitch } from "../components/PausedRuntimeSwitch.tsx";
import { DisabledRuntimeNotice } from "../components/DisabledRuntimeNotice.tsx";
import { MissingWorktreeBar, WorkspaceChip } from "../components/WorkspaceChip.tsx";
import { useModeRequest } from "../components/useModeRequest.ts";
import { QueuedBubbles } from "../components/QueuedBubbles.tsx";
import type { ProjectFiles } from "../components/useProjectFiles.ts";
import { sendWithDiffNotes } from "../state/diff-notes.ts";
import { sendKept } from "../state/drafts.ts";
import { useDraftElsewhere, usePublishedDraft } from "../state/draft-sync.ts";
import { DraftElsewhere, DraftRecovery } from "../components/ComposerDrafts.tsx";
import { ArtifactCard } from "../components/TimelineCards.tsx";
import { MatterCard } from "../components/cards/MatterCard.tsx";
import { MatterPlace } from "../components/cards/Card.tsx";
import { askedOf, QuestionLine } from "../components/Answered.tsx";
import { NeedsYouBar } from "../components/NeedsYouBar.tsx";
import { useAutoOpenPlan } from "../state/auto-open-plan.ts";
import { registerJump } from "../state/jump.ts";
import { mattersOf } from "../state/matters.ts";
import { StepListCard } from "../components/cards/StepListCard.tsx";
import { AbsentThread, AnswerSkeleton } from "../components/Loading.tsx";

function subtaskOf(items: readonly TimelineItem[], { taskId }: NonNullable<UserItem["subtaskResult"]>): SubtaskItem | undefined {
  return items.find((i): i is SubtaskItem => i.kind === "subtask" && i.id === taskId);
}

/**
 * The text of a message. The result of a subtask that never ran is written for the agent, in English, and so are the few
 * words of one that was stopped.
 */
function userText(items: readonly TimelineItem[], { md, subtaskResult }: UserItem): TaskEndText {
  const task = subtaskResult && subtaskOf(items, subtaskResult);
  if (task && (task.state === "declined" || task.state === "not_started")) return { text: task.summary };
  return subtaskResult?.failed ? taskEndText(md) : { text: md };
}

/** How far a row stands from the next one. */
function rowSpacing(row: TimelineRow): "message" | "work" | "card" {
  const { kind } = row;
  if (row.kind === "notice" && row.change) return "card";
  if (kind === "user" || kind === "assistant" || kind === "notice" || kind === "warnings" || kind === "thread_result") return "message";
  return kind === "thought" || kind === "calls" || kind === "files" || kind === "rollup" || kind === "drawing" ? "work" : "card";
}

/** From then on an open request keeps its place. */
const CARD_SETTLES_MS = 600;

/** A jump is over by then, also a long one. */
const JUMP_MS = 1200;

/** An answer that says nothing new for this long gets a line that the work goes on. */
const SILENT_MS = 8_000;

/** Mounted anew with every new word of the answer, so it only shows when none came for a while. */
function SilentLine() {
  const [silent, setSilent] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSilent(true), SILENT_MS);
    return () => clearTimeout(timer);
  }, []);
  return silent ? <div data-row="work"><ThinkingLine label="仍在处理" /></div> : null;
}

export function ThreadScreen({
  source,
  threadId,
  focusItemId,
  showBackButton,
  desktop = false,
  detailsShown = false,
  secondary = false,
  focusSeq = 0,
  findOpen = false,
  draft,
  onDraftChange,
  onRestoreDraft,
  attachments,
  onAttachmentsChange,
  quotes: keptQuotes,
  onQuotesChange,
  paneId,
  paneFocused = true,
  canClosePane = false,
  availableThreads,
  activeRightArtifactId,
  activeRightChildId,
  parentBreadcrumb,
  onFocusPane,
  onClosePane,
  onSwitchPaneThread,
  onCloseFind,
  onBack,
  onOpenThread,
  onOpenSubtask,
  onOpenArtifact,
  onNewThread,
  onToggleTerminal,
  onOpenMachineSettings,
  onOpenUsage,
  onOpenProjectTool,
  onMoveThread,
  onLinkThread,
  tabs,
}: {
  source: BosunDataSource;
  threadId: ThreadId;
  focusItemId?: string | null;
  showBackButton: boolean;
  desktop?: boolean;
  /** The details of this thread are open, and list its servers. */
  detailsShown?: boolean;
  secondary?: boolean;
  focusSeq?: number;
  findOpen?: boolean;
  draft?: string;
  onDraftChange?: (next: string) => void;
  /** Takes back a message that could not be sent. */
  onRestoreDraft?: (unsent: UnsentDraft) => void;
  attachments?: PendingAttachment[];
  onAttachmentsChange?: React.Dispatch<React.SetStateAction<PendingAttachment[]>>;
  quotes?: DraftQuote[];
  onQuotesChange?: React.Dispatch<React.SetStateAction<DraftQuote[]>>;
  paneId?: string;
  paneFocused?: boolean;
  canClosePane?: boolean;
  availableThreads?: readonly ThreadSummary[];
  activeRightArtifactId?: string | null;
  activeRightChildId?: ThreadId | null;
  parentBreadcrumb?: { title: string; onBackToParent: () => void };
  onFocusPane?: () => void;
  onClosePane?: () => void;
  onSwitchPaneThread?: (threadId: ThreadId) => void;
  onCloseFind?: () => void;
  onBack: () => void;
  onOpenThread?: (threadId: ThreadId, itemId?: string) => void;
  onOpenSubtask?: (parentThreadId: ThreadId, subtask: SubtaskItem) => void;
  onOpenArtifact?: (threadId: ThreadId, artifactId: string) => void;
  onNewThread?: () => void;
  onToggleTerminal?: () => void;
  onOpenMachineSettings: (machineId: string, page?: "machines" | "runtimes") => void;
  onOpenUsage?: () => void;
  onOpenProjectTool?: (threadId: ThreadId, tool: ProjectTool) => void;
  /** Asks for another machine, or goes on with a move that stopped. */
  onMoveThread?: (threadId: ThreadId, resume?: boolean) => void;
  /** Asks which threads this one is linked to. Absent when it cannot be linked. */
  onLinkThread?: () => void;
  /** Shown under the header, above the messages. */
  tabs?: React.ReactNode;
}) {
  const { chat } = usePreferences();
  // Each key that is pressed in the message field renders this screen. The rows are kept until the source says
  // that something changed.
  const [kept] = useState(() => new RenderCache());
  const version = sourceVersion(source);
  const snapshot = source.thread(threadId);
  const [highlightedId, setHighlightedId] = useState<string | null>(focusItemId ?? null);
  const highlightEnds = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(highlightEnds.current), []);
  const [batchBusy, setBatchBusy] = useState(false);
  /** Where the person sends the notes on this subtask, when not to the usual place. */
  const [pickedNotesTo, setPickedNotesTo] = useState<{ threadId: ThreadId; to: SubtaskReplyTarget }>();
  const [findQuery, setFindQuery] = useState("");
  const { path: projectRoot = "", workspaceMode, machineName = "" } = snapshot?.summary.location ?? {};
  // The openers are new functions on every render of the app, and each link and each tool row reads this context.
  const openers = usePanelOpeners();
  const latestOpeners = useRef(openers);
  latestOpeners.current = openers;
  const openLinkedThread = kept.steady("openLinkedThread", onOpenThread);
  const opensFiles = Boolean(openers.openFile && snapshot && canOpenLinkedFiles(source, snapshot.summary));
  const opensDiff = Boolean(openers.openDiff);
  const opensGitHub = Boolean(openers.openGitHub);
  const machineInReach = source.machines().some(m => m.id === snapshot?.summary.location.machineId && m.online);
  const reach = `${source.connection()} ${machineInReach} ${snapshot?.attachmentsReady ?? 0}`;
  // A link shows what the thread knows of its target, so it is drawn again when the source says that something changed.
  const messageLinks = useMemo(() => ({
    ...(openLinkedThread ? { openThread: (id: string) => openLinkedThread(id as ThreadId) } : {}),
    pictures: { source, threadId, projectRoot, scratch: workspaceMode === "scratch" && !opensFiles, machine: machineName, reach },
    drawn: (name: string, messageId?: string) => drawnUnder(source.thread(threadId)?.items ?? [], name, messageId),
    ...(opensFiles ? { openFile: (path: string, line?: number) => latestOpeners.current.openFile?.(threadId, path, line) } : {}),
    ...(opensDiff ? { openDiff: (path: string) => latestOpeners.current.openDiff?.(threadId, path) } : {}),
    ...(opensGitHub ? {
      openGitHub: (url: string) => {
        const known = source.thread(threadId);
        const target = known && github.githubLinkIn(known, url);
        if (target) latestOpeners.current.openGitHub?.(threadId, target);
        return target !== undefined;
      },
    } : {}),
    pullRequest: (url: string) => {
      const known = source.thread(threadId);
      const target = github.githubLink(url);
      return known && target && {
        repo: target.repo, number: target.number,
        known: pullRequestsOpenedIn(known).find(pr => pr.number === target.number && pr.repo.toLowerCase() === target.repo),
        here: opensGitHub && github.githubLinkIn(known, url) !== undefined,
        offline: source.connection() !== "connected",
      };
    },
    phone: !desktop,
  }), [openLinkedThread, source, threadId, projectRoot, workspaceMode, machineName, opensFiles, opensDiff, opensGitHub, desktop, reach, version]);
  const writing = snapshot?.items.findLast(item => item.kind === "assistant" && item.streaming)?.id;
  const followText = useMemo<FollowText | undefined>(() => writing === undefined ? undefined : onText => source.subscribe(event => {
    if (event.type !== "text" || event.threadId !== threadId || event.itemId !== writing) return;
    const item = source.thread(threadId)?.items.findLast(entry => entry.id === writing);
    if (item?.kind === "assistant") onText(item.md);
  }), [source, threadId, writing]);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const findInputRef = useRef<HTMLInputElement | null>(null);

  // Not memoized: the machine can arrive later than the session, and go offline without the session changing.
  const machine = source.machines().find(m => m.id === snapshot?.summary.location.machineId) ?? null;

  // A live source changes the snapshot and its items in place, so what is derived from them is kept by the version of the source.
  const pendingApprovals = (snapshot?.items ?? []).filter(
    (i): i is ApprovalItem => i.kind === "approval" && i.state === "pending",
  );
  // One request is open, and the others are a line each: the one that the person asked to see, or else the oldest.
  const [askedApproval, setAskedApproval] = useState<string>();
  const openApproval = pendingApprovals.find(item => item.id === askedApproval) ?? pendingApprovals[0];

  // Opens at the newest message and follows new ones, unless the user scrolled up to read.
  const following = useRef(true);
  const lastTop = useRef(0);
  const [awayFromNewest, setAwayFromNewest] = useState(false);
  const follow = (on: boolean) => {
    following.current = on;
    setAwayFromNewest(!on);
  };
  // The open request stays where it is while more of them arrive, so that its buttons do not move under the pointer.
  const held = useRef<{ id: string; top: number; height: number; since: number } | null>(null);
  // Read when something changed its size, not only while rendering.
  const openCardId = useRef<string | undefined>(undefined);
  openCardId.current = openApproval?.id;
  const openCard = () => {
    const id = openCardId.current;
    const el = scrollRef.current;
    const card = el && id && document.getElementById(`timeline-item-${id}`);
    return card ? { id, top: card.getBoundingClientRect().top - el.getBoundingClientRect().top, height: card.offsetHeight, since: performance.now() } : null;
  };
  const holdCard = (): boolean => {
    const el = scrollRef.current;
    const at = held.current;
    const card = at && openCard();
    if (!el || !at || card?.id !== at.id) return false;
    // The thread still takes its places around a card that just came, and a card takes no press that early.
    if (performance.now() - at.since < CARD_SETTLES_MS) return false;
    // Its buttons are at its end. Out of view, they can move.
    if (following.current && at.top + at.height > el.clientHeight + 1) return false;
    if (Math.abs(card.top - at.top) >= 1) {
      el.scrollTop += card.top - at.top;
      // A short thread has nothing to scroll: the space above it keeps its height instead.
      const rest = (openCard()?.top ?? at.top) - at.top;
      const body = el.querySelector<HTMLElement>(":scope > .timeline--desktop");
      if (body && Math.abs(rest) >= 1) {
        const space = body.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
        body.style.marginTop = `${Math.max(0, space - rest)}px`;
      }
      lastTop.current = el.scrollTop;
    }
    if (following.current) setAwayFromNewest(el.scrollHeight - el.scrollTop - el.clientHeight > 2);
    return true;
  };
  const releaseCard = () => {
    held.current = null;
    scrollRef.current?.querySelector<HTMLElement>(":scope > .timeline--desktop")?.style.removeProperty("margin-top");
  };
  // Runs while the view glides to the newest message. It follows the end by itself.
  const glide = useRef<(() => void) | undefined>(undefined);
  const stopGlide = () => {
    glide.current?.();
    glide.current = undefined;
  };
  // The user takes over on the way: the view stays where it is.
  const interruptGlide = () => {
    const el = scrollRef.current;
    if (!glide.current || !el) return;
    stopGlide();
    lastTop.current = el.scrollTop;
    follow(el.scrollHeight - el.scrollTop - el.clientHeight < 2);
  };
  const showNewest = () => {
    if (glide.current || holdCard()) return;
    const before = held.current;
    if (before) {
      releaseCard();
      setAwayFromNewest(!following.current);
    }
    showEnd();
    const el = scrollRef.current;
    const card = openCard();
    if (el && card && card.top + card.height > 0 && card.top + card.height <= el.clientHeight + 1) held.current = { ...card, since: before?.id === card.id ? before.since : card.since };
  };
  const showEnd = () => {
    const el = scrollRef.current;
    if (!el) return;
    if (el.scrollHeight <= el.clientHeight) {
      // All of it is in view.
      if (el.clientHeight > 0 && !following.current) follow(true);
      return;
    }
    if (!following.current) return;
    el.scrollTop = el.scrollHeight;
    lastTop.current = el.scrollTop;
  };
  const goToNewest = () => {
    stopGlide();
    releaseCard();
    follow(true);
    showNewest();
  };
  const glideToNewest = () => {
    const el = scrollRef.current;
    stopGlide();
    releaseCard();
    follow(true);
    glide.current = el ? glideToEnd(el, () => {
      glide.current = undefined;
      showNewest();
    }) : undefined;
    showNewest();
  };

  // What the person sends is at the end, also while an answer is being written.
  const say: typeof deliver = (...message) => {
    glideToNewest();
    return deliver(...message);
  };

  /** The rows of the last render, and which of them is the first on the page. */
  const onPage = useRef<{ rows: readonly TimelineRow[]; first: number }>({ rows: [], first: 0 });
  /** Starts over with another thread, and with each search. */
  const rowWindow = useRef<{ of: string; from: RowWindow | undefined } | null>(null);
  const [, redraw] = useState(0);
  /** The row that stays where it is while others come in above it. */
  const keptPlace = useRef<{ row: HTMLElement; top: number } | null>(null);
  const waitingJump = useRef<{ id: string; followed: boolean } | null>(null);
  const jumping = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(jumping.current), []);
  const startAt = (index: number) => {
    const el = scrollRef.current;
    const row = el?.querySelector<HTMLElement>(".timeline > [data-row]");
    keptPlace.current = el && row ? { row, top: row.getBoundingClientRect().top - el.getBoundingClientRect().top } : null;
    rowWindow.current = { of: rowWindow.current!.of, from: windowFrom(onPage.current.rows, index) };
    redraw(n => n + 1);
  };
  const showEarlier = () => startAt(onPage.current.first - ROWS_MORE);
  /**
   * Older rows come in before the reader gets to them, and at once: a later render would take back what was scrolled until
   * then. A jump scrolls by itself, and a change on its way would stop it.
   */
  const showEarlierNearTop = () => {
    const el = scrollRef.current;
    const { rows, first } = onPage.current;
    // At the newest message, rows over the most would go again at once.
    if (following.current && rows.length - first + ROWS_MORE > ROWS_AT_MOST) return;
    if (el && first > 0 && jumping.current === undefined && el.scrollTop < el.clientHeight * 1.5) flushSync(showEarlier);
  };
  const endJump = () => {
    clearTimeout(jumping.current);
    jumping.current = undefined;
  };

  // The user takes over from a movement of the view.
  const takeOver = () => {
    endJump();
    interruptGlide();
  };

  const jumpToItem = (itemId: string) => {
    stopGlide();
    if (pendingApprovals.some(item => item.id === itemId)) setAskedApproval(itemId);
    const { rows, first } = onPage.current;
    if (first > 0 && waitingJump.current === null && !document.getElementById(`timeline-item-${itemId}`)) {
      const answer = snapshot?.items.find(item => item.id === itemId);
      const shownAs = (answer?.kind === "question" && answer.answeredBy) || itemId;
      const index = rows.findIndex(row => row.id === shownAs || row.id === itemId);
      if (index >= 0 && index < first) {
        // It is not on the page yet. The jump goes on when it is.
        waitingJump.current = { id: itemId, followed: following.current };
        follow(false);
        startAt(index - ROWS_MORE / 2);
        return;
      }
    }
    let el = document.getElementById(`timeline-item-${itemId}`);
    if (!el) {
      // A question right before its answer has no line of its own.
      const answer = snapshot?.items.find(item => item.kind === "question" && item.id === itemId);
      const shownAs = answer?.kind === "question" ? answer.answeredBy : undefined;
      if (shownAs) {
        itemId = shownAs;
        el = document.getElementById(`timeline-item-${itemId}`);
      }
    }
    // Some rows have no place to jump to. The view stays as it was.
    if (!el && waitingJump.current?.followed) follow(true);
    setHighlightedId(itemId);
    if (el && typeof el.scrollIntoView === "function") {
      // An item near the end does not take the view away from the newest message.
      const view = scrollRef.current;
      const from = view?.getBoundingClientRect();
      const to = el.getBoundingClientRect();
      const top = view && from ? view.scrollTop + to.top + to.height / 2 - from.top - view.clientHeight / 2 : 0;
      follow(!view || top >= view.scrollHeight - view.clientHeight - 2);
      clearTimeout(jumping.current);
      jumping.current = setTimeout(() => {
        endJump();
        showEarlierNearTop();
      }, JUMP_MS);
      el.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    clearTimeout(highlightEnds.current);
    highlightEnds.current = setTimeout(() => setHighlightedId(null), 2400);
  };

  const jumpTarget = (itemId: string, className = "") => ({
    id: `timeline-item-${itemId}`,
    className: `${className}${highlightedId === itemId ? " bosun-jumped-to" : ""}`.trim(),
  });

  useEffect(() => {
    if (focusItemId) {
      jumpToItem(focusItemId);
    }
  }, [focusItemId, threadId]);

  useEffect(() => {
    if (findOpen) {
      requestAnimationFrame(() => findInputRef.current?.focus());
    } else {
      setFindQuery("");
    }
  }, [findOpen]);

  useEffect(() => {
    if (!focusSeq) return;
    const composerEl = rootRef.current?.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]');
    if (composerEl) {
      composerEl.focus({ preventScroll: true });
    } else {
      rootRef.current?.focus({ preventScroll: true });
    }
  }, [focusSeq, threadId, Boolean(snapshot)]);

  useLayoutEffect(() => {
    goToNewest();
    return stopGlide;
  }, [threadId]);
  // Nothing holds the view when rows come in above it, so it moves along with the first row that was there before.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const place = keptPlace.current;
    keptPlace.current = null;
    if (el && place?.row.isConnected) {
      const moved = place.row.getBoundingClientRect().top - el.getBoundingClientRect().top - place.top;
      if (Math.abs(moved) >= 1) {
        el.scrollTop += moved;
        lastTop.current = el.scrollTop;
      }
    }
    const jump = waitingJump.current;
    if (jump !== null) {
      jumpToItem(jump.id);
      waitingJump.current = null;
    }
  });
  useLayoutEffect(showNewest);
  // Short rows can leave room on a large screen, and then nothing could be scrolled to. It stops before so many rows that the
  // oldest would go again.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const { rows, first } = onPage.current;
    if (el && first > 0 && rows.length - first + ROWS_MORE <= ROWS_AT_MOST && el.clientHeight > 0 && el.scrollHeight < el.clientHeight * 2.5) showEarlier();
  });
  // Text that is still being written, pictures and the composer change the height without a render of this screen.
  const shown = Boolean(snapshot);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(showNewest);
    observer.observe(el);
    for (const child of el.children) observer.observe(child);
    return () => observer.disconnect();
  }, [threadId, shown]);

  // What arrives while the thread is on the screen is read.
  const unread = snapshot?.summary.unread ?? 0;
  useEffect(() => {
    if (unread === 0) return;
    const read = () => {
      if (document.visibilityState === "visible") void source.markThreadRead?.(threadId);
    };
    read();
    document.addEventListener("visibilitychange", read);
    return () => document.removeEventListener("visibilitychange", read);
  }, [source, threadId, unread]);

  const latestJump = useRef(jumpToItem);
  latestJump.current = jumpToItem;
  useEffect(() => registerJump(threadId, itemId => latestJump.current(itemId)), [threadId]);

  const waitingMatters = mattersOf(snapshot?.items ?? []).open;
  const openMatter = (itemId: string) => (openers.openPlan ? openers.openPlan(threadId, itemId) : jumpToItem(itemId));
  useAutoOpenPlan(
    desktop && !secondary && paneFocused && openers.openPlan ? openMatter : undefined,
    snapshot && !isThreadHandedOver(snapshot.summary) && !snapshot.summary.location.machineRemoved ? waitingMatters.filter(item => item.kind === "question").map(item => item.id) : [],
  );

  const threadActions = useThreadActions();
  const { sending, track } = useSendingMessages(threadId, snapshot);
  const [ownQuotes, setOwnQuotes] = useState<DraftQuote[]>([]);
  const [focusOnQuote, setFocusOnQuote] = useState(0);
  const quotes = keptQuotes ?? ownQuotes;
  const setQuotes = onQuotesChange ?? setOwnQuotes;
  const written = withQuotes(quotes, draft ?? "");
  usePublishedDraft(source, threadId, written, chat.syncDrafts && draft !== undefined);
  const elsewhere = useDraftElsewhere(source, snapshot?.summary, chat.syncDrafts);
  /** The subtask that the next message goes to. */
  const [replyTo, setReplyTo] = useState<string>();
  const preparing = usePreparing(snapshot);
  const limits = useLimitStrip(source, snapshot?.summary, machine, snapshot?.queued.length ?? 0);
  const runtimeSwitch = useRuntimeSwitch(source, snapshot?.summary, snapshot?.queued.length ?? 0);
  const modeRequest = useModeRequest(source, snapshot?.summary);
  /** The thread whose machine could not get at the working tree of someone else the last time. */
  const [unreachable, setUnreachable] = useState<ThreadId>();

  if (!snapshot) {
    return <AbsentThread source={source} threadId={threadId} desktop={desktop} />;
  }

  const { summary, items, queued } = snapshot;
  const movedOrMoving = isThreadMovedOrMoving(source, summary);
  const { location } = summary;
  const projectFiles: ProjectFiles | undefined =
    source.listFiles && location.projectId && location.workspaceMode !== "scratch"
      ? {
          scope: `${location.machineId}:${location.projectId}`,
          machineName: location.machineName,
          machineOnline: machine?.online ?? true,
          connection: source.connection(),
          list: path => noteAccess(source.listFiles!(threadId, path)),
        }
      : undefined;
  const noteAccess = async <T,>(work: Promise<T>): Promise<T> => {
    try {
      const result = await work;
      setUnreachable(undefined);
      return result;
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (summary.attachment && (code === "unavailable" || code === "not_readable")) setUnreachable(threadId);
      throw error;
    }
  };
  const missingWorktree = summary.attachment?.state === "missing";
  const runtimeDisabled = machine?.disabledRuntimes?.includes(location.runtimeId) ?? false;
  /** The machine was set up again under another enrollment. This one gets nothing new. */
  const replacement = replacedBy(source, location.machineId);
  const canSend = !movedOrMoving && !replacement && !location.machineRemoved && !missingWorktree && !runtimeDisabled;
  const openTaskThread = (id: ThreadId, itemId?: string) => {
    if (id === threadId && itemId) jumpToItem(itemId);
    else onOpenThread?.(id, itemId);
  };
  const openTaskTarget = (target: WorkTaskTarget) => {
    if (target.type === "thread") openTaskThread(target.threadId, target.itemId);
    else onOpenProjectTool?.(target.threadId, target.type);
  };

  const currentModelChoice: ModelChoice = {
    runtimeId: summary.location.runtimeId,
    runtime: summary.location.runtime,
    ...(summary.location.model ? { model: summary.location.model } : {}),
    ...(summary.location.effort ? { effort: summary.location.effort } : {}),
    ...(summary.location.fast !== undefined ? { fast: summary.location.fast } : {}),
  };

  const machineCap = modeCeiling(machine, summary.location.runtimeId);

  const handleBatchApprove = async (targets: ApprovalItem[], decision: ApprovalDecision = "approve_once") => {
    if (batchBusy) return;
    setBatchBusy(true);
    try {
      // STRICT SECURITY INVARIANT: Sign & dispatch each approval individually, never bundled!
      for (const approval of targets) {
        await source.approve(threadId, approval.id, decision);
      }
    } finally {
      setBatchBusy(false);
    }
  };

  const handleDeclineAll = async (targets: ApprovalItem[]) => {
    await handleBatchApprove(targets, "decline");
  };

  const findNeedle = findQuery.trim().toLowerCase();
  const offline = isMachineOffline(machine ?? undefined, source.connection() === "connected");
  const catalogs = kept.value("catalogs", [source, version, machine], () => runtimeCatalogs(machine));
  const derived = kept.value("rows", [source, threadId, version, findNeedle, chat.toolDisplay, offline], () => {
    const replies = repliesOf(items);
    const placed = placeChanges(settleStops(withoutRepeatedQuestions(items), summary.running), summary.running);
    const visibleItems = (() => {
      // An answer says itself what was asked, so a question right before it needs no line.
      const shownItems = placed.items.filter((item, index) => !(item.kind === "question" && item.answeredBy && item.answeredBy === placed.items[index + 1]?.id));
      if (!findNeedle) return shownItems;
      return shownItems.filter(item => {
        if (item.kind === "user" || item.kind === "assistant") {
          const asked = replies.get(item.id);
          return (asked ? askedOf(asked, item.md).text : item.md).toLowerCase().includes(findNeedle);
        }
        if (item.kind === "question") {
          return askedOf({ questions: item.questions, answer: item.answer ?? {} }).text.toLowerCase().includes(findNeedle);
        }
        if (item.kind === "reasoning") {
          return item.summary.toLowerCase().includes(findNeedle) || item.text.toLowerCase().includes(findNeedle);
        }
        if (item.kind === "tool_run") {
          return item.summary.toLowerCase().includes(findNeedle) ||
            item.steps.some(s => s.title.toLowerCase().includes(findNeedle) || (s.code ?? "").toLowerCase().includes(findNeedle));
        }
        if (item.kind === "approval") {
          return item.command.toLowerCase().includes(findNeedle) || item.reason.toLowerCase().includes(findNeedle);
        }
        if (item.kind === "plan_review") {
          return item.title.toLowerCase().includes(findNeedle) || item.steps.some(s => s.toLowerCase().includes(findNeedle));
        }
        if (item.kind === "step_list") {
          return [item.md, ...item.steps.map(step => step.text)].some(text => text.toLowerCase().includes(findNeedle));
        }
        if (item.kind === "subtask") {
          return item.title.toLowerCase().includes(findNeedle) || item.summary.toLowerCase().includes(findNeedle);
        }
        return true;
      });
    })();

    // A search looks through everything, so it also shows what the settings hide.
    const shownItems = findNeedle ? visibleItems : filterToolSteps(visibleItems, chat.toolDisplay);
    // An answer without a word yet is not a row: the line of the run stands there until it has one.
    const rows = timelineRows(
      offline ? shownItems : shownItems.filter(item => !(item.kind === "assistant" && item.streaming && summary.running && !item.md.trim())),
      summary.running,
    );
    const answers = turnAnswers(items);
    const lastMessage = items.findLast(item => (item.kind === "user" && !item.subtaskResult) || (item.kind === "assistant" && answers.owners.has(item.id)))?.id;
    return { replies, placed, visibleItems, rows, answers, lastMessage, dispatchedGroups: groupDispatched(visibleItems) };
  });
  const { replies, placed, visibleItems, rows, answers, lastMessage, dispatchedGroups } = derived;

  const windowOf = `${threadId} ${findNeedle}`;
  if (rowWindow.current?.of !== windowOf || !rowWindow.current.from) rowWindow.current = { of: windowOf, from: newestWindow(rows) };
  let first = firstRow(rows, rowWindow.current.from);
  if (following.current && waitingJump.current === null && rows.length - first > ROWS_AT_MOST) {
    rowWindow.current.from = newestWindow(rows);
    first = firstRow(rows, rowWindow.current.from);
  }
  // A request that waits is always there to be answered.
  for (const row of pendingApprovals.length > 0 ? rows.slice(0, first) : []) {
    if (row.kind !== "approval" || row.state !== "pending") continue;
    first = rows.indexOf(row);
    // The reader may be among the rows after it, and they stay when it is answered.
    if (!following.current) rowWindow.current.from = windowFrom(rows, first);
    break;
  }
  onPage.current = { rows, first };

  const lastRow = rows.at(-1);
  // The machine ends the run a moment after it took the stop.
  const stopping = summary.running && stopTaken(items);
  const working = summary.running && !stopping && summary.waiting.length === 0 && !findNeedle;
  const stage = runStage(snapshot);
  // The image can come long after the agent wrote its last word about it.
  const awaitsImage = working && !offline && waitsForImage(rows);
  const thinkingWords = awaitsImage ? "等待图片" : wentOn(rows) ? "继续思考中" : "思考中";
  // The agent thinks on in its last row: after a thought, or after calls that all ended. That row says so, and no second one.
  const thinksIn = working && (lastRow?.kind === "thought" ||
    (lastRow?.kind === "calls" && !(desktop && lastRow.calls.length === 1) && lastRow.calls.every(call => call.status !== "running")))
    ? lastRow.id : undefined;
  // Something that moves already says that the agent works.
  const lastWords = working && lastRow?.kind === "assistant" && lastRow.streaming ? lastRow : undefined;
  const thinking = working && !thinksIn && !(
    (lastWords && !awaitsImage) ||
    (lastRow?.kind === "drawing" && (drawingState(lastRow) === "running" || drawingState(lastRow) === "waiting")) ||
    (lastRow?.kind === "calls" && lastRow.calls.some(call => call.status === "running")) ||
    (lastRow?.kind === "files" && lastRow.files.some(file => file.status === "running"))
  );

  // From the moment the service has the message something says that the agent is on it, in one place until it answers.
  const starting = !summary.running && !offline && !findNeedle && limits.held === null &&
    (preparing || sending.some(message => message.stored || message.delivered));
  const startsBelow = !summary.running ||
    (placed.waiting.length === 0 && queued.length === 0 && sending.length === 0 && lastRow?.kind === "user");
  const runLine = (thinking || (starting && !thinksIn)) && (
    <div data-row="work">
      <StartingLine
        words={!thinking || stage === "starting" ? "思考中" : stage === "thinking" || awaitsImage ? thinkingWords : runStageText(stage, summary.location.runtime)}
        step={!thinking ? "正在准备" : stage === "starting" ? runStageText(stage, summary.location.runtime) : undefined}
      />
      {rows.every(row => row.kind === "user") && items.filter(item => item.kind === "user").length + sending.length === 1 && <AnswerSkeleton />}
    </div>
  );

  const workspaceLabel =
    summary.location.workspaceMode === "worktree" ? "隔离工作树" :
    summary.location.workspaceMode === "scratch" ? "临时目录" : "主目录";

  // On a phone this floats over the messages, so it is part of what scrolls.
  const top = (
    <>
      {!desktop && (
        <ThreadMobileHeader
          source={source}
          summary={summary}
          workspaceLabel={workspaceLabel}
          onBack={showBackButton ? (parentBreadcrumb?.onBackToParent ?? onBack) : undefined}
          backLabel={parentBreadcrumb ? `返回父会话：${parentBreadcrumb.title}` : "返回对话列表"}
          onMoveThread={onMoveThread}
          onLinkThread={onLinkThread}
        />
      )}

      {/* One line: what waits for the person first, then the ways to what belongs to the thread. */}
      <div className="thread-strip">
        {canSend && <NeedsYouBar matters={waitingMatters} onOpen={openMatter} />}
        <ThreadBriefBar key={threadId} source={source} threadId={threadId} />
        {summary.pullRequest && <ThreadPullRequest pr={summary.pullRequest} threadId={threadId} />}
        {!detailsShown && <ThreadServers source={source} thread={summary} machine={machine} />}
        <LinkedThreads source={source} threadId={threadId} {...(onOpenThread ? { onOpenThread } : {})} />
      </div>

      {tabs}

      {canSend && summary.pullRequest && <ThreadPullRequestFixes pr={summary.pullRequest} source={source} threadId={threadId} />}

      {!desktop && parentBreadcrumb && (
        <div className="bosun-mobile-parent-bar" data-testid="mobile-subtask-parent-bar">
          <button
            type="button"
            className="bosun-mobile-parent-bar__btn"
            data-testid="mobile-back-to-parent-btn"
            onClick={parentBreadcrumb.onBackToParent}
          >
            <ArrowLeft size={13} strokeWidth={1.8} />
            <span className="truncate">子会话 · 返回父会话：{parentBreadcrumb.title}</span>
          </button>
        </div>
      )}

      {/* Optional in-thread Find bar (`⌘F`, matching `apps/client/src/ui/Search.tsx:96-125`) */}
      {findOpen && (
        <div className="bosun-find-bar" data-testid="thread-find-bar">
          <SearchInput
            ref={findInputRef}
            variant="compact"
            className="bosun-find-bar__field"
            testId="thread-find"
            clearTestId="thread-find-clear"
            clearLabel="清空查找"
            ariaLabel="在线程中查找"
            placeholder="在线程中查找"
            value={findQuery}
            onChange={setFindQuery}
            onKeyDown={e => {
              if (composes(e)) return;
              if (e.key === "Escape") {
                e.preventDefault();
                onCloseFind?.();
              }
            }}
          />
          {findNeedle && (
            <span className="tabular" style={{ fontSize: 11.5, color: "var(--description)", flexShrink: 0 }}>
              {visibleItems.length > 0 ? `${visibleItems.length} 项匹配` : "无匹配"}
            </span>
          )}
          <button
            type="button"
            className="bosun-chrome-icon-btn"
            aria-label="上一条匹配"
            disabled={!findNeedle || visibleItems.length === 0}
            onClick={() => scrollRef.current?.scrollBy?.({ top: -180, behavior: "smooth" })}
          >
            <ChevronLeft size={14} strokeWidth={1.8} />
          </button>
          <button
            type="button"
            className="bosun-chrome-icon-btn"
            aria-label="下一条匹配"
            disabled={!findNeedle || visibleItems.length === 0}
            onClick={() => scrollRef.current?.scrollBy?.({ top: 180, behavior: "smooth" })}
          >
            <ChevronRight size={14} strokeWidth={1.8} />
          </button>
          <button
            type="button"
            className="bosun-chrome-icon-btn"
            aria-label="关闭查找"
            onClick={() => onCloseFind?.()}
          >
            <X size={14} strokeWidth={1.8} />
          </button>
        </div>
      )}
    </>
  );

  const quote = kept.steady("quote", canSend
    ? (piece: DraftQuote) => {
        setQuotes(prev => addQuote(prev, piece));
        setFocusOnQuote(n => n + 1);
      }
    : undefined);
  const noteParent = source.threads().find(t => t.id === summary.parentThreadId)?.id;
  const notesTo = noteParent ? (pickedNotesTo?.threadId === threadId ? pickedNotesTo.to : chat.subtaskReplies) : "child";
  /** Sends with the notes on the diff, and shows the message until the thread has it. */
  const deliver = (text: string, attachments: PendingAttachment[], send: (full: string, onStored: () => void) => Promise<void>) => {
    const post = (full: string) =>
      track(full, attachments, async onStored => {
        await sendKept(threadId, full, attachments.map(a => a.name), () => send(full, onStored));
        // The mark was about the work before this message.
        if (summary.workStatus) void source.setThreadWorkStatus?.(threadId, null).catch(() => {});
      });
    // Notes for the main thread wait for their own button.
    return notesTo === "parent" ? post(text) : sendWithDiffNotes(threadId, text, post);
  };

  const replyTask = items.find((item): item is SubtaskItem => item.kind === "subtask" && item.id === replyTo);
  const reply = replyTask && (async (text: string, files: readonly PendingAttachment[]) => {
    if (files.length > 0) throw new Error("回复子任务时不能带附件，请先移除附件。");
    await source.replyToSubtask(replyTask.id, text);
    setReplyTo(undefined);
  });

  const canFork = canSend && threadActions !== null && source.forkThread !== undefined && forkMachine(summary, source.machines()) !== undefined;
  const points = kept.value("forkPoints", [derived, canFork], () => (canFork ? forkPoints(items, summary.running) : undefined));
  const fork = kept.steady("fork", (item: string, restart: boolean) => threadActions!.fork({ thread: summary, item, restart }));
  const forkFrom = (itemId: string) => (points?.has(itemId) ? fork : undefined);
  const origin = summary.forkedFrom && forkOrigin(summary, source.threads());
  const forkHeader = origin && {
    title: origin.title,
    chip: origin.chip,
    open: origin.source && openLinkedThread ? () => openLinkedThread(origin.source!.id, origin.anchor) : undefined,
  };

  // The rows are kept too, so what they call has to be the latest.
  const jumpTo = kept.steady("jumpTo", jumpToItem);
  const toTaskThread = kept.steady("toTaskThread", openTaskThread);
  const toTaskTarget = kept.steady("toTaskTarget", openTaskTarget);
  const toArtifact = kept.steady("toArtifact", onOpenArtifact);
  const toSubtask = kept.steady("toSubtask", onOpenSubtask);
  const matterPlace = kept.steady("matterPlace", openers.openPlan && canSend ? openMatter : undefined);

  /**
   * Where a question stands in the conversation. One that waits is answered in the panel. The answer to one that held up the
   * agent has no message of its own, so it is shown here. The answer to any other is the message that answered it.
   */
  const questionRow = (item: QuestionItem): React.ReactNode => {
    const highlighted = highlightedId === item.id;
    if (item.state === "waiting" && (!openers.openPlan || !canSend)) return <MatterCard source={source} summary={summary} item={item} highlighted={highlighted} />;
    if (item.state === "answered" && !item.followUp && item.answer) {
      const asked = askedOf({ questions: item.questions, answer: item.answer });
      return (
        <div {...jumpTarget(item.id)} data-testid={`question-answered:${item.id}`}>
          <UserMessage item={{ kind: "user", id: item.id, md: asked.text, ts: item.resolvedAt ?? item.ts }} asked={asked} phone={!desktop} last={false} onQuote={quote} />
        </div>
      );
    }
    return <QuestionLine item={item} highlighted={highlighted} onJump={jumpTo} />;
  };

  const rowContent = (item: TimelineRow): React.ReactNode => {
    switch (item.kind) {
      case "user":
        if (item.subtaskResult) {
          const task = subtaskOf(items, item.subtaskResult);
          const said = userText(items, item);
          return (
            <TaskResult
              item={item}
              phone={!desktop}
              md={said.text}
              {...(said.original ? { original: said.original } : {})}
              {...(task ? { task } : {})}
              {...(onOpenThread ? { onOpenThread: toTaskThread } : {})}
            />
          );
        }
        const { via } = item;
        const answered = replies.get(item.id);
        const asked = answered && askedOf(answered, item.md);
        const from = via && items.find((entry): entry is ArtifactItem => entry.kind === "artifact" && entry.id === via.artifact);
        return (
          <UserMessage
            item={item}
            asked={asked}
            phone={!desktop}
            last={item.id === lastMessage}
            onQuote={quote}
            onFork={forkFrom(item.id)}
            artifact={via && {
              label: ["来自产物", from?.title, `v${via.version}`],
              onOpen: from?.state === "active" && toArtifact ? () => toArtifact(threadId, from.id) : undefined,
            }}
          />
        );

      case "assistant": {
        const live = !!item.streaming && summary.running;
        const open = live || (item.id === answers.tail && summary.running);
        return (
          <MessageItemContext.Provider value={item.id}>
          <AssistantMessage
            item={item}
            phone={!desktop}
            live={live}
            follow={item.id === writing ? followText : undefined}
            // While the run goes on, only the text that still arrives keeps the place of its footer.
            footer={answers.owners.has(item.id) && (live || !open)}
            open={open}
            last={item.id === lastMessage}
            onQuote={quote}
            onFork={forkFrom(item.id)}
            {...(chat.executionLocation && item.id === answers.tail ? { meta: `${summary.location.machineName} · ${item.runtime ?? summary.location.runtime}` } : {})}
            {...(item.streaming && offline ? { warning: "联系不上，可能还在继续" } : {})}
          />
          </MessageItemContext.Provider>
        );
      }

      case "thought":
        return <ThoughtLine row={item} live={item.id === thinksIn ? thinkingWords : undefined} />;

      case "calls":
        return <ToolRunRow row={item} waiting={summary.waiting.length > 0} desktop={desktop} thinking={item.id === thinksIn ? thinkingWords : undefined} />;

      case "files":
        return <FileChangesCard row={item} {...(canSend ? { notesFor: threadId } : {})} />;

      case "rollup":
        return <TurnFiles row={item} {...(canSend ? { notesFor: threadId } : {})} />;

      case "approval":
        return (
          <MatterCard
            source={source}
            summary={summary}
            item={item}
            highlighted={highlightedId === item.id}
            others={pendingApprovals.length - 1}
            onShow={item.id === openApproval?.id ? undefined : () => setAskedApproval(item.id)}
          />
        );

      case "question":
        return questionRow(item);

      case "plan_review":
      case "secret":
        return <MatterCard source={source} summary={summary} item={item} highlighted={highlightedId === item.id} />;

      case "step_list":
        return <StepListCard item={item} highlighted={highlightedId === item.id} />;

      case "subtask": {
        const group = dispatchedGroups.get(item.id) ?? [];
        if (group.length === 0) return null;
        return (
          <DispatchedTasks
            subtasks={group}
            items={items}
            pause={summary.usagePause}
            onOpenArtifact={toArtifact}
            source={source}
            onOpenTarget={toTaskTarget}
            onOpenThread={toTaskThread}
            {...(toSubtask ? { onOpenSubtask: toSubtask } : {})}
            besideId={activeRightChildId}
            onReply={canSend ? task => { setReplyTo(task.id); setFocusOnQuote(n => n + 1); } : undefined}
          />
        );
      }

      case "artifact":
        return (
          <ArtifactCard
            item={item}
            isOpen={Boolean(activeRightArtifactId && activeRightArtifactId === item.id)}
            {...(toArtifact
              ? { onOpenPreview: (artifactId: string) => toArtifact(threadId, artifactId) }
              : {})}
            {...(source.openArtifactExternal
              ? { onOpenExternal: (artifactId: string) => source.openArtifactExternal!(threadId, artifactId) }
              : {})}
          />
        );

      case "thread_result":
        return (
          <ThreadResultCard md={item.md} ts={item.ts} />
        );

      case "notice": {
        if (item.change) return <ThreadChangeRow item={item} catalogs={catalogs} />;
        if (item.limit) return <LimitNotice item={item} source={source} thread={summary} />;
        if (item.code === "limit_resumed") return <LimitDivider item={item} />;
        const fork = provenFork(item.fork, summary.forkedFrom);
        if (fork?.code === "thread_forked") return <ForkedCard item={item} fork={fork} header={forkHeader} />;
        if (fork?.code === "fork_seed_uncertain") {
          return (
            <ForkUncertainCard
              item={item}
              settled={items.some(entry => entry.kind === "notice" && entry.fork?.code === "fork_seed_settled" && entry.fork.attempt === fork.attempt)}
              onSettle={canFork && source.settleFork ? choice => source.settleFork!(threadId, fork.item, fork.attempt, choice) : undefined}
            />
          );
        }
        return <Notice item={item} working={summary.running} location={summary.location} />;
      }

      case "drawing":
        return <GeneratedImage row={item} offline={offline} />;

      case "warnings":
        return <Warnings row={item} />;

      default:
        return null;
    }
  };

  const drawnRows = kept.value("drawn", [
    derived, first, highlightedId, openApproval?.id, chat, desktop, offline, writing, followText, thinksIn, thinkingWords,
    canSend, points, forkHeader?.open === undefined, threadActions === null, Boolean(openers.openPlan), quote, toArtifact, toSubtask,
    onOpenThread === undefined, activeRightArtifactId, activeRightChildId,
  ], () => rows.slice(first).map(item => {
    const content = rowContent(item);
    if (!content) return null;
    const jump = item.kind === "user" || item.kind === "assistant" || item.kind === "thread_result";
    return (
      <div
        key={item.id}
        {...(jump ? jumpTarget(item.id) : {})}
        data-row={rowSpacing(item)}
      >
        {content}
      </div>
    );
  }));
  const placeOfMatters = kept.value("placeOfMatters", [matterPlace], () => ({ open: matterPlace }));

  return (
    <div
      ref={rootRef}
      className="bosun-thread"
      tabIndex={secondary ? -1 : undefined}
      style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0, minWidth: 0, outline: "none" }}
      data-testid={secondary ? "secondary-thread-screen" : "thread-screen"}
      data-thread-id={threadId}
      onMouseDown={() => onFocusPane?.()}
    >
      {canClosePane && paneId && (
        <div
          className={`bosun-pane-header${paneFocused ? " bosun-pane-header--focused" : ""}`}
          data-testid={`pane-header:${paneId}`}
        >
          <span className="status-dot" style={{ background: paneFocused ? "var(--info-fg)" : "var(--border)" }} />
          <span className="truncate" style={{ flex: 1, fontSize: 12, fontWeight: 600, color: "var(--title)" }}>
            {summary.title}
          </span>
          {availableThreads && availableThreads.length > 1 && onSwitchPaneThread && (
            <ChoiceSelect
              compact
              ariaLabel="切换窗格会话"
              testId={`pane-thread-select:${paneId}`}
              value={threadId}
              options={availableThreads.map(t => ({ value: t.id, label: t.title }))}
              onChange={onSwitchPaneThread}
            />
          )}
          {onClosePane && (
            <button
              type="button"
              className="bosun-chrome-icon-btn"
              style={{ width: 22, height: 22 }}
              aria-label="关闭分屏窗格"
              data-testid={`pane-close:${paneId}`}
              onClick={e => {
                e.stopPropagation();
                onClosePane();
              }}
            >
              <X size={13} strokeWidth={1.8} />
            </button>
          )}
        </div>
      )}

      <ActiveBrowserShareBanner
        shares={(source.browserShares?.() ?? []).filter(s => s.threadId === threadId)}
        {...(source.revokeBrowserShare
          ? { onRevoke: sessionId => source.revokeBrowserShare!(sessionId, "user_revoked_from_thread") }
          : {})}
      />

      {desktop && top}

      <div className="bosun-thread-view">
      {desktop && !secondary && (
        kept.value("prompts", [derived, first, paneFocused], () => (
          <PromptNav key={threadId} scroller={scrollRef} items={items} above={rows.slice(0, first)} active={paneFocused} onJump={jumpTo} />
        ))
      )}
      <div
        ref={scrollRef}
        className={desktop ? "scroll-body" : "scroll-body bosun-thread-scroll"}
        onScroll={e => {
          const el = e.currentTarget;
          const below = el.scrollHeight - el.scrollTop - el.clientHeight;
          const up = el.scrollTop < lastTop.current;
          lastTop.current = el.scrollTop;
          if (glide.current) return;
          const card = held.current && openCard();
          if (card) held.current = { ...card, since: held.current!.since };
          if (below < 2 || (!up && below < 80)) follow(true);
          else if (up) follow(false);
          showEarlierNearTop();
        }}
        onWheel={takeOver}
        onTouchStart={takeOver}
        onPointerDown={takeOver}
        onKeyDown={takeOver}
        onClickCapture={e => {
          // What the user opens stays where it is instead of making room for the end of the page.
          const toggle = (e.target as Element).closest("[aria-expanded]");
          if (toggle?.getAttribute("aria-expanded") !== "false" || toggle.hasAttribute("aria-haspopup")) return;
          const el = e.currentTarget;
          stopGlide();
          following.current = false;
          held.current = null;
          requestAnimationFrame(() => follow(el.scrollHeight - el.scrollTop - el.clientHeight < 2));
        }}
      >
        {!desktop && <div className="bosun-float-top">{top}</div>}
        <MessageLinksContext.Provider value={messageLinks}>
        <MatterPlace.Provider value={placeOfMatters}>
        <div className={secondary ? "timeline timeline--secondary" : desktop ? "timeline timeline--desktop" : "timeline timeline--phone"}>
          {first > 0 && (
            <div className="bosun-earlier-rows">
              <button type="button" className="btn btn--ghost btn--sm" data-testid="earlier-rows" onClick={() => { follow(false); showEarlier(); }}>显示更早的内容</button>
            </div>
          )}
          {first === 0 && <EarlierPartLink source={source} thread={summary} empty={items.length === 0} {...(onOpenThread ? { onOpenThread } : {})} />}
          {drawnRows}

          {!startsBelow && runLine}

          {lastWords && !awaitsImage && !offline && (
            <SilentLine key={`${lastWords.id}:${lastWords.md.length}`} />
          )}

          {/* They count for the next message, so they stand between this turn and what waits. */}
          {!findNeedle && placed.waiting.map(item => (
            <div key={item.id} data-row="card"><ThreadChangeRow item={item} catalogs={catalogs} /></div>
          ))}

          {/* Queued messages render as right-aligned dashed bubbles at the end of the timeline (`apps/client/src/ui/QueuedBubbles.tsx`) */}
          <QueuedBubbles
            items={limits.held === null ? queued : []}
            running={summary.running}
            onPromote={async item => {
              if (source.promoteQueued) return source.promoteQueued(threadId, item.id);
              await source.steer(threadId, item.text, [], item.answers);
              await source.removeQueued(threadId, item.id);
            }}
            onEdit={(id, text) => source.editQueued(threadId, id, text)}
            onRemove={id => source.removeQueued(threadId, id)}
          />
          {sending.map(message => (
            <SendingBubble key={message.id} text={message.text} files={message.files} phone={!desktop} state={sendingState(message)} />
          ))}
          {startsBelow && runLine}

          {/* After the requests: above the composer it would push them up under the pointer. */}
          {pendingApprovals.length >= 2 && (
            <div className="bosun-approval-dock">
              <ApprovalReviewControl
                pendingItems={pendingApprovals}
                busy={batchBusy}
                onApproveSelected={handleBatchApprove}
                onDeclineAll={handleDeclineAll}
              />
              <ApprovalBatchBar
                pendingItems={pendingApprovals}
                busy={batchBusy}
                onInspect={jumpToItem}
                onApproveGroup={itemsToApprove => handleBatchApprove(itemsToApprove, "approve_once")}
              />
            </div>
          )}
        </div>
        </MatterPlace.Provider>
        </MessageLinksContext.Provider>
        {awayFromNewest && (
          <div className="bosun-to-newest">
            <button type="button" className="btn btn--secondary btn--sm" data-testid="to-newest" onClick={glideToNewest}>
              <ArrowDown size={16} strokeWidth={1.8} aria-hidden="true" />
              回到最新
            </button>
          </div>
        )}
      </div>
      </div>

      <div className={desktop ? "bosun-thread-bottom bosun-thread-bottom--desktop" : "bosun-thread-bottom"}>
      {/* Authoritative Next-Wake Strip directly above Composer (desktop, split child pane, and mobile) */}
      <ThreadWakeBar
        source={source}
        threadId={threadId}
        {...(machine ? { machineOnline: machine.online } : {})}
        desktop={desktop}
        secondary={secondary}
        {...(onOpenProjectTool ? { onManage: (id: ThreadId) => onOpenProjectTool(id, "schedules") } : {})}
      />

      <MachineOfflineNotice source={source} threadId={threadId} {...(onMoveThread ? { onMove: () => onMoveThread(threadId) } : {})} />

      {canSend && <DiffNotesBar key={threadId} source={source} threadId={threadId} desktop={desktop} recipient={noteParent === undefined ? undefined : {
        parentId: noteParent, title: summary.title, value: notesTo, onChange: to => setPickedNotesTo({ threadId, to }),
        onOpenParent: onOpenThread && (() => onOpenThread(noteParent)),
      }} />}

      <ForkLines header={forkHeader} reattach={items.some(item => item.kind === "user") ? undefined : threadActions?.reattach(threadId)} />

      {movedOrMoving ? (
        <ThreadMoveNotice
          source={source}
          threadId={threadId}
          {...(onOpenThread ? { onOpenThread } : {})}
          {...(onMoveThread ? { onFinish: () => onMoveThread(threadId, true) } : {})}
        />
      ) : summary.location.machineRemoved ? (
        <div className="composer-wrap" role="note" style={{ color: "var(--description)", textAlign: "center" }}>
          运行这个会话的机器已被移除，历史仍可查看，但不能继续发送消息。
        </div>
      ) : replacement ? null : missingWorktree ? (
        <MissingWorktreeBar desktop={desktop} onNewThread={onNewThread} />
      ) : runtimeDisabled ? (
        <DisabledRuntimeNotice source={source} machine={machine!} runtimeId={location.runtimeId} runtime={location.runtime} desktop={desktop} running={summary.running} onStop={() => source.interrupt(threadId)} />
      ) : (
      <MobileComposer
        machine={machine}
        modelChoice={currentModelChoice}
        permissionMode={modeRequest.mode ?? location.permissionMode}
        pendingMode={modeRequest.pending}
        notice={modeRequest.failed ? "无法切换模式，当前模式未改变" : undefined}
        permissionCeiling={machineCap}
        inThread
        started={summary.messageCount > 0 || items.some(item => item.kind === "user")}
        desktop={desktop}
        files={projectFiles}
        subtask={Boolean(summary.parentThreadId)}
        sendsFiles={Boolean(source.sendsFiles) && !replyTask}
        onUpload={source.uploadAttachment && ((file, options) => source.uploadAttachment!(threadId, file, options))}
        pendingApprovalCount={pendingApprovals.length}
        {...(chat.executionLocation
          ? {
              meta: {
                machineName: location.machineName,
                machineOnline: machine?.online ?? true,
                projectName: location.project,
                projectPath: machine?.projects.find(p => p.id === location.projectId)?.path,
                branch: location.branch,
                workspaceMode: location.workspaceMode,
                ...(workspaceKind(summary)
                  ? {
                      workspace: (
                        <WorkspaceChip
                          key={threadId}
                          source={source}
                          thread={summary}
                          unreachable={unreachable === threadId}
                          onRetry={() => noteAccess(source.listFiles!(threadId)).then(() => {}, () => {})}
                          onOpenThread={onOpenThread && (id => onOpenThread(id))}
                        />
                      ),
                    }
                  : {}),
              },
            }
          : {})}
        dispatchTo={desktop && machine?.runsSubtasks && location.workspaceMode !== "scratch" ? dispatchTargets(machine.id, machinesInUse(source)) : undefined}
        running={summary.running && !stopping}
        {...(draft !== undefined ? { draft } : {})}
        {...(onDraftChange ? { onDraftChange } : {})}
        onRestore={onRestoreDraft}
        {...(attachments !== undefined ? { attachments } : {})}
        {...(onAttachmentsChange ? { onAttachmentsChange } : {})}
        quotes={quotes}
        onQuotesChange={setQuotes}
        focusRequest={focusOnQuote}
        drafts={
          <>
            <DraftRecovery key={threadId} snapshot={snapshot} />
            {elsewhere && elsewhere.text !== written && (
              <DraftElsewhere
                device={elsewhere.name} text={elsewhere.text} onDismiss={elsewhere.settle}
                onTake={onDraftChange && (() => {
                  onDraftChange([draft, elsewhere.text].filter(text => text?.trim()).join("\n\n"));
                  elsewhere.settle();
                  setFocusOnQuote(n => n + 1);
                })}
              />
            )}
          </>
        }
        onModelChange={choice => {
          // The machine changes the runtime of a paused thread only along with the end of the pause.
          if (summary.usagePause && choice.runtimeId !== summary.location.runtimeId) return runtimeSwitch.ask(choice);
          // The next conversation starts with what worked last, not with what a machine refused.
          return source.setThreadModel(threadId, choice).then(() => rememberModel(choice));
        }}
        onModeChange={modeRequest.send}
        clearsAtOnce
        replyTo={replyTask && { runtime: replyTask.runtime, label: `回复子任务 · ${replyTask.machine} · ${replyTask.runtime}`, onRemove: () => setReplyTo(undefined) }}
        onSend={(text, attachments) => {
          if (reply) return reply(text, attachments);
          return say(text, attachments, (full, onStored) => source.sendMessage(threadId, full, attachments, undefined, onStored));
        }}
        onSteer={(text, attachments) => reply ? reply(text, attachments) : say(text, attachments, (full, onStored) => source.steer(threadId, full, attachments, undefined, onStored))}
        onQueue={(text, attachments) => reply ? reply(text, attachments) : say(text, attachments, (full, onStored) => source.queueMessage(threadId, full, attachments, onStored))}
        onInterrupt={() => source.interrupt(threadId)}
        {...(onNewThread ? { onNewThread } : {})}
        {...(onToggleTerminal ? { onToggleTerminal, terminalHistoryOnly: withoutProject(summary) } : {})}
        onOpenMachineSettings={() => onOpenMachineSettings(summary.location.machineId, "runtimes")}
        onRecheckRuntimes={source.refreshRuntimes ? () => source.refreshRuntimes!(summary.location.machineId) : undefined}
        {...(limits.strip
          ? {
              strip: (
                <LimitStripBar
                  key={threadId}
                  strip={limits.strip}
                  source={source}
                  thread={summary}
                  machine={machine}
                  now={limits.now}
                  onOpenUsage={onOpenUsage}
                  onDismiss={limits.dismiss}
                  onSwitchRuntime={runtimeSwitch.open}
                />
              ),
            }
          : {})}
        {...(limits.held !== null
          ? { held: { placeholder: limits.held, queue: <LimitQueueChips queued={queued} onRemove={id => source.removeQueued(threadId, id)} /> } }
          : {})}
        {...(runtimeSwitch.carryOn ? { above: runtimeSwitch.carryOn } : {})}
      />
      )}
      {runtimeSwitch.dialogs}
      </div>
    </div>
  );
}
