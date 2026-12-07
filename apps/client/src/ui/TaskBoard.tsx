// The 任务 view: every task this client can verify, one row each, in three groups (待处理, 执行中, 已结束). The rows are
// data/task-board's cards; nothing here decides a state. A row opens its parent thread at the task's card (or the inbox, for a
// request whose parent thread is not here).
// 停止 / 取消 / 重新打开 are the subtask card's signed commands (`store.subtaskControls`, `store.runSubtaskControl`): a row draws
// them only when they exist, and they change nothing here until the writer's verified record does. 重试 is the card's too
// (./SubtaskRetry): it asks for the same confirmation before anything is signed.
// A row that waits for you can be handled here with the same signed commands and the same review as where they are made
// otherwise: a waiting inbox request is accepted or declined once (the inbox's `task_decide`, never `remember`), and a child's
// tool approval is approved once or declined with the subtask card's own review (the approval shown in full, the dwell and the
// press guard: `createSubtaskApprovalReview`). A question or a plan is answered in its thread: the row has one button to it.
import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { asGroup } from "./a11y";
import { currentIncomingTask, incomingReviewKey, type IncomingTask, type TaskDecision } from "../data/incoming-tasks";
import { pastClockText } from "../data/reset-time";
import { taskActionProgress, type SubtaskControl } from "../data/subtask-actions";
import { hasSubtaskFilePatch } from "../data/subtask-records";
import { ENDED_PAGE, nextTaskBoardChange, taskBoard, type TaskBoard as Board, type TaskCard, type TaskDot } from "../data/task-board";
import { taskResultNote } from "../data/task-result-delivery";
import type { SubtaskSummary, ThreadId } from "../data/types";
import { projectLabel } from "../projects/label";
import { createCommandLock } from "./cards/commandLock";
import { decisionGuard } from "./decisionGuard";
import { formatOfferExpiry, offerMetaLine, offerNotes } from "./incomingTasksModel";
import type { Store } from "../store";
import { Badge, Button, Dot } from "./kit";
import { createLoadPhase, SkeletonRows } from "./loadState";
import { approvalKey, createSubtaskApprovalReview, SubtaskApprovalToolView } from "./SubtaskCard";
import { SubtaskApprovalLink, SubtaskRetryControl } from "./SubtaskRetry";
import { incomingProfileView } from "../data/native-profiles";

const DOT_CLASS: Readonly<Record<TaskDot, string>> = {
  attention: "bg-warning",
  progress: "bg-info-fg",
  ok: "bg-success",
  failed: "bg-danger",
  idle: "bg-description",
  ended: "bg-fill-strong",
};

/** A clock for the view: relative words and inbox deadlines move on without a record changing. */
function useClock(ms = 30_000) {
  const now = signal(Date.now());
  effect(() => {
    const timer = setInterval(() => now.set(Date.now()), ms);
    return () => clearInterval(timer);
  });
  return now;
}

/** The board for this store at `now`: verified summaries, the inbox and the machine directory. */
export function storeTaskBoard(store: Store, now: number): Board {
  return taskBoard({ threads: store.threads(), incoming: store.incomingTasks?.entries() ?? [], machines: store.machines(), now });
}

/** The board, recomputed when its records change and again when its next deadline passes (a waiting inbox request expires),
 * by one timer set for that moment, never a polling one. `now` is read on every recompute; a reactive `now` also recomputes it. */
export function useStoreTaskBoard(store: Store, now: () => number = Date.now): () => Board {
  const deadline = signal(0);
  const board = computed(() => {
    deadline();
    return storeTaskBoard(store, now());
  });
  effect(() => {
    const at = now();
    const next = nextTaskBoardChange(board(), at);
    if (next === null) return;
    const timer = setTimeout(() => deadline.update((n) => n + 1), Math.min(Math.max(0, next - at), 2_147_483_647));
    return () => clearTimeout(timer);
  });
  return board;
}

/** A stable test and accessibility handle for a row. */
const rowId = (card: TaskCard) => {
  if (!card.parent) return `incoming:${card.task}`;
  return card.task === undefined ? `${card.parent.threadId}:item:${card.parent.itemId}` : `${card.parent.threadId}:${card.task}`;
};

