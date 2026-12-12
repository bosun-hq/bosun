// A runtime's own subagent in the parent's timeline (Desktop-Subtask-States anatomy): series dot,
// "子智能体 · machine · runtime", a status badge, the title, what it is doing (while it runs) or its result
// (once it settled), the approvals, questions and plan reviews it is waiting on, answered right here, and an
// "打开子会话" footer that shows its transcript in the right panel. That transcript is not in the thread:
// those items carry `subagent` and stay out of the rows (store.displayItems). Subagents one run started
// together are one group row (./SubagentGroup) whose children are these cards.
import { computed, Text, View } from "nsh";
import { reviewEligible } from "../data/approval-review";
import { elapsedLabel, settledSubagent } from "../data/subagent";
import { activityLine, resultNeedsClamp, subagentFacts } from "../data/subagentGroup";
import type { ApprovalItem, PlanReviewItem, QuestionItem, SubagentItem, SubagentState } from "../data/types";
import type { Store } from "../store";
import { CompactApproval } from "./cards/ApprovalCard";
import { ShieldGlyph } from "./cards/parts";
import { PlanReviewCard } from "./cards/PlanReviewCard";
import { WaitingQuestion } from "./cards/QuestionCard";
import { Clock } from "./Clock";
import { Badge, seriesColor, seriesInk, TaskCard, type Tone } from "./kit";
import { cardMarkdown } from "./markdown";
import { PlainCodeBlock } from "./Code";
import { openMessageLink } from "./links";
import { SafeMarkdown } from "./SafeMarkdown";

export const subagentLook: Record<SubagentState, { label: string; tone: Tone }> = {
  running: { label: "运行中", tone: "success" },
  done: { label: "完成", tone: "success" },
  failed: { label: "失败", tone: "danger" },
  cancelled: { label: "已取消", tone: "muted" },
  unknown: { label: "状态未知", tone: "muted" },
};

/** The decided approvals one card lists; the panel has them all. */
const RESOLVED_SHOWN = 3;

/** Retain the displayed pending row for its last decision, even if a
 * newer request resolved out of order. Historical receipts still share
 * the same limit and a recycled row forgets the previous subagent. */
export function subagentApprovals(store: Store, id: () => string) {
  const approvals = computed(() => store.subagentItems(id()).filter(
    (entry): entry is ApprovalItem & { subagent?: string } => entry.kind === "approval"));
  const pending = computed(() => approvals().filter(entry => entry.state === "pending"));
  let owner: string | undefined;
  let shown: string | undefined;
  const featured = computed(() => {
    const current = `${store.loadedId()}:${id()}`;
    const first = pending()[0];
    if (current !== owner || first) shown = first?.id;
    owner = current;
    return first ?? approvals().find(entry => entry.id === shown);
  });
  const resolved = computed(() => {
    const retained = featured();
    const limit = RESOLVED_SHOWN - (retained && retained.state !== "pending" ? 1 : 0);
    return approvals().filter(entry => entry.state !== "pending" && entry.id !== retained?.id).slice(-limit);
  });
  return { pending, featured, resolved };
}

/** Where a subagent runs: the thread's machine, and the record's own runtime when it names one, else the one in force where it began. */
export function subagentWhere(store: Store, item: SubagentItem) {
  const location = store.summary()?.location;
  return {
    machine: (location && store.machineLabel(location.machineId)) ?? "",
    runtime: item.runtime || store.runLabelOf(item.id).runtime || "",
  };
}

/** What waits inside a subagent: the user's pending approvals, questions and plans, from its own items. */
export function subagentWaiting(store: Store, id: string): "approval" | "question" | "plan" | undefined {
  const inner = store.subagentItems(id);
  if (!store.approvalReadOnly() && inner.some(entry => entry.kind === "approval" && entry.state === "pending")) return "approval";
  if (!store.questionReadOnly() && inner.some(entry => entry.kind === "question" && entry.state === "waiting")) return "question";
  if (!store.approvalReadOnly() && inner.some(entry => entry.kind === "plan_review" && entry.state === "waiting")) return "plan";
}

