import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  formatRelativeTime,
  messageTimeParts,
  pullRequestsOpenedIn,
  WORK_TASK_STATUS_LABEL,
  type BosunDataSource,
  type PlanReviewItem,
  type StepListItem,
  type ThreadId,
  type ThreadSnapshot,
  type WorkTask,
  type WorkTaskStatus,
} from "@bosun/client-core";
import { useKept } from "../state/kept.ts";
import { MATTER_FACE, matterOutcome, mattersOf, matterTitle, type Matter } from "../state/matters.ts";
import { usePanelOpeners } from "../state/panel-openers.ts";
import { askedOf, QaText } from "./Answered.tsx";
import { InsideCard, MatterPlace } from "./cards/Card.tsx";
import { MatterCard, takesAnswers } from "./cards/MatterCard.tsx";
import { textOnly } from "./cards/QuestionCard.tsx";
import { Steps } from "./cards/Steps.tsx";
import { Icon } from "./Icon.tsx";
import { Button } from "./kit.tsx";
import { MarkdownBody } from "./MarkdownBody.tsx";
import { latestLine, shortTitle } from "./Messages.tsx";
import type { PanelViewProps } from "./panel-views.tsx";
import { PullRequestLink, taskMeta, taskOpener, useWorkTasks } from "./TaskRow.tsx";
import { TaskStatusIcon } from "./TaskStatusIcon.tsx";
import { outputsOf, TaskTree } from "./TaskTree.tsx";
import "../styles/plan-panel.css";

const HIGHLIGHT_MS = 2400;
const PAGE = 20;

function Fold({ title, count, kept, start = false, testId, children }: { title: string; count: number; kept: string; start?: boolean; testId: string; children: () => ReactNode }) {
  const [open, setOpen] = useKept(kept, start);
  return (
    <section className="plan-group" data-testid={testId}>
      <button type="button" className="plan-group__fold" aria-expanded={open} onClick={() => setOpen(!open)}>
        {title} · {count}<Icon name="chevron-right" size={14} />
      </button>
      {open && children()}
    </section>
  );
}

/** One thing that the person decides. Closing it only folds it: it still waits, and what was typed stays. */
function MatterRow({ source, snapshot, item, open, highlighted, keys, onToggle }: {
  source: BosunDataSource;
  snapshot: ThreadSnapshot;
  item: Matter;
  open: boolean;
  highlighted: boolean;
  keys: boolean;
  onToggle: () => void;
}) {
  const { showInChat } = usePanelOpeners();
  const { summary } = snapshot;
  const waits = item.state === "waiting" || item.state === "pending";
  const time = messageTimeParts(item.ts);
  const answered = item.kind === "question" && item.state === "answered" && item.answer;
  // A question that takes an answer here has a row of buttons, and this one stands in it.
  const inRow = item.kind === "question" && waits && takesAnswers(summary) && !textOnly(item);
  const show = showInChat && (
    <Button
      testId={`show-in-chat:${item.id}`} label={answered ? "查看完整回答" : "在对话中查看"} variant="tertiary" compact={!inRow}
      onClick={() => showInChat(summary.id, item.kind === "question" && item.answeredBy ? item.answeredBy : item.id)}
    />
  );
  return (
    <div className="plan-matter" data-testid={`plan-matter:${item.id}`} data-waiting={waits || undefined} data-open={open || undefined} data-highlight={highlighted || undefined}>
      <button type="button" className="plan-matter__head" aria-expanded={open} data-testid={`plan-matter-toggle:${item.id}`} onClick={onToggle}>
        <Icon name={MATTER_FACE[item.kind].icon} size={16} />
        <span className="plan-matter__what">
          <strong>{matterTitle(item)}</strong>
          <small title={time?.full}>{waits ? MATTER_FACE[item.kind].label : matterOutcome(item)} · {formatRelativeTime(item.ts)}</small>
        </span>
        <Icon name="chevron-right" size={14} className="plan-matter__arrow" />
      </button>
      {open && (
        <div className="plan-matter__body">
          {answered ? <QaText {...askedOf({ questions: item.questions, answer: item.answer! }, snapshot.items.flatMap(entry => (entry.kind === "user" && entry.id === item.answeredBy ? [entry.md] : [])).at(0))} />
            : waits && !takesAnswers(summary) ? <p className="ask__small">这个会话已经不在这里继续，不能再处理。</p>
            : <MatterPlace.Provider value={{ panel: true, aside: inRow && show ? <span className="plan-matter__aside">{show}</span> : undefined }}><MatterCard source={source} summary={summary} item={item} keys={keys} /></MatterPlace.Provider>}
          {!inRow && show}
        </div>
      )}
    </div>
  );
}