export function TaskBoard(props: { store: Store; now?: () => number }) {
  const s = props.store;
  const clock = props.now ? undefined : useClock();
  // The clock only moves the relative words; the time itself is read fresh, so a deadline's recompute is never late.
  const now = () => props.now?.() ?? (clock!(), Date.now());
  const board = useStoreTaskBoard(s, now);
  // A request is decided here for itself, never under the inbox's focus on one attempt.
  s.clearIncomingFocus();
  const total = () => board().pending.length + board().active.length + board().ended.length;
  const loading = createLoadPhase(() => !s.threadsLoaded() && s.threadsLoading() && total() === 0);
  const showAllEnded = signal(false);
  const ended = () => showAllEnded() ? board().ended : board().ended.slice(0, ENDED_PAGE);
  const offline = () => s.connection() !== "connected";
  const lead = () => {
    const b = board();
    return `${b.pending.length} 个待处理，${b.active.length} 个执行中，${b.ended.length} 个已结束。`;
  };
  return (
    <View testID="task-board" class="flex-1">
      <Scroll {...asGroup} testID="task-board-scroll" accessibilityLabel="任务" class="flex-1" contentClass="items-center px-6 pb-16 pt-10">
        <View class="w-full max-w-[760px] gap-6">
          <View class="gap-1">
            <Text class="text-2xl font-medium text-title">任务</Text>
            <If when={total() > 0}>
              <Text testID="task-board-lead" class="text-sm leading-[22px] text-description">{lead()}</Text>
            </If>
          </View>
          <If when={offline()}>
            <Text testID="task-board-offline" class="text-sm text-description">已离线。显示的是上次同步的任务，重新连接后更新。</Text>
          </If>
          <If when={s.source.readOnly}>
            <Text testID="task-board-readonly" class="text-sm text-description">当前为只读，任务只能查看。</Text>
          </If>
          <If when={loading() !== "idle"} else={
            <If when={total() > 0} else={
              <View testID="task-board-empty" class="items-center px-4 py-12">
                <Text class="text-center text-sm text-description">还没有跨机器任务。</Text>
              </View>
            }>
              <Group testID="task-group-pending" title="待处理" cards={board().pending} store={s} now={now} />
              <Group testID="task-group-active" title="执行中" cards={board().active} store={s} now={now} />
              <Group testID="task-group-ended" title="已结束" cards={ended()} count={board().ended.length} store={s} now={now}>
                <If when={!showAllEnded() && board().ended.length > ENDED_PAGE}>
                  <View class="items-start px-2 pt-2">
                    <Button testID="task-group-ended-more" label={`显示更多（还有 ${board().ended.length - ENDED_PAGE} 个）`} variant="tertiary" compact onPress={() => showAllEnded.set(true)} />
                  </View>
                </If>
              </Group>
            </If>
          }>
            <SkeletonRows testID="task-board-loading" label="正在读取任务" slow={loading() === "slow"} slowText="仍在读取任务…" rows={4} />
          </If>
        </View>
      </Scroll>
    </View>
  );
}

function Group(props: { testID: string; title: string; cards: readonly TaskCard[]; count?: number; store: Store; now: () => number; children?: import("nsh").JSX.Element }) {
  const count = () => props.count ?? props.cards.length;
  return (
    <View testID={props.testID} class="gap-2">
      <View class="flex-row items-baseline gap-2 px-2">
        <Text class="text-[13px] font-medium text-subtitle">{props.title}</Text>
        <Text testID={`${props.testID}-count`} class="text-xs font-medium text-description" style={{ fontVariant: ["tabular-nums"] }}>{String(count())}</Text>
      </View>
      <If when={count() > 0} else={
        <Text testID={`${props.testID}-empty`} class="px-2 text-sm text-description">没有任务。</Text>
      }>
        <View class="overflow-hidden rounded-2xl border border-hairline bg-surface shadow-xs">
          <Each of={props.cards} key={(card) => card.key}>
            {(card, index) => <Row card={card} first={index() === 0} store={props.store} now={props.now} />}
          </Each>
        </View>
      </If>
      {props.children}
    </View>
  );
}

