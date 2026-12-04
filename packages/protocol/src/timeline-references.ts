import type { RecordBody } from "./types.ts";
import { ProtocolError } from "./validate.ts";

export type TimelineSource = { item: string; sourceEpoch: number; sourceSeq: number };
type Span = readonly [number, number];

export type TimelineSelection = TimelineSource & (
  | { type: "terminal"; range: Span }
  | { type: "message_text"; selection: Span }
);

export const CAPTURE_REF = "capture_ref";
const id = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
const integer = (value: unknown, min: number): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= min;

export function timelineReferenceUri(thread: string, ref: string): string | undefined {
  if (id(thread) && /^ref_[A-Za-z0-9_-]{1,96}$/.test(ref)) return `bosun://thread/${thread}/ref/${ref.slice(4)}`;
}

export function messageTextSelection(text: string, [start, end]: Span): string | undefined {
  if (integer(start, 0) && integer(end, start + 1) && end <= text.length) return text.slice(start, end);
}

export function timelineProvenance(value: unknown, type: unknown, snapshot: unknown): (TimelineSource & { selection?: Span }) | undefined {
  if ((type !== "terminal" && type !== "message_text") || typeof snapshot !== "string") return;
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { item, sourceEpoch, sourceSeq, selection } = value as Record<string, unknown>;
  if (!id(item) || !integer(sourceEpoch, 0) || !integer(sourceSeq, 1) ||
      Object.keys(value).some(key => !["item", "sourceEpoch", "sourceSeq", "selection"].includes(key))) return;
  const source = { item, sourceEpoch, sourceSeq };
  if (type === "terminal") return selection === undefined ? source : undefined;
  if (Array.isArray(selection) && selection.length === 2 &&
      integer(selection[0], 0) && integer(selection[1], selection[0] + 1) &&
      selection[1] - selection[0] === snapshot.length) {
    return { ...source, selection: [selection[0], selection[1]] };
  }
}

export function parseTimelineCapture(body: Record<string, unknown>): TimelineSelection & { thread: string; epoch: number } {
  const { op, thread, epoch, item, sourceEpoch, sourceSeq, type, range, selection } = body;
  const field = type === "terminal" ? "range" : "selection";
  const fields = ["op", "thread", "epoch", "item", "sourceEpoch", "sourceSeq", "type", field];
  if (op !== CAPTURE_REF || !id(thread) || !id(item) || !integer(epoch, 0) ||
      !integer(sourceEpoch, 0) || !integer(sourceSeq, 1) || (type !== "terminal" && type !== "message_text") ||
      Object.keys(body).some(key => !fields.includes(key))) {
    throw new ProtocolError("invalid_ref", "Invalid timeline reference source");
  }
  const span = type === "terminal" ? range : selection;
  const terminal = type === "terminal";
  if (!Array.isArray(span) || span.length !== 2 || !integer(span[0], terminal ? 1 : 0) ||
      !integer(span[1], terminal ? span[0] : span[0] + 1)) {
    throw new ProtocolError("invalid_range", "Invalid timeline selection");
  }
  const binding = { thread, epoch, item, sourceEpoch, sourceSeq };
  const bounds: Span = [span[0], span[1]];
  return terminal ? { ...binding, type, range: bounds } : { ...binding, type, selection: bounds };
}

function intact(record: RecordBody, field: string): boolean {
  const { truncated } = record.data;
  if (truncated === undefined) return true;
  const fields = (truncated as { fields?: unknown } | null)?.fields;
  return Array.isArray(fields) && !fields.includes(field);
}

/** Durable output only. Writer degradation may have inserted text that the command never emitted. */
export function terminalOutput(record: RecordBody) {
  if (record.kind !== "command" || !["completed", "failed", "interrupted", "cancelled"].includes(record.status)) return;
  const { output, outputTruncated } = record.data;
  if (typeof output !== "string" || (outputTruncated !== undefined && typeof outputTruncated !== "boolean")) return;
  if (!intact(record, "output")) return;
  return { text: output, truncated: outputTruncated === true };
}

export function durableMessageText(record: RecordBody): string | undefined {
  if ((record.kind !== "user_message" && record.kind !== "assistant_message") || record.status !== "completed" ||
      typeof record.data.text !== "string" || !intact(record, "text")) return;
  return record.data.text;
}

/** Preserve separators within the span and omit the last line's separator. */
export function selectReferenceLines(
  text: string, [first, last]: Span, end: "text" | "line_break" | "allow_empty" = "text",
): string | undefined {
  if (!integer(first, 1) || !integer(last, first)) return;
  let start = first === 1 ? 0 : -1;
  let line = 1;
  for (const match of text.matchAll(/\r\n|\r|\n/g)) {
    if (line === last) return text.slice(start, match.index);
    if (++line === first) start = match.index + match[0].length;
  }
  if (line !== last || end === "line_break" || (end !== "allow_empty" && start === text.length)) return;
  return text.slice(start);
}
