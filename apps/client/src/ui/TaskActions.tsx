// What a person can do about one task card: the actions of a 任务 row, shared by the list (ui/TaskBoard) and the 编排图
// (ui/OrchestrationMap), so both offer exactly the same thing through the same store commands.
// 停止 / 取消 / 重新打开 are the subtask card's signed commands (`store.subtaskControls`, `store.runSubtaskControl`): drawn only
// when they exist, and they change nothing here until the writer's verified record does. 重试 is the card's too (./SubtaskRetry):
// it asks for the same confirmation before anything is signed.
// A card that waits for you can be handled here with the same signed commands and the same review as where they are made
// otherwise: a waiting inbox request is accepted or declined once (the inbox's `task_decide`, never `remember`), and a child's
// tool approval is approved once or declined with the subtask card's own review (the approval shown in full, the dwell and the
// press guard: `createSubtaskApprovalReview`). A question or a plan is answered in its thread: one button to it.
import { PausedSubtaskControls } from "./PausedActions";
import { computed, signal, Text, View } from "nsh";
import { currentIncomingTask, incomingReviewKey, type IncomingTask, type TaskDecision } from "../data/incoming-tasks";
import { taskActionProgress, type SubtaskControl } from "../data/subtask-actions";
import { hasSubtaskFilePatch } from "../data/subtask-records";
import type { TaskCard } from "../data/task-board";
import type { SubtaskSummary, ThreadId } from "../data/types";
import { projectLabel } from "../projects/label";
import { createCommandLock } from "./cards/commandLock";
import { decisionGuard } from "./decisionGuard";
import { offerMetaLine, offerNotes } from "./incomingTasksModel";
import type { Store } from "../store";
import { Badge, Button } from "./kit";
import { createLoadPhase } from "./loadState";
import { approvalKey, createSubtaskApprovalReview, SubtaskApprovalToolView } from "./SubtaskCard";
import { SubtaskApprovalLink, SubtaskRetryControl } from "./SubtaskRetry";
import { incomingProfileView } from "../data/native-profiles";

/** A stable test and accessibility handle for a card. */
export const taskRowId = (card: TaskCard) => {
  if (!card.parent) return `incoming:${card.task}`;
  return card.task === undefined ? `${card.parent.threadId}:item:${card.parent.itemId}` : `${card.parent.threadId}:${card.task}`;
};

/** An inbox can be ahead of its parent. Keep that older card out of this attempt's commands. */
function currentParent(card: TaskCard) {
  const parent = card.parent;
  return parent?.subtask.attempt === card.attempt ? parent : undefined;
}

/** Opens the parent card or its verified child; an intake receipt alone opens the inbox. */
export function openTaskCard(s: Store, c: TaskCard) {
  const parent = currentParent(c);
  if (parent) void s.revealMatch({ threadId: parent.threadId, itemId: parent.itemId, snippet: "" });
  else if (c.childThreadId) void s.select(c.childThreadId);
  else if (c.incoming) s.openMachines();
}

function taskChildToOpen(card: TaskCard): ThreadId | undefined {
  if (card.childThreadId) return card.childThreadId;
  const task = currentParent(card)?.subtask;
  if (task && card.state === task.state
      && (task.state === "running" || task.state === "done" || task.state === "failed")) return task.childThreadId;
}

/** Opens the task's card in its parent thread, then its verified child thread beside it. */
export async function openTaskChild(s: Store, c: TaskCard) {
  const child = taskChildToOpen(c);
  if (!child) return;
  const parent = currentParent(c);
  if (!parent) {
    await s.select(child);
    return;
  }
  await s.revealMatch({ threadId: parent.threadId, itemId: parent.itemId, snippet: "" });
  await s.openSubtaskTab(parent.threadId, parent.itemId, child);
}

/**
 * The row's actions for one card: its offline mark, 打开子会话, the signed controls and their error, 重试, the profile approval
 * link and the decisions. `open` is what 去回复 / 去审阅计划 do (open the parent thread at the card). `after` runs after a
 * press of 打开子会话 or a control (a view that keeps the focus elsewhere takes it back there); never after a decision, whose
 * review keeps its own focus.
 */