function Row(props: { card: () => TaskCard; first: boolean; store: Store; now: () => number }) {
  const s = props.store;
  const card = props.card;
  const id = () => rowId(card());
  const machine = () => s.machineLabel(card().machineId);
  const when = () => {
    const c = card();
    if (c.expiresAt !== undefined) return `剩余 ${formatOfferExpiry(c.expiresAt, props.now())}`;
    return c.updatedAt ? pastClockText(c.updatedAt, props.now()) : "";
  };
  const meta = () => [
    [machine(), card().runtime].filter(Boolean).join(" · "),
    card().parent ? `来自 ${card().parent!.title}` : `来自 ${s.machineLabel(card().incoming?.source ?? "")}`,
  ].join(" · ");
  /** A row opens the task's card in its parent thread; a request without its parent here opens the inbox. */
  const open = () => {
    const c = card();
    if (c.parent) void s.revealMatch({ threadId: c.parent.threadId, itemId: c.parent.itemId, snippet: "" });
    else if (c.incoming) s.openMachines();
  };
  const openChild = async () => {
    const c = card();
    if (!c.parent || !c.childThreadId) return;
    await s.revealMatch({ threadId: c.parent.threadId, itemId: c.parent.itemId, snippet: "" });
    await s.openSubtaskTab(c.parent.threadId, c.parent.itemId, c.childThreadId);
  };
  const controls = (): SubtaskControl[] => card().parent ? s.subtaskControls(card().parent!.threadId, card().parent!.subtask) : [];
  const press = () => card().parent ? s.subtaskPress(card().parent!.threadId, card().parent!.subtask) : undefined;
  const held = () => press()?.phase === "busy" || press()?.phase === "applied";
  const shownControls = () => press()?.phase === "failed" && press()?.retry === false ? [] : controls();
  const label = () => [card().title, card().label, card().targetOffline ? `${machine()} 离线` : "", meta(), when(),
    taskResultNote(card().resultDelivery)].filter(Boolean).join("，");
  /** What this row lets you do about a card that waits for you, where the signed command exists and the session can send it. */
  const decision = (): "offer" | "approval" | "question" | null => {
    const c = card();
    if (!c.needsYou || s.source.readOnly || s.connection() !== "connected") return null;
    if (c.offer === "waiting" && c.incoming && s.incomingTasks) return "offer";
    if (!c.parent || c.state === null) return null;
    if (c.state === "waiting_input") return "question";
    if (c.state === "waiting_approval" && s.taskBoardApprovalReady(c.parent.threadId)) return "approval";
    return null;
  };
  return (
    <View testID={`task-row:${id()}`} class="gap-2 px-4 py-3" classList={{ "border-t border-hairline": !props.first }}>
      <View role="link" testID={`task-open:${id()}`} accessibilityLabel={label()} onPress={open}
        class="-mx-2 -my-1 gap-1 rounded-xl px-2 py-1 hover:bg-fill-weak active:bg-fill">
        <View class="min-w-0 flex-row items-center gap-3">
          <Text class="min-w-0 flex-1 truncate text-sm font-medium text-title">{card().title}</Text>
          <View testID={`task-status:${id()}`} class="shrink-0 flex-row items-center gap-2">
            <Dot color={DOT_CLASS[card().dot]} size={6} />
            <Text class="text-xs text-body">{card().label}</Text>
          </View>
        </View>
        <View class="min-w-0 flex-row items-center gap-2">
          <Text testID={`task-meta:${id()}`} class="min-w-0 flex-1 truncate text-xs text-description">{meta()}</Text>
          <If when={when()}>{(text) => <Text class="shrink-0 text-xs text-description" style={{ fontVariant: ["tabular-nums"] }}>{text()}</Text>}</If>
        </View>
        <If when={card().latest}>
          {(latest) => <Text testID={`task-latest:${id()}`} class="min-w-0 truncate text-[13px] text-subtitle">{latest()}</Text>}
        </If>
        <If when={taskResultNote(card().resultDelivery)}>
          {(note) => <Text testID={`task-result-note:${id()}`} class="min-w-0 text-xs text-description">{note()}</Text>}
        </If>
      </View>
      <If when={card().targetOffline || card().childThreadId || shownControls().length > 0 || press()?.phase === "failed"}>
        <View class="gap-1">
          <View class="flex-row flex-wrap items-center gap-2">
            <If when={card().targetOffline}>
              <Badge testID={`task-offline:${id()}`} text={`${machine()} 离线`} tone="muted" />
            </If>
            <View class="flex-1" />
            <If when={card().childThreadId}>
              <Button testID={`task-child:${id()}`} label="打开子会话" variant="tertiary" compact onPress={() => void openChild()} />
            </If>
            <Each of={shownControls()} key={(control) => control.action}>
              {(control) => <Button testID={`task-${control().action}:${id()}`} variant="secondary" compact
                label={held() ? taskActionProgress[control().action] : control().label} disabled={held()}
                onPress={() => { const c = card(); if (c.parent) void s.runSubtaskControl(c.parent.threadId, c.parent.subtask, control().action); }} />}
            </Each>
          </View>
          <If when={press()?.phase === "failed" ? press()?.message : undefined}>
            {(message) => <Text testID={`task-command-error:${id()}`} class="text-xs text-danger">{message()}</Text>}
          </If>
        </View>
      </If>
      <If when={card().parent}>
        {(parent) => <>
          <SubtaskRetryControl store={s} parent={() => parent().threadId} subtask={() => card().parent?.subtask ?? parent().subtask} compact />
          <SubtaskApprovalLink store={s} parent={() => parent().threadId} subtask={() => card().parent?.subtask ?? parent().subtask} compact />
        </>}
      </If>
      <If when={decision() === "offer" ? card().incoming : undefined}>
        {(request) => (
          <Each of={[request()]} key={(r) => incomingReviewKey(r)}>
            {(r) => <OfferDecision id={id()} request={r()} runtime={card().runtime} store={s} now={props.now} />}
          </Each>
        )}
      </If>
      <If when={decision() === "approval" ? card().parent : undefined}>
        {(parent) => (
          <Each of={[parent()]} key={(p) => JSON.stringify([p.threadId, p.itemId])}>
            {(p) => <ApprovalDecision id={id()} parent={p().threadId} subtask={() => card().parent?.subtask ?? p().subtask} store={s} open={open} />}
          </Each>
        )}
      </If>
      <If when={decision() === "question"}>
        <View class="flex-row items-center">
          <Button testID={`task-answer:${id()}`} label="去回复" variant="secondary" compact onPress={open} />
        </View>
      </If>
    </View>
  );
}

