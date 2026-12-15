// Subtask card in every state (Desktop-Subtask-States.dc.html, canvas v25). The card stays where
// the parent agent created it; its state changes in place. Anatomy: series dot, "子任务 · machine ·
// runtime", status badge; body; pill actions; an "打开子会话" footer link. A control exists only when
// a signed command or a local view is behind it: 停止 / 取消 (the client form of `task_cancel`, §8.1a) and 重新打开
// (`task_reopen`, §8.8) when the source has the ports and the parent's writer serves them, and 重试 (`task_retry`, §8.8, behind a
// confirmation: ./SubtaskRetry) when the writer offers a retry of the ended attempt. Reassign and the login steps have no client
// command, so no card draws them.
import { PausedSubtaskControls } from "./PausedActions";
import { cleanup, computed, effect, signal, Text, View, type ViewRef } from "nsh";
import { Input } from "nsh/base";
import { cardMarkdown } from "./markdown";
import { SafeMarkdown } from "./SafeMarkdown";
import { openMessageLink } from "./links";
import type { Store } from "../store";
import { targetOfflineNote, targetParts as parts, targetPlace as placeOf } from "../data/subtask-target";
import { SUBTASK_STATE_LABEL, subtaskStateText } from "../data/subtask-copy";
import { taskResultNote } from "../data/task-result-delivery";
import { type PressEntry, type SubtaskControl, type TaskAction, taskActionProgress } from "../data/subtask-actions";
import type { QuestionAnswer, SubtaskActivity, SubtaskContext, SubtaskItem, SubtaskState, ThreadId } from "../data/types";
import { hasSubtaskFilePatch, type SubtaskApproval, type SubtaskApprovalOptions, type SubtaskFileChangePreview, type SubtaskQuestion } from "../data/subtask-records";
import type { PlanApprovalMode } from "../commands/types";
import { dwell } from "./cards/approvalChoices";
import { ApprovalCommand } from "./cards/ApprovalCommand";
import { PREVIEW_LINES } from "./cards/approvalView";
import { createCommandLock } from "./cards/commandLock";
import { ShieldGlyph } from "./cards/parts";
import { VerifiedPlanBody } from "./cards/VerifiedPlanBody";
import { decisionGuard, type PressProps, type RowHandle } from "./decisionGuard";
import { WaitingQuestion } from "./cards/QuestionCard";
import { DiffBlock, PlainCodeBlock } from "./Code";
import { ReferenceChips } from "./References";
import { Badge, Button, type ButtonVariant, seriesColor, seriesInk, TaskCard, type Tone } from "./kit";
import { ParentPausedSubtaskCard, parentPausedCompletion } from "./limits/ParentPausedCard";
import { SubtaskApprovalLink, SubtaskRetryControl } from "./SubtaskRetry";
import { PausedSubtaskCard } from "./limits/PausedCard";

type Look = { label: string; tone: Tone; ring: Tone; foot: boolean };

export const subtaskLook: Record<SubtaskState, Look> = {
  accepted: { label: SUBTASK_STATE_LABEL.accepted, tone: "neutral", ring: "neutral", foot: false },
  sending: { label: SUBTASK_STATE_LABEL.sending, tone: "neutral", ring: "neutral", foot: false },
  not_delivered: { label: SUBTASK_STATE_LABEL.not_delivered, tone: "neutral", ring: "neutral", foot: false },
  waiting_permission: { label: SUBTASK_STATE_LABEL.waiting_permission, tone: "warning", ring: "warning", foot: false },
  blocked: { label: SUBTASK_STATE_LABEL.blocked, tone: "neutral", ring: "neutral", foot: false },
  queued: { label: SUBTASK_STATE_LABEL.queued, tone: "neutral", ring: "neutral", foot: false },
  blocked_failed: { label: SUBTASK_STATE_LABEL.blocked_failed, tone: "danger", ring: "danger", foot: false },
  pending_policy: { label: SUBTASK_STATE_LABEL.pending_policy, tone: "warning", ring: "warning", foot: false },
  not_started: { label: SUBTASK_STATE_LABEL.not_started, tone: "warning", ring: "warning", foot: false },
  running: { label: SUBTASK_STATE_LABEL.running, tone: "success", ring: "neutral", foot: true },
  waiting_approval: { label: SUBTASK_STATE_LABEL.waiting_approval, tone: "warning", ring: "warning", foot: true },
  waiting_input: { label: SUBTASK_STATE_LABEL.waiting_input, tone: "info", ring: "info", foot: true },
  stalled: { label: SUBTASK_STATE_LABEL.stalled, tone: "muted", ring: "neutral", foot: true },
  cancelling: { label: SUBTASK_STATE_LABEL.cancelling, tone: "neutral", ring: "neutral", foot: true },
  done: { label: SUBTASK_STATE_LABEL.done, tone: "success", ring: "neutral", foot: true },
  failed: { label: SUBTASK_STATE_LABEL.failed, tone: "danger", ring: "danger", foot: true },
  declined: { label: SUBTASK_STATE_LABEL.declined, tone: "muted", ring: "neutral", foot: true },
  cancelled: { label: SUBTASK_STATE_LABEL.cancelled, tone: "muted", ring: "neutral", foot: false },
  // Drawn by ./limits/PausedCard (C1–C3).
  paused: { label: SUBTASK_STATE_LABEL.paused, tone: "warning", ring: "warning", foot: true },
  unknown: { label: SUBTASK_STATE_LABEL.unknown, tone: "muted", ring: "neutral", foot: false },
};

/** 停止 is the light pill, 重新打开 the dark one, 取消 the plain one (Desktop-Subtask-States). */
const controlVariant: Record<TaskAction, ButtonVariant> = { stop: "secondary", cancel: "tertiary", reopen: "primary" };

/** Text color class of a state's badge tone, for compact lists (details panel). */
export const toneText: Record<Tone, string> = {
  warning: "text-warning-fg",
  success: "text-success-fg",
  info: "text-info-fg",
  danger: "text-danger",
  neutral: "text-subtitle",
  muted: "text-description",
};

