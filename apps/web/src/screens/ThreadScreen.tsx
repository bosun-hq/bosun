import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  ArrowDown,
  ArchiveRestore,
  ArrowLeft,
  ArrowLeftRight,
  CheckCheck,
  ChevronLeft,
  ChevronRight,
  Link2,
  Lock,
  Paperclip,
  Pin,
  PinOff,
  X,
} from "lucide-react";
import {
  formatBytes,
  isMachineOffline,
  formatClock,
  type ApprovalDecision,
  type ApprovalItem,
  type BosunDataSource,
  type ModelChoice,
  type PendingAttachment,
  type SubtaskItem,
  type ThreadId,
  type TimelineItem,
  type UserItem,
  type WorkTaskTarget,
  withoutRepeatedQuestions,
  type ThreadSummary,
} from "@bosun/client-core";
import { ApprovalBatchBar, ApprovalReviewControl } from "../components/ApprovalControls.tsx";
import { ActiveBrowserShareBanner, ThreadWakeBar } from "../components/AutomationPanels.tsx";
import { ChoiceSelect, SearchInput } from "../components/FormControls.tsx";
import { MarkdownBody } from "../components/MarkdownBody.tsx";
import type { ProjectTool } from "./TasksTab.tsx";
import { LinkedThreads } from "../components/ThreadLinks.tsx";
import { ThreadPullRequest } from "../components/TaskRow.tsx";
import { ThreadServers } from "../components/ThreadServers.tsx";
import { ThreadBriefBar } from "../components/ThreadBrief.tsx";
import { ThreadResultCard } from "../components/ThreadResultCard.tsx";
import { DispatchedTasks, groupDispatched } from "../components/DispatchedTasks.tsx";
import { DiffNotesBar } from "../components/DiffNotesBar.tsx";
import { MachineOfflineNotice } from "../components/MachineOfflineNotice.tsx";
import { canMoveThread, EarlierPartLink, isThreadMovedOrMoving, ThreadMoveNotice } from "../components/MoveThread.tsx";
import { MobileComposer } from "../components/MobileComposer.tsx";
import { StatusDot } from "../components/Primitives.tsx";
import { QueuedBubbles } from "../components/QueuedBubbles.tsx";
import { sendWithDiffNotes } from "../state/diff-notes.ts";
import {
  ApprovalCard,
  ArtifactCard,
  NoticeBanner,
  PlanReviewCard,
  QuestionCard,
  ReasoningRow,
  SecretCard,
  ToolRunCard,
} from "../components/TimelineCards.tsx";

function subtaskResultTitle(items: readonly TimelineItem[], { taskId, failed }: NonNullable<UserItem["subtaskResult"]>): string {
  const task = items.find((i): i is SubtaskItem => i.kind === "subtask" && i.id === taskId);
  return `子任务${task ? `“${task.title}”` : ""}${failed ? "没有完成" : "的结果"}`;
}

