import { usageLimit } from "../failures.ts";
import { canonicalBytes, sha256 } from "@bosun/crypto";
import { b64u, type ItemStatus } from "@bosun/protocol";
import type { Failure, QuestionAnswer } from "../types.ts";
import { object, type JsonObject, RpcError } from "./rpc.ts";

export function digest(value: unknown) {
  return b64u(sha256(canonicalBytes(value)));
}

export const string = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;
export const id = (value: unknown): string | undefined => string(value) || undefined;

/** Preserve native shell source exactly. Actual argv stays an array (#92). */
export function nativeCommand(value: unknown): string[] | { shell: string } | undefined {
  if (typeof value === "string") return value.length > 0 ? { shell: value } : undefined;
  if (Array.isArray(value) && value.length > 0 && value.every(arg => typeof arg === "string")) return value;
}

export interface CodexQuestion {
  id: string;
  header: string;
  prompt: string;
  multiSelect: false;
  allowOther: boolean;
  options: { label: string; description?: string }[];
}

export function nativeQuestions(value: unknown): CodexQuestion[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > 4) return;
  const questions: CodexQuestion[] = [];
  const ids = new Set<string>();
  for (const entry of value) {
    const question = object(entry);
    const key = id(question?.id);
    const prompt = string(question?.question);
    if (!key || prompt === undefined || ids.has(key)) return;
    ids.add(key);
    const options = Array.isArray(question?.options) ? question.options.flatMap(option => {
      const label = id(object(option)?.label);
      const description = string(object(option)?.description);
      return label ? [{ label, ...(description !== undefined && { description }) }] : [];
    }) : [];
    if (new Set(options.map(option => option.label)).size !== options.length) return;
    questions.push({ id: key, header: string(question?.header) ?? "", prompt,
      multiSelect: false, allowOther: question?.isOther === true || options.length === 0, options });
  }
  return questions;
}

export function nativeAnswers(questions: readonly CodexQuestion[], input: Readonly<Record<string, QuestionAnswer>>) {
  if (Object.keys(input).length !== questions.length) return;
  const answers: [string, { answers: string[] }][] = [];
  for (const question of questions) {
    const answer = Object.hasOwn(input, question.id) ? input[question.id] : undefined;
    if (!answer || answer.note !== null || !Array.isArray(answer.selected) || answer.selected.length > 1) return;
    const selected = answer.selected[0];
    if (answer.selected.length === 1) {
      if (answer.other !== null || !selected || !question.options.some(option => option.label === selected)) return;
      answers.push([question.id, { answers: [selected] }]);
    } else {
      if (!question.allowOther || typeof answer.other !== "string" || !answer.other.trim()) return;
      answers.push([question.id, { answers: [answer.other] }]);
    }
  }
  return Object.fromEntries(answers);
}

export function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function itemStatus(value: unknown, fallback: ItemStatus): ItemStatus {
  switch (value) {
    case "inProgress": case "pending": return "running";
    case "completed": case "succeeded": return "completed";
    case "failed": return "failed";
    case "declined": return "declined";
    case "interrupted": return "interrupted";
    case "cancelled": return "cancelled";
    default: return fallback;
  }
}

export interface Change {
  path: string;
  kind: "add" | "update" | "delete";
  diff: string;
  movePath?: string;
}

export function fileChanges(raw: unknown): Change[] | undefined {
  if (!Array.isArray(raw)) return;
  const changes: Change[] = [];
  for (const entry of raw) {
    const change = object(entry);
    const path = id(change?.path);
    const diff = string(change?.diff);
    const nativeKind = object(change?.kind);
    const kind = nativeKind?.type ?? change?.kind;
    if (!path || diff === undefined || (kind !== "add" && kind !== "update" && kind !== "delete")) return;
    const movePath = id(nativeKind?.move_path);
    changes.push({ path, kind, diff, ...(movePath && { movePath }) });
  }
  return changes;
}

export function commandOutput(value: unknown): JsonObject {
  if (typeof value !== "string") return { output: null, outputBytes: 0, outputTruncated: false };
  const bytes = new TextEncoder().encode(value);
  const limit = 64 * 1024;
  return {
    output: bytes.length <= limit ? value : new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(0, limit), { stream: true }),
    outputBytes: bytes.length,
    outputTruncated: bytes.length > limit,
  };
}

