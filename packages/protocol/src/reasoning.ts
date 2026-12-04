import { progressTerminal } from "./run-progress.ts";
import type { RecordBody } from "./types.ts";

const MAX_DURATION_MS = 7 * 24 * 60 * 60 * 1000;

export function measureReasoningDuration(start: number | undefined, end: number | undefined): number | undefined {
  if (start === undefined || end === undefined) return;
  const elapsed = end - start;
  if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed <= MAX_DURATION_MS) return Math.floor(elapsed);
}

export function reasoningDuration(body: RecordBody): number | undefined {
  const value = body.data.durationMs;
  if (body.kind === "reasoning" && progressTerminal(body.status) &&
      typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_DURATION_MS) return value;
}

/** The first validated terminal version fixes the value or its absence. Other fields can still update. */
export function foldReasoningDuration(body: RecordBody, previous?: RecordBody): RecordBody {
  if (body.kind !== "reasoning") return body;
  const terminal = previous?.kind === "reasoning" && progressTerminal(previous.status) ? previous : undefined;
  if (terminal && !progressTerminal(body.status)) return terminal;
  const durationMs = reasoningDuration(terminal ?? body);
  if (durationMs === body.data.durationMs) return body;
  const { durationMs: _old, ...data } = body.data;
  return { ...body, data: { ...data, ...(durationMs !== undefined && { durationMs }) } };
}