type Action = { id: string; label: string; variant: ButtonVariant; run: () => void };

/** The buttons of a card in the board's order: primary dark, secondary light, the rest plain. */
function actions(item: SubtaskItem, store: Store): Action[] {
  const { machine: machineId, runtime } = parts(item.target);
  const machine = store.machineLabel(item.machineId || machineId);
  const target = { subtaskId: item.id, label: `回复子任务 · ${machine} · ${runtime}`, runtime };
  switch (item.state) {
    case "waiting_approval":
      // A signed approval source reviews and decides in the card body. The card decides here only for a
      // source that says it can (`canApproveSubtask: true`); every other source offers no decision.
      if (store.source.subtaskApproval || store.source.canApproveSubtask !== true || store.readOnly()) return [];
      return [
        { id: "approve", label: "批准一次", variant: "primary", run: () => void store.approve(item.id, "approve_once") },
        { id: "decline", label: "拒绝", variant: "tertiary", run: () => void store.approve(item.id, "decline") },
      ];
    case "done":
      return [
        ...(item.diff ? [{ id: "review", label: "查看 diff", variant: "primary" as const, run: () => {
          if (!item.diff) return;
          store.diffReview.set({ id: item.id, diff: item.diff, target });
        } }] : []),
        { id: "reply", label: "回复这个子任务", variant: "tertiary", run: () => store.replyTarget.set(target) },
      ];
    default:
      return [];
  }
}

/** A subtask card; one paused at a usage limit (#116) has its own (./limits/PausedCard). */
export function SubtaskCard(props: { item: () => SubtaskItem; store: Store; covered?: () => boolean }) {
  const canRenderPause = () => props.item().state === "paused" && !props.store.readOnly() &&
    !!props.store.limits.attempt(props.item().id);
  return (
    <If when={canRenderPause()} else={
      <If when={parentPausedCompletion(props.item(), props.store)} else={<StateCard item={props.item} store={props.store} covered={props.covered} />}>
        <ParentPausedSubtaskCard item={props.item} store={props.store} />
      </If>
    }>
      <PausedSubtaskCard item={props.item} store={props.store} />
    </If>
  );
}

/** How long a decision the writer took may leave the parent's card unchanged before the card gives its controls back and says it
 * is not confirmed (tests shorten it). The decision stays safe to repeat: it names the same request and bind, and a request that
 * is already decided is refused (`unknown_request`), so only the first one stands. */
export const approvalTiming = { settleMs: 30_000 };

/** The child's approval a subtask card reviews and decides, for one parent thread: read from the source, held for the dwell
 * when it appears or is re-written, pressed only through the decision guard, and signed for exactly the approval that was seen.
 * The card in the thread and the 任务 view's row both use this one model, so neither asks less of the person than the other. */
export function createSubtaskApprovalReview(o: {
  item: () => { id: string; attempt?: string; state: SubtaskState };
  /** The parent thread whose task record this is; null while there is none to read from. */
  parent: () => ThreadId | null;
  store: Store;
  covered: () => boolean;
  /** Anything else whose change should re-read the approval (the card's child thread). */
  watch?: () => unknown;
  /** The parent takes no decision (the card in the thread: the open thread is read-only). */
  readOnly?: () => boolean;
  send: (itemId: string, reviewed: SubtaskApproval, decision: "approve_once" | "decline", options?: SubtaskApprovalOptions) => Promise<void>;
}) {
  const { store, covered } = o;
  const approval = signal<SubtaskApproval | undefined>(undefined);
  const approvalError = signal(false);
  const approving = signal(false);
  const submittedApproval = signal<string | undefined>(undefined);
  const currentApproval = () => {
    const value = approval();
    return value?.attempt === o.item().attempt && o.item().state === "waiting_approval" ? value : undefined;
  };
  effect(() => {
    const item = o.item();
    const parent = o.parent();
    const read = store.source.subtaskApproval?.bind(store.source);
    if (!read || !parent || item.state !== "waiting_approval" || (o.readOnly ?? store.readOnly)()) return;
    o.watch?.();
    store.connection();
    let active = true;
    void read(parent, item.id).then(value => { if (active) approval.set(value); }, () => { if (active) approval.set(undefined); });
    return () => { active = false; };
  });
  // What the person has had time to see: an approval that has just appeared, or been re-written, holds its decision controls
  // for the dwell (a tap or ⏎ that lands the moment it appears finds them off), and a decision is signed for exactly the
  // approval that was seen (its attempt, request and bind), never for whatever the card holds at the moment of the press.
  const heldApproval = signal(false);
  // No line says why the buttons are off (one that comes and goes under them would itself move them, and the list holds the card's
  // last line still): they are dimmed and disabled for assistive technology.
  let seenApproval: SubtaskApproval | undefined;
  let latestApproval: SubtaskApproval | undefined;
  let dwellTimer: ReturnType<typeof setTimeout> | undefined;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  effect(() => {
    const now = currentApproval();
    if (!now) { latestApproval = undefined; seenApproval = undefined; heldApproval.set(false); clearTimeout(dwellTimer); return; }
    if (latestApproval && approvalKey(latestApproval) === approvalKey(now)) return;
    latestApproval = now;
    heldApproval.set(true);
    clearTimeout(dwellTimer);
    dwellTimer = setTimeout(() => { seenApproval = latestApproval; heldApproval.set(false); }, dwell.reviewMs);
  });
  cleanup(() => { clearTimeout(dwellTimer); clearTimeout(settleTimer); });
  // Press protection of the decision buttons (批准一次, 拒绝, the plan's): off while the card has just appeared, been re-written or moved,
  // and a press decides only with its press-down on that button of this approval (decisionGuard.ts).
  const decide = decisionGuard({
    key: () => { const value = currentApproval(); return value ? approvalKey(value) : `${o.item().id}|${o.item().attempt}|${o.item().state}`; },
    delayMs: () => dwell.reviewMs,
  });
  const approvalDisabled = (value: SubtaskApproval) =>
    covered() || approving() || heldApproval() || decide.locked() || store.connection() !== "connected" || submittedApproval() === approvalKey(value);
  const sendApproval = (value: SubtaskApproval, decision: "approve_once" | "decline", options?: SubtaskApprovalOptions) => {
    const current = currentApproval();
    const reviewed = seenApproval;
    if (!current || !reviewed || approvalKey(current) !== approvalKey(value) || approvalKey(reviewed) !== approvalKey(value) || approvalDisabled(value)) return;
    approving.set(true);
    approvalError.set(false);
    void o.send(o.item().id, reviewed, decision, options).then(() => {
      const key = approvalKey(value);
      submittedApproval.set(key);
      // The controls never stay off for good: if the verified record has not moved by now, they come back and the card says
      // the decision is not confirmed. Nothing is assumed from the press itself.
      clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        const now = currentApproval();
        if (submittedApproval() !== key || !now || approvalKey(now) !== key) return;
        submittedApproval.set(undefined);
        approvalError.set(true);
      }, approvalTiming.settleMs);
    }, () => approvalError.set(true)).finally(() => approving.set(false));
  };
  return { approval, approvalError, approving, submittedApproval, currentApproval, decide, approvalDisabled, sendApproval };
}