/** What waits in a subagent that has not settled. An unknown one counts: its request must still be answered here. */
export function subagentWaits(store: Store, item: SubagentItem) {
  return settledSubagent(item.state) ? undefined : subagentWaiting(store, item.id);
}

/** The pill of a card or group that waits for the user, or the state's own. */
export function waitingBadge(waiting: "approval" | "question" | "plan" | undefined) {
  return waiting === "approval" ? { label: "等你批准", tone: "warning" as const }
    : waiting === "question" ? { label: "等你回复", tone: "info" as const }
    : waiting === "plan" ? { label: "等你确认", tone: "info" as const } : undefined;
}

/** A settled subagent's result: four 20pt lines of it (max-h-[80px]), the rest opens with 显示更多. The state
 * lives in the store's card, so it survives the row being recycled. */
function Result(props: { id: string; markdown: string; store: Store }) {
  const long = () => resultNeedsClamp(props.markdown);
  const open = () => props.store.card(props.id, "resultOpen", false);
  return (
    <View testID={`subagent-result:${props.id}`} class="gap-1">
      <View class="overflow-hidden" classList={{ "max-h-[80px]": long() && !open() }}>
        <SafeMarkdown markdown={props.markdown} selectable classes={cardMarkdown} renderCodeBlock={PlainCodeBlock}
          onLinkPress={({ url }) => openMessageLink(props.store, url)} />
      </View>
      <If when={long()}>
        <View
          role="button"
          testID={`subagent-result-toggle:${props.id}`}
          accessibilityState={{ expanded: open() }}
          onPress={() => props.store.setCard(props.id, { resultOpen: !open() })}
          class="self-start"
        >
          <Text class="text-xs text-description underline">{open() ? "收起" : "显示更多"}</Text>
        </View>
      </If>
    </View>
  );
}

