import type { ItemStatus, RecordBody } from "./types.ts";

export const RUN_PROGRESS_MAX_CHILDREN = 64;
export const RUN_PROGRESS_MAX_BYTES = 4096;
export const RUN_PROGRESS_BLOCKERS = {
  approval_request: "approval",
  secret_request: "secret_request",
  plan_review: "plan_review",
  question: "question",
} as const;

export type WaitingFor = typeof RUN_PROGRESS_BLOCKERS[keyof typeof RUN_PROGRESS_BLOCKERS];
export type ProgressTerminal = "completed" | "failed" | "cancelled" | "interrupted";
export type ChildProgressStatus = "pending" | "running" | ProgressTerminal;
type ChildTimes = { spawnedAt?: number; startedAt?: number; endedAt?: number };
export type RunProgressData =
  | { type: "turn"; startedAt: number; waitingFor?: WaitingFor; endedAt?: number }
  | (ChildTimes & { type: "subagent"; title?: string; childItem?: string })
  | { type: "background"; startedAt: number; endedAt?: number; name?: string };

export function progressTerminal(status: string): status is ProgressTerminal {
  return status === "completed" || status === "failed" || status === "cancelled" || status === "interrupted";
}

export function progressTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

const encoder = new TextEncoder();
function safeLabel(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && encoder.encode(value).length <= 128 &&
    !/[\p{Cc}\p{Bidi_Control}]/u.test(value) ? value : undefined;
}

export function parseRunProgress(body: RecordBody): RunProgressData | undefined {
  const { data, status } = body;
  if (body.kind !== "run_progress" || !body.run || Object.hasOwn(body, "native")) return;
  const { type, startedAt, spawnedAt, endedAt, waitingFor } = data;
  const terminal = progressTerminal(status);
  if (terminal ? !progressTime(endedAt) : Object.hasOwn(data, "endedAt")) return;
  if (Object.hasOwn(data, "startedAt") && !progressTime(startedAt)) return;
  if (Object.hasOwn(data, "spawnedAt") && !progressTime(spawnedAt)) return;
  if (progressTime(endedAt) && endedAt < Math.max(progressTime(startedAt) ? startedAt : 0, progressTime(spawnedAt) ? spawnedAt : 0)) return;
  const end = progressTime(endedAt) ? { endedAt } : {};
  if (type === "turn") {
    if (!closed(data, ["type", "startedAt", "waitingFor", "endedAt"]) || !progressTime(startedAt)) return;
    if (status === "waiting") {
      const reason = Object.values(RUN_PROGRESS_BLOCKERS).find(value => value === waitingFor);
      if (reason) return { type, startedAt, waitingFor: reason };
      return;
    }
    if (Object.hasOwn(data, "waitingFor") || (status !== "running" && !terminal)) return;
    return { type, startedAt, ...end };
  }
  if (type === "subagent") {
    if (!closed(data, ["type", "startedAt", "spawnedAt", "endedAt", "title", "childItem"])) return;
    if (status !== "pending" && status !== "running" && !terminal) return;
    const title = safeLabel(data.title);
    return { type, ...end, ...(progressTime(spawnedAt) && { spawnedAt }), ...(progressTime(startedAt) && { startedAt }),
      ...(title && { title }), ...(typeof data.childItem === "string" && data.childItem && { childItem: data.childItem }) };
  }
  if (type === "background") {
    if (!closed(data, ["type", "startedAt", "endedAt", "name"]) || !progressTime(startedAt)) return;
    if (status !== "running" && status !== "completed" && status !== "interrupted") return;
    const name = safeLabel(data.name);
    return { type, startedAt, ...end, ...(name && { name }) };
  }
}

/** Decode only after verifying the enclosing record or snapshot. */
export function verifiedRunProgress(raw: Record<string, unknown>): RecordBody | undefined {
  if (!closed(raw, ["item", "kind", "run", "ts", "status", "data"]) || typeof raw.item !== "string" || !raw.item ||
      typeof raw.run !== "string" || !raw.run || !progressTime(raw.ts) || typeof raw.status !== "string" ||
      !raw.data || typeof raw.data !== "object" || Array.isArray(raw.data)) return;
  const body = raw as unknown as RecordBody;
  const data = parseRunProgress(body);
  if (data) return { ...body, data };
}

function closed(data: Record<string, unknown>, allowed: string[]): boolean {
  return Object.keys(data).every(key => allowed.includes(key));
}

export function progressEnd(data: RunProgressData, at: number): number {
  return Math.max(at, data.startedAt ?? 0, data.type === "subagent" ? data.spawnedAt ?? 0 : 0);
}

/** Retain first observed times and the first terminal outcome for a correlated child or turn. */
export function mergeRunProgress(
  previous: { status: ItemStatus; data: RunProgressData },
  next: { status: ItemStatus; data: RunProgressData },
): { status: ItemStatus; data: RunProgressData } {
  if (previous.data.type !== next.data.type) return previous;
  if (previous.data.type === "turn") {
    return progressTerminal(previous.status) ? previous : {
      ...next, data: { ...next.data, startedAt: previous.data.startedAt,
        ...(next.data.endedAt !== undefined && { endedAt: progressEnd(previous.data, next.data.endedAt) }) },
    };
  }
  const terminal = progressTerminal(previous.status);
  const status = terminal || (previous.status === "running" && next.status === "pending") ? previous.status : next.status;
  const data = { ...next.data, ...previous.data };
  if (terminal) {
    // Late timestamps may only fill blanks if they fit the frozen end time.
    if (previous.data.startedAt === undefined && (data.startedAt ?? 0) > previous.data.endedAt!) delete data.startedAt;
    if (data.type === "subagent" && (data.spawnedAt ?? 0) > previous.data.endedAt!) delete data.spawnedAt;
  } else if (next.data.endedAt !== undefined) {
    data.endedAt = progressEnd(data, next.data.endedAt);
  }
  return { status, data };
}