/** The plan that the agent works on: the newest list of steps, or the newest plan that was approved. */
function currentPlan(snapshot: ThreadSnapshot): StepListItem | PlanReviewItem | undefined {
  return snapshot.items.findLast((item): item is StepListItem | PlanReviewItem => item.kind === "step_list" || (item.kind === "plan_review" && item.state === "approved"));
}

function planSteps(plan: StepListItem | PlanReviewItem | undefined): { text: string; state?: "pending" | "running" | "done" | undefined }[] {
  if (!plan) return [];
  return plan.kind === "step_list" ? plan.steps : plan.steps.map((text, index) => ({ text, state: plan.stepStates?.[index] }));
}

function CurrentPlan({ plan, threadId }: { plan: StepListItem | PlanReviewItem; threadId: ThreadId }) {
  const { showInChat } = usePanelOpeners();
  const steps = planSteps(plan);
  const markdown = plan.kind === "step_list" ? plan.md : steps.length === 0 ? plan.markdown : undefined;
  const known = steps.some(step => step.state);
  return (
    <section className="plan-group" data-testid="plan-current">
      <h3>当前计划{known && <span className="tabular">{steps.filter(step => step.state === "done").length} / {steps.length}</span>}</h3>
      {plan.kind === "plan_review" && <p className="plan-title">{plan.title}</p>}
      {markdown && <MarkdownBody markdown={markdown} size="card" />}
      {steps.length > 0 && <Steps steps={steps} active={plan.kind !== "step_list" || plan.active === true} />}
      {showInChat && <Button label="在对话中查看" variant="tertiary" compact testId="show-plan-in-chat" onClick={() => showInChat(threadId, plan.id)} />}
    </section>
  );
}

/** What needs the person is first, and what did not start is last. */
const GROUPS: readonly WorkTaskStatus[] = ["needs_you", "running", "review", "todo"];
const STAGES: readonly WorkTaskStatus[] = ["todo", "running", "review", "done"];
const isOver = ({ status }: WorkTask) => status === "done" || status === "ended";

type TaskOpeners = Pick<PanelViewProps<"plan">, "onOpenSubtask" | "onOpenArtifact"> & {
  /** Set in the list of subtasks: a press on one opens its session, and the ones that have a tab are marked. */
  openTabs?: readonly string[];
};

function TaskItem({ task, source, open, onToggle, onOpenSubtask, onOpenArtifact, openTabs }: { task: WorkTask; source: BosunDataSource; open: boolean; onToggle: () => void } & TaskOpeners) {
  const { openThread } = usePanelOpeners();
  const says = latestLine(task.note ?? task.latest ?? "") || WORK_TASK_STATUS_LABEL[task.status];
  const session = task.subtask ? task.subtask.childThreadId : task.ticket || task.incoming ? undefined : task.threadId;
  const { subtask } = task;
  const beside = openTabs?.includes(`child:${subtask?.childThreadId}`);
  const press = openTabs && subtask
    ? { "data-testid": `split-subtask-open:${task.id}`, "aria-current": beside || undefined, onClick: () => onOpenSubtask?.(subtask.parentThreadId, subtask) }
    : { "aria-expanded": open, onClick: onToggle };
  return (
    <div className="plan-task" data-open={open || undefined} data-testid={`plan-task:${task.id}`}>
      <button type="button" className="plan-task__head" {...press}>
        <TaskStatusIcon status={task.status} size={16} />
        <span className="plan-task__what">
          <strong title={task.title}>{shortTitle(task.title)}</strong>
          <small className="truncate">{says}</small>
        </span>
        <time className="tabular">{formatRelativeTime(task.updatedAt)}</time>
      </button>
      <TaskTree
        pullRequests={task.pullRequests} files={outputsOf(source, session)} threadId={task.threadId}
        onOpenFile={onOpenArtifact && session ? id => onOpenArtifact(session, id) : undefined}
      />
      {open && (
        <div className="plan-task__body">
          {shortTitle(task.title) !== task.title && <p>{task.title}</p>}
          {STAGES.includes(task.status) && (
            <ol className="plan-stages" aria-label={`现在：${WORK_TASK_STATUS_LABEL[task.status]}`}>
              {STAGES.map(stage => <li key={stage} aria-current={stage === task.status ? "step" : undefined}>{WORK_TASK_STATUS_LABEL[stage]}</li>)}
            </ol>
          )}
          {task.note && task.latest && <p>{task.latest}</p>}
          <p className="ask__small">{taskMeta(task, false, false)}</p>
          {openThread && !task.ticket && !task.incoming && <Button testId={`plan-task-open:${task.id}`} label="打开会话" variant="tertiary" compact onClick={taskOpener(task, openThread, onOpenSubtask)} />}
        </div>
      )}
    </div>
  );
}

