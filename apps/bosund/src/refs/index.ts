import { sha256 } from "@bosun/crypto";
import { buildCommand, isDeviceId, openCommand, type DeviceIdentity, type DeviceInfo, type DeviceList } from "@bosun/identity";
import { b64u, buildRecord, envelopeBytes, fromB64u, ProtocolError, resultCommandId, selectReferenceLines, timelineProvenance, timelineReferenceUri, type CommandEnvelope, type RecordBody, type TimelineSource } from "@bosun/protocol";
import { join } from "node:path";
import { runArgv } from "../exec.ts";
import { projectGit } from "../projects/git.ts";
import { projectPath, readProjectFile, RefError, type RefErrorCode } from "./project-file.ts";
import type { DirectoryIdentity } from "../terminal/cwd.ts";

export { RefError } from "./project-file.ts";
export const MAX_SNAPSHOT_BYTES = 64 * 1024;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_REFERENCE_ENVELOPE_BYTES = 256 * 1024;
const idPattern = /^[A-Za-z0-9._:-]{1,128}$/;
const commitPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
export const refPattern = /^ref_[A-Za-z0-9_-]{1,96}$/;
const readRefFields = new Set(["op", "ckpt", "ref", "range"]);
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export type LineRange = readonly [first: number, last: number];
type GitBase = { remote: string; commit: string };
type ImageMime = "image/png" | "image/jpeg" | "image/gif" | "image/webp";
type TextType = "file_range" | "terminal" | "message_text";
type TextSource = { type: "terminal" | "message_text"; text: string; lines?: LineRange };

export type ReferenceSource =
  | { type: "file_range"; root: string; path: string; lines: LineRange }
  | TextSource
  | { type: "image"; bytes: Uint8Array; mime: ImageMime };

type Common = { machine: string; contentHash: string; snapshot: string; uri: string };
export type ReferenceData = Common & (
  | { type: "file_range"; path: string; lines: LineRange; base?: GitBase }
  | { type: "terminal" | "message_text"; lines?: LineRange; source?: TimelineSource & { selection?: LineRange } }
  | { type: "image"; mime: ImageMime }
);
export type ReferenceRecord = RecordBody<ReferenceData> & { kind: "ref" };

type ReadResult =
  | { type: TextType; source: "file" | "snapshot"; text: string; lines?: LineRange; capturedAt: number }
  | { type: "image"; source: "snapshot"; base64url: string; mime: ImageMime; capturedAt: number };

function rangeOf(value: unknown): LineRange {
  if (!Array.isArray(value) || value.length !== 2 || !Number.isSafeInteger(value[0]) || !Number.isSafeInteger(value[1]) || value[0] < 1 || value[0] > value[1]) {
    throw new RefError("invalid_range");
  }
  return [value[0], value[1]];
}

function selectLines(text: string, range: LineRange, end?: Parameters<typeof selectReferenceLines>[2]): string {
  const selection = selectReferenceLines(text, range, end);
  if (selection === undefined) throw new RefError("invalid_range");
  return selection;
}

function textOf(bytes: Uint8Array): string {
  try {
    const text = decoder.decode(bytes);
    if (text.includes("\0")) throw new RefError("unsupported_content");
    return text;
  } catch {
    throw new RefError("unsupported_content");
  }
}

function boundedText(text: string): Uint8Array {
  if (text.length > MAX_SNAPSHOT_BYTES) throw new RefError("too_large");
  if (/[\uD800-\uDFFF]/u.test(text)) throw new RefError("unsupported_content");
  const bytes = encoder.encode(text);
  if (bytes.length > MAX_SNAPSHOT_BYTES) throw new RefError("too_large");
  return bytes;
}

function imageMime(bytes: Uint8Array): ImageMime | undefined {
  const starts = (...prefix: number[]) => prefix.every((byte, i) => bytes[i] === byte);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  const header = new TextDecoder().decode(bytes.subarray(0, 12));
  if (header.startsWith("GIF87a") || header.startsWith("GIF89a")) return "image/gif";
  if (header.startsWith("RIFF") && header.endsWith("WEBP")) return "image/webp";
}

