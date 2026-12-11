import { sha256 } from "@bosun/crypto";
import { b64u, normalizePermissionMode, type RecordBody } from "@bosun/protocol";
import type { ApprovalOptions, PlanApprovalMode } from "../commands/types";
import { wireTaskId } from "./incoming-tasks";
import type { ApprovalItem, Question, QuestionItem, SubtaskContext, TokenizedDiff } from "./types";

export type SubtaskQuestion = {
  child: string;
  attempt: string;
  request: string;
  bind: string;
  item: QuestionItem;
};

export type SubtaskFileChangePreview = {
  summary: string;
  counts?: { added: number; removed: number };
  diff?: TokenizedDiff;
  diffs?: ApprovalItem["diffs"];
  reason?: string;
};

export type SubtaskApproval = {
  child: string;
  machine: string;
  attempt: string;
  item: string;
  request: string;
  bind: string;
} & ({
  kind: "approval_request";
  detail: string;
  fileChange?: SubtaskFileChangePreview;
  approve: boolean;
  decline: boolean;
} | ({
  kind: "plan_review";
} & PlanReviewData));

export function hasSubtaskFilePatch(value: SubtaskApproval | undefined): boolean {
  return value?.kind === "approval_request" && !!(value.fileChange?.diffs?.length || value.fileChange?.diff);
}

export type SubtaskApprovalOptions = Pick<ApprovalOptions, "mode" | "feedback">;

type PlanReviewData = { markdown: string; planHash: string; modes: PlanApprovalMode[] };

function runtimeMode(value: unknown): value is PlanApprovalMode {
  return normalizePermissionMode(value) !== undefined;
}

export function subtaskPlanReview(record: RecordBody): PlanReviewData | undefined {
  const { markdown, planHash, modes } = record.data;
  if (record.kind !== "plan_review" || typeof markdown !== "string" || !markdown.trim() ||
      typeof planHash !== "string" || b64u(sha256(new TextEncoder().encode(markdown))) !== planHash ||
      !Array.isArray(modes) || !modes.length || !modes.every(runtimeMode) ||
      new Set(modes).size !== modes.length) return;
  return { markdown, planHash, modes };
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function questionOptions(value: unknown): Question[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > 4) return;
  const result: Question[] = [];
  for (const question of value) {
    const { id, header, prompt, multiSelect, allowOther, options } = object(question);
    if (!wireTaskId(id) || result.some(q => q.id === id) || typeof prompt !== "string" ||
        typeof multiSelect !== "boolean" || typeof allowOther !== "boolean" || !Array.isArray(options)) return;
    const choices: Question["options"] = [];
    for (const option of options) {
      const { label, description, recommended, preview } = object(option);
      if (typeof label !== "string" || !label || choices.some(choice => choice.label === label)) return;
      choices.push({
        label, ...(typeof description === "string" && { description }),
        ...(recommended === true && { recommended }), ...(typeof preview === "string" && { preview }),
      });
    }
    if (!allowOther && !choices.length) return;
    result.push({ id, header: typeof header === "string" ? header : "", prompt, multiSelect, allowOther, options: choices });
  }
  return result;
}

export function contextFromInitialMessage(record: RecordBody | undefined, parent: string): SubtaskContext | undefined {
  if (record?.kind !== "user_message" || record.status !== "completed") return;
  const { text, origin, from, attachments, refs } = record.data;
  if (origin !== "agent" || from !== parent || typeof text !== "string") return;
  return {
    text,
    attachments: Array.isArray(attachments) ? attachments.flatMap(value => {
      const { name } = object(value);
      return typeof name === "string" && name ? [name] : [];
    }) : [],
    // The child input carries bare IDs. #48/#44 track the source/version binding required to open them here.
    refs: Array.isArray(refs) ? refs.flatMap(value => {
      const { ref } = object(value);
      return wireTaskId(ref) ? [ref] : [];
    }) : [],
  };
}

/**
 * The card's text is what a replacement that ended before it was sent was to send (§8.8). It checks the card's retry and
 * reassign offers, and is never shown as context the child received.
 */
export function neverSent(record: RecordBody): boolean {
  return object(record.data.contextSent).unsent === true;
}

export function contextFromTask(record: RecordBody): SubtaskContext | undefined {
  const { text, refs, attachments, parentHistory } = object(record.data.contextSent);
  if (record.kind !== "task" || parentHistory !== false || typeof text !== "string" ||
      !Array.isArray(refs) || !refs.every(wireTaskId) ||
      !Array.isArray(attachments) || !attachments.every(wireTaskId)) return;
  return { text, refs, attachments };
}