export function ThreadScreen({
  source,
  threadId,
  focusItemId,
  showBackButton,
  desktop = false,
  secondary = false,
  focusSeq = 0,
  findOpen = false,
  draft,
  onDraftChange,
  attachments,
  onAttachmentsChange,
  paneId,
  paneFocused = true,
  canClosePane = false,
  availableThreads,
  activeRightArtifactId,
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
  secondary?: boolean;
  focusSeq?: number;
  findOpen?: boolean;
  draft?: string;
  onDraftChange?: (next: string) => void;
  attachments?: PendingAttachment[];
  onAttachmentsChange?: React.Dispatch<React.SetStateAction<PendingAttachment[]>>;
  paneId?: string;
  paneFocused?: boolean;
  canClosePane?: boolean;
  availableThreads?: readonly ThreadSummary[];
  activeRightArtifactId?: string | null;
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
  onOpenMachineSettings: (machineId: string) => void;
  onOpenProjectTool?: (threadId: ThreadId, tool: ProjectTool) => void;
  /** Asks for another machine, or goes on with a move that stopped. */
  onMoveThread?: (threadId: ThreadId, resume?: boolean) => void;
  /** Asks which threads this one is linked to. Absent when it cannot be linked. */
  onLinkThread?: () => void;
  /** Shown under the header, above the messages. */
  tabs?: React.ReactNode;
}) {
  const snapshot = source.thread(threadId);
  const [highlightedId, setHighlightedId] = useState<string | null>(focusItemId ?? null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const rootRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const findInputRef = useRef<HTMLInputElement | null>(null);

  // Not memoized: the machine can arrive later than the session, and go offline without the session changing.
  const machine = source.machines().find(m => m.id === snapshot?.summary.location.machineId) ?? null;

  // A live source changes the snapshot and its items in place, so nothing derived from them can be memoized on them.
  const pendingApprovals = (snapshot?.items ?? []).filter(
    (i): i is ApprovalItem => i.kind === "approval" && i.state === "pending",
  );

  // Opens at the newest message and follows new ones, unless the user scrolled up to read.
  const following = useRef(true);
  const lastTop = useRef(0);
  const [awayFromNewest, setAwayFromNewest] = useState(false);
  const follow = (on: boolean) => {
    following.current = on;
    setAwayFromNewest(!on);
  };
  const showNewest = () => {
    const el = scrollRef.current;
    if (!el || !following.current || el.scrollHeight <= el.clientHeight) return;
    el.scrollTop = el.scrollHeight;
    lastTop.current = el.scrollTop;
  };
  const goToNewest = () => {
    follow(true);
    showNewest();
  };

  const jumpToItem = (itemId: string) => {
    setHighlightedId(itemId);
    const el = document.getElementById(`timeline-item-${itemId}`);
    if (el && typeof el.scrollIntoView === "function") {
      // An item near the end does not take the view away from the newest message.
      const view = scrollRef.current;
      const from = view?.getBoundingClientRect();
      const to = el.getBoundingClientRect();
      const top = view && from ? view.scrollTop + to.top + to.height / 2 - from.top - view.clientHeight / 2 : 0;
      follow(!view || top >= view.scrollHeight - view.clientHeight - 2);
      el.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    setTimeout(() => {
      setHighlightedId(prev => (prev === itemId ? null : prev));
    }, 2400);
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
  }, [focusSeq, threadId]);

  useLayoutEffect(() => {
    goToNewest();
  }, [threadId]);
  useLayoutEffect(showNewest);
  // Text that is still being written, pictures and the composer change the height without a render of this screen.
  const shown = Boolean(snapshot);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(showNewest);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [threadId, shown]);

  const mentionFiles = (() => {
    if (!snapshot) return [];
    const set = new Set<string>(snapshot.changedFiles ?? []);
    for (const item of snapshot.items) {
      if (item.kind === "approval" && item.diffs) {
        for (const d of item.diffs) set.add(d.path);
      } else if (item.kind === "tool_run") {
        for (const step of item.steps) {
          if (step.diff?.path) set.add(step.diff.path);
        }
      }
    }
    return [...set];
  })();

  if (!snapshot) {
    return (
      <div style={{ padding: 24, color: "var(--description)" }}>
        {source.isThreadDeleted?.(threadId) ? "这个会话已被永久删除。" : "未找到对应对话线程。"}
      </div>
    );
  }

  const { summary, items, queued } = snapshot;
  const movedOrMoving = isThreadMovedOrMoving(source, summary);
  const canSend = !movedOrMoving && !summary.location.machineRemoved;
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

  const machineCap =
    machine?.permissionCaps?.[summary.location.runtimeId] ?? machine?.permissionCap;
  const isNativeProfileLocked = summary.location.runtimeId === "agy";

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
  const visibleItems = (() => {
    const shownItems = withoutRepeatedQuestions(items);
    if (!findNeedle) return shownItems;
    return shownItems.filter(item => {
      if (item.kind === "user" || item.kind === "assistant") {
        return item.md.toLowerCase().includes(findNeedle);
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
      if (item.kind === "subtask") {
        return item.title.toLowerCase().includes(findNeedle) || item.summary.toLowerCase().includes(findNeedle);
      }
      return true;
    });
  })();

  const dispatchedGroups = groupDispatched(visibleItems);

  const workspaceLabel =
    summary.location.workspaceMode === "worktree" ? "隔离工作树" :
    summary.location.workspaceMode === "scratch" ? "临时目录" : "主目录";

  return (
    <div
      ref={rootRef}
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

      {/* Mobile-only header (`< 900px`); Desktop uses `DesktopTopBar` (`ChromeBar`) above the workspace card */}
      {!desktop && (
        <header className="top-header" style={{ paddingLeft: showBackButton ? 6 : 16 }}>
          {showBackButton && (
            <button
              type="button"
              className="btn--icon"
              data-testid="thread-back-btn"
              aria-label={parentBreadcrumb ? `返回父会话：${parentBreadcrumb.title}` : "返回对话列表"}
              onClick={parentBreadcrumb ? parentBreadcrumb.onBackToParent : onBack}
            >
              <ArrowLeft size={20} strokeWidth={1.8} />
            </button>
          )}
          <div style={{ flex: 1, minWidth: 0, padding: "6px 0" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
              <h1 className="top-header__title truncate" style={{ fontSize: 15.5 }}>
                {summary.title}
              </h1>
              <Lock
                size={13}
                strokeWidth={1.8}
                aria-label="端到端加密"
                style={{ color: "var(--success-fg)", flexShrink: 0 }}
              />
            </div>
            <div className="top-header__sub truncate">
              {summary.location.machineName} · {summary.location.project} ·{" "}
              <span className="mono">{summary.location.branch}</span> · {workspaceLabel}
            </div>
          </div>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
            {source.markThreadRead && summary.unread > 0 && (
              <button
                type="button"
                className="btn--icon"
                data-testid="thread-mark-read-btn"
                aria-label="标为已读"
                title="标为已读"
                onClick={() => void source.markThreadRead?.(threadId)}
              >
                <CheckCheck size={17} strokeWidth={1.8} />
              </button>
            )}
            {onLinkThread && (
              <button
                type="button"
                className="btn--icon"
                data-testid="thread-link-btn"
                aria-label="关联线程"
                title="关联线程"
                onClick={onLinkThread}
              >
                <Link2 size={17} strokeWidth={1.8} />
              </button>
            )}
            {onMoveThread && canMoveThread(source, summary) && (
              <button
                type="button"
                className="btn--icon"
                data-testid="thread-move-btn"
                aria-label="换台机器继续"
                title="换台机器继续"
                onClick={() => onMoveThread(threadId)}
              >
                <ArrowLeftRight size={17} strokeWidth={1.8} />
              </button>
            )}
            {source.setThreadPinned && !movedOrMoving && (
              <button
                type="button"
                className="btn--icon"
                data-testid="thread-pin-btn"
                aria-label={summary.pinned ? "取消置顶" : "置顶对话"}
                aria-pressed={Boolean(summary.pinned)}
                title={summary.pinned ? "取消置顶" : "置顶对话"}
                style={summary.pinned ? { color: "var(--info-fg)" } : undefined}
                onClick={() => void source.setThreadPinned?.(threadId, !summary.pinned)}
              >
                {summary.pinned ? <PinOff size={17} strokeWidth={1.8} /> : <Pin size={17} strokeWidth={1.8} />}
              </button>
            )}
            {source.setThreadArchived && !movedOrMoving && (
              <button
                type="button"
                className="btn--icon"
                data-testid="thread-archive-btn"
                aria-label={summary.archived ? "恢复对话" : "归档对话"}
                aria-pressed={Boolean(summary.archived)}
                title={summary.archived ? "恢复对话" : "归档对话"}
                style={summary.archived ? { color: "var(--warning-fg)" } : undefined}
                onClick={() => void source.setThreadArchived?.(threadId, !summary.archived)}
              >
                {summary.archived ? <ArchiveRestore size={17} strokeWidth={1.8} /> : <Archive size={17} strokeWidth={1.8} />}
              </button>
            )}
          </div>
        </header>
      )}

      {tabs}

      <ThreadBriefBar key={threadId} source={source} threadId={threadId} />

      {summary.pullRequest && (
        <ThreadPullRequest pr={summary.pullRequest} {...(canSend ? { fixIn: { source, threadId } } : {})} />
      )}
      <ThreadServers source={source} thread={summary} machine={machine} />
      <LinkedThreads source={source} threadId={threadId} {...(onOpenThread ? { onOpenThread } : {})} />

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
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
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

      <div
        ref={scrollRef}
        className="scroll-body"
        onScroll={e => {
          const el = e.currentTarget;
          const below = el.scrollHeight - el.scrollTop - el.clientHeight;
          const up = el.scrollTop < lastTop.current;
          lastTop.current = el.scrollTop;
          if (below < 2 || (!up && below < 80)) follow(true);
          else if (up) follow(false);
        }}
        onClickCapture={e => {
          // What the user opens stays where it is instead of making room for the end of the page.
          const toggle = (e.target as Element).closest("[aria-expanded]");
          if (toggle?.getAttribute("aria-expanded") !== "false" || toggle.hasAttribute("aria-haspopup")) return;
          const el = e.currentTarget;
          following.current = false;
          requestAnimationFrame(() => follow(el.scrollHeight - el.scrollTop - el.clientHeight < 2));
        }}
      >
        <div className={secondary ? "timeline timeline--secondary" : desktop ? "timeline timeline--desktop" : "timeline"}>
          <EarlierPartLink source={source} thread={summary} empty={items.length === 0} {...(onOpenThread ? { onOpenThread } : {})} />
          {visibleItems.map(item => {
            switch (item.kind) {
              case "user":
                return (
                  <div key={item.id} {...jumpTarget(item.id)} style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 4 }}>
                    <div className="user-bubble">
                      {item.subtaskResult && (
                        <div style={{ fontSize: 12, color: "var(--description)", fontWeight: 500, marginBottom: 4 }}>
                          {subtaskResultTitle(items, item.subtaskResult)}
                        </div>
                      )}
                      {item.steer && (
                        <div style={{ fontSize: 11.5, color: "var(--info-fg)", fontWeight: 500, marginBottom: 4 }}>
                          插话指令
                        </div>
                      )}
                      <div style={{ fontSize: 14 }}>
                        <MarkdownBody markdown={item.md} />
                      </div>
                      {item.attachments && item.attachments.length > 0 && (
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
                          {item.attachments.map(att => (
                            <span key={att.id} className="badge badge--neutral mono">
                              <Paperclip size={11} strokeWidth={1.8} />
                              <span>{att.name}</span>
                              <span className="tabular">({formatBytes(att.bytes)})</span>
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                    <span className="tabular" style={{ fontSize: 11, color: "var(--helper)" }}>
                      {item.from ? `${item.from} · ` : ""}{formatClock(item.ts)}
                    </span>
                  </div>
                );

              case "assistant":
                return (
                  <article key={item.id} {...jumpTarget(item.id, "assistant-block")}>
                    <MarkdownBody markdown={item.md} />
                    <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 6, fontSize: 11.5, color: "var(--helper)" }}>
                      {item.streaming && isMachineOffline(machine ?? undefined, source.connection() === "connected") && <span style={{ color: "var(--warning-fg)" }}>联系不上，可能还在继续</span>}
                      {item.streaming && summary.running && (
                        <span
                          data-testid={`assistant-streaming:${item.id}`}
                          style={{ display: "inline-flex", alignItems: "center", gap: 5, color: "var(--info-fg)" }}
                        >
                          <StatusDot tone="info" pulse />
                          <span>正在生成</span>
                        </span>
                      )}
                      {item.interrupted && (
                        <span style={{ color: "var(--warning-fg)" }}>已停止生成</span>
                      )}
                      <span className="tabular">{formatClock(item.ts)}</span>
                    </div>
                  </article>
                );

              case "reasoning":
                return <ReasoningRow key={item.id} item={item} />;

              case "tool_run":
                return <ToolRunCard key={item.id} item={item} {...(canSend ? { notesFor: threadId } : {})} />;

              case "approval":
                return (
                  <ApprovalCard
                    key={item.id}
                    item={item}
                    highlighted={highlightedId === item.id}
                    onApprove={async (id, decision, feedback) => {
                      await source.approve(threadId, id, decision, feedback);
                    }}
                  />
                );

              case "question":
                return (
                  <QuestionCard
                    key={item.id}
                    item={item}
                    highlighted={highlightedId === item.id}
                    onAnswer={(id, ans) => source.answerQuestion(threadId, id, ans)}
                  />
                );

              case "plan_review":
                return (
                  <PlanReviewCard
                    key={item.id}
                    item={item}
                    highlighted={highlightedId === item.id}
                    onReview={(id, dec) => source.reviewPlan(threadId, id, dec)}
                  />
                );

              case "secret":
                return (
                  <SecretCard
                    key={item.id}
                    item={item}
                    highlighted={highlightedId === item.id}
                    onProvide={(id, val, delivery) => source.provideSecret(threadId, id, val, delivery)}
                    onDecline={id => source.declineSecret(threadId, id)}
                  />
                );

              case "subtask": {
                const group = dispatchedGroups.get(item.id) ?? [];
                if (group.length === 0) return null;
                return (
                  <DispatchedTasks
                    key={`dispatched-${item.id}`}
                    subtasks={group}
                    source={source}
                    onOpenTarget={openTaskTarget}
                    onOpenThread={openTaskThread}
                    {...(onOpenSubtask ? { onOpenSubtask } : {})}
                  />
                );
              }

              case "artifact":
                return (
                  <ArtifactCard
                    key={item.id}
                    item={item}
                    isOpen={Boolean(activeRightArtifactId && activeRightArtifactId === item.id)}
                    {...(onOpenArtifact
                      ? { onOpenPreview: (artifactId: string) => onOpenArtifact(threadId, artifactId) }
                      : {})}
                    {...(source.openArtifactExternal
                      ? { onOpenExternal: (artifactId: string) => source.openArtifactExternal!(threadId, artifactId) }
                      : {})}
                  />
                );

              case "thread_result":
                return (
                  <div key={item.id} {...jumpTarget(item.id)}>
                    <ThreadResultCard md={item.md} ts={item.ts} />
                  </div>
                );

              case "notice":
                return <NoticeBanner key={item.id} tone={item.tone} title={item.title} body={item.body} />;

              default:
                return null;
            }
          })}

          {summary.running &&
            summary.waiting.length === 0 &&
            !items.some(i => i.kind === "assistant" && i.streaming) && (
              <div
                data-testid="thread-running-indicator"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  fontSize: 12,
                  color: "var(--description)",
                  padding: "4px 2px",
                }}
              >
                <StatusDot tone="info" pulse />
                <span>正在运行…</span>
              </div>
            )}

          {/* Queued messages render as right-aligned dashed bubbles at the end of the timeline (`apps/client/src/ui/QueuedBubbles.tsx`) */}
          <QueuedBubbles
            items={queued}
            running={summary.running}
            onPromote={async item => {
              if (source.promoteQueued) return source.promoteQueued(threadId, item.id);
              await source.steer(threadId, item.text, []);
              await source.removeQueued(threadId, item.id);
            }}
            onEdit={(id, text) => source.editQueued(threadId, id, text)}
            onRemove={id => source.removeQueued(threadId, id)}
          />
        </div>
        {awayFromNewest && (
          <div className="bosun-to-newest">
            <button type="button" className="btn btn--secondary btn--sm" data-testid="to-newest" onClick={goToNewest}>
              <ArrowDown size={16} strokeWidth={1.8} aria-hidden="true" />
              回到最新
            </button>
          </div>
        )}
      </div>

      {/* Understated approval review & exact-matching-scope batch bars immediately above composer (`apps/client/src/ui/ThreadView.tsx`) */}
      {pendingApprovals.length >= 2 && (
        <div className={desktop ? "bosun-approval-dock bosun-approval-dock--desktop" : "bosun-approval-dock"}>
          <div className="composer-inner" style={{ gap: 6 }}>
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
        </div>
      )}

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

      {canSend && <DiffNotesBar key={threadId} source={source} threadId={threadId} desktop={desktop} />}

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
      ) : (
      <MobileComposer
        machine={machine}
        modelChoice={currentModelChoice}
        permissionMode={summary.location.permissionMode}
        {...(machineCap ? { permissionCeiling: machineCap } : {})}
        nativeProfileLocked={isNativeProfileLocked}
        inThread
        desktop={desktop}
        mentionFiles={mentionFiles}
        sendsFiles={Boolean(source.sendsFiles)}
        pendingApprovalCount={pendingApprovals.length}
        meta={{
          machineName: summary.location.machineName,
          machineOnline: machine?.online ?? true,
          projectName: summary.location.project,
          branch: summary.location.branch,
          workspaceMode: summary.location.workspaceMode,
        }}
        running={summary.running}
        {...(draft !== undefined ? { draft } : {})}
        {...(onDraftChange ? { onDraftChange } : {})}
        {...(attachments !== undefined ? { attachments } : {})}
        {...(onAttachmentsChange ? { onAttachmentsChange } : {})}
        onModelChange={choice => source.setThreadModel(threadId, choice)}
        onModeChange={mode => source.setThreadPermissionMode(threadId, mode)}
        onSend={(text, attachments) => {
          goToNewest();
          return sendWithDiffNotes(threadId, text, full => source.sendMessage(threadId, full, attachments));
        }}
        onSteer={(text, attachments) => sendWithDiffNotes(threadId, text, full => source.steer(threadId, full, attachments))}
        onQueue={(text, attachments) => sendWithDiffNotes(threadId, text, full => source.queueMessage(threadId, full, attachments))}
        onInterrupt={() => source.interrupt(threadId)}
        {...(onNewThread ? { onNewThread } : {})}
        {...(onToggleTerminal ? { onToggleTerminal } : {})}
        onOpenMachineSettings={() => onOpenMachineSettings(summary.location.machineId)}
      />
      )}
    </div>
  );
}