/** 接单 / 拒绝 on a waiting inbox request: the inbox's own decision (`incomingTasks.decide`, once, never `remember`), for the
 * exact request shown, with the inbox card's project and mode, its press guard and its words about what happened. */
function OfferDecision(props: { id: string; request: IncomingTask; runtime: string; store: Store; now: () => number }) {
  const s = props.store;
  const inbox = s.incomingTasks!;
  const request = props.request;
  const entry = () => currentIncomingTask(inbox.entries(), request, props.now());
  const ready = () => !!entry() && inbox.availability(request).ready;
  const status = () => inbox.status(request);
  const sendingPhase = createLoadPhase(() => status() === "sending");
  const decide = decisionGuard({ key: () => `${incomingReviewKey(request)}|${!!entry()}|${ready()}` });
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
function ApprovalDecision(props: { id: string; parent: ThreadId; subtask: () => SubtaskSummary; store: Store; open: () => void }) {
  const s = props.store;
  const unfolded = signal(false);
  const review = createSubtaskApprovalReview({
    item: props.subtask, parent: () => props.parent, store: s, covered: () => false,
    readOnly: () => !s.taskBoardApprovalReady(props.parent),
    send: (itemId, reviewed, decision) => s.decideTaskBoardApproval(props.parent, itemId, reviewed, decision),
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
