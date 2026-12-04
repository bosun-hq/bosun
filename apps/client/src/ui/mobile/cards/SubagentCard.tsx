// A runtime's own subagent on the iPhone (Desktop-Subtask-States anatomy): series dot, "子智能体 · machine · runtime", the state pill, the title,
// what it is doing or its result, and the approvals, questions and plan reviews it waits on, answered right in the card
// through the same decisions as the desktop card. Its transcript has no side panel on a phone: the foot row opens the child
// thread only when the runtime has one (Codex's), and is not drawn otherwise.
import { Text, View } from "nsh";
import { reviewEligible } from "../../../data/approval-review";
import { elapsedLabel } from "../../../data/subagent";
import { activityLine, subagentFacts } from "../../../data/subagentGroup";
import type { ApprovalItem, PlanReviewItem, QuestionItem, SubagentItem } from "../../../data/types";
import type { Store } from "../../../store";
import { Clock } from "../../Clock";
import { seriesColor } from "../../kit";
import { phoneCardMarkdown } from "../../markdown";
import { PlainCodeBlock } from "../../Code";
import { openMessageLink } from "../../links";
import { SafeMarkdown } from "../../SafeMarkdown";
import { subagentLook, subagentWaits, subagentWhere, waitingBadge } from "../../SubagentCard";
import { MobileCompactApproval } from "./ApprovalCard";
import { CardBadge, PhoneCard } from "./kit";
import { MobilePlanReviewCard } from "./PlanReviewCard";
import { MobileWaitingQuestion } from "./QuestionCard";
import type { MobileCardOptions } from "./SubtaskCard";

/** The decided approvals one card lists; the full list is in the child session. */
const RESOLVED_SHOWN = 3;

export function MobileSubagentCard(props: { item: () => SubagentItem; store: Store; options?: MobileCardOptions; receipt?: () => ApprovalItem | undefined }) {
  const { store } = props;
  const id = () => props.item().id;
  const where = () => subagentWhere(store, props.item());
  const waiting = () => subagentWaits(store, props.item());
  const look = () => subagentLook[props.item().state];
  const approvals = () => store.subagentItems(id()).filter((entry): entry is ApprovalItem & { subagent?: string } => entry.kind === "approval");
  const pending = () => approvals().filter((entry) => entry.state === "pending");
  const reviewCount = () => store.allDecidableApprovals().filter(reviewEligible).length;
  const resolved = () => approvals().filter((entry) => entry.state !== "pending").slice(-RESOLVED_SHOWN);
  const questions = () => store.subagentItems(id()).filter((entry): entry is QuestionItem & { subagent?: string } =>
    entry.kind === "question" && entry.state === "waiting");
  const plans = () => store.subagentItems(id()).filter((entry): entry is PlanReviewItem & { subagent?: string } =>
    entry.kind === "plan_review" && entry.state === "waiting");
  const badge = () => waitingBadge(waiting()) ?? look();
  const child = () => store.subagentThread(id());
  const open = () => { const thread = child(); if (thread) props.options?.openThread?.(thread); };
  const running = () => props.item().state === "running";
  const activity = () => running() ? activityLine(props.item().body) : "";
  const result = () => running() ? "" : props.item().body;
  return (
    <PhoneCard
      testID={`subagent:${id()}`}
      label={`子智能体：${badge().label}`}
      ring={waiting() === "approval" ? "warning" : waiting() === "question" || waiting() === "plan" ? "info" : props.item().state === "failed" ? "danger" : "neutral"}
      dot={seriesColor(where().runtime)}
      title={["子智能体", where().machine, where().runtime].filter(Boolean).join(" · ")}
      badge={<CardBadge testID={`subagent-state:${id()}`} text={badge().label} tone={badge().tone} />}
      foot={props.options?.openThread && child() ? {
        label: "打开子会话", onPress: open, testID: `open:${id()}`,
        // The clock is a leaf: it ticks while the subagent runs and freezes when it ends.
        meta: <Clock running={() => running() && props.item().startedAt !== undefined} read={(now) => elapsedLabel(props.item(), now)} />,
      } : null}
    >
      <Text class="text-[15px] font-medium leading-[21px] text-title">{props.item().title}</Text>
      <If when={activity()}>
        {(line) => <Text class="text-[15px] leading-[21px] text-subtitle">{`最近一步：${line()}`}</Text>}
      </If>
      <If when={result()}>
        {(body) => <SafeMarkdown markdown={body()} selectable classes={phoneCardMarkdown} renderCodeBlock={PlainCodeBlock} onLinkPress={({ url }) => openMessageLink(store, url)} />}
      </If>
      <If when={subagentFacts(props.item())}>
        {(line) => <Text class="text-[13px] text-description">{line()}</Text>}
      </If>
      <If when={props.receipt?.()}>
        {(entry) => <MobileCompactApproval item={entry} store={store} />}
      </If>
      <If when={pending()[0]}>
        {(first) => (
          <MobileCompactApproval
            item={first}
            store={store}
            remaining={() => Math.max(0, pending().length - 1)}
            reviewCount={reviewCount}
            onOpenReview={() => { if (reviewCount() >= 2) store.approvalReviewOpen.set(true); }}
          />
        )}
      </If>
      {/* A question or plan review raised inside the subagent is answered here, never only in a panel. */}
      <If when={!store.questionReadOnly()}>
        <Each of={questions()} key={(entry) => entry.id}>
          {(entry) => <View testID={`subagent-question:${id()}`}><MobileWaitingQuestion item={entry} store={store} /></View>}
        </Each>
      </If>
      <If when={!store.approvalReadOnly()}>
        <Each of={plans()} key={(entry) => entry.id}>
          {(entry) => <MobilePlanReviewCard item={entry} store={store} />}
        </Each>
      </If>
      <Each of={resolved()} key={(entry) => entry.id}>
        {(entry) => <MobileCompactApproval item={entry} store={store} />}
      </Each>
    </PhoneCard>
  );
}
