import { useId, useMemo, useState, type ReactNode } from "react";
import {
  stageAsks, type BosunDataSource, type StageLevel, type SubtaskIntegration, type SubtaskIntegrationDecision, type SubtaskIntegrationState,
  type SubtaskItem, type ThreadId,
} from "@bosun/client-core";
import { useKept } from "../state/kept.ts";
import { CardError, errorText, useSettled, type CardTone } from "./cards/Card.tsx";
import { Icon } from "./Icon.tsx";
import { Button } from "./kit.tsx";
import { FileDiff } from "./WorkspaceChanges.tsx";
import "../styles/subtask-stages.css";

/** The files that are listed before 显示全部. */
const FILES = 5;

const LOOK: Readonly<Record<SubtaskIntegrationState, { label: string; tone: CardTone }>> = {
  working: { label: "完成后合并", tone: "neutral" },
  uncommitted: { label: "有未提交的改动", tone: "warning" },
  conflict: { label: "有冲突", tone: "danger" },
  reviewing: { label: "检查中", tone: "info" },
  changes: { label: "检查没通过", tone: "warning" },
  stale: { label: "需要重新检查", tone: "warning" },
  returned: { label: "已退回", tone: "muted" },
  confirm: { label: "等你合并", tone: "warning" },
  queued: { label: "等待合并", tone: "info" },
  merged: { label: "已合并", tone: "success" },
  unavailable: { label: "无法合并", tone: "danger" },
};

/** Where the commits of a subtask stand, once there is something to say that its own state does not say. */
export function stageLook(task: SubtaskItem): { label: string; tone: CardTone } | undefined {
  if (stageAsks(task) === "start") return { label: "等你开始", tone: "warning" };
  if (!task.integration || task.integration.state === "working") return undefined;
  if (task.integration.state === "merged" && task.integration.reason === "no_changes") return { label: "没有新提交", tone: "muted" };
  return LOOK[task.integration.state];
}