/** Everything a subtask card reads and does: the desktop card and the iPhone card (./mobile/cards) draw it. */
export function createSubtaskModel(props: { item: () => SubtaskItem; store: Store; covered?: () => boolean }) {
  const { store } = props;
  const covered = () => Boolean(props.covered?.());
  const child = computed(() => {
    const id = props.item().childThreadId;
    return id ? store.threads().find(thread => thread.id === id) : undefined;
  });
  const question = signal<SubtaskQuestion | undefined>(undefined);
  const sending = signal(false);
  const context = signal<SubtaskContext | undefined>(undefined);
  const contextOpen = signal(false);
  const contextLoading = signal(false);
  const activity = signal<SubtaskActivity | undefined>(undefined);
  const canInspectContext = () => props.item().contextAvailable || props.item().childThreadId;
  const questionView = () => {
    const pending = question();
    if (!pending || pending.attempt !== props.item().attempt || props.item().state !== "waiting_input") return;
    return { ...pending.item, id: JSON.stringify([props.item().id, pending.child, pending.item.id, pending.request, pending.bind]) };
  };
  effect(() => {
    const item = props.item();
    const parent = store.loadedId();
    const read = store.source.subtaskQuestion?.bind(store.source);
    if (!read || !parent || item.state !== "waiting_input" || store.readOnly()) return;
    child();
    store.connection();
    let active = true;
    void read(parent, item.id).then(value => { if (active) question.set(value); }, () => { if (active) question.set(undefined); });
    return () => { active = false; };
  });
  // The approval is read and decided for the loaded parent thread: the card is in its timeline.
  const { approval, approvalError, approving, submittedApproval, currentApproval, decide, approvalDisabled, sendApproval } =
    createSubtaskApprovalReview({ item: props.item, parent: () => store.loadedId(), store, covered, watch: child,
      send: store.decideSubtaskApproval });
  effect(() => {
    const item = props.item();
    const parent = store.loadedId();
    const read = store.source.subtaskContext?.bind(store.source);
    context.set(undefined);
    if (!contextOpen() || !parent || !read || !canInspectContext()) {
      contextLoading.set(false);
      return;
    }
    child();
    let active = true;
    contextLoading.set(true);
    void read(parent, item.id).then(value => { if (active) context.set(value); }, () => {}).finally(() => {
      if (active) contextLoading.set(false);
    });
    return () => { active = false; };
  });
  effect(() => {
    const item = props.item();
    const parent = store.loadedId();
    const read = store.source.subtaskActivity?.bind(store.source);
    if (!read || !parent || item.state !== "running" || !child()) return;
    let active = true;
    void read(parent, item.id).then(value => { if (active) activity.set(value); }, () => { if (active) activity.set(undefined); });
    return () => { active = false; };
  });
  const sendAnswer = (answer: QuestionAnswer) => {
    const pending = question();
    if (!pending || sending() || store.connection() !== "connected") return;
    sending.set(true);
    void store.answerSubtaskQuestion(props.item().id, pending, answer).then(() => {
      const view = questionView();
      if (question() === pending && view) {
        store.clearCard(view.id);
        question.set(undefined);
      }
    }, () => {}).finally(() => sending.set(false));
  };
  const look = () => subtaskLook[props.item().state];
  const id = () => props.item().id;
  const target = () => parts(props.item().target);
  const machine = () => store.machineLabel(props.item().machineId || target().machine);
  const projectPath = () => props.item().projectPath ?? target().path;
  /** The header shows the target's project by name, never its `prj_…` id or an absolute path. */
  const targetPlace = () => placeOf(props.item(), props.store.registeredProjects(), (id) => props.store.machine(id)?.homeDirectory);
  const linked = () => props.store.split.activeThread() ===
    (props.item().childThreadId ?? props.store.summary()?.subtasks.find((task) => task.id === id())?.childThreadId);
  const rightHandlesApproval = () =>
    linked() && !props.store.split.launcher() &&
    (!props.store.source.readOnlySubtasks || props.store.source.canDecideChildApproval === true);
  const pendingApprovalCount = () => Math.max(1, (child()?.waiting ?? []).filter((w) => w === "approval").length);
  const open = () => {
    const parent = props.store.selectedId();
    if (parent && props.store.settled()) void props.store.openSubtaskTab(parent, id());
  };
  const acts = () => {
    if (props.store.readOnly()) return [];
    const list = actions(props.item(), props.store);
    return props.item().state === "waiting_approval" && rightHandlesApproval()
      ? list.filter((a) => a.id !== "approve" && a.id !== "decline")
      : list;
  };
  /** 停止 / 取消 / 重新打开, for the exact current attempt of a card in the open thread only. */
  const controlParent = () => store.loadedId() !== null && store.loadedId() === store.selectedId() ? store.loadedId() : null;
  const controls = (): SubtaskControl[] => {
    const parent = controlParent();
    return parent ? store.subtaskControls(parent, props.item()) : [];
  };
  const press = (): PressEntry | undefined => {
    const parent = controlParent();
    return parent ? store.subtaskPress(parent, props.item()) : undefined;
  };
  const pressControl = (action: TaskAction) => {
    const parent = controlParent();
    if (parent) void store.runSubtaskControl(parent, props.item(), action);
  };
  const draft = () => props.store.replyDrafts()[id()] ?? "";
  const waitsForPolicy = () => props.item().state === "pending_policy" || props.item().state === "waiting_permission";
  const dependencies = () => props.item().dependsOn ?? props.item().blockedBy ?? [];
  const blockers = () => props.item().blockedBy ?? [];
  const dependency = (task: string) => {
    const matches = props.store.summary()?.subtasks.filter(item => item.task === task) ?? [];
    if (matches.length) return matches.length === 1 ? matches[0] : undefined;
    const store = props.store;
    if (store.loadedId() !== store.selectedId()) return;
    // Cached thread headers have no task index, but their loaded timeline still has task IDs.
    const loaded = store.items().filter((item): item is SubtaskItem => item.kind === "subtask" && item.task === task);
    return loaded.length === 1 ? loaded[0] : undefined;
  };
  const reply = () => {
    const itemId = id();
    const original = draft();
    const text = original.trim();
    if (!text) return;
    void props.store.replyToSubtask(itemId, text).then(() => {
      if (props.store.replyDrafts()[itemId] === original) props.store.setReplyDraft(itemId, "");
    }, () => {
      // The store exposes the failure under this card and leaves the draft available.
    });
  };
  const replyError = () => {
    const failure = props.store.subtaskReplyError();
    return failure?.surface === "card" && failure.subtaskId === id() ? failure.message : null;
  };
  const badgeText = () => {
    const item = props.item();
    return item.state === "blocked" ? subtaskStateText(item) : look().label;
  };
  const parentMachine = () => {
    const machineId = props.store.summary()?.location.machineId;
    return machineId ? props.store.machine(machineId)?.name : undefined;
  };
  /** Whether this attempt's final outcome is known to have reached the thread's agent, from the open thread's summary. */
  const resultNote = () => {
    const item = props.item();
    if (store.loadedId() === null || store.loadedId() !== store.selectedId()) return;
    const row = store.summary()?.subtasks.find(task => task.id === item.id && task.attempt === item.attempt);
    return taskResultNote(row?.resultDelivery);
  };
  /** The sentence of the board's 等你允许 card, when the record has no text of its own. */
  const policyText = () => `${machine()} 要求你允许 ${parentMachine() ?? "另一台机器"} 给它派任务。`;
  const bodyText = () => {
    const item = props.item();
    if (item.state === "waiting_input") return item.question ?? item.body;
    const work = activity();
    if (item.state === "running" && work && work.childThreadId === item.childThreadId &&
        work.card.attempt === item.attempt && work.progress.summary) {
      return work.progress.summary;
    }
    return waitsForPolicy() && !item.body ? policyText() : item.body;
  };
  return { decide, store, child, question, approval, approvalError, approving, submittedApproval, currentApproval, sending, context, contextOpen, contextLoading, activity, canInspectContext, questionView, approvalDisabled, sendApproval, sendAnswer, look, id, target, machine, projectPath, targetPlace, linked, rightHandlesApproval, pendingApprovalCount, open, acts, draft, waitsForPolicy, dependencies, blockers, dependency, reply, replyError, badgeText, parentMachine, policyText, bodyText, controls, press, pressControl, resultNote, controlParent };
}