export function SubagentCard(props: { item: () => SubagentItem; store: Store; receipt?: () => ApprovalItem | undefined; covered?: () => boolean }) {
  const { store } = props;
  const id = () => props.item()?.id ?? "";
  const where = () => subagentWhere(store, props.item());
  const waiting = () => subagentWaits(store, props.item());
  const look = () => subagentLook[props.item().state];
  const { pending, featured, resolved } = subagentApprovals(store, id);
  const reviewCount = () => store.allDecidableApprovals().filter(reviewEligible).length;
  const questions = () => store.subagentItems(id()).filter((entry): entry is QuestionItem & { subagent?: string } =>
    entry.kind === "question" && entry.state === "waiting");
  const plans = () => store.subagentItems(id()).filter((entry): entry is PlanReviewItem & { subagent?: string } =>
    entry.kind === "plan_review" && entry.state === "waiting");
  const badge = () => waitingBadge(waiting()) ?? look();
  // The right panel has something to show once the subagent has said or been told anything.
  // Only the main thread's own cards can: a child shown on the right has no panel of its own to open it in.
  const openable = () => store.split.owner() === store.selectedId() &&
    (!!props.item().prompt || store.subagentItems(id()).length > 0 || !!store.subagentThread(id()));
  const linked = () => {
    const tab = store.split.activeSubagent();
    const child = store.subagentThread(id());
    return (!!tab && tab.item === id()) || (!!child && store.split.activeThread() === child);
  };
  const inRightPane = () => linked() && !store.split.launcher();
  const open = () => store.openSubagent(id());
  const running = () => props.item().state === "running";
  // What it is doing, while it runs: one line. Once settled, its result.
  const activity = () => running() ? activityLine(props.item().body) : "";
  const result = () => running() ? "" : props.item().body;
  const facts = () => subagentFacts(props.item());
  const label = () => `子智能体：${badge().label}${linked() ? "，右栏当前会话" : ""}`;

  return (
    <TaskCard
      testID={`subagent:${id()}`}
      label={label()}
      ring={waiting() === "approval" ? "warning" : waiting() === "question" || waiting() === "plan" ? "info" : props.item().state === "failed" ? "danger" : "neutral"}
      outline={linked() ? seriesInk(where().runtime) : undefined}
      series={seriesColor(where().runtime)}
      header={
        <Text class="min-w-0 flex-1 truncate text-[13px] text-subtitle">
          {["子智能体", where().machine, where().runtime].filter(Boolean).join(" · ")}
        </Text>
      }
      badge={<Badge testID={`subagent-state:${id()}`} text={badge().label} tone={badge().tone} />}
      foot={openable() || linked() ? {
        label: linked() ? "正在右侧显示" : "打开子会话", testID: `open:${id()}`, onPress: open,
        // The clock is a leaf: it ticks while the subagent runs and freezes when it ends.
        meta: <Clock running={() => running() && props.item().startedAt !== undefined} read={(now) => elapsedLabel(props.item(), now)} />,
        ...(linked() && { active: seriesInk(where().runtime) }),
      } : null}
    >
      <If when={openable()} else={<Text class="truncate text-sm font-medium text-title">{props.item().title}</Text>}>
        <View role="link" testID={`open-title:${id()}`} accessibilityLabel={`打开子会话：${props.item().title}`} onPress={open}>
          <Text class="truncate text-sm font-medium text-title">{props.item().title}</Text>
        </View>
      </If>
      <If when={activity()}>
        {(line) => <Text testID={`subagent-activity:${id()}`} class="truncate text-[13px] text-subtitle">{`最近一步：${line()}`}</Text>}
      </If>
      <If when={result()}>
        {(markdown) => <Result id={id()} markdown={markdown()} store={store} />}
      </If>
      <If when={facts()}>
        {(line) => <Text testID={`subagent-facts:${id()}`} class="text-xs text-description">{line()}</Text>}
      </If>
      {/* The decided approval of the call that spawned it, moved here from between the siblings of its group. */}
      <If when={props.receipt?.()}>
        {(entry) => <CompactApproval item={entry} store={store} />}
      </If>
      <If when={inRightPane() && pending().length > 0 && !store.approvalReadOnly()} else={
        <If when={featured()}>
          {(first) => (
            <CompactApproval
              item={first}
              store={store}
              covered={props.covered}
              remaining={() => Math.max(0, pending().length - 1)}
              reviewCount={reviewCount}
              onOpenReview={() => { if (reviewCount() >= 2) store.approvalReviewOpen.set(true); }}
            />
          )}
        </If>
      }>
        <View
          role="button"
          testID={`subagent-approvals-in-split:${id()}`}
          accessibilityLabel={`${pending().length} 条等你批准，在右侧处理`}
          onPress={open}
          class="flex-row items-center gap-1.5 rounded-xl bg-fill-weak px-3 py-2.5 hover:bg-fill active:bg-fill-medium"
        >
          <ShieldGlyph tone="waiting" />
          <Text class="min-w-0 flex-1 text-[13px] font-medium text-title">{`${pending().length} 条等你批准 → 在右侧处理`}</Text>
        </View>
      </If>
      {/* A question or plan review raised inside the subagent is answered here, never only in the panel. */}
      <If when={!store.questionReadOnly()}>
        <Each of={questions()} key={(entry) => entry.id}>
          {(entry) => (
            <View testID={`subagent-question:${id()}`} class="gap-2">
              <WaitingQuestion item={entry} store={store} />
            </View>
          )}
        </Each>
      </If>
      <If when={!store.approvalReadOnly()}>
        <Each of={plans()} key={(entry) => entry.id}>
          {(entry) => <PlanReviewCard item={entry} store={store} />}
        </Each>
      </If>
      <Each of={resolved()} key={(entry) => entry.id}>
        {(entry) => <CompactApproval item={entry} store={store} />}
      </Each>
    </TaskCard>
  );
}
