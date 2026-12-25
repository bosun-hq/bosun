import { ProtocolError } from "@bosun/protocol";

import type {
  AttachmentMeta,
  BosunDataSource,
  QuestionAnswer,
  QuestionItem,
  QueuedMessage,
  ThreadId,
  TimelineItem,
  UserItem,
  WaitingMessage,
} from "../types.ts";

/**
 * The outcome of a subtask reaches its parent as a message, written for the agent. This reads it back, so the user sees
 * whose result it is instead of an ID. Only the daemon gives a message this item ID.
 */
export function readSubtaskResult(itemId: string, text: string): Pick<UserItem, "md"> & Partial<Pick<UserItem, "subtaskResult">> {
  const head = itemId.startsWith("itm_task_result_") ? /^\[result of ([^\]\s]+)\]( \(failed\))?\n?/.exec(text) : null;
  if (!head) return { md: text };
  return { md: text.slice(head[0].length), subtaskResult: { taskId: head[1]!, failed: Boolean(head[2]) } };
}

/** Whether a file is a picture that the app draws. */
const isPicture = (name: string, mime: string) =>
  mime ? /^image\/(?:png|jpeg|gif|webp)$/.test(mime) : /\.(?:png|jpe?g|gif|webp)$/i.test(name);

const isLength = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

/** The files that a record names. `readAttachment` reads their content. */
export function messageAttachments(raw: unknown): { attachments?: AttachmentMeta[] } {
  const attachments = (Array.isArray(raw) ? raw : []).flatMap((value, index): AttachmentMeta[] => {
    const { id, name, size, mime, width, height } = (value ?? {}) as Record<string, unknown>;
    if (typeof name !== "string" || !name) return [];
    const type = typeof mime === "string" ? mime : "";
    return [{
      id: typeof id === "string" ? id : `${index}`,
      name,
      bytes: typeof size === "number" ? size : 0,
      mime: type,
      // Without an ID its content cannot be asked for.
      kind: typeof id === "string" && isPicture(name, type) ? "image" : "file",
      ...(isLength(width) && isLength(height) ? { width, height } : {}),
    }];
  });
  return attachments.length ? { attachments } : {};
}

/** The answer in a record. What does not fit is left out. */
export function parseQuestionAnswer(raw: object): QuestionAnswer {
  const answer: QuestionAnswer = {};
  for (const [id, value] of Object.entries(raw)) {
    const { selected, other } = (value ?? {}) as { selected?: unknown; other?: unknown };
    answer[id] = {
      selected: Array.isArray(selected) ? selected.filter((s): s is string => typeof s === "string") : [],
      other: typeof other === "string" && other ? other : null,
    };
  }
  return answer;
}

/** The options that the reply to a follow-up question names, when it names nothing else. */
function pickedIn(question: QuestionItem["questions"][number], reply: string | undefined): string[] {
  const labels = question.options.map(o => o.label);
  if (reply !== undefined && labels.includes(reply)) return [reply];
  const parts = reply?.split("，") ?? [];
  return parts.every(part => labels.includes(part)) ? parts : [];
}

/** A follow-up question does not hold up the agent. It is open until the person's next message, which answers it. */
export function settleFollowUps(
  items: readonly TimelineItem[],
  queued: readonly Pick<QueuedMessage, "createdAt">[],
  onTheirWay: readonly WaitingMessage[] = [],
): void {
  const later = [...queued.map(q => q.createdAt), ...onTheirWay.filter(w => !w.failed).map(w => w.sentAt)];
  let replied = false;
  let reply: string | undefined;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.kind === "user" && !item.subtaskResult) {
      replied = true;
      reply = item.md;
    }
    else if (item.kind === "question" && item.followUp && item.state !== "skipped") {
      item.state = replied || later.some(at => at >= item.ts) ? "answered" : "waiting";
      const [question] = item.questions;
      const picked = question && item.questions.length === 1 ? pickedIn(question, reply) : [];
      if (picked.length > 0) item.answer = { [question!.id]: { selected: picked, other: null } };
    }
  }
}

/** The message that answers a follow-up question. */
export function followUpReply(item: Pick<QuestionItem, "questions">, answer: QuestionAnswer): string {
  const replies = item.questions.flatMap(q => {
    const { selected = [], other } = answer[q.id] ?? {};
    const reply = [...selected, other?.trim()].filter(Boolean).join("，");
    return reply ? [{ prompt: q.prompt, reply }] : [];
  });
  if (item.questions.length === 1) return replies[0]?.reply ?? "";
  return replies.map(r => `${r.prompt}\n${r.reply}`).join("\n\n");
}

/** Refusals after which the message is certain to be neither with the agent nor in its queue. */
const NOT_STEERED = new Set(["stale_run", "runtime_error", "runtime_unavailable"]);

/** Sends the answer to a follow-up question. An agent at work gets it at once: it may be waiting for just that. */
export async function sendFollowUpReply(
  source: Pick<BosunDataSource, "sendMessage" | "steer">,
  threadId: ThreadId,
  running: boolean,
  text: string,
): Promise<void> {
  if (running) {
    try {
      return await source.steer(threadId, text);
    } catch (err) {
      if (!(err instanceof ProtocolError && NOT_STEERED.has(err.code))) throw err;
    }
  }
  await source.sendMessage(threadId, text);
}

/** Leaves out a message that only repeats the question card after it. Some agents send both. */
export function withoutRepeatedQuestions(items: readonly TimelineItem[]): TimelineItem[] {
  return items.filter((item, i) => {
    const card = items[i + 1];
    if (item.kind !== "assistant" || item.streaming || card?.kind !== "question" || !card.followUp) return true;
    // The longest text goes first, so a label inside another one does not leave a rest behind.
    const asked = card.questions.flatMap(q => [q.prompt, ...q.options.map(o => o.label)]).sort((a, b) => b.length - a.length);
    const rest = asked.reduce((text, part) => text.split(part).join(""), item.md);
    return /[\p{L}\p{N}]/u.test(rest.replace(/^\s*\d+[.)、]/gm, ""));
  });
}