export function SubtaskFileChangeBlock(props: {
  id: () => string;
  fileChange: () => SubtaskFileChangePreview;
  mobile?: boolean;
}) {
  return (
    <View class="gap-1.5">
      <View class="flex-row flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <Text class={props.mobile ? "min-w-0 shrink text-[15px] font-semibold text-title" : "min-w-0 shrink text-sm font-semibold text-title"}>
          {props.fileChange().summary}
        </Text>
        <If when={props.fileChange().counts && (props.fileChange().counts!.added || props.fileChange().counts!.removed)}>
          <Text testID={`subtask-approval-counts:${props.id()}`} class="shrink-0 font-mono text-xs text-description">
            {`+${props.fileChange().counts!.added} −${props.fileChange().counts!.removed}`}
          </Text>
        </If>
      </View>
      <If when={props.fileChange().diffs?.length} else={
        <If when={props.fileChange().diff}>
          {(d) => <DiffBlock testID={`subtask-approval-diff:${props.id()}`} diff={d} maxHeight={260} />}
        </If>
      }>
        <View testID={`subtask-approval-diff:${props.id()}`} class="gap-2">
          <Each of={props.fileChange().diffs ?? []} key={(change) => change.index}>
            {(change) => <DiffBlock diff={() => change().diff} maxHeight={260} />}
          </Each>
        </View>
      </If>
      <If when={props.fileChange().reason}>
        {(r) => <Text class="text-[13px] text-description">{`原因：${r()}`}</Text>}
      </If>
    </View>
  );
}