const branchOf = (ref: string) => ref.replace(/^refs\/heads\//, "");

/** What happens next, and who does it. */
function explain({ state, reason, review }: SubtaskIntegration): string | undefined {
  switch (state) {
    case "working": return "子任务完成后，提交会合并进会话的分支。";
    case "uncommitted": return "子任务有改动还没提交，提交后才能合并。已告诉会话的智能体。";
    case "conflict": return "和会话的分支有冲突，什么都没有合并。已告诉会话的智能体。";
    case "reviewing": return "检查通过后才能合并。";
    case "changes": return review?.verdict ? "检查要求修改，改好并重新检查后才能合并。" : "检查结束了，但没有给出结论，需要重新检查。";
    case "stale": return "检查之后又有了新的提交，需要重新检查。";
    case "returned": return "已把原因发给子任务，等它提交新的改动。";
    case "confirm": return undefined;
    case "queued": return reason === "target_dirty" ? "会话的工作区里有未提交的改动，处理后会自动合并。" : reason === "parent_busy" ? "会话这一轮结束后自动合并。" : "马上合并。";
    case "merged": return reason === "no_changes" ? "会话的分支里已经有它的全部提交，没有要合并的改动。" : undefined;
    case "unavailable": return reason === "no_commits" ? "读不到子任务的提交。" : reason === "unrelated_history" ? "子任务的提交和会话的分支没有共同的历史。" : "现在不能合并它的提交。";
  }
}

const Counts = ({ added, removed }: { added: number; removed: number }) => (
  <span className="stage__counts tabular"><span className="work-counts--added">+{added}</span> <span className="work-counts--removed">−{removed}</span></span>
);

/** One changed file. It opens to the lines that would be merged, which the worktree of the subtask has. */
function ChangedFile({ source, child, base, head, path, added, removed, conflicts, blocked }: {
  source: BosunDataSource; child: ThreadId | undefined; base: string | undefined; head: string | undefined; path: string; added: number; removed: number; conflicts: boolean; blocked: boolean;
}) {
  const [open, setOpen] = useState(false);
  const file = useMemo(() => ({ path, kind: "update" as const }), [path]);
  const counts = <>{conflicts && <span className="stage__conflict">{blocked ? "挡住了合并" : "有冲突"}</span>}<Counts added={added} removed={removed} /></>;
  if (!child || !base || !source.workspaceDiff) {
    return <li><span className="stage__file"><span className="stage__path truncate" title={path}><bdi>{path}</bdi></span>{counts}</span></li>;
  }
  return (
    <li>
      <button type="button" className="stage__file" data-testid={`stage-file:${path}`} aria-expanded={open} title={path} onClick={() => setOpen(on => !on)}>
        <Icon name={open ? "chevron-down" : "chevron-right"} size={14} />
        <span className="stage__path truncate"><bdi>{path}</bdi></span>
        {counts}
      </button>
      {open && <div className="stage__diff"><FileDiff key={head} source={source} threadId={child} file={file} base={base} layout="unified" /></div>}
    </li>
  );
}

function Files({ task, integration, source }: { task: SubtaskItem; integration: SubtaskIntegration; source: BosunDataSource }) {
  const [all, setAll] = useState(false);
  const { files = [], added = 0, removed = 0, base, head, conflicts = [] } = integration;
  const count = integration.fileCount ?? files.length;
  if (count === 0) return null;
  const shown = all ? files : files.slice(0, FILES);
  return (
    <div className="stage__files" data-testid={`stage-files:${task.id}`}>
      <div className="stage__line">
        <span className="stage__grow">{count} 个文件</span>
        <Counts added={added} removed={removed} />
      </div>
      <ul>
        {shown.map(file => <ChangedFile key={file.path} source={source} child={task.childThreadId} base={base} head={head} conflicts={conflicts.includes(file.path)} blocked={integration.reason === "target_dirty"} {...file} />)}
      </ul>
      {files.length > FILES && <button type="button" className="ask__plain" aria-expanded={all} onClick={() => setAll(on => !on)}>{all ? "收起" : `显示全部 ${files.length} 个`}</button>}
      {(all || files.length <= FILES) && count > files.length && <small>另外 {count - files.length} 个文件没有列出。</small>}
    </div>
  );
}

function Review({ task, integration: { review }, title }: { task: SubtaskItem; integration: SubtaskIntegration; title: string | undefined }) {
  if (!review) return null;
  const said = review.verdict === "pass" ? "检查通过" : review.verdict === "changes" ? "检查要求修改" : "还没有检查结论";
  return (
    <div className="stage__review" data-testid={`stage-review:${task.id}`} data-verdict={review.verdict}>
      <p className="stage__line">
        <Icon name={review.verdict === "pass" ? "circle-check" : review.verdict === "changes" ? "alert" : "clock"} size={14} />
        <span className="stage__grow">{said}{title && <span className="stage__quiet"> · {title}</span>}</span>
      </p>
      {review.summary && <p>{review.summary}</p>}
      {review.findings && review.findings.length > 0 && <ul>{review.findings.map((finding, index) => <li key={index}>{finding}</li>)}</ul>}
    </div>
  );
}

/** How the commits of a subtask get into the branch of its thread, and what the person decides about that. */
export function SubtaskStage({ task, siblings, source, inPanel = false, actions }: {
  task: SubtaskItem;
  /** Every subtask of the thread. */
  siblings: readonly SubtaskItem[];
  source: BosunDataSource;
  /** It stands under a heading that already says its state. */
  inPanel?: boolean;
  /** More buttons for the row of the decision. */
  actions?: ReactNode;
}) {
  const { id, integration } = task;
  const wait = stageAsks(task);
  const [reason, setReason] = useKept(`stage:${id}:reason`, "");
  const [returning, setReturning] = useKept(`stage:${id}:returning`, false);
  const [sending, setSending] = useState<SubtaskIntegrationDecision["action"]>();
  const [error, setError] = useState<string>();
  // What a press is about. When it changes, the buttons rest until the person could have read the new state.
  const about = `${task.attemptId ?? ""}|${wait ?? ""}|${integration?.head ?? ""}|${integration?.target ?? ""}`;
  const settled = useSettled(about);
  const field = useId();
  if (!wait && !integration) return null;

  const decides = source.integrateSubtask !== undefined && source.connection() === "connected";
  const locked = sending !== undefined || !settled;
  const words = reason.trim();
  const decide = async (decision: SubtaskIntegrationDecision) => {
    if (locked) return;
    setSending(decision.action);
    setError(undefined);
    try {
      await source.integrateSubtask!(id, decision);
      setReturning(false);
      setReason("");
    } catch (failure) {
      setError(errorText(failure));
    }
    setSending(undefined);
  };

  const look = stageLook(task);
  const said = wait === "start" ? "前面的阶段已经就绪。你开始后，它才会运行。" : integration && explain(integration);
  // The list of files marks the others.
  const unlisted = integration?.conflicts?.filter(path => !integration.files?.slice(0, FILES).some(file => file.path === path)) ?? [];
  const target = integration?.target && branchOf(integration.target);
  return (
    <section className="stage" data-testid={`stage:${id}`} data-state={wait === "start" ? "held" : integration?.state} aria-label={`合并：${look?.label ?? "完成后合并"}`}>
      {(target || !inPanel) && integration && (
        <div className="stage__line">
          <Icon name="branch" size={14} />
          <span className="stage__grow stage__target">
            {integration.state === "merged" ? "已合并进" : "合并进"} {target ? <code title={target}>{target}</code> : "会话的分支"}
          </span>
          {!inPanel && look && !wait && <span className="ask__badge" data-tone={look.tone} data-testid={`stage-state:${id}`}>{look.label}</span>}
        </div>
      )}
      {said && <p>{said}</p>}
      {unlisted.length > 0 && (
        <ul className="stage__conflicts" aria-label={integration?.reason === "target_dirty" ? "挡住合并的文件" : "有冲突的文件"}>{unlisted.map(path => <li key={path}>{path}</li>)}</ul>
      )}
      {integration && <Review task={task} integration={integration} title={siblings.find(other => other.id === integration.review?.task)?.title} />}
      {integration && <Files source={source} task={task} integration={integration} />}
      {wait === "merge" && decides && (returning ? (
        <form className="stage__return" onSubmit={event => { event.preventDefault(); if (words) void decide({ action: "return", reason: words }); }}>
          <label htmlFor={field}>退回原因</label>
          <textarea id={field} data-testid={`stage-reason:${id}`} rows={3} maxLength={4000} placeholder="要改什么？会原样发给子任务" value={reason} disabled={sending !== undefined} autoFocus onChange={event => setReason(event.target.value)} />
          <div className="ask__row">
            <Button testId={`stage-return-send:${id}`} label="退回" busyLabel="正在退回…" variant="primary" submit busy={sending === "return"} disabled={locked || !words} />
            <Button testId={`stage-return-cancel:${id}`} label="取消" variant="tertiary" disabled={sending !== undefined} onClick={() => setReturning(false)} />
          </div>
        </form>
      ) : (
        <div className="ask__row">
          <Button testId={`stage-merge:${id}`} label="合并" busyLabel="正在合并…" variant="primary" busy={sending === "merge"} disabled={locked} onClick={() => decide({ action: "merge" })} />
          <Button testId={`stage-return:${id}`} label="退回" variant="secondary" disabled={locked} onClick={() => setReturning(true)} />
          {actions}
        </div>
      ))}
      {wait === "start" && decides && (
        <div className="ask__row"><Button testId={`stage-start:${id}`} label="开始" busyLabel="正在开始…" variant="primary" busy={sending === "start"} disabled={locked} onClick={() => decide({ action: "start" })} />{actions}</div>
      )}
      {error && <CardError testId={`stage-error:${id}`}>{error}</CardError>}
    </section>
  );
}

const LEVELS: readonly { id: StageLevel; label: string; note: string }[] = [
  { id: "each", label: "每个阶段都确认", note: "开始前和合并前都等你确认。" },
  { id: "merge", label: "合并前确认", note: "自动开始，合并前等你确认。" },
  { id: "auto", label: "自动合并", note: "没有冲突、检查通过就直接合并，不再问你。没有安排检查的，完成后就合并。" },
];

/** When the machine asks about the stages of a thread. Draws nothing where its machine cannot merge them. */
export function StageLevelPicker({ source, threadId }: { source: BosunDataSource; threadId: ThreadId }) {
  const level = source.stageLevel?.(threadId);
  const [sending, setSending] = useState<StageLevel>();
  const [error, setError] = useState<string>();
  if (!level || !source.setStageLevel) return null;
  const disabled = sending !== undefined || source.connection() !== "connected";
  const pick = async (next: StageLevel) => {
    if (next === level || disabled) return;
    setSending(next);
    setError(undefined);
    try {
      await source.setStageLevel!(threadId, next);
    } catch (failure) {
      setError(errorText(failure));
    }
    setSending(undefined);
  };
  return (
    <div className="stage-level" data-testid="stage-level">
      <div role="radiogroup" aria-label="子任务分阶段时">
        {LEVELS.map(({ id, label, note }) => (
          <label key={id} data-checked={(sending ?? level) === id || undefined}>
            <input type="radio" name={`stage-level:${threadId}`} data-testid={`stage-level:${id}`} checked={(sending ?? level) === id} disabled={disabled} onChange={() => void pick(id)} />
            <span><b>{label}</b><small>{note}</small></span>
          </label>
        ))}
      </div>
      {error && <CardError testId="stage-level-error">{error}</CardError>}
    </div>
  );
}
