// What the queue says when the machine refuses an action on a queued message (`queue_edit`, protocol §5.4). The writer's reason
// names what went wrong; an unknown reason keeps the action's plain "失败，请重试".

export type QueueAction = "promote" | "edit" | "cancel";

const fallback: Record<QueueAction, string> = {
  promote: "立即发送失败，请重试",
  edit: "保存失败，请重试",
  cancel: "取消失败，请重试",
};

const byReason: Record<string, string | Partial<Record<QueueAction, string>>> = {
  denied: { promote: "这条消息不能立即发送", edit: "这条消息不能修改", cancel: "这条消息不能取消" },
  busy: "机器正在处理另一条消息，请稍后再试",
  stale_run: { promote: "这一轮已经结束，消息会按顺序发出", edit: "这一轮已经结束，请重试", cancel: "这一轮已经结束，请重试" },
  limited: { promote: "已达用量上限，重置后按顺序发出", edit: "已达用量上限，请稍后再试", cancel: "已达用量上限，请稍后再试" },
  expired: "这条消息已过期，不会再发送",
  already_dispatched: { promote: "这条消息已经发出", edit: "这条消息已经发出，无法修改", cancel: "这条消息已经发出，无法取消" },
  runtime_unavailable: "运行时暂时不可用，请稍后再试",
  unavailable: "机器暂时无法处理，请稍后再试",
};

/** The reason a rejected command carries (`ProtocolError.code`), if any. */
function reasonOf(error: unknown): string | undefined {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : undefined;
}

export function queueActionError(action: QueueAction, error: unknown): string {
  const reason = reasonOf(error);
  const text = reason !== undefined && Object.hasOwn(byReason, reason) ? byReason[reason] : undefined;
  if (typeof text === "string") return text;
  return text?.[action] ?? fallback[action];
}