export function SubtaskApprovalToolView(props: {
  id: () => string;
  value: () => Extract<SubtaskApproval, { kind: "approval_request" }>;
  detailCmd: ReturnType<typeof createCommandLock>;
  detailUnfolded: () => boolean;
  decide: ReturnType<typeof decisionGuard>;
  approvalDisabled: (v: SubtaskApproval) => boolean;
  sendApproval: (v: SubtaskApproval, d: "approve_once" | "decline", o?: SubtaskApprovalOptions) => void;
}) {
  let detailBoxRef: ViewRef | undefined;
  const hasFilePatch = () => hasSubtaskFilePatch(props.value());
  return (
    <View class="gap-1.5">
      <If when={hasFilePatch()} else={
        <>
          <View ref={(ref) => { detailBoxRef = ref ?? undefined; }} testID={`command:${props.id()}`} class="rounded-lg bg-fill-weak px-2.5 py-2">
            <If when={!props.detailCmd.showFoldedPreview()} else={
              <Text class="line-clamp-6 select-text font-mono text-xs leading-[18px] text-body">{props.detailCmd.previewText()}</Text>
            }>
              <Each of={[props.detailCmd.stateKey()]} key={(k) => k}>
                {(k) => (
                  <ApprovalCommand
                    text={props.value().detail}
                    testID={`full-command:${props.id()}`}
                    textClass="select-text font-mono text-xs leading-[18px] text-body"
                    clampLines={props.detailUnfolded() ? undefined : PREVIEW_LINES}
                    onClamp={props.detailUnfolded() ? undefined : props.detailCmd.setWrapped}
                    onRendered={props.detailCmd.onRenderedFor(k())}
                    viewportRef={() => detailBoxRef}
                  />
                )}
              </Each>
            </If>
          </View>
          <If when={props.detailCmd.cue()}><Text testID={`command-hidden:${props.id()}`} class="text-xs text-description">{props.detailCmd.cue()}</Text></If>
        </>
      }>
        <SubtaskFileChangeBlock id={props.id} fileChange={() => props.value().fileChange!} />
      </If>
      <View ref={props.decide.rowRef} onLayout={props.decide.onLayout} class="flex-row flex-wrap items-center gap-2">
        <If when={props.value().approve}>
          <Button testID={`approve:${props.id()}`} label="批准一次" variant="primary"
            disabled={props.approvalDisabled(props.value()) || (!hasFilePatch() && props.detailCmd.locked())} press={props.decide.press("approve", () => { if (!props.approvalDisabled(props.value()) && (hasFilePatch() || !props.detailCmd.locked())) props.sendApproval(props.value(), "approve_once"); })} />
        </If>
        <If when={props.value().decline}>
          <Button testID={`decline:${props.id()}`} label="拒绝" variant="tertiary"
            disabled={props.approvalDisabled(props.value())} press={props.decide.press("decline", () => { if (!props.approvalDisabled(props.value())) props.sendApproval(props.value(), "decline"); }, { narrow: true })} />
        </If>
        <If when={!hasFilePatch() && props.value().detail && props.detailCmd.clamped()}>
          <Button testID={`command-toggle:${props.id()}`} label={props.detailUnfolded() ? "收起" : "展开"} variant="tertiary" compact onPress={props.detailCmd.toggle} />
        </If>
      </View>
    </View>
  );
}

function SubtaskApprovalFallbackView(props: {
  id: () => string;
  item: () => SubtaskItem;
  fallbackCmd: ReturnType<typeof createCommandLock>;
  detailUnfolded: () => boolean;
}) {
  let fallbackBoxRef: ViewRef | undefined;
  return (
    <View class="gap-1.5">
      <Text class="text-[13px] text-description">想执行命令</Text>
      <View ref={(ref) => { fallbackBoxRef = ref ?? undefined; }} testID={`command:${props.id()}`} class="rounded-lg bg-fill-weak px-2.5 py-2">
        <If when={!props.fallbackCmd.showFoldedPreview()} else={
          <Text class="line-clamp-6 select-text font-mono text-[13px] leading-[18px] text-title">{props.fallbackCmd.previewText()}</Text>
        }>
          <Each of={[props.fallbackCmd.stateKey()]} key={(k) => k}>
            {(k) => (
              <ApprovalCommand
                text={props.item().command ?? ""}
                testID={`full-command:${props.id()}`}
                clampLines={props.detailUnfolded() ? undefined : PREVIEW_LINES}
                onClamp={props.detailUnfolded() ? undefined : props.fallbackCmd.setWrapped}
                onRendered={props.fallbackCmd.onRenderedFor(k())}
                viewportRef={() => fallbackBoxRef}
              />
            )}
          </Each>
        </If>
      </View>
      <If when={props.fallbackCmd.cue()}><Text testID={`command-hidden:${props.id()}`} class="text-xs text-description">{props.fallbackCmd.cue()}</Text></If>
      <If when={(props.item().command ?? "") && props.fallbackCmd.clamped()}>
        <View class="self-start">
          <Button testID={`command-toggle:${props.id()}`} label={props.detailUnfolded() ? "收起" : "展开"} variant="tertiary" compact onPress={props.fallbackCmd.toggle} />
        </View>
      </If>
      <If when={props.item().reason}>{(r) => <Text class="text-[13px] text-description">{`原因：${r()}`}</Text>}</If>
    </View>
  );
}

function SubtaskWaitingApprovalSection(props: {
  id: () => string;
  item: () => SubtaskItem;
  store: Store;
  rightHandlesApproval: () => boolean;
  pendingApprovalCount: () => number;
  open: () => void;
  currentApproval: () => SubtaskApproval | undefined;
  approvalError: () => boolean;
  decide: ReturnType<typeof decisionGuard>;
  detailCmd: ReturnType<typeof createCommandLock>;
  fallbackCmd: ReturnType<typeof createCommandLock>;
  detailUnfolded: () => boolean;
  approvalDisabled: (v: SubtaskApproval) => boolean;
  sendApproval: (v: SubtaskApproval, d: "approve_once" | "decline", o?: SubtaskApprovalOptions) => void;
}) {
  return (
    <If when={!props.store.readOnly() && props.rightHandlesApproval()} else={
      <If when={!props.store.source.subtaskApproval || props.store.readOnly()} else={
        <If when={props.currentApproval()} else={<Text class="text-xs text-description">正在同步子任务的审批请求。</Text>}>
          {(review) => {
            const plan = () => {
              const value = review();
              return value.kind === "plan_review" ? value : undefined;
            };
            const tool = () => {
              const value = review();
              return value.kind === "approval_request" ? value : undefined;
            };
            return <View class="gap-1.5">
              <If when={plan()}>
                {(value) => <SubtaskPlanReview itemId={props.id()} review={value} press={props.decide}
                  disabled={() => props.approvalDisabled(value())} send={props.sendApproval} />}
              </If>
              <If when={tool()}>
                {(value) => <SubtaskApprovalToolView id={props.id} value={value} detailCmd={props.detailCmd} detailUnfolded={props.detailUnfolded}
                  decide={props.decide} approvalDisabled={props.approvalDisabled} sendApproval={props.sendApproval} />}
              </If>
              <If when={props.approvalError()}><Text class="text-xs text-danger">未确认审批决定。请等待子任务同步。</Text></If>
            </View>;
          }}
        </If>
      }>
        <SubtaskApprovalFallbackView id={props.id} item={props.item} fallbackCmd={props.fallbackCmd} detailUnfolded={props.detailUnfolded} />
      </If>
    }>
      <View
        role="button"
        testID={`subtask-approvals-in-split:${props.id()}`}
        accessibilityLabel={`${props.pendingApprovalCount()} 条等你批准，在右侧处理`}
        onPress={props.open}
        class="flex-row items-center gap-1.5 rounded-xl bg-fill-weak px-3 py-2.5 hover:bg-fill active:bg-fill-medium"
      >
        <ShieldGlyph tone="waiting" />
        <Text class="min-w-0 flex-1 text-[13px] font-medium text-title">{`${props.pendingApprovalCount()} 条等你批准 → 在右侧处理`}</Text>
      </View>
    </If>
  );
}

