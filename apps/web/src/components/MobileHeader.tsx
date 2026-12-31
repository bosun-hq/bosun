import React, { useState } from "react";
import {
  Archive,
  ArchiveRestore,
  ArrowLeftRight,
  CheckCheck,
  ChevronDown,
  ChevronLeft,
  Ellipsis,
  FileDiff,
  Folder,
  FolderOpen,
  Link2,
  Lock,
  Pencil,
  Pin,
  PinOff,
  Trash2,
} from "lucide-react";
import { isMachineOffline, type BosunDataSource, type ThreadSummary } from "@bosun/client-core";
import { canBrowseFiles } from "../files/paths.ts";
import { usePanelOpeners } from "../state/panel-openers.ts";
import { canMoveThread, isThreadMovedOrMoving } from "./MoveThread.tsx";
import { useThreadActions } from "./ThreadActions.tsx";
import { BottomSheet, StatusDot } from "./Primitives.tsx";
import { StageLevelPicker } from "./SubtaskStages.tsx";
import { RuntimeLogo } from "./RuntimeLogo.tsx";

/** The phone header of a session or project: round buttons and a title that float over the page. */
export function MobileHeader({
  onBack,
  backLabel = "返回对话列表",
  backTestId,
  children,
  trailing,
}: {
  onBack?: (() => void) | undefined;
  backLabel?: string;
  backTestId: string;
  children: React.ReactNode;
  trailing?: React.ReactNode;
}) {
  return (
    <header className="bosun-mobile-header">
      {onBack && (
        <button type="button" className="bosun-float bosun-float--round" data-testid={backTestId} aria-label={backLabel} onClick={onBack}>
          <ChevronLeft size={22} strokeWidth={1.8} />
        </button>
      )}
      <div className="bosun-mobile-header__center">{children}</div>
      <div className="bosun-mobile-header__end">{trailing}</div>
    </header>
  );
}

/** What the session is doing, in one or two words. A session at rest has no state to show. */
function threadState(source: BosunDataSource, summary: ThreadSummary) {
  const machine = source.machines().find(m => m.id === summary.location.machineId);
  if (summary.waiting.length > 0) return { tone: "warning", label: "等你处理" } as const;
  if (isMachineOffline(machine, source.connection() === "connected")) return { tone: "neutral", label: "机器离线" } as const;
  if (summary.running) return { tone: "success", label: "进行中" } as const;
  return null;
}