export function TaskActions(props: { card: () => TaskCard; store: Store; now: () => number; open: () => void; after?: () => void }) {
  const s = props.store;
  const card = props.card;
  const id = () => taskRowId(card());
  const machine = () => s.machineLabel(card().machineId);
  const parent = () => currentParent(card());
  const controls = (): SubtaskControl[] => {
    const current = parent();
    return current ? s.subtaskControls(current.threadId, current.subtask) : [];
  };
  const press = () => {
    const current = parent();
    return current ? s.subtaskPress(current.threadId, current.subtask) : undefined;
  };
  const held = () => press()?.phase === "busy" || press()?.phase === "applied";
  const shownControls = () => press()?.phase === "failed" && press()?.retry === false ? [] : controls();
  /** What this card lets you do about a card that waits for you, where the signed command exists and the session can send it. */
  const decision = (): "offer" | "approval" | "question" | null => {
    const c = card();
    if (!c.needsYou || s.source.readOnly || s.connection() !== "connected") return null;
    if (c.offer === "waiting" && c.incoming && s.incomingTasks) return "offer";
    const current = parent();
    if (!current || c.state === null) return null;
    if (c.state === "waiting_input") return "question";
    if (c.state === "waiting_approval" && s.taskBoardApprovalReady(current.threadId)) return "approval";
    return null;
  };
  return (
    <>
      <If when={card().targetOffline || taskChildToOpen(card()) || shownControls().length > 0 || press()?.phase === "failed"}>
        <View class="gap-1">
          <View class="flex-row flex-wrap items-center gap-2">
            <If when={card().targetOffline}>
              <Badge testID={`task-offline:${id()}`} text={`${machine()} 离线`} tone="muted" />
            </If>
            <View class="flex-1" />
            <If when={taskChildToOpen(card())}>
              <Button testID={`task-child:${id()}`} label="打开子会话" variant="tertiary" compact
                onPress={() => void openTaskChild(s, card()).then(() => props.after?.())} />
            </If>
            <Each of={shownControls()} key={(control) => control.action}>
              {(control) => <Button testID={`task-${control().action}:${id()}`} variant="secondary" compact
                label={held() ? taskActionProgress[control().action] : control().label} disabled={held()}
                onPress={() => {
                  const current = parent();
                  if (current) void s.runSubtaskControl(current.threadId, current.subtask, control().action);
                  props.after?.();
                }} />}
            </Each>
          </View>
          <If when={press()?.phase === "failed" ? press()?.message : undefined}>
            {(message) => <Text testID={`task-command-error:${id()}`} class="text-xs text-danger">{message()}</Text>}
          </If>
        </View>
      </If>
      <If when={parent()}>
        {(current) => <>
          <SubtaskRetryControl store={s} parent={() => current().threadId} subtask={() => current().subtask} compact />
          <SubtaskApprovalLink store={s} parent={() => current().threadId} subtask={() => current().subtask} compact />
          <PausedSubtaskControls store={s} parent={() => current().threadId} item={() => current().subtask.id}
            state={() => current().subtask.state} />
        </>}
      </If>
      <If when={decision() === "offer" ? card().incoming : undefined}>
        {(request) => (
          <Each of={[request()]} key={(r) => incomingReviewKey(r)}>
            {(r) => <OfferDecision id={id()} request={r()} runtime={card().runtime} store={s} now={props.now} />}
          </Each>
        )}
      </If>
      <If when={decision() === "approval" ? parent() : undefined}>
        {(current) => (
          <Each of={[current()]} key={parentDecisionKey}>
            {(p) => {
              const key = parentDecisionKey(p());
              return <ApprovalDecision id={id()} parent={p().threadId} subtask={() => p().subtask} store={s} open={props.open}
                available={() => {
                  const latest = parent();
                  return latest !== undefined && parentDecisionKey(latest) === key && decision() === "approval";
                }} />;
            }}
          </Each>
        )}
      </If>
      <If when={decision() === "question"}>
        <View class="flex-row items-center">
          <Button testID={`task-answer:${id()}`} label="去回复" variant="secondary" compact onPress={props.open} />
        </View>
      </If>
    </>
  );
}

/** 接单 / 拒绝 on a waiting inbox request: the inbox's own decision (`incomingTasks.decide`, once, never `remember`), for the
 * exact request shown, with the inbox card's project and mode, its press guard and its words about what happened. */