function StateCard(props: { item: () => SubtaskItem; store: Store; covered?: () => boolean }) {
  const { decide, store, child, question, approval, approvalError, approving, submittedApproval, currentApproval, sending, context, contextOpen, contextLoading, activity, canInspectContext, questionView, approvalDisabled, sendApproval, sendAnswer, look, id, target, machine, projectPath, targetPlace, linked, rightHandlesApproval, pendingApprovalCount, open, acts, draft, waitsForPolicy, dependencies, blockers, dependency, reply, replyError, badgeText, parentMachine, policyText, bodyText, controls, press, pressControl, resultNote, controlParent } = createSubtaskModel(props);
  const covered = () => Boolean(props.covered?.());
  const completed = () => props.item().state === "done";
  const hasContext = () => canInspectContext() && !!store.source.subtaskContext;
  const contextButton = () => (
    <Button testID={`task-context:${id()}`} label={contextOpen() ? "收起带去的上下文" : "带去的上下文"}
      variant="tertiary" compact onPress={() => contextOpen.update(open => !open)} />
  );
  const contextDetails = () => (
    <If when={contextOpen()}>
      <If when={context()} else={<Text class="text-xs text-description">
        {contextLoading() ? "正在读取子会话…" : "还没有可验证的上下文记录。"}
      </Text>}>
        {(sent) => <View class="min-w-0 gap-1 rounded-md bg-fill-weak p-2">
          <View selectable><Text class="text-[13px] text-body">{sent().text}</Text></View>
          <Each of={sent().attachments} key="index">{(name) => <Text class="text-xs text-body">{`附件 · ${name()}`}</Text>}</Each>
          <Each of={sent().refs} key="index">
            {(ref) => <Text class="text-xs text-body">{`引用 · ${ref()}`}</Text>}
          </Each>
          <Text class="text-xs text-description">未携带父对话历史</Text>
        </View>}
      </If>
    </If>
  );
  // Keep the measured approval row stable. Completed cards can wrap their ordinary actions.
  const actsRow = decide.row();
  const detailUnfolded = () => store.card<boolean>(id(), "subtaskApprovalUnfolded", false);
  const currentToolApproval = () => {
    const value = currentApproval();
    return value?.kind === "approval_request" ? value : undefined;
  };
  const detailCmd = createCommandLock({
    active: () => props.item().state === "waiting_approval" && !store.readOnly() && !rightHandlesApproval() && !!currentToolApproval() && !hasSubtaskFilePatch(currentToolApproval()),
    text: () => currentToolApproval()?.detail ?? "",
    identity: () => { const v = currentToolApproval(); return v ? approvalKey(v) : id(); },
    unfolded: detailUnfolded,
    setUnfolded: (next) => store.setCard(id(), { subtaskApprovalUnfolded: next }),
    covered,
  });
  const fallbackCmd = createCommandLock({
    active: () => props.item().state === "waiting_approval" && !store.readOnly() && !rightHandlesApproval() && (!store.source.subtaskApproval) && acts().some((a) => a.id === "approve"),
    text: () => props.item().command ?? "",
    identity: () => `${id()}|${props.item().attempt ?? ""}|${props.item().state}`,
    unfolded: detailUnfolded,
    setUnfolded: (next) => store.setCard(id(), { subtaskApprovalUnfolded: next }),
    covered,
  });
  return (
    <TaskCard
      testID={`subtask:${id()}`}
      label={`子任务：${look().label}${linked() ? "，右栏当前会话" : ""}`}
      ring={look().ring}
      outline={linked() ? seriesInk(target().runtime) : undefined}
      series={seriesColor(target().runtime)}
      header={
        <View class="min-w-0 flex-1 flex-row items-center gap-1 overflow-hidden">
          <Text class="min-w-0 shrink truncate text-[13px] text-subtitle">{`子任务 · ${machine()} · ${target().runtime}`}</Text>
          <If when={targetPlace()}>
            {(p) => (
              <>
                <Text class="shrink-0 text-[13px] text-subtitle">·</Text>
                <Text class="min-w-0 shrink truncate font-mono text-xs text-subtitle">{p()}</Text>
              </>
            )}
          </If>
        </View>
      }
      badge={<Badge testID={`subtask-state:${id()}`} text={badgeText()} tone={look().tone} />}
      foot={(look().foot || linked()) && !props.store.readOnly() &&
        (!props.store.source.readOnlySubtasks || props.item().childThreadId) ? {
          label: linked() ? "正在右侧显示" : "打开子会话", meta: props.item().elapsed, testID: `open:${id()}`, onPress: open,
          ...(linked() && { active: seriesInk(target().runtime) }),
        } : null}
    >
      <Text class="text-sm font-medium text-title">{props.item().title}</Text>
      <If when={targetOfflineNote(props.item().state, props.store.machine(props.item().machineId || target().machine))}>
        {(note) => <Text testID={`subtask-target-offline:${id()}`} class="text-xs text-description">{note()}</Text>}
      </If>
      <If when={resultNote()}>
        {(note) => <Text testID={`subtask-result-note:${id()}`} class="text-xs text-description">{note()}</Text>}
      </If>

      <If
        when={props.item().state === "waiting_approval"}
        else={
          <SafeMarkdown
            onLinkPress={({ url }) => openMessageLink(props.store, url)}
            markdown={bodyText()}
            class="min-w-0"
            selectable
            classes={cardMarkdown}
            renderCodeBlock={PlainCodeBlock}
          />
        }
      >
        <SubtaskWaitingApprovalSection
          id={id}
          item={props.item}
          store={store}
          rightHandlesApproval={rightHandlesApproval}
          pendingApprovalCount={pendingApprovalCount}
          open={open}
          currentApproval={currentApproval}
          approvalError={approvalError}
          decide={decide}
          detailCmd={detailCmd}
          fallbackCmd={fallbackCmd}
          detailUnfolded={detailUnfolded}
          approvalDisabled={approvalDisabled}
          sendApproval={sendApproval}
        />
      </If>

      <If when={dependencies().length > 0}>
        <View testID={`task-dependencies:${id()}`} class="gap-1.5">
          <Text class="text-xs text-description">前置任务</Text>
          <Each of={[...dependencies()]} key={(task) => task}>
            {(task) => {
              const row = () => dependency(task());
              const state = () => row() ? subtaskLook[row()!.state] : undefined;
              return (
                <View testID={`task-dependency:${id()}:${task()}`} class="flex-row items-center gap-2">
                  <Text class="flex-1 truncate text-[13px] text-body">{row()?.title || task()}</Text>
                  <Badge text={state()?.label ?? "状态未知"} tone={state()?.tone ?? "muted"} />
                </View>
              );
            }}
          </Each>
        </View>
      </If>

      <If when={props.item().supersedes}>
        {(attempt) => <Text testID={`task-supersedes:${id()}`} class="text-xs text-description">
          {props.item().state === "blocked" ? `等待上次尝试 ${attempt()} 结束后发送。` : `替换尝试 ${attempt()}`}
        </Text>}
      </If>

      {/* The decision itself is signed on the target's request page (rule 3), so this is the card's primary action. */}
      <If when={props.store.incomingTasks && !props.store.readOnly() &&
        props.item().state === "pending_policy" && props.item().task && props.item().attempt}>
        <View class="flex-row items-center gap-2">
          <Button testID={`incoming-task-view:${id()}`} label="查看接单请求" variant="primary"
            onPress={() => props.store.openIncomingTask(props.item())} />
        </View>
      </If>

      <If when={hasContext() && !completed()}>
        <View class="items-start gap-1.5">
          {contextButton()}
          {contextDetails()}
        </View>
      </If>

      <If when={props.item().state === "done" ? props.item().diff : undefined}>
        {(diff) => (
          <DiffBlock
            testID={`diff:${id()}`}
            diff={diff}
            note={props.item().note}
            onOpen={props.store.editors?.visible && diff().file && projectPath() ? (line) => {
              const s = props.store;
              const { machineId } = props.item();
              const root = projectPath();
              const machine = s.machine(machineId);
              const path = diff().file;
              if (s.loadedId() === s.selectedId() && machine && root && path && s.editors) {
                void s.editors.open({ location: { machineId, path: root }, machine, file: { path, line } });
              }
            } : undefined}
          />
        )}
      </If>

      <If when={props.item().replies}>
        {(replies) => (
          <View class="gap-1 border-l-2 border-info-border pl-3">
            <Each of={replies()} key="index">
              {(r) => (
                <View class="gap-1">
                  <Text class="text-[13px] text-body">{`你回复：${r().refs?.length ? `${r().refs!.join("、")} · ` : ""}${r().text}`}</Text>
                  <If when={r().links?.length ? r().links : undefined}>
                    {(links) => <ReferenceChips refs={links()} store={props.store} />}
                  </If>
                </View>
              )}
            </Each>
          </View>
        )}
      </If>

      <If when={props.item().state === "waiting_input" && !props.store.readOnly() && !!store.source.subtaskQuestion}>
        <If when={questionView()} else={<Text class="text-xs text-description">正在等待同步子任务的提问。</Text>}>
          {(item) => <View class="gap-1.5">
            <WaitingQuestion item={item} store={store} onAnswer={sendAnswer}
              disabled={sending() || store.connection() !== "connected"} />
            <Text class="text-xs text-description">由你的设备签名发出，子任务能确认是你本人的回复</Text>
          </View>}
        </If>
        <If when={replyError()}>{(message) => <Text class="text-xs text-danger">{message()}</Text>}</If>
      </If>

      <If when={props.item().state === "waiting_input" && !props.store.readOnly() && !store.source.subtaskQuestion}>
        <View class="gap-1.5">
          <View class="flex-row items-center gap-1.5 rounded-full border border-info-border bg-surface py-1 pl-3 pr-1">
            <Input
              testID={`reply-input:${id()}`}
              accessibilityLabel="回复子任务"
              placeholder="回复子任务"
              value={draft()}
              onChange={({ value }) => props.store.setReplyDraft(id(), value)}
              onSubmit={reply}
              class="flex-1 text-[13px] text-body placeholder:text-helper"
            />
            <Button testID={`reply:${id()}`} label="回复" variant="primary" compact onPress={reply} />
          </View>
          <Text class="text-xs text-description">由你的设备签名发出，子任务能确认是你本人的回复</Text>
          <If when={replyError()}>{(message) => <Text class="text-xs text-danger">{message()}</Text>}</If>
        </View>
      </If>

      <If when={props.item().state !== "done" ? props.item().note : undefined}>
        {(n) => (
          <Text testID={`subtask-note:${id()}`} class="text-xs text-helper">
            {n()}
          </Text>
        )}
      </If>

      <If when={controls().length > 0 || press()}>
        <View class="gap-1">
          <View class="flex-row items-center gap-2">
            <Each of={press()?.phase === "failed" && press()?.retry === false ? [] : controls()} key={(control) => control.action}>
              {(control) => {
                const held = () => press()?.phase === "busy" || press()?.phase === "applied";
                return <Button testID={`task-${control().action}:${id()}`} variant={controlVariant[control().action]}
                  label={held() ? taskActionProgress[control().action] : control().label} disabled={held()}
                  onPress={() => pressControl(control().action)} />;
              }}
            </Each>
          </View>
          <If when={press()?.phase === "failed" ? press()?.message : undefined}>
            {(message) => <Text testID={`task-command-error:${id()}`} class="text-xs text-danger">{message()}</Text>}
          </If>
        </View>
      </If>

      <SubtaskRetryControl store={store} parent={controlParent} subtask={props.item} />
      <SubtaskApprovalLink store={store} parent={controlParent} subtask={props.item} />
      <PausedSubtaskControls store={store} parent={controlParent} item={() => props.item().id} state={() => props.item().state} />

      <If when={acts().length > 0 || props.item().tests || (completed() && hasContext())}>
        <View ref={actsRow.ref} onLayout={actsRow.onLayout} testID={completed() ? `subtask-actions:${id()}` : undefined}
          class="flex-row items-center gap-2" classList={{ "flex-wrap": completed() }}>
          <Each of={acts()} key={(a) => a.id}>
            {(a) => a().id === "approve" || a().id === "decline"
              // A source that decides from the card (no signed approval to review): the same protection.
              ? <Button testID={`${a().id}:${id()}`} label={a().label} variant={a().variant}
                  disabled={props.store.source.readOnly || covered() || decide.locked() || (a().id === "approve" && fallbackCmd.locked())}
                  press={decide.press(a().id, () => { if (!covered() && !decide.locked() && (a().id !== "approve" || !fallbackCmd.locked())) a().run(); }, { row: actsRow, narrow: a().id === "decline" })} />
              : <Button testID={`${a().id}:${id()}`} label={a().label} variant={a().variant} compact={completed()}
                  disabled={props.store.source.readOnly} onPress={() => a().run()} />}
          </Each>
          <If when={completed() && hasContext()}>{contextButton()}</If>
          <If when={props.item().tests}><View class="flex-1" /></If>
          <If when={props.item().state === "done" ? props.item().tests : undefined}>
            {(t) => <Text class="text-[13px] text-success-fg">{t()}</Text>}
          </If>
        </View>
      </If>
      <If when={completed() && hasContext()}>{contextDetails()}</If>
    </TaskCard>
  );
}

