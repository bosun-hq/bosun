import { ProtocolError } from "@bosun/protocol";

import type {
  AttachmentMeta,
  BosunDataSource,
  QuestionAnswer,
  QuestionItem,
  QuestionPrompt,
  QuestionReply,
  QueuedMessage,
  ThreadId,
  TimelineItem,
  UserItem,
  WaitingMessage,
} from "../types.ts";
import { parseQuestionPrompts } from "./question-prompts.ts";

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

/** The question that a message says it answers. */
export function readQuestionReply(raw: unknown): { answers?: QuestionReply } {
  const { question, questions, answer } = (raw ?? {}) as Record<string, unknown>;
  if (typeof question !== "string" || !Array.isArray(questions) || !answer || typeof answer !== "object") return {};
  return {
    answers: {
      question,
      questions: parseQuestionPrompts(questions).map(({ id, header, prompt }) => ({ id, header, prompt })),
      answer: parseQuestionAnswer(answer),
    },
  };
}

/** The item of a question in the thread's record. */
export const questionRecord = (item: Pick<QuestionItem, "id" | "recordId">): string => item.recordId ?? item.id;

/** The options that a reply names, when it names nothing else. */
function pickedIn(question: QuestionPrompt, reply: string): string[] {
  const labels = question.options.map(o => o.label);
  if (labels.includes(reply)) return [reply];
  const parts = reply.split("，");
  return parts.every(part => labels.includes(part)) ? parts : [];
}

/** What a message of before the link answers, when its text can only come from the card of this question. */
function provenAnswer({ questions }: QuestionItem, reply: string): QuestionAnswer | undefined {
  const [first] = questions;
  if (!first) return undefined;
  if (questions.length === 1) {
    const selected = pickedIn(first, reply);
    return selected.length > 0 ? { [first.id]: { selected, other: null } } : undefined;
  }
  // The card writes every question above its answer.
  const answer: QuestionAnswer = {};
  let rest = reply;
  for (const [index, question] of questions.entries()) {
    const head = `${question.prompt}\n`;
    if (!rest.startsWith(head)) return undefined;
    rest = rest.slice(head.length);
    const next = questions[index + 1];
    const end = next ? rest.indexOf(`\n\n${next.prompt}\n`) : rest.length;
    if (end < 0) return undefined;
    const said = rest.slice(0, end);
    const selected = pickedIn(question, said);
    answer[question.id] = { selected, other: selected.length > 0 ? null : said };
    rest = rest.slice(end + 2);
  }
  return answer;
}

/**
 * A follow-up question does not hold up the agent. It is open until a message answers it by its ID. Machines of before did
 * not say what a message answers: there the person's next message closes the question, and it is shown as the answer only
 * if its text proves it.
 */
export function settleFollowUps(
  items: readonly TimelineItem[],
  queued: readonly Pick<QueuedMessage, "createdAt" | "answers">[],
  onTheirWay: readonly WaitingMessage[] = [],
): void {
  const way = onTheirWay.filter(w => !w.failed);
  const later = [...queued.map(q => q.createdAt), ...way.map(w => w.sentAt)];
  const replies = new Map<string, { reply: QuestionReply; id?: string }>();
  for (const { answers } of [...queued, ...way]) if (answers) replies.set(answers.question, { reply: answers });
  for (const item of items) if (item.kind === "user" && item.answers) replies.set(item.answers.question, { reply: item.answers, id: item.id });

  let next: UserItem | undefined;
  /** The questions of before the link that the message `next` may answer. */
  let proven: QuestionItem[] = [];
  const settleProven = () => {
    // The same words fit several questions, so they prove nothing.
    if (proven.length > 1) for (const item of proven) {
      delete item.answer;
      delete item.answeredBy;
    }
    proven = [];
  };
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.kind === "user" && !item.subtaskResult) {
      settleProven();
      next = item;
    }
    if (item.kind !== "question" || !item.followUp || item.state === "skipped") continue;
    delete item.answeredBy;
    delete item.followedBy;
    const known = replies.get(questionRecord(item));
    if (known) {
      item.state = "answered";
      item.answer = known.reply.answer;
      if (known.id) item.answeredBy = known.id;
      continue;
    }
    if (item.resolvedAt !== undefined) {
      item.state = "answered";
      continue;
    }
    delete item.answer;
    item.state = !item.linked && (next || later.some(at => at >= item.ts)) ? "answered" : "waiting";
    if (item.linked || !next) continue;
    const answer = next.answers ? undefined : provenAnswer(item, next.md);
    if (!answer) item.followedBy = next.id;
    else {
      Object.assign(item, { answer, answeredBy: next.id, followedBy: next.id });
      proven.push(item);
    }
  }
  settleProven();
}

/** One question and what the person said to it. */
export interface AnsweredQuestion {
  /** "提问", or which of several. */
  label: string;
  prompt: string;
  /** Empty when the answer is only known as the text of the message. */
  answer: string;
}

export function answeredQuestions({ questions, answer }: Pick<QuestionReply, "questions" | "answer">): AnsweredQuestion[] {
  return questions.map(({ id, prompt }, index) => ({
    label: questions.length > 1 ? `问题 ${index + 1}` : "提问",
    prompt,
    answer: [...(answer[id]?.selected ?? []), answer[id]?.other?.trim()].filter(Boolean).join("，"),
  }));
}

/** Questions and answers as text, for a copy or a quote. */
export const answeredText = (asked: readonly AnsweredQuestion[], md = ""): string =>
  asked.every(q => q.answer) ? asked.map(q => `${q.label}：${q.prompt}\n回答：${q.answer}`).join("\n\n")
    : `${asked.map(q => `${q.label}：${q.prompt}`).join("\n")}\n回答：${md}`;

/**
 * What each message of the thread answers. A message that no card of the thread names, and that names no question itself,
 * is not here.
 */
export function repliesOf(items: readonly TimelineItem[]): Map<string, QuestionReply> {
  const replies = new Map<string, QuestionReply>();
  for (const item of items) {
    if (item.kind === "user" && item.answers) replies.set(item.id, item.answers);
    else if (item.kind === "question" && item.answeredBy && item.answer && !replies.has(item.answeredBy)) {
      replies.set(item.answeredBy, { question: questionRecord(item), questions: item.questions, answer: item.answer });
    }
  }
  return replies;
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
  answers: QuestionReply,
): Promise<void> {
  if (running) {
    try {
      return await source.steer(threadId, text, undefined, answers);
    } catch (err) {
      if (!(err instanceof ProtocolError && NOT_STEERED.has(err.code))) throw err;
    }
  }
  await source.sendMessage(threadId, text, undefined, answers);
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
