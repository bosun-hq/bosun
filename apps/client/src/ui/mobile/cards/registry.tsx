// The cards of a conversation on the iPhone (Mobile-Thread, Mobile-Secret-Request, and the phone versions of Desktop-Interactions and
// Desktop-Subtask-States): which timeline item draws as a phone card. `mobileCard` returns the card of an item, or nothing,
// and then the thread page falls back to the desktop row for it. Each card reads its item live from the store by id, so a
// state change (decided, answered, finished) redraws it in place whichever snapshot the caller held.
import { type JSX, View } from "nsh";
import type { TimelineItem } from "../../../data/types";
import type { Store } from "../../../store";
import { parentPausedCompletion } from "../../limits/ParentPausedCard";
import { TaskResultRow } from "../../TaskResultRow";
import { MobileApprovalCard } from "./ApprovalCard";
import { MobileArtifactCard } from "./ArtifactCard";
import { MobilePlanReviewCard } from "./PlanReviewCard";
import { MobileQuestionCard } from "./QuestionCard";
import { MobileSecretCard } from "./SecretCard";
import { MobileSubagentCard } from "./SubagentCard";
import { MobileSubtaskCard, type MobileCardOptions } from "./SubtaskCard";

export type { MobileCardOptions };

/** The item as the store has it now, else the one the caller passed (a card of a thread that has just closed keeps drawing). */
const live = <K extends TimelineItem["kind"]>(store: Store, item: Extract<TimelineItem, { kind: K }>) => () =>
  (store.displayItems().find((x) => x.id === item.id && x.kind === item.kind) as Extract<TimelineItem, { kind: K }> | undefined) ?? item;

/**
 * The phone card of a timeline item: approval, question, plan review, secret request, subtask, subagent. `options.openThread` is how a
 * card leaves for the child session (the thread page pushes the child's page); without it a card draws no 打开子会话.
 * A subtask paused at a usage limit, or finished while its parent is paused, keeps the desktop card (the limit's own actions).
 */
export function mobileCard(store: Store, item: TimelineItem, options?: MobileCardOptions): JSX.Element | undefined {
  switch (item.kind) {
    case "task_result":
      return <TaskResultRow item={live(store, item)} store={store} phone openThread={options?.openThread} />;
    case "approval": return <MobileApprovalCard item={live(store, item)} store={store} />;
    case "artifact": return <MobileArtifactCard item={live(store, item)} store={store} />;
    case "question": return <MobileQuestionCard item={live(store, item)} store={store} />;
    case "plan_review": return <MobilePlanReviewCard item={live(store, item)} store={store} />;
    case "secret": return <MobileSecretCard item={live(store, item)} store={store} />;
    case "subagent": return <MobileSubagentCard item={live(store, item)} store={store} options={options} />;
    // The phone does not fold parallel subagents (the board draws no group row there): each child is its card.
    // The members are read from the live group: a sibling that joins later keeps the group's id.
    case "subagent_group": {
      const group = live(store, item);
      return (
        <View class="gap-2">
          <Each of={group().members} key={(member) => member}>
            {(member) => <If when={store.subagent(member())}>{(child) => (
              <MobileSubagentCard item={child} store={store} options={options} receipt={() => {
                const approval = store.spawnApproval(child());
                return approval && group().receipts.includes(approval.id) ? approval : undefined;
              }} />
            )}</If>}
          </Each>
        </View>
      );
    }
    case "subtask":
      if ((item.state === "paused" && !store.readOnly() && store.limits.attempt(item.id)) || parentPausedCompletion(item, store)) return undefined;
      return <MobileSubtaskCard item={live(store, item)} store={store} options={options} />;
    default: return undefined;
  }
}
