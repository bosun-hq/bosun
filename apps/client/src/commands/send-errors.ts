import { ProtocolError, RESULT_REASONS } from "@bosun/protocol";

const notices = {
  attachment_unavailable: "机器无法读取这条消息的附件。",
  backpressure: "中继暂时拥堵，发送结果未知。",
  busy: "机器正忙，请稍后重试。",
  closed: "连接已关闭，发送结果未知。",
  disk_full: "机器的磁盘已满，消息没有发送。请腾出空间后重试。",
  draft_unavailable: "草稿未能保存在此设备，消息没有发送。",
  expired: "中继保留消息的时间已过，发送结果未知。",
  fork: "账号密钥需要恢复，暂时无法发送。",
  invalid: "消息格式或长度不符合要求。",
  internal_error: "机器处理消息时出错。",
  limited: "运行环境已达到用量上限。",
  list_behind: "账号设备列表正在同步，请稍后重试。",
  mailbox_full: "发送队列已满，请稍后重试。",
  not_readable: "机器暂时无法读取项目文件夹。",
  not_sent: "消息未交给中继，请检查连接后重试。",
  read_only_thread: "此线程为只读，消息没有发送。",
  recipient_revoked: "接收机器的访问权限已撤销，消息未发送，原文仍可复制。",
  rate_limited: "中继限制了发送频率，发送结果未知。",
  recovery_full: "已保存 16 条发送记录。请先处理其中一条，再发送这条消息。",
  relay_rejected: "中继拒绝了发送请求。",
  relay_revoked: "中继报告权限已撤销（未验证），发送结果未知。请核对对话，原文仍可复制。",
  relay_unconfirmed: "中继未确认收到消息。",
  retired_sender: "原发送设备已停用，原发送结果未知。当前设备无法重试，请核对对话或复制原文。",
  retry_expired: "安全重试期限已过，请在对话中核对发送结果。",
  retry_unavailable: "此设备无法重试这条消息，原文仍可复制。",
  revoked: "中继报告权限已撤销（未验证），发送结果未知。请核对对话，原文仍可复制。",
  revoked_device: "接收机器的访问权限已撤销，消息未发送，原文仍可复制。",
  runtime_unavailable: "机器上的运行环境暂不可用。",
  runtime_error: "运行环境处理消息时出错。",
  send_pending: "仍在等待这条消息的发送结果。",
  sender_revoked: "当前设备已停用，消息未发送。原文仍可复制，请重新登录后再发送。",
  stale_attempt: "原子任务已变更，回复未发送。",
  stale_question: "原问题已变更或已关闭，回答未发送。",
  stale_run: "要插话的那一轮已经结束。",
  thread_deleted: "这个线程已删除。",
  too_large: "消息超过中继的大小限制。",
  unauthorized: "这台设备没有发送到该线程的权限。",
  unavailable: "机器暂时无法接收消息。",
  unknown_thread: "暂时无法找到这个线程的写入机器。",
  writer_unconfirmed: "中继已收到消息，接收机器尚未确认。",
} as const;

export type SendFailureKind = keyof typeof notices;

function knownKind(code: string): code is SendFailureKind {
  return Object.hasOwn(notices, code);
}

export function composerSendNotice(error: unknown, uncertain: boolean): string | null {
  if (error instanceof ProtocolError && knownKind(error.code)) {
    if (uncertain && error.code === "too_large") return "中继拒绝了过大的请求，原发送结果未知。";
    if (uncertain && error.code === "relay_rejected") return "中继拒绝了重试，原发送结果未知。";
    if (uncertain && (error.code === "recipient_revoked" || error.code === "revoked_device")) {
      return "接收机器的访问权限已撤销，原发送结果未知。请核对对话，原文仍可复制。";
    }
    if (uncertain && error.code === "sender_revoked") {
      return "当前设备已停用，原发送结果未知。无法重试，原文仍可复制，请重新登录核对。";
    }
    if (!uncertain && error.code === "closed") return "连接已关闭，请重新连接后发送。";
    return notices[error.code];
  }
  return uncertain ? "发送结果未知。" : null;
}

// Log only a bounded category and the optional command id, never exception text or an envelope.
export function logSendFailure(error: unknown, commandId?: string): void {
  const code = error instanceof ProtocolError ? error.code : "";
  const kind = knownKind(code) || (RESULT_REASONS as readonly string[]).includes(code) ? code : "unexpected";
  console.warn("[bosun] message send", { kind, ...(commandId && { commandId }) });
}