function canonicalRemote(value: string): string | undefined {
  const input = value.trim();
  const scp = /^(?:[^@\s]+@([\w.-]+)|([\w-]+(?:\.[\w-]+)+)):([\w./-]+)$/.exec(input);
  try {
    const url = new URL(scp ? `ssh://${scp[1] ?? scp[2]}/${scp[3]}` : input);
    if (!["https:", "http:", "ssh:", "git:"].includes(url.protocol) || !url.hostname) return;
    const path = url.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
    if (!path || !path.split("/").every((segment) => /^[A-Za-z0-9._%-]+$/.test(segment))) return;
    const defaultPort = { "ssh:": "22", "git:": "9418" }[url.protocol];
    const port = url.port && url.port !== defaultPort ? `:${url.port}` : "";
    return `https://${url.hostname.toLowerCase()}${port}/${path}`;
  } catch {
    return;
  }
}

export async function gitBase(root: string): Promise<GitBase | undefined> {
  const git = (...args: string[]) => runArgv(projectGit(root, args), { cwd: "/", timeoutMs: 2_000 });
  const [origin, head] = await Promise.all([
    git("config", "--get", "remote.origin.url"),
    git("rev-parse", "--verify", "HEAD"),
  ]);
  if (origin.exitCode !== 0 || head.exitCode !== 0) return;
  const remote = canonicalRemote(origin.stdout);
  const commit = head.stdout.trim();
  if (remote && commitPattern.test(commit)) return { remote, commit };
}

type RecordWriter = Omit<Parameters<typeof buildRecord>[0], "body" | "nonce">;

function referenceIdentity(thread: string, machine: string) {
  if (!idPattern.test(thread) || !isDeviceId(machine)) throw new RefError("invalid_ref");
  const key = crypto.randomUUID();
  return { ref: `ref_${key}`, common: { machine, uri: `bosun://thread/${thread}/ref/${key}` } };
}

function captureText(source: TextSource, truncated = false) {
  if (source.text.length > MAX_FILE_BYTES) throw new RefError("too_large");
  const lines = source.lines === undefined ? undefined : rangeOf(source.lines);
  if (truncated && !lines) throw new RefError("unavailable");
  const snapshot = lines ? selectLines(source.text, lines, truncated ? "line_break" : "text") : source.text;
  return { type: source.type, ...(lines && { lines }), contentHash: b64u(sha256(boundedText(snapshot))), snapshot };
}

/** Build the existing ref body so the owning thread writer can seal it at its current head. */
export function timelineReferenceBody(
  thread: string, machine: string, content: TextSource, ts: number, truncated: boolean, source: TimelineSource & { selection?: LineRange },
): ReferenceRecord {
  const { ref, common } = referenceIdentity(thread, machine);
  return {
    item: ref, kind: "ref", status: "completed", ts,
    data: { ...common, ...captureText(content, truncated), source },
  };
}

/** Capture from a registered project or a local timeline item and return the encrypted ref record. */
export async function createReference(write: RecordWriter, source: ReferenceSource) {
  const { ref, common } = referenceIdentity(write.thread, write.writer.deviceId);
  let data: ReferenceData;
  if (source.type === "file_range") {
    const lines = rangeOf(source.lines);
    const bytes = readProjectFile(source.root, source.path, MAX_FILE_BYTES);
    const snapshot = selectLines(textOf(bytes), lines);
    boundedText(snapshot);
    const base = await gitBase(source.root);
    data = { ...common, type: source.type, path: source.path, lines, contentHash: b64u(sha256(bytes)), snapshot, ...(base && { base }) };
  } else if (source.type === "image") {
    if (source.bytes.length > MAX_SNAPSHOT_BYTES) throw new RefError("too_large");
    const mime = imageMime(source.bytes);
    if (!mime || mime !== source.mime) throw new RefError("unsupported_content");
    data = { ...common, type: source.type, mime: source.mime, contentHash: b64u(sha256(source.bytes)), snapshot: b64u(source.bytes) };
  } else {
    data = { ...common, ...captureText(source) };
  }
  const record = buildRecord({ ...write, body: { item: ref, kind: "ref", status: "completed", ts: Date.now(), data } });
  if (envelopeBytes(record.envelope) > MAX_REFERENCE_ENVELOPE_BYTES) throw new RefError("too_large");
  return { ref, ...record };
}