/** The phone header of a session. Its place and its actions are one tap away, in a sheet. */
export function ThreadMobileHeader({
  source,
  summary,
  workspaceLabel,
  onBack,
  backLabel,
  onMoveThread,
  onLinkThread,
}: {
  source: BosunDataSource;
  summary: ThreadSummary;
  workspaceLabel: string;
  onBack?: (() => void) | undefined;
  backLabel: string;
  onMoveThread?: ((threadId: string) => void) | undefined;
  onLinkThread?: (() => void) | undefined;
}) {
  const [open, setOpen] = useState(false);
  const { id, location } = summary;
  const state = threadState(source, summary);
  const fixed = isThreadMovedOrMoving(source, summary);
  const threadActions = useThreadActions();
  const { openFile, openDiff } = usePanelOpeners();
  const actions = [
    openFile && canBrowseFiles(source, summary) && {
      id: "thread-files-btn",
      label: "文件",
      icon: FolderOpen,
      run: () => openFile(id),
    },
    openDiff && {
      id: "thread-diff-btn",
      label: "改动",
      icon: FileDiff,
      run: () => openDiff(id),
    },
    source.markThreadRead && summary.unread > 0 && {
      id: "thread-mark-read-btn",
      label: "标为已读",
      icon: CheckCheck,
      run: () => void source.markThreadRead?.(id),
    },
    threadActions && source.setThreadTitle && !fixed && !summary.imported && {
      id: "thread-rename-btn",
      label: "重命名",
      icon: Pencil,
      run: () => threadActions.rename(summary),
    },
    onLinkThread && {
      id: "thread-link-btn",
      label: "关联线程",
      icon: Link2,
      run: onLinkThread,
    },
    onMoveThread && canMoveThread(source, summary) && {
      id: "thread-move-btn",
      label: "换台机器继续",
      icon: ArrowLeftRight,
      run: () => onMoveThread(id),
    },
    source.setThreadPinned && !fixed && {
      id: "thread-pin-btn",
      label: summary.pinned ? "取消置顶" : "置顶对话",
      icon: summary.pinned ? PinOff : Pin,
      run: () => void source.setThreadPinned?.(id, !summary.pinned),
    },
    source.setThreadArchived && !fixed && {
      id: "thread-archive-btn",
      label: summary.archived ? "恢复对话" : "归档对话",
      icon: summary.archived ? ArchiveRestore : Archive,
      run: () => void source.setThreadArchived?.(id, !summary.archived),
    },
    threadActions && source.deleteThread && source.canDeleteThread?.(id) && {
      id: "thread-delete-btn",
      label: "删除线程",
      icon: Trash2,
      danger: true,
      run: () => threadActions.remove(summary),
    },
  ].filter(a => !!a);
  const facts = [
    { label: "机器", value: location.machineName },
    { label: "项目", value: location.project },
    { label: "分支", value: location.branch, mono: true },
    { label: "工作区", value: workspaceLabel },
    { label: "运行时", value: location.runtime },
  ].filter(f => f.value);

  return (
    <>
      <MobileHeader
        onBack={onBack}
        backLabel={backLabel}
        backTestId="thread-back-btn"
        trailing={
          <button
            type="button"
            className="bosun-float bosun-float--round"
            data-testid="thread-more-btn"
            aria-label="更多操作"
            aria-haspopup="dialog"
            onClick={() => setOpen(true)}
          >
            <Ellipsis size={20} strokeWidth={1.8} />
          </button>
        }
      >
        <button
          type="button"
          className="bosun-float bosun-mobile-header__title"
          data-testid="thread-title-btn"
          aria-haspopup="dialog"
          onClick={() => setOpen(true)}
        >
          <span className="bosun-mobile-header__name">
            <h1 className="truncate">{summary.title}</h1>
            <ChevronDown size={14} strokeWidth={1.8} aria-hidden="true" />
          </span>
          <span className="bosun-mobile-header__sub">
            {state && (
              <span className="bosun-mobile-header__state">
                <StatusDot tone={state.tone} pulse={state.tone === "success"} />
                {state.label}
              </span>
            )}
            <span className="bosun-mobile-header__project">
              <Folder size={12} strokeWidth={1.8} aria-hidden="true" />
              <span className="truncate">{location.project}</span>
            </span>
            <RuntimeLogo runtime={location.runtime} size={12} />
            <Lock size={12} strokeWidth={1.8} aria-label="端到端加密" />
          </span>
        </button>
      </MobileHeader>

      <BottomSheet open={open} title={summary.title} onClose={() => setOpen(false)} testId="thread-menu">
        <dl className="bosun-thread-facts">
          {facts.map(f => (
            <div key={f.label}>
              <dt>{f.label}</dt>
              <dd className={f.mono ? "mono" : undefined}>{f.value}</dd>
            </div>
          ))}
        </dl>
        {!fixed && source.stageLevel?.(id) && (
          <section className="bosun-thread-stages">
            <h3>分阶段的子任务</h3>
            <StageLevelPicker source={source} threadId={id} />
          </section>
        )}
        {actions.length > 0 && (
          <div className="bosun-thread-actions">
            {actions.map(({ id: testId, label, icon: Icon, run, ...action }) => (
              <button
                key={testId}
                type="button"
                data-testid={testId}
                data-danger={"danger" in action || undefined}
                onClick={() => {
                  setOpen(false);
                  run();
                }}
              >
                <Icon size={18} strokeWidth={1.8} aria-hidden="true" />
                {label}
              </button>
            ))}
          </div>
        )}
      </BottomSheet>
    </>
  );
}