function TaskGroup({ tasks, ...openers }: { tasks: readonly WorkTask[]; source: BosunDataSource } & TaskOpeners) {
  const [open, setOpen] = useState<string>();
  const [shown, setShown] = useState(PAGE);
  return (
    <>
      {tasks.slice(0, shown).map(task => <TaskItem key={task.id} task={task} open={open === task.id} onToggle={() => setOpen(open === task.id ? undefined : task.id)} {...openers} />)}
      {tasks.length > shown && <Button label={`再显示 ${Math.min(PAGE, tasks.length - shown)} 个`} variant="tertiary" compact onClick={() => setShown(shown + PAGE)} />}
    </>
  );
}

/** What waits for the person first, then what the agents of this thread do and did. */
export function PlanPanel(props: PanelViewProps<"plan">) {
  return props.source ? <Plan {...props} source={props.source} /> : null;
}

function Plan({ source, snapshot, tab, onOpenSubtask, onOpenArtifact }: PanelViewProps<"plan"> & { source: BosunDataSource }) {
  const { summary } = snapshot;
  const { open: waiting, handled } = mattersOf(snapshot.items);
  const [picked, setPicked] = useKept<Record<string, boolean>>(`plan-panel:${summary.id}`, {});
  const [highlighted, setHighlighted] = useState<string>();
  const body = useRef<HTMLDivElement>(null);
  const decidedKey = `plan-decided:${summary.id}`;
  const [, setDecidedOpen] = useKept(decidedKey, false);
  const latest = useRef({ picked, handled });
  latest.current = { picked, handled };
  useEffect(() => {
    const { itemId } = tab;
    if (!itemId) return;
    setPicked({ ...latest.current.picked, [itemId]: true });
    if (latest.current.handled.some(item => item.id === itemId)) setDecidedOpen(true);
    setHighlighted(itemId);
    const frame = requestAnimationFrame(() => body.current?.querySelector(`[data-testid="plan-matter:${CSS.escape(itemId)}"]`)?.scrollIntoView?.({ block: "start", behavior: "smooth" }));
    const timer = setTimeout(() => setHighlighted(undefined), HIGHLIGHT_MS);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [tab]);

  const mine = useWorkTasks(source).filter(task => task.subtask ? task.subtask.parentThreadId === summary.id
    : task.ticket ? task.threadId === summary.id
    : source.threads().find(thread => thread.id === task.threadId)?.homeThreadId === summary.id);
  const active = mine.filter(task => !isOver(task));
  const over = mine.filter(isOver);
  /** They stand above with what they ask. */
  const listed = new Set(waiting.map(item => item.id));
  const plan = currentPlan(snapshot);
  const steps = planSteps(plan).filter(step => step.state);
  const total = steps.length + mine.length;
  const done = steps.filter(step => step.state === "done").length + over.length;
  const pullRequests = pullRequestsOpenedIn(snapshot);
  const openers = { source, ...(onOpenSubtask ? { onOpenSubtask } : {}), ...(onOpenArtifact ? { onOpenArtifact } : {}) };
  const openOf = (item: Matter, start: boolean) => picked[item.id] ?? start;
  // One is open from the start: the one that was asked for, or the first.
  const lead = waiting.find(item => item.id === tab.itemId) ?? waiting[0];
  // The number keys belong to one question: the one that was asked for, or the first that is open.
  const openQuestions = waiting.filter(item => item.kind === "question" && openOf(item, item === lead));
  const keyed = openQuestions.find(item => item.id === tab.itemId) ?? openQuestions[0];
  const row = (item: Matter, start: boolean) => (
    <MatterRow
      key={item.id} source={source} snapshot={snapshot} item={item} open={openOf(item, start)} highlighted={highlighted === item.id} keys={item === keyed}
      onToggle={() => setPicked({ ...picked, [item.id]: !openOf(item, start) })}
    />
  );
  const empty = waiting.length + handled.length + mine.length + pullRequests.length === 0 && !plan;
  return (
    <MatterPlace.Provider value={{ panel: true }}>
      <InsideCard.Provider value>
        <div ref={body} className="bosun-split-pane__body plan-panel" data-testid="plan-panel">
          {total > 0 && <p className="plan-panel__sum" data-testid="plan-sum">已完成 {done} / {total}</p>}
          {waiting.length > 0 && (
            <section className="plan-group plan-group--waiting" data-testid="plan-waiting">
              <h3>需要你<span className="tabular">{waiting.length}</span></h3>
              {waiting.map(item => row(item, item === lead))}
            </section>
          )}
          {plan && <CurrentPlan plan={plan} threadId={summary.id} />}
          {GROUPS.map(status => {
            const tasks = active.filter(task => task.status === status && !(listed.has(task.id) && task.pullRequests.length === 0));
            return tasks.length > 0 && <Fold key={`${status}:${summary.id}`} title={WORK_TASK_STATUS_LABEL[status]} count={tasks.length} kept={`plan-${status}:${summary.id}`} start testId={`plan-tasks:${status}`}>{() => <TaskGroup tasks={tasks} {...openers} />}</Fold>;
          })}
          {pullRequests.length > 0 && (
            <section className="plan-group" data-testid="plan-prs">
              <h3>PR<span className="tabular">{pullRequests.length}</span></h3>
              <div className="plan-prs">
                {pullRequests.map(pr => <div key={pr.url} className="plan-pr"><PullRequestLink pr={pr} threadId={summary.id} />{pr.title && <span className="truncate">{pr.title}</span>}</div>)}
              </div>
            </section>
          )}
          {handled.length > 0 && <Fold key={`decided:${summary.id}`} title="已决定" count={handled.length} kept={decidedKey} testId="plan-decided">{() => <Decided items={handled} row={item => row(item, false)} target={tab.itemId} />}</Fold>}
          {over.length > 0 && <Fold key={`done:${summary.id}`} title="已结束" count={over.length} kept={`plan-done:${summary.id}`} testId="plan-done">{() => <TaskGroup tasks={over} {...openers} />}</Fold>}
          {empty && <p className="plan-panel__empty">这个会话还没有计划、任务或需要你处理的事项。</p>}
        </div>
      </InsideCard.Provider>
    </MatterPlace.Provider>
  );
}

/** Only the subtasks of the thread, by state. */
export function SubtasksPanel({ source, ...props }: PanelViewProps<"subtasks">) {
  return source ? <Subtasks {...props} source={source} /> : null;
}

function Subtasks({ source, snapshot, openTabs, onOpenSubtask, onOpenArtifact }: PanelViewProps<"subtasks"> & { source: BosunDataSource }) {
  const { id } = snapshot.summary;
  const mine = useWorkTasks(source).filter(task => task.subtask?.parentThreadId === id);
  const openers = { source, openTabs, ...(onOpenSubtask ? { onOpenSubtask } : {}), ...(onOpenArtifact ? { onOpenArtifact } : {}) };
  return (
    <div className="bosun-split-pane__body plan-panel" data-testid="subtasks-panel">
      {[...GROUPS, "done", "ended"].map(status => {
        const tasks = mine.filter(task => task.status === status);
        return tasks.length > 0 && <Fold key={status} title={WORK_TASK_STATUS_LABEL[status as WorkTaskStatus]} count={tasks.length} kept={`subtasks-${status}:${id}`} start testId={`subtasks:${status}`}>{() => <TaskGroup tasks={tasks} {...openers} />}</Fold>;
      })}
      {mine.length === 0 && <p className="plan-panel__empty">这个会话还没有子任务。</p>}
    </div>
  );
}

/** The newest first, a page at a time. */
function Decided({ items, row, target }: { items: readonly Matter[]; row: (item: Matter) => ReactNode; target: string | undefined }) {
  const newest = [...items].reverse();
  const [shown, setShown] = useState(PAGE);
  const all = Math.max(shown, newest.findIndex(item => item.id === target) + 1);
  return (
    <>
      {newest.slice(0, all).map(row)}
      {newest.length > all && <Button label={`再显示 ${Math.min(PAGE, newest.length - all)} 项`} variant="tertiary" compact onClick={() => setShown(all + PAGE)} />}
    </>
  );
}
