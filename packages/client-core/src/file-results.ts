/** Reads files of a thread's project from its machine (docs/protocol.md §5.6). The reply arrives in frames. */
import { canonicalBytes, sha256 } from "@bosun/crypto";
import { base32 } from "@bosun/identity";
import { b64u, commandDigest, fromB64u, parseCommandResult, ProtocolError, resultCommandId, type CommandEnvelope, type CommandRef } from "@bosun/protocol";

export type FileOperation = "fs.listTree" | "fs.readFile" | "fs.readBlob" | "fs.readAttachment";
export type FileRequest = { op: FileOperation; thread: string; epoch: number; path: string };
type Format = "tree" | "utf8" | "binary" | "blob";
type Manifest = { format: Format; count: number; bytes: number; sha256: string; truncated: boolean };
export type VerifiedFileResult = { format: Format; bytes: Uint8Array; digest: Uint8Array; truncated: boolean };

const CHUNK_BYTES = 65_536;
export const FILE_REPLY_TIMEOUT_MS = 15 * 60 * 1000;
const rules = {
  "fs.listTree": { limit: 4 * 1024 * 1024, formats: ["tree"] },
  "fs.readFile": { limit: 1024 * 1024, formats: ["utf8", "binary"] },
  "fs.readBlob": { limit: 32 * 1024 * 1024, formats: ["blob"] },
  "fs.readAttachment": { limit: 32 * 1024 * 1024, formats: ["blob"] },
} satisfies Record<FileOperation, { limit: number; formats: Format[] }>;

const encoder = new TextEncoder();
const safeInt = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function closed(value: unknown, expected: string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key));
}

export function resultFrameId({ from, to, id }: CommandRef, op: FileOperation, seq: number): string {
  const domain = encoder.encode(`bosun/result-frame/v0/${op}\0`);
  return `frm_${base32(sha256(domain, canonicalBytes({ from, to, id, seq }))).slice(0, 26)}`;
}

function manifest(body: Record<string, unknown>, request: FileRequest, limit: number): Manifest | undefined {
  if (!closed(body, ["op", "replyTo", "outcome", "disposition", "thread", "at", "ckpt", "blob", "file"]) ||
      body.disposition !== "applied" || body.thread !== request.thread || !safeInt(body.at) ||
      !closed(body.blob, ["format", "count", "bytes", "sha256"]) || !closed(body.file, ["truncated"])) return;
  const { format, count, bytes, sha256 } = body.blob;
  const { truncated } = body.file;
  if (!rules[request.op].formats.some(allowed => allowed === format) ||
      !safeInt(bytes) || bytes > limit || count !== Math.ceil(bytes / CHUNK_BYTES) ||
      typeof sha256 !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(sha256) ||
      typeof truncated !== "boolean" || (format === "blob" && truncated) || (format === "binary" && bytes !== 0)) return;
  if (fromB64u(sha256).length !== 32) return;
  return { format: format as Format, count, bytes, sha256, truncated };
}

type Frame = { digest: string; data: Uint8Array };

/** Collects one original request. Call only with authenticated, checkpoint-verified replies. */
export class FileResultCollector {
  private readonly frames = new Map<number, Frame>();
  private readonly limit: number;
  private readonly terminalId: string;
  private terminal: { digest: string; value: Manifest } | undefined;
  private loadedBytes = 0;

  constructor(private readonly original: CommandRef, private readonly request: FileRequest) {
    this.limit = rules[request.op].limit;
    this.terminalId = resultCommandId(original);
  }

  progress(): { loadedBytes: number; totalBytes?: number } {
    const total = this.terminal?.value.bytes;
    return total !== undefined ? { loadedBytes: this.loadedBytes, totalBytes: total } : { loadedBytes: this.loadedBytes };
  }

  matches(envelope: CommandEnvelope, body: Record<string, unknown>): boolean {
    if (envelope.from !== this.original.to || envelope.to !== this.original.from || body.replyTo !== this.original.id) return false;
    if (body.op === "command_result") return envelope.id === this.terminalId;
    return body.op === "result_frame" && safeInt(body.seq) && body.seq < this.limit / CHUNK_BYTES &&
      envelope.id === resultFrameId(this.original, this.request.op, body.seq);
  }

  accept(envelope: CommandEnvelope, body: Record<string, unknown>): VerifiedFileResult | "staged" | "drop" {
    if (!this.matches(envelope, body)) return "drop";
    if (body.op === "result_frame") {
      const { seq, data } = body;
      if (!safeInt(seq) || typeof data !== "string" || !data.length ||
          data.length > Math.ceil(CHUNK_BYTES * 4 / 3) ||
          !closed(body, ["op", "replyTo", "seq", "data", "ckpt"])) return "drop";
      let decoded: Uint8Array;
      try { decoded = fromB64u(data); } catch { return "drop"; }
      const digest = commandDigest(envelope);
      const prior = this.frames.get(seq);
      if (prior) {
        decoded.fill(0);
        if (prior.digest !== digest) throw new ProtocolError("conflict", "Conflicting file reply frame");
        return "staged";
      }
      this.frames.set(seq, { digest, data: decoded });
      this.loadedBytes += decoded.length;
    } else if (body.outcome === "rejected") {
      if (!safeInt(body.at) || (body.thread !== undefined && body.thread !== this.request.thread) ||
          !closed(body, ["op", "replyTo", "outcome", "reason", "at", "ckpt", ...(body.thread === undefined ? [] : ["thread"])])) return "drop";
      let reason: string | undefined;
      try { reason = parseCommandResult(body).reason; } catch { return "drop"; }
      if (this.terminal) throw new ProtocolError("conflict", "Conflicting file result");
      throw new ProtocolError(reason ?? "invalid", "File read rejected");
    } else {
      let value: Manifest | undefined;
      try { value = body.outcome === "accepted" ? manifest(body, this.request, this.limit) : undefined; } catch { return "drop"; }
      if (!value) return "drop";
      const digest = commandDigest(envelope);
      if (this.terminal && this.terminal.digest !== digest) throw new ProtocolError("conflict", "Conflicting file result");
      this.terminal = { digest, value };
    }
    return this.complete();
  }

  clear(): void {
    for (const frame of this.frames.values()) frame.data.fill(0);
    this.frames.clear();
    this.terminal = undefined;
    this.loadedBytes = 0;
  }

  private complete(): VerifiedFileResult | "staged" {
    if (!this.terminal) return "staged";
    const { format, count, bytes, sha256: digest, truncated } = this.terminal.value;
    for (const [seq, { data }] of this.frames) {
      if (seq >= count || data.length !== Math.min(CHUNK_BYTES, bytes - seq * CHUNK_BYTES)) {
        throw new ProtocolError("invalid", "File frame does not match its manifest");
      }
    }
    if (this.frames.size !== count) return "staged";
    const parts = Array.from({ length: count }, (_, seq) => this.frames.get(seq)!.data);
    const hash = sha256(...parts);
    if (b64u(hash) !== digest) throw new ProtocolError("invalid", "File digest mismatch");
    const output = new Uint8Array(bytes);
    parts.forEach((part, seq) => output.set(part, seq * CHUNK_BYTES));
    return { format, bytes: output, digest: hash, truncated };
  }
}