export function approvalKey(value: SubtaskApproval): string {
  return JSON.stringify([value.child, value.item, value.attempt, value.request, value.bind,
    value.kind, value.kind === "plan_review" ? value.planHash : null]);
}

export const planModeLabels: Record<PlanApprovalMode, string> = {
  read_only: "只读", approval_required: "需审批", "approval-required": "需审批", auto: "自动", auto_edit: "自动编辑", full_access: "完全放行",
};

function SubtaskPlanReview(props: {
  itemId: string;
  review: () => Extract<SubtaskApproval, { kind: "plan_review" }>;
  disabled: () => boolean;
  /** The card's press protection (the buttons' handlers, and the row of buttons to measure). */
  press: { press: (button: string, run: () => void, opts?: { row?: RowHandle; narrow?: boolean }) => PressProps; row: () => RowHandle };
  send: (review: SubtaskApproval, decision: "approve_once" | "decline", options?: SubtaskApprovalOptions) => void;
}) {
  const draft = signal<{ key: string; text: string } | undefined>(undefined);
  const feedback = () => {
    const editing = draft();
    return editing?.key === approvalKey(props.review()) ? editing.text : "";
  };
  const decline = () => {
    if (props.disabled()) return;
    const text = feedback().trim();
    props.send(props.review(), "decline", text ? { feedback: text } : {});
  };
  const planRow = props.press.row();
  const bodyKey = () => `${approvalKey(props.review())}|${props.review().markdown}`;
  const hasPlan = () => !!props.review().markdown.trim();
  const bodyVerifiedKey = signal<string | null>(null);
  const bodyLocked = () => !hasPlan() || bodyVerifiedKey() !== bodyKey();
  return (
    <View class="gap-1.5" testID={`task-plan:${props.itemId}`}>
      <Text class="text-xs font-semibold text-title">计划确认</Text>
      <Each of={[bodyKey()]} key={(k) => k}>
        {(k) => (
          <VerifiedPlanBody
            markdown={props.review().markdown}
            classes={cardMarkdown}
            testID={`task-plan-body:${props.itemId}`}
            onVerified={(ok) => {
              if (ok && k() === bodyKey()) bodyVerifiedKey.set(k());
              else if (!ok && bodyVerifiedKey() === k()) bodyVerifiedKey.set(null);
            }}
          />
        )}
      </Each>
      <View class="h-9 rounded-[10px] border border-border px-3">
        <Input testID={`task-plan-feedback:${props.itemId}`} value={feedback()}
          accessibilityLabel="修改意见" placeholder="填写修改意见"
          onChange={({ value }) => draft.set({ key: approvalKey(props.review()), text: value })} onSubmit={decline} />
      </View>
      <View ref={planRow.ref} onLayout={planRow.onLayout} class="flex-row flex-wrap items-center gap-2">
        <Each of={props.review().modes} key={(mode) => mode}>
          {(mode) => <Button testID={`task-plan-mode:${props.itemId}:${mode()}`}
            label={`以「${planModeLabels[mode()]}」模式开始`} variant="primary"
            disabled={props.disabled() || bodyLocked() || !!feedback().trim()}
            press={props.press.press(`mode:${mode()}`, () => { if (!props.disabled() && !bodyLocked()) props.send(props.review(), "approve_once", { mode: mode() }); }, { row: planRow })} />}
        </Each>
        <Button testID={`task-plan-decline:${props.itemId}`} label={feedback().trim() ? "继续修改" : "退回计划"}
          variant="secondary" disabled={props.disabled()} press={props.press.press("decline", decline, { row: planRow })} />
      </View>
    </View>
  );
}
