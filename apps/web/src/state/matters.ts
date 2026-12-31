import { secretEndsAt, stripMarkdown, type ApprovalItem, type PlanReviewItem, type QuestionItem, type SecretItem, type TimelineItem } from "@bosun/client-core";
import { askedFor } from "../components/cards/asked-for.ts";

/** Something in a thread that the person has to decide, or decided. */
export type Matter = QuestionItem | ApprovalItem | PlanReviewItem | SecretItem;

const isMatter = (item: TimelineItem): item is Matter =>
  item.kind === "question" || item.kind === "approval" || item.kind === "plan_review" || item.kind === "secret";

export function isOpenMatter(item: Matter, now = Date.now()): boolean {
  if (item.kind === "approval") return item.state === "pending";
  if (item.kind === "secret" && (secretEndsAt(item) ?? Infinity) <= now) return false;
  return item.state === "waiting";
}

/** All of them, the oldest first. */
export function mattersOf(items: readonly TimelineItem[]): { open: Matter[]; handled: Matter[] } {
  const all = items.filter(isMatter);
  return { open: all.filter(item => isOpenMatter(item)), handled: all.filter(item => !isOpenMatter(item)) };
}

export const MATTER_FACE: Record<Matter["kind"], { label: string; icon: string }> = {
  question: { label: "提问", icon: "help" },
  approval: { label: "批准", icon: "shield" },
  plan_review: { label: "计划确认", icon: "list" },
  secret: { label: "密钥", icon: "key" },
};

/** What it is about, in one line. */
export function matterTitle(item: Matter): string {
  switch (item.kind) {
    case "question": {
      const [first] = item.questions;
      const line = (first?.prompt ?? "").split("\n").map(text => stripMarkdown(text).trim()).find(Boolean);
      const { length } = item.questions;
      return `${line || first?.header || "提问"}${length > 1 ? ` 等 ${length} 个问题` : ""}`;
    }
    case "approval": return askedFor(item);
    case "plan_review": return item.title;
    case "secret": return item.label;
  }
}

export function matterOutcome(item: Matter): string {
  switch (item.kind) {
    case "question": return item.state === "answered" ? "已回答" : item.followUp ? "已忽略" : "已跳过";
    case "approval": return item.state === "approved" ? "已批准" : item.state === "declined" ? "已拒绝" : "已取消";
    case "plan_review": return item.state === "approved" ? "已开始" : item.state === "declined" ? "已退回" : "已取消";
    case "secret": return { waiting: "已过期", saved: "已保存", declined: "已拒绝", expired: "已过期", cancelled: "已取消", deleted: "已删除" }[item.state];
  }
}