export function planSteps(raw: unknown) {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap(entry => {
    const step = object(entry);
    const text = string(step?.step);
    return text === undefined ? [] : [{
      text, status: step?.status === "pending" ? "pending" : itemStatus(step?.status, "pending"),
    }];
  });
}

const usageClasses = new Set([
  "sessionBudgetExceeded", "usageLimitExceeded", "rateLimitExceeded", "apiKeySpendLimitExceeded",
  "projectSpendLimitExceeded", "organizationSpendLimitExceeded",
]);
const permissionClasses = new Set([
  "unauthorized", "sandboxError", "inferenceHookDenied", "cyberPolicy", "bioPolicy",
  "misalignmentPolicyViolation", "tooManyDenials",
]);
const validationClasses = new Set(["badRequest", "contextWindowExceeded", "threadRollbackFailed", "activeTurnNotSteerable"]);
const transportClasses = new Set(["httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected"]);
const providerClasses = new Set([
  "flexUnavailable", "serverOverloaded", "policyCapacityUnavailable", "internalServerError",
  "responseTooManyFailedAttempts", "modelNotFound",
]);

export const codexThreadWriterConflict = "thread_writer_conflict";

export function classify(error: unknown): Failure & { native: JsonObject } {
  const raw = error instanceof RpcError ? object(error.detail.data) : object(error);
  const info = raw?.codexErrorInfo;
  const variant = string(info) ?? Object.keys(object(info) ?? {})[0];
  const code = error instanceof RpcError ? error.code : undefined;
  const http = variant ? number(object(object(info)?.[variant])?.httpStatusCode) : undefined;
  const native = { ...(variant && { variant }), ...(http !== undefined && { httpStatusCode: http }),
    ...(code !== undefined && { code }) };
  const message = string(error instanceof RpcError ? error.detail.message : raw?.message);
  const writerLock = /\b(?:already has an active writer|open in another Codex (?:client|process|app))\b/i;
  if (message && writerLock.test(message)) {
    // Raw native errors can contain paths. Only publish the fixed conflict message.
    return { class: "permission_error", retryable: true,
      message: "This thread is open in another Codex client. Close it there, then try again.",
      native: { ...native, reason: codexThreadWriterConflict } };
  }
  let result: Failure;
  if ((variant && usageClasses.has(variant)) || http === 429) {
    result = usageLimit(null);
  } else if ((variant && permissionClasses.has(variant)) || http === 401 || http === 403) {
    result = { class: "permission_error", retryable: false, message: "Codex denied the operation" };
  } else if ((variant && validationClasses.has(variant)) || code === -32600 || code === -32602 || http === 400) {
    result = { class: "validation_error", retryable: false, message: "Codex rejected the operation" };
  } else if (variant && transportClasses.has(variant)) {
    result = { class: "transport_error", retryable: true, message: "Codex provider connection failed" };
  } else if ((variant && providerClasses.has(variant)) || code === -32603 || (http !== undefined && http >= 500)) {
    result = { class: "provider_error", retryable: variant !== "modelNotFound", message: "Codex provider failed" };
  } else {
    result = { class: "unknown", retryable: false, message: "Codex reported an error" };
  }
  return { ...result, native };
}

type Usage = { input: number; cachedInput: number; output: number; reasoning: number };
export const zeroUsage: Usage = { input: 0, cachedInput: 0, output: 0, reasoning: 0 };

export function usageSample(value: unknown): Usage | undefined {
  const sample = object(value);
  const input = number(sample?.inputTokens);
  const cachedInput = number(sample?.cachedInputTokens);
  const output = number(sample?.outputTokens);
  const reasoning = number(sample?.reasoningOutputTokens);
  if (input === undefined || cachedInput === undefined || output === undefined || reasoning === undefined ||
      ![input, cachedInput, output, reasoning].every(count => Number.isSafeInteger(count) && count >= 0)) return;
  return { input, cachedInput, output, reasoning };
}

export function usageSince(total: Usage, baseline: Usage): Usage | undefined {
  const usage = {
    input: total.input - baseline.input,
    cachedInput: total.cachedInput - baseline.cachedInput,
    output: total.output - baseline.output,
    reasoning: total.reasoning - baseline.reasoning,
  };
  return Object.values(usage).some(value => value < 0) ? undefined : usage;
}