export function parseReadRef(value: unknown): { ref: string; range?: LineRange } {
  if (!isObject(value) || value.op !== "read_ref" || typeof value.ref !== "string" || !refPattern.test(value.ref) ||
      Object.keys(value).some((field) => !readRefFields.has(field))) throw new RefError("invalid_ref");
  return { ref: value.ref, ...(Object.hasOwn(value, "range") && { range: rangeOf(value.range) }) };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseHash(value: unknown): string {
  try {
    if (typeof value === "string" && value.length === 43 && fromB64u(value).length === 32) return value;
  } catch {
    // Expose only the bounded reference error.
  }
  throw new RefError("invalid_ref");
}

/** Check the decrypted body against its verified source thread before using peer data. */
export function parseReferenceRecord(value: unknown, thread: string): ReferenceRecord {
  if (!isObject(value) || value.kind !== "ref" || value.status !== "completed" ||
      typeof value.item !== "string" || !refPattern.test(value.item) || !idPattern.test(thread) ||
      typeof value.ts !== "number" || !Number.isSafeInteger(value.ts) || value.ts < 0 || !isObject(value.data)) {
    throw new RefError("invalid_ref");
  }
  const { data } = value;
  if (typeof data.machine !== "string" || !isDeviceId(data.machine) ||
      data.uri !== timelineReferenceUri(thread, value.item) ||
      typeof data.snapshot !== "string") throw new RefError("invalid_ref");
  const hash = parseHash(data.contentHash);
  if (data.type === "file_range") {
    if (typeof data.path !== "string") throw new RefError("invalid_ref");
    projectPath(data.path);
    rangeOf(data.lines);
    boundedText(data.snapshot);
    if (data.base !== undefined && (!isObject(data.base) || typeof data.base.remote !== "string" ||
        !data.base.remote.startsWith("https://") || canonicalRemote(data.base.remote) !== data.base.remote ||
        typeof data.base.commit !== "string" || !commitPattern.test(data.base.commit))) {
      throw new RefError("invalid_ref");
    }
  } else if (data.type === "terminal" || data.type === "message_text") {
    if (data.lines !== undefined) rangeOf(data.lines);
    if (data.source !== undefined && !timelineProvenance(data.source, data.type, data.snapshot)) {
      throw new RefError("invalid_ref");
    }
    if (b64u(sha256(boundedText(data.snapshot))) !== hash) throw new RefError("invalid_ref");
  } else if (data.type === "image") {
    if (data.snapshot.length > Math.ceil(MAX_SNAPSHOT_BYTES * 4 / 3)) throw new RefError("too_large");
    let bytes: Uint8Array;
    try {
      bytes = fromB64u(data.snapshot);
    } catch {
      throw new RefError("unsupported_content");
    }
    if (bytes.length > MAX_SNAPSHOT_BYTES) throw new RefError("too_large");
    const mime = imageMime(bytes);
    if (!mime || mime !== data.mime) throw new RefError("unsupported_content");
    if (b64u(sha256(bytes)) !== hash) throw new RefError("invalid_ref");
  } else {
    throw new RefError("unsupported_content");
  }
  return value as unknown as ReferenceRecord;
}

export function snapshotResult(record: ReferenceRecord, range?: LineRange): ReadResult {
  const { data, ts } = record;
  if (data.type === "image") {
    if (range) throw new RefError("invalid_range");
    return { type: data.type, source: "snapshot", capturedAt: ts, base64url: data.snapshot, mime: data.mime };
  }
  if (range && data.lines && (range[0] < data.lines[0] || range[1] > data.lines[1])) throw new RefError("invalid_range");
  const offset = (data.lines?.[0] ?? 1) - 1;
  // A selection can end with an intentionally empty source line. A whole terminal
  // snapshot's trailing separator does not introduce another source line.
  const end = data.type === "terminal" && !data.lines ? "text" : "allow_empty";
  const text = range ? selectLines(data.snapshot, rangeOf([range[0] - offset, range[1] - offset]), end) : data.snapshot;
  const lines = range ?? data.lines;
  return { type: data.type, source: "snapshot", capturedAt: ts, text, ...(lines && { lines }) };
}

type ReadAccess = {
  list: DeviceList;
  me: DeviceIdentity;
  /** Returns the source thread and verified record body. The project root comes from its trusted registration. */
  lookup: (ref: string, sender: DeviceInfo) =>
    Promise<{ thread: string; record: unknown; root?: string; identity?: DirectoryIdentity } | null>;
  /** Checks thread read access or an explicit grant for this ref in that thread. */
  canRead: (thread: string, sender: DeviceInfo, ref: string) => Promise<boolean>;
};

function refRejection(code: RefErrorCode) {
  if (code === "denied") return "not_found";
  return code;
}

export async function resolveReference(body: unknown, sender: DeviceInfo, access: Omit<ReadAccess, "list">) {
  const { ref, range } = parseReadRef(body);
  const entry = await access.lookup(ref, sender);
  if (!entry || !await access.canRead(entry.thread, sender, ref)) throw new RefError("not_found");
  const record = parseReferenceRecord(entry.record, entry.thread);
  const { data } = record;
  if (record.item !== ref || data.machine !== access.me.device) throw new RefError("not_found");

  let current: Uint8Array | undefined;
  if (data.type === "file_range" && entry.root) {
    try {
      current = readProjectFile(entry.root, data.path, MAX_FILE_BYTES, entry.identity);
    } catch (error) {
      if (!(error instanceof RefError) || error.code === "invalid_ref") throw error;
    }
  }
  if (current && (range || current.length <= MAX_SNAPSHOT_BYTES) && b64u(sha256(current)) === data.contentHash) {
    const text = range ? selectLines(textOf(current), range) : textOf(current);
    boundedText(text);
    const result: ReadResult = { type: "file_range", source: "file", capturedAt: record.ts, text, ...(range && { lines: range }) };
    return { ref, ...result };
  }
  return { ref, ...snapshotResult(record, range) };
}

/** Verify the request and return its signed, requester-sealed command result. */
export async function readReference(request: unknown, access: ReadAccess): Promise<CommandEnvelope> {
  const { envelope, body, sender } = openCommand(request, access);
  const result = { op: "command_result", replyTo: envelope.id, at: Date.now() };
  let outcome: Record<string, unknown>;
  try {
    // read_ref is sensitive under §11.2. A behind list defers the authenticated command
    // to the mailbox dispatcher without returning a final result.
    access.list.acceptCheckpoint(body.ckpt);
    const reference = await resolveReference(body, sender, access);
    outcome = { outcome: "accepted", disposition: "applied", reference };
  } catch (error) {
    if (error instanceof ProtocolError && error.code === "list_behind") throw error;
    let reason = "internal_error";
    if (error instanceof RefError) reason = refRejection(error.code);
    else if (error instanceof ProtocolError && ["invalid", "missing_checkpoint", "wrong_account", "fork"].includes(error.code)) {
      reason = error.code;
    }
    outcome = { outcome: "rejected", reason };
  }
  return buildCommand({
    list: access.list, from: access.me, to: sender.device, id: resultCommandId(envelope), body: { ...result, ...outcome },
  });
}

/** Target-side context is limited to the assigned task project. */
export function mapFileReference(
  body: unknown, sourceThread: string, project?: { root: string; remote?: string; identity?: DirectoryIdentity },
) {
  const { data } = parseReferenceRecord(body, sourceThread);
  const remote = project?.remote && canonicalRemote(project.remote);
  if (data.type === "file_range" && data.base && project && remote && remote === data.base.remote) {
    try {
      const bytes = readProjectFile(project.root, data.path, MAX_FILE_BYTES, project.identity);
      return {
        snapshot: data.snapshot,
        path: join(project.root, ...projectPath(data.path)),
        version: b64u(sha256(bytes)) === data.contentHash ? "match" as const : "changed" as const,
      };
    } catch (error) {
      if (!(error instanceof RefError)) throw error;
    }
  }
  return { snapshot: data.snapshot, version: "snapshot_only" as const };
}
