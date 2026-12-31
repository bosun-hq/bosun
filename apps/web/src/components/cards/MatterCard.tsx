import { isThreadHandedOver, modeCeiling, type ApprovalItem, type BosunDataSource, type ThreadSummary } from "@bosun/client-core";
import type { Matter } from "../../state/matters.ts";
import { approvalPlace } from "./approval-place.ts";
import { ApprovalCard, type FullAccess } from "./ApprovalCard.tsx";
import { PlanReviewCard } from "./PlanReviewCard.tsx";
import { QuestionCard } from "./QuestionCard.tsx";
import { SecretCard } from "./SecretCard.tsx";
import { SubtaskStage } from "../SubtaskStages.tsx";

function fullAccessOf(source: BosunDataSource, { id, location }: ThreadSummary): FullAccess {
  const machine = source.machines().find(m => m.id === location.machineId) ?? null;
  const cap = modeCeiling(machine, location.runtimeId);
  return {
    ...(cap && cap !== "full_access" ? { blocked: "受本机权限上限限制，无法开启" }
      : location.permissionMode === "full_access" ? { blocked: "本线程已开启「完全放行」模式" }
      // The others take another mode only between turns, and this has to come before the approval.
      : location.runtimeId !== "claude" && location.runtimeId !== "codex" ? { blocked: "请先处理当前审批。可在输入框切换权限，本轮结束后生效。" }
      : {}),
    machine: location.machineName,
    folder: location.path || location.project || "当前工作目录",
    dirty: location.workspaceMode === "main" ? machine?.projects.find(project => project.id === location.projectId)?.dirty : undefined,
    turnOn: () => source.setThreadPermissionMode(id, "full_access"),
  };
}

/** Whether the thread still takes answers. */
export const takesAnswers = (summary: ThreadSummary) => !isThreadHandedOver(summary) && !summary.location.machineRemoved;

/** The card of something that the person decides, wired to its thread. It is the same in the conversation and in the panel. */
export function MatterCard({ source, summary, item, highlighted = false, keys = false, others = 0, onShow }: {
  source: BosunDataSource;
  summary: ThreadSummary;
  item: Matter;
  highlighted?: boolean;
  /** The keyboard answers a question. */
  keys?: boolean;
  /** How many other approvals wait. */
  others?: number;
  onShow?: (() => void) | undefined;
}) {
  const { id: threadId, location } = summary;
  switch (item.kind) {
    case "question": return <QuestionCard item={item} highlighted={highlighted} keys={keys} onAnswer={(id, answer) => source.answerQuestion(threadId, id, answer)} />;
    case "plan_review": return <PlanReviewCard item={item} highlighted={highlighted} onReview={(id, decision) => source.reviewPlan(threadId, id, decision)} />;
    case "secret": return (
      <SecretCard
        item={item}
        highlighted={highlighted}
        onProvide={(id, value, delivery) => source.provideSecret(threadId, id, value, delivery)}
        onDecline={id => source.declineSecret(threadId, id)}
        onDelete={source.deleteSecret && (id => source.deleteSecret!(threadId, id))}
      />
    );
    case "stage_merge":
    case "stage_start": return (
      <SubtaskStage task={item.task} siblings={source.subtasks().filter(other => other.parentThreadId === threadId)} source={source} inPanel />
    );
    case "approval": return (
      <ApprovalCard
        item={item satisfies ApprovalItem}
        highlighted={highlighted}
        machine={location.machineName}
        runtime={location.runtime}
        place={approvalPlace(summary, item.cwd)}
        others={others}
        onShow={onShow}
        fullAccess={fullAccessOf(source, summary)}
        onRevoke={source.machineTools && (rule => source.machineTools!.revokeRememberedApproval(location.machineId, rule))}
        onApprove={async (id, decision, feedback) => {
          await source.approve(threadId, id, decision, feedback);
        }}
      />
    );
  }
}