function OfferDecision(props: { id: string; request: IncomingTask; runtime: string; store: Store; now: () => number }) {
  const s = props.store;
  const inbox = s.incomingTasks!;
  const request = props.request;
  const entry = computed(() => currentIncomingTask(inbox.entries(), request, props.now()));
  const ready = computed(() => !!entry() && inbox.availability(request).ready);
  const status = () => inbox.status(request);
  const sendingPhase = createLoadPhase(() => status() === "sending");
  // Scope the guard key to this card row so it never collides with IncomingBanner or Settings' IncomingTasks card.
  const decide = decisionGuard({ key: () => `task-row|${props.id}|${incomingReviewKey(request)}|${!!entry()}|${ready()}` });
  const disabled = () => decide.locked() || !ready();
  const press = (decision: TaskDecision) =>
    decide.press(decision, () => { if (ready()) void inbox.decide(request, decision, false); }, decision === "decline" ? { narrow: true } : undefined);
  const acceptPress = press("accept"), declinePress = press("decline");
  const meta = () => offerMetaLine(request, {
    projectName: projectLabel({ machineId: request.target, project: request.project, path: "" }, s.registeredProjects()),
    runtimeName: props.runtime || undefined, target: s.machine(request.target), resolved: false, pending: true, now: props.now(),
  });
  const notes = () => {
    const current = entry();
    return current ? offerNotes({
      id: `task:${props.id}`, entry: current, pending: true, ready: ready(), status: status(), slowSending: sendingPhase() === "slow",
      readOnly: s.source.readOnly === true, online: s.connection() === "connected" && s.source.connection() === "connected",
      focusValid: true, targetName: s.machineLabel(request.target), now: props.now(), machines: s.machines(),
    }) : [];
  };
  // A request that names a profile shows who asks and what the profile means on this machine before it can be accepted, once.
  const profile = () => request.profile !== undefined
    ? incomingProfileView({ source: s.machineLabel(request.source), target: s.machineLabel(request.target), profile: request.profile }) : undefined;
  return (
    <View testID={`task-offer:${props.id}`} class="gap-1.5">
      <Text testID={`task-offer-meta:${props.id}`} class="text-xs text-description">{meta()}</Text>
      <If when={profile()}>
        {(view) => (
          <View testID={`task-offer-profile:${props.id}`} class="gap-1">
            <Text class="text-xs font-medium text-title">{view().title}</Text>
            <Each of={view().statement}>{(line) => <Text class="text-xs leading-4 text-description">{`· ${line()}`}</Text>}</Each>
            <Text class="text-xs leading-4 text-subtitle">{view().footer}</Text>
          </View>
        )}
      </If>
      <View ref={decide.rowRef} onLayout={decide.onLayout} class="flex-row items-center gap-2">
        <Button testID={`task-accept:${props.id}`} label={profile()?.accept ?? "接单"} variant="secondary" compact disabled={disabled()} press={acceptPress} />
        <Button testID={`task-decline:${props.id}`} label={profile()?.decline ?? "拒绝"} variant="tertiary" compact disabled={disabled()} press={declinePress} />
      </View>
      <Each of={notes()} key={(note) => note.testID}>
        {(note) => <Text testID={note().testID} class={note().tone === "warning" ? "text-xs text-warning-fg" : "text-xs text-description"}>{note().text}</Text>}
      </Each>
    </View>
  );
}

/** 批准一次 / 拒绝 on a child's tool approval: the subtask card's review (`createSubtaskApprovalReview`) over the parent's
 * current record, the approval shown in full (`SubtaskApprovalToolView`, its command lock included) and signed through
 * `store.decideTaskBoardApproval` — the card's command, scope once. A plan review has one button to its card instead. */
function parentDecisionKey(parent: NonNullable<TaskCard["parent"]>): string {
  return JSON.stringify([parent.threadId, parent.itemId, parent.subtask.attempt]);
}

function ApprovalDecision(props: { id: string; parent: ThreadId; subtask: () => SubtaskSummary; store: Store; open: () => void;
  available: () => boolean }) {
  const s = props.store;
  const unfolded = signal(false);
  const review = createSubtaskApprovalReview({
    item: props.subtask, parent: () => props.parent, store: s, covered: () => false,
    readOnly: () => !props.available(),
    send: async (itemId, reviewed, decision) => {
      if (!props.available()) throw Object.assign(new Error("not_sent"), { code: "not_sent" });
      await s.decideTaskBoardApproval(props.parent, itemId, reviewed, decision);
    },
  });
  const tool = () => {
    const value = review.currentApproval();
    return value?.kind === "approval_request" ? value : undefined;
  };
  const plan = () => review.currentApproval()?.kind === "plan_review";
  const detailCmd = createCommandLock({
    active: () => !!tool() && !hasSubtaskFilePatch(tool()),
    text: () => tool()?.detail ?? "",
    identity: () => { const value = tool(); return value ? approvalKey(value) : props.subtask().id; },
    unfolded,
    setUnfolded: unfolded.set,
  });
  const cardId = () => `task:${props.id}`;
  return (
    <View testID={`task-approval:${props.id}`} class="gap-1.5">
      <If when={tool()}>
        {(value) => <SubtaskApprovalToolView id={cardId} value={value} detailCmd={detailCmd} detailUnfolded={unfolded}
          decide={review.decide} approvalDisabled={review.approvalDisabled} sendApproval={review.sendApproval} />}
      </If>
      <If when={plan()}>
        <View class="flex-row items-center">
          <Button testID={`task-review-plan:${props.id}`} label="去审阅计划" variant="secondary" compact onPress={props.open} />
        </View>
      </If>
      <If when={review.approvalError()}><Text testID={`task-approval-error:${props.id}`} class="text-xs text-danger">未确认审批决定。请等待子任务同步。</Text></If>
    </View>
  );
}
