import { fromB64u } from "./b64.ts";
import { ProtocolError } from "./errors.ts";
import { isDirectHandle, portHandle } from "./ports.ts";

export const TERMINAL_FRAME_BYTES = 8 * 1024;
export const TERMINAL_FRAME_MS = 10_000;

export interface TerminalBinding {
  thread: string;
  machine: string;
  project: string;
  epoch: number;
  terminal: string;
  instance: string;
}

type TerminalHeader = TerminalBinding & { expiresAt: number };
export type TerminalOpen = TerminalHeader & { op: "terminal_open" } & ({ cols: number; rows: number } | { after: number });
export type TerminalRequest = TerminalOpen | (TerminalHeader & { attachment: string; seq: number } & (
  { op: "terminal_input"; data: string } |
  { op: "terminal_resize"; cols: number; rows: number } |
  { op: "terminal_close" }
));
const terminalErrors = [
  "terminal_disabled", "terminal_denied", "terminal_unpinned",
  "denied", "stale", "busy", "unavailable", "invalid_cursor", "unknown_project", "project_removed",
] as const;
export type TerminalError = typeof terminalErrors[number];
const terminalErrorCodes: ReadonlySet<unknown> = new Set(terminalErrors);

function isTerminalError(value: unknown): value is TerminalError {
  return terminalErrorCodes.has(value);
}
export type TerminalExit = {
  code: number | null;
  signal: string | null;
  reason: "exited" | "closed" | "idle" | "expired";
};
export type TerminalReply = TerminalHeader & (
  { op: "terminal_output" } & (
    { replyTo: string; attachment: string; start: number; end: number } |
    { replyTo: string; error: TerminalError } |
    { attachment: string; offset: number; data: string } |
    { attachment: string; gapFrom: number; gapTo: number }
  ) |
  { op: "terminal_exit"; attachment: string; end: number } & TerminalExit
);
export type TerminalBody = TerminalRequest | TerminalReply;

export const terminalHandle = portHandle;
export const isTerminalHandle = isDirectHandle;
export const terminalEnvelopeId = (): string => `pty_${terminalHandle()}`;
export const isTerminalEnvelopeId = (value: unknown): value is string =>
  typeof value === "string" && value.startsWith("pty_") && isTerminalHandle(value.slice(4));

export function isTerminalOp(op: unknown): op is TerminalBody["op"] {
  return op === "terminal_open" || op === "terminal_input" || op === "terminal_resize" ||
    op === "terminal_close" || op === "terminal_output" || op === "terminal_exit";
}

function invalid(): never {
  throw new ProtocolError("invalid", "Invalid terminal frame");
}

const common = ["op", "ckpt", "thread", "machine", "project", "epoch", "terminal", "instance", "expiresAt"];
const uint = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const dimension = (value: unknown): value is number => uint(value) && value >= 1 && value <= 500;
const id = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.test(value);

function byteChunk(value: unknown): value is string {
  if (typeof value !== "string" || value.length > Math.ceil(TERMINAL_FRAME_BYTES * 4 / 3)) return false;
  try {
    const decoded = fromB64u(value);
    return decoded.length >= 1 && decoded.length <= TERMINAL_FRAME_BYTES;
  } catch {
    return false;
  }
}

/** Closed wire schema. The identity layer verifies the checkpoint and deadline. */
export function parseTerminalBody(value: unknown): TerminalBody {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  const body = value as Record<string, unknown>;
  const exact = (...extra: string[]) => {
    if (Object.keys(body).length !== common.length + extra.length ||
        ![...common, ...extra].every(field => Object.hasOwn(body, field))) invalid();
  };
  const { op, thread, machine, project, epoch, terminal, instance, expiresAt, attachment, seq, cols, rows, data } = body;
  if (!id(thread, /^thr_[a-z2-7]{26}$/) || !id(machine, /^dev_[a-z2-7]{26}$/) ||
      !id(project, /^prj_[a-z0-9_-]{1,60}$/) || !uint(epoch) || !uint(expiresAt) ||
      !isTerminalHandle(terminal) || !isTerminalHandle(instance)) return invalid();
  const binding = { thread, machine, project, epoch, terminal, instance, expiresAt };
  switch (op) {
    case "terminal_open":
      if (Object.hasOwn(body, "after")) {
        exact("after");
        if (!uint(body.after)) return invalid();
        return { ...binding, op, after: body.after };
      }
      exact("cols", "rows");
      if (!dimension(cols) || !dimension(rows)) return invalid();
      return { ...binding, op, cols, rows };
    case "terminal_input":
      exact("attachment", "seq", "data");
      if (!isTerminalHandle(attachment) || !uint(seq) || !byteChunk(data)) return invalid();
      return { ...binding, op, attachment, seq, data };
    case "terminal_resize":
      exact("attachment", "seq", "cols", "rows");
      if (!isTerminalHandle(attachment) || !uint(seq) || !dimension(cols) || !dimension(rows)) return invalid();
      return { ...binding, op, attachment, seq, cols, rows };
    case "terminal_close":
      exact("attachment", "seq");
      if (!isTerminalHandle(attachment) || !uint(seq)) return invalid();
      return { ...binding, op, attachment, seq };
    case "terminal_output": {
      const { replyTo, error, start, end, offset, gapFrom, gapTo } = body;
      if (Object.hasOwn(body, "replyTo")) {
        if (!isTerminalEnvelopeId(replyTo)) return invalid();
        if (Object.hasOwn(body, "error")) {
          exact("replyTo", "error");
          if (!isTerminalError(error)) return invalid();
          return { ...binding, op, replyTo, error };
        }
        exact("replyTo", "attachment", "start", "end");
        if (!isTerminalHandle(attachment) || !uint(start) || !uint(end) || start > end) return invalid();
        return { ...binding, op, replyTo, attachment, start, end };
      }
      if (!isTerminalHandle(attachment)) return invalid();
      if (Object.hasOwn(body, "offset")) {
        exact("attachment", "offset", "data");
        if (!uint(offset) || !byteChunk(data)) return invalid();
        return { ...binding, op, attachment, offset, data };
      }
      exact("attachment", "gapFrom", "gapTo");
      if (!uint(gapFrom) || !uint(gapTo) || gapFrom >= gapTo) return invalid();
      return { ...binding, op, attachment, gapFrom, gapTo };
    }
    case "terminal_exit": {
      exact("attachment", "end", "code", "signal", "reason");
      const { end, code, signal, reason } = body;
      if (!isTerminalHandle(attachment) || !uint(end) || (code !== null && !uint(code)) ||
          (signal !== null && !id(signal, /^SIG[A-Z0-9]{1,15}$/)) ||
          (reason !== "exited" && reason !== "closed" && reason !== "idle" && reason !== "expired")) return invalid();
      return { ...binding, op, attachment, end, code, signal, reason };
    }
    default: return invalid();
  }
}
