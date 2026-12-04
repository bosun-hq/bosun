import { sha256 } from "@bosun/crypto";
import { b64u, parseCommandResult, ProtocolError, resultCommandId, type CommandEnvelope } from "@bosun/protocol";
import {
  MAX_SNAPSHOT_BYTES, parseReferenceRecord, refPattern, RefError, snapshotResult, type LineRange, type ReferenceRecord,
} from "./index.ts";

export interface TaskReference {
  ref: string;
  record?: ReferenceRecord;
}

type ReferenceResult = ReturnType<typeof snapshotResult> & { ref: string };
const READ_TIMEOUT_MS = 5_000;
const MAX_PENDING_READS = 64;
const encoder = new TextEncoder();

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function parseTaskReferences(value: unknown, thread: string, parent: string): TaskReference[] {
  if (!Array.isArray(value) || value.length > 32) throw new RefError("invalid_ref");
  const seen = new Set<string>();
  return value.map(entry => {
    if (!object(entry) || typeof entry.ref !== "string" || !refPattern.test(entry.ref) ||
        Object.keys(entry).some(key => key !== "ref" && key !== "record") || seen.has(entry.ref)) {
      throw new RefError("invalid_ref");
    }
    seen.add(entry.ref);
    if (!Object.hasOwn(entry, "record")) return { ref: entry.ref };
    const record = parseReferenceRecord(entry.record, thread);
    if (record.item !== entry.ref || record.data.machine !== parent) throw new RefError("invalid_ref");
    return { ref: entry.ref, record };
  });
}

/** Validate the source's authenticated result against the original capture and requested range. */
function readResult(body: Record<string, unknown>, record: ReferenceRecord, range?: LineRange): ReferenceResult {
  if (!Number.isSafeInteger(body.at) || Object.keys(body).some(key =>
    !["op", "replyTo", "ckpt", "outcome", "at", "disposition", "reason", "reference"].includes(key))) {
    throw new RefError("invalid_ref");
  }
  let result: ReturnType<typeof parseCommandResult>;
  try {
    result = parseCommandResult(body);
  } catch (error) {
    if (!(error instanceof ProtocolError)) throw error;
    throw new RefError("invalid_ref");
  }
  if (result.outcome === "rejected" && !Object.hasOwn(body, "reference") && !Object.hasOwn(body, "disposition")) {
    switch (result.reason) {
      case "not_found": case "denied": case "invalid_ref": case "invalid_range": case "too_large": case "unavailable":
        throw new RefError(result.reason);
      default: throw new RefError("invalid_ref");
    }
  }
  const value = body.reference;
  if (result.outcome !== "accepted" || result.disposition !== "applied" || !object(value) ||
      Object.hasOwn(body, "reason") ||
      value.ref !== record.item || value.type !== record.data.type || value.capturedAt !== record.ts) {
    throw new RefError("invalid_ref");
  }
  if (value.source === "snapshot") {
    // This also checks image MIME and digest. The capture was validated before it was stored.
    const expected = { ref: record.item, ...snapshotResult(record, range) };
    if (!Bun.deepEquals(value, expected)) throw new RefError("invalid_ref");
    return expected;
  }
  const data = record.data;
  if (value.source !== "file" || data.type !== "file_range" || typeof value.text !== "string" ||
      /[\u0000\uD800-\uDFFF]/u.test(value.text) ||
      Object.keys(value).some(key => !["ref", "type", "capturedAt", "source", "text", "lines"].includes(key)) ||
      !Bun.deepEquals(value.lines, range)) throw new RefError("invalid_ref");
  const text = value.text;
  if (text.length > MAX_SNAPSHOT_BYTES || encoder.encode(text).length > MAX_SNAPSHOT_BYTES) throw new RefError("too_large");
  if (!range && b64u(sha256(encoder.encode(text))) !== data.contentHash) throw new RefError("invalid_ref");
  if (range && (text.match(/\r\n|\r|\n/g)?.length ?? 0) !== range[1] - range[0]) throw new RefError("invalid_ref");
  if (range && range[0] >= data.lines[0] && range[1] <= data.lines[1]) {
    const expected = snapshotResult(record, range);
    if ("text" in expected && expected.text !== text) throw new RefError("invalid_ref");
  }
  return { ref: record.item, type: data.type, source: "file", text, capturedAt: record.ts, ...(range && { lines: range }) };
}

/** One pending result per signed request. Only the addressed source can settle it. */
export class TaskReferenceReads {
  private readonly pending = new Map<string, {
    source: string;
    requestId: string;
    settle: (body?: Record<string, unknown>) => void;
    fail: (error: unknown) => void;
  }>();

  matches(envelope: CommandEnvelope): boolean {
    return this.pending.get(envelope.id)?.source === envelope.from;
  }

  receive(envelope: CommandEnvelope, body: Record<string, unknown>): void {
    const request = this.pending.get(envelope.id);
    if (request?.source !== envelope.from) return;
    if (body.replyTo !== request.requestId) request.fail(new RefError("invalid_ref"));
    else request.settle(body);
  }

  reject(envelope: CommandEnvelope, code: "invalid_ref" | "too_large" | "unavailable"): void {
    const request = this.pending.get(envelope.id);
    if (request?.source === envelope.from) request.fail(new RefError(code));
  }

  disconnect(): void {
    for (const request of this.pending.values()) request.settle();
  }

  async read(record: ReferenceRecord, range: LineRange | undefined, signal: AbortSignal,
    envelope: CommandEnvelope | undefined, send: (message: CommandEnvelope) => boolean): Promise<ReferenceResult> {
    if (signal.aborted || this.pending.size >= MAX_PENDING_READS) throw new RefError("unavailable");
    const body = envelope && await new Promise<Record<string, unknown> | undefined>((resolve, reject) => {
      const resultId = resultCommandId(envelope);
      const settle = (body?: Record<string, unknown>) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", aborted);
        this.pending.delete(resultId);
        resolve(body);
      };
      const fail = (error: unknown) => {
        reject(error);
        settle();
      };
      const aborted = () => settle();
      const timer = setTimeout(aborted, READ_TIMEOUT_MS);
      this.pending.set(resultId, { source: envelope.to, requestId: envelope.id, settle, fail });
      signal.addEventListener("abort", aborted, { once: true });
      try {
        if (!send(envelope)) settle();
      } catch (error) {
        fail(error);
      }
    });
    if (signal.aborted) throw new RefError("unavailable");
    if (body) {
      try {
        return readResult(body, record, range);
      } catch (error) {
        if (!(error instanceof RefError) || error.code !== "unavailable") throw error;
      }
    }
    return { ref: record.item, ...snapshotResult(record, range) };
  }
}
