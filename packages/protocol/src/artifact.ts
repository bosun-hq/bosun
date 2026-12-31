// Internal E2E Artifacts protocol types, validators, reply payload guards, and provenance formatting (§3.3, §5.2, #994).
import { canonicalBytes, isBlobId, isStorageId } from "@bosun/crypto";
import { ProtocolError } from "./errors.ts";
import type { RecordBody } from "./types.ts";

export const ARTIFACT_KINDS = ["html", "markdown", "text", "site"] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

export const ARTIFACT_STATES = ["active", "deleted"] as const;
export type ArtifactState = (typeof ARTIFACT_STATES)[number];

export const ARTIFACT_CLIENT_OPS: ReadonlySet<string> = new Set(["artifact_reply", "artifact_delete"]);

/** Single-file plaintext ceiling for html, markdown, and text artifacts (16 MiB). */
export const MAX_ARTIFACT_FILE_BYTES = 16 * 1024 * 1024;
/** Total uncompressed member content ceiling for a `site` artifact (50 MiB). */
export const MAX_ARTIFACT_SITE_CONTENT_BYTES = 50 * 1024 * 1024;
/** Uncompressed tar archive plaintext ceiling for a `site` artifact (52 MiB, below MAX_BLOB_PLAINTEXT_BYTES = 64 MiB). */
export const MAX_ARTIFACT_SITE_ARCHIVE_BYTES = 52 * 1024 * 1024;
/** Maximum regular files allowed inside a `site` archive. */
export const MAX_ARTIFACT_SITE_FILES = 2_000;
/** Maximum title length in UTF-16 code units. */
export const MAX_ARTIFACT_TITLE_LENGTH = 200;
/** Maximum relative entry path length in UTF-8 bytes for a `site` artifact. */
export const MAX_ARTIFACT_ENTRY_LENGTH = 512;
/** Compact canonical JSON byte ceiling for `{ text, data }` in `artifact_reply` (64 KiB). */
export const MAX_ARTIFACT_REPLY_BYTES = 64 * 1024;
/** Maximum container nesting depth for `artifact_reply.data`. */
export const MAX_ARTIFACT_REPLY_DEPTH = 32;
/** Pretty-printed JSON byte ceiling for `artifact_reply.data` (256 KiB). */
export const MAX_ARTIFACT_REPLY_PRETTY_BYTES = 256 * 1024;

export const ARTIFACT_ID_PATTERN = /^art_[A-Za-z0-9_-]{1,96}$/;
const DEVICE_OR_THREAD_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const CONTROL_CHARS_GLOBAL = /[\u0000-\u001f\u007f]+/g;
const encoder = new TextEncoder();

export type ActiveArtifactData = {
  artifact: string;
  version: number;
  state: "active";
  title: string;
  artifactKind: ArtifactKind;
  entry?: string;
  files?: number;
  bytes: number;
  sha256: string;
  blob: string;
  fileKey: string;
  storageId?: string;
  replies: boolean;
  /** The public address of this version. */
  website?: string;
  updatedAt: number;
};

export type DeletedArtifactData = {
  artifact: string;
  version: number;
  state: "deleted";
  title: string;
  artifactKind: ArtifactKind;
  deletedBy?: string;
  updatedAt: number;
};

export type ArtifactRecordData = ActiveArtifactData | DeletedArtifactData;

export interface ArtifactMessageVia {
  kind: "artifact";
  artifact: string;
  version: number;
}

export interface ArtifactReplyCommand {
  op: "artifact_reply";
  thread: string;
  artifact: string;
  version: number;
  text?: string;
  data?: unknown;
  origin: "user";
}

export interface ArtifactDeleteCommand {
  op: "artifact_delete";
  thread: string;
  artifact: string;
  origin: "user";
}

export type ArtifactCommand = ArtifactReplyCommand | ArtifactDeleteCommand;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isSafeNonNegInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isSafePosInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 1;
const isDeviceOrThreadId = (v: unknown): v is string => typeof v === "string" && DEVICE_OR_THREAD_ID.test(v);

function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function stripLoneSurrogates(s: string): string {
  if (!hasLoneSurrogate(s)) return s;
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += s[i]! + s[i + 1]!;
        i += 1;
      }
    } else if (code < 0xdc00 || code > 0xdfff) {
      out += s[i]!;
    }
  }
  return out;
}

export function isArtifactId(value: unknown): value is string {
  return typeof value === "string" && ARTIFACT_ID_PATTERN.test(value);
}

/** Validates a relative HTML entry path inside a `site` archive (no traversal, control chars, query, or fragment). */
export function isArtifactEntryPath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || hasLoneSurrogate(value)) return false;
  if (utf8Length(value) > MAX_ARTIFACT_ENTRY_LENGTH) return false;
  if (value.startsWith("/") || value.endsWith("/") || value.includes("\\") || value.includes("?") || value.includes("#")) return false;
  if (CONTROL_CHARS.test(value)) return false;
  const segments = value.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") return false;
  }
  const lower = value.toLowerCase();
  return lower.endsWith(".html") || lower.endsWith(".htm");
}

/** Normalizes an artifact title for wire use: replaces control characters with spaces, strips lone surrogates, trims, and truncates safely. */
export function normalizeArtifactTitle(raw: string): string {
  const cleaned = stripLoneSurrogates(raw).replace(CONTROL_CHARS_GLOBAL, " ").trim();
  if (cleaned.length <= MAX_ARTIFACT_TITLE_LENGTH) return cleaned;
  let cut = MAX_ARTIFACT_TITLE_LENGTH;
  // Avoid splitting a UTF-16 surrogate pair.
  const prev = cleaned.charCodeAt(cut - 1);
  if (prev >= 0xd800 && prev <= 0xdbff) cut -= 1;
  return cleaned.slice(0, cut).trimEnd();
}

function parseArtifactTitle(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_ARTIFACT_TITLE_LENGTH) {
    throw new ProtocolError("invalid", "artifact title must be a non-empty string of at most 200 characters");
  }
  if (hasLoneSurrogate(value) || CONTROL_CHARS.test(value) || value.trim().length === 0) {
    throw new ProtocolError("invalid", "artifact title must not contain control characters, lone surrogates, or be blank");
  }
  return value;
}

function parseArtifactKind(value: unknown): ArtifactKind {
  if (typeof value !== "string" || !(ARTIFACT_KINDS as readonly string[]).includes(value)) {
    throw new ProtocolError("invalid", `artifactKind must be one of ${ARTIFACT_KINDS.join(", ")}`);
  }
  return value as ArtifactKind;
}

/** An address that a person may open. Another one is left out, and the artifact still counts. */
function isWebsiteAddress(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2_048) return false;
  const url = URL.canParse(value) ? new URL(value) : null;
  return url?.protocol === "https:" && !url.username && !url.password;
}

/** Validates an `artifact` record body (§3.3). Unknown `data` fields are dropped per §2. */
export function parseArtifactRecord(body: RecordBody): RecordBody<ArtifactRecordData> {
  if (!isObj(body) || body.kind !== "artifact") throw new ProtocolError("invalid", "not an artifact record");
  if (!isArtifactId(body.item)) throw new ProtocolError("invalid", "artifact item id must match art_<token>");
  if (!isObj(body.data)) throw new ProtocolError("invalid", "artifact data must be an object");
  const d = body.data;
  if (d.artifact !== body.item) throw new ProtocolError("invalid", "artifact data.artifact must equal body.item");
  if (!isSafePosInt(d.version)) throw new ProtocolError("invalid", "artifact version must be a positive integer");
  const title = parseArtifactTitle(d.title);
  const artifactKind = parseArtifactKind(d.artifactKind);
  if (!isSafeNonNegInt(d.updatedAt)) throw new ProtocolError("invalid", "artifact updatedAt must be a non-negative integer");

  if (d.state === "active") {
    if (body.status !== "completed") throw new ProtocolError("invalid", "active artifact record status must be completed");
    if (d.deletedBy !== undefined) throw new ProtocolError("invalid", "active artifact record must not set deletedBy");
    if (!isBlobId(d.blob) || !isBlobId(d.fileKey) || !isBlobId(d.sha256)) {
      throw new ProtocolError("invalid", "active artifact requires canonical 32-byte base64url blob, fileKey, and sha256");
    }
    if (d.storageId !== undefined && !isStorageId(d.storageId)) {
      throw new ProtocolError("invalid", "active artifact storageId must be a valid storage id");
    }
    if (typeof d.replies !== "boolean") throw new ProtocolError("invalid", "active artifact replies must be a boolean");
    if (d.replies && artifactKind !== "html" && artifactKind !== "site") {
      throw new ProtocolError("invalid", "replies may only be enabled for html or site artifacts");
    }
    const maxBytes = artifactKind === "site" ? MAX_ARTIFACT_SITE_ARCHIVE_BYTES : MAX_ARTIFACT_FILE_BYTES;
    const minBytes = artifactKind === "site" ? 1 : 0;
    if (!isSafeNonNegInt(d.bytes) || d.bytes < minBytes || d.bytes > maxBytes) {
      throw new ProtocolError("invalid", `artifact bytes must be in [${minBytes}, ${maxBytes}]`);
    }
    const data: ActiveArtifactData = {
      artifact: body.item,
      version: d.version,
      state: "active",
      title,
      artifactKind,
      bytes: d.bytes,
      sha256: d.sha256,
      blob: d.blob,
      fileKey: d.fileKey,
      ...(d.storageId !== undefined ? { storageId: d.storageId } : {}),
      replies: d.replies,
      ...(isWebsiteAddress(d.website) ? { website: d.website } : {}),
      updatedAt: d.updatedAt,
    };
    if (artifactKind === "site") {
      if (!isArtifactEntryPath(d.entry)) throw new ProtocolError("invalid", "site artifact requires a valid relative html entry");
      if (!isSafePosInt(d.files) || d.files > MAX_ARTIFACT_SITE_FILES) {
        throw new ProtocolError("invalid", `site artifact files must be in [1, ${MAX_ARTIFACT_SITE_FILES}]`);
      }
      data.entry = d.entry;
      data.files = d.files;
    } else {
      if (d.entry !== undefined || d.files !== undefined) {
        throw new ProtocolError("invalid", "entry and files are only allowed for site artifacts");
      }
    }
    return { ...body, data };
  }

  if (d.state === "deleted") {
    if (body.status !== "cancelled") throw new ProtocolError("invalid", "deleted artifact record status must be cancelled");
    for (const forbidden of ["blob", "fileKey", "sha256", "bytes", "entry", "files", "replies", "storageId"] as const) {
      if (d[forbidden] !== undefined) {
        throw new ProtocolError("invalid", `deleted artifact record must not carry ${forbidden}`);
      }
    }
    const data: DeletedArtifactData = {
      artifact: body.item,
      version: d.version,
      state: "deleted",
      title,
      artifactKind,
      updatedAt: d.updatedAt,
    };
    if (d.deletedBy !== undefined) {
      if (!isDeviceOrThreadId(d.deletedBy)) throw new ProtocolError("invalid", "artifact deletedBy must be a valid device id");
      data.deletedBy = d.deletedBy;
    }
    return { ...body, data };
  }

  throw new ProtocolError("invalid", `artifact state must be one of ${ARTIFACT_STATES.join(", ")}`);
}

/** Strict validator for `user_message.data.via` provenance metadata (§3.3). */
export function parseMessageVia(value: unknown): ArtifactMessageVia {
  if (!isObj(value)) throw new ProtocolError("invalid", "via must be an object");
  if (value.kind !== "artifact") throw new ProtocolError("invalid", "via.kind must be artifact");
  if (!isArtifactId(value.artifact)) throw new ProtocolError("invalid", "via.artifact must be an artifact id");
  if (!isSafePosInt(value.version)) throw new ProtocolError("invalid", "via.version must be a positive integer");
  return { kind: "artifact", artifact: value.artifact, version: value.version };
}

/** Forward-compatible reader for optional `user_message.data.via` (returns undefined for invalid or unknown kinds). */
export function readMessageVia(value: unknown): ArtifactMessageVia | undefined {
  try {
    return parseMessageVia(value);
  } catch {
    return undefined;
  }
}

/** Strips an invalid `data.via` from `user_message` records at the decrypted entry point (§2 forward compatibility). */
export function sanitizeUserMessageVia(body: RecordBody): RecordBody {
  if (body.kind !== "user_message" || !Object.hasOwn(body.data, "via")) return body;
  const via = readMessageVia(body.data.via);
  if (via !== undefined) {
    const raw = body.data.via as Record<string, unknown>;
    if (Object.keys(raw).length === 3 && raw.kind === via.kind && raw.artifact === via.artifact && raw.version === via.version) {
      return body;
    }
    return { ...body, data: { ...body.data, via } };
  }
  const { via: _dropped, ...rest } = body.data;
  return { ...body, data: rest };
}

const utf8Length = (s: string): number => encoder.encode(s).byteLength;

/**
 * Iteratively verifies that `value` is strict JSON (no NaN/Infinity/functions/symbols/undefined values),
 * enforces max nesting depth `maxDepth` (0 for primitives, 1 for flat object/array),
 * and counts the exact UTF-8 byte length of `JSON.stringify(value, null, 2)` without allocating the output string.
 * Throws `ProtocolError("invalid")` for depth/type violations and `ProtocolError("too_large")` if pretty bytes exceed `maxPrettyBytes`.
 */
export function measurePrettyJsonBytes(
  value: unknown,
  maxDepth = MAX_ARTIFACT_REPLY_DEPTH,
  maxPrettyBytes = MAX_ARTIFACT_REPLY_PRETTY_BYTES,
): number {
  type Frame =
    | { kind: "value"; value: unknown; depth: number }
    | { kind: "raw"; bytes: number };

  const stack: Frame[] = [{ kind: "value", value, depth: 0 }];
  let total = 0;

  const add = (n: number) => {
    total += n;
    if (total > maxPrettyBytes) {
      throw new ProtocolError("too_large", `artifact reply pretty-printed JSON exceeds ${maxPrettyBytes} bytes`);
    }
  };

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === "raw") {
      add(frame.bytes);
      continue;
    }

    const v = frame.value;
    if (v === null) {
      add(4);
      continue;
    }
    if (typeof v === "boolean") {
      add(v ? 4 : 5);
      continue;
    }
    if (typeof v === "number") {
      if (!Number.isFinite(v)) throw new ProtocolError("invalid", "artifact reply data must not contain NaN or Infinity");
      add(JSON.stringify(v).length);
      continue;
    }
    if (typeof v === "string") {
      if (hasLoneSurrogate(v)) throw new ProtocolError("invalid", "artifact reply data must not contain lone surrogates");
      add(utf8Length(JSON.stringify(v)));
      continue;
    }
    if (typeof v !== "object") {
      throw new ProtocolError("invalid", `artifact reply data contains unsupported type ${typeof v}`);
    }

    const nextDepth = frame.depth + 1;
    if (nextDepth > maxDepth) {
      throw new ProtocolError("invalid", `artifact reply data exceeds max nesting depth of ${maxDepth}`);
    }

    if (Array.isArray(v)) {
      if (v.length === 0) {
        add(2); // "[]"
        continue;
      }
      add(2); // "[\n"
      const childIndent = nextDepth * 2;
      const closeIndent = frame.depth * 2;
      // O(1) lower-bound check before pushing stack frames: each element needs at least
      // childIndent + 1 byte value + 1 byte newline (+ 1 comma for non-last) plus closing indent + "]".
      const minArrayBytes = v.length * (childIndent + 2) + (v.length - 1) + closeIndent + 1;
      if (total + minArrayBytes > maxPrettyBytes) {
        throw new ProtocolError("too_large", `artifact reply pretty-printed JSON exceeds ${maxPrettyBytes} bytes`);
      }
      // Push closing token first (LIFO).
      stack.push({ kind: "raw", bytes: closeIndent + 1 }); // "<indent>]"
      for (let i = v.length - 1; i >= 0; i--) {
        if (!Object.hasOwn(v, i) || v[i] === undefined) {
          throw new ProtocolError("invalid", "artifact reply array elements must be valid JSON values");
        }
        stack.push({ kind: "raw", bytes: i === v.length - 1 ? 1 : 2 }); // "\n" or ",\n"
        stack.push({ kind: "value", value: v[i], depth: nextDepth });
        stack.push({ kind: "raw", bytes: childIndent });
      }
      continue;
    }

    // Plain object check: reject non-plain prototypes like Date/Map/Set/RegExp to keep JSON semantics exact.
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) {
      throw new ProtocolError("invalid", "artifact reply data objects must be plain JSON objects");
    }
    const entries = Object.entries(v as Record<string, unknown>);
    if (entries.length === 0) {
      add(2); // "{}"
      continue;
    }
    add(2); // "{\n"
    const childIndent = nextDepth * 2;
    const closeIndent = frame.depth * 2;
    // O(1) lower-bound check: each entry needs at least childIndent + `""` (2) + `: ` (2) + 1 byte value + `\n` (1) + comma (for non-last).
    const minObjectBytes = entries.length * (childIndent + 6) + (entries.length - 1) + closeIndent + 1;
    if (total + minObjectBytes > maxPrettyBytes) {
      throw new ProtocolError("too_large", `artifact reply pretty-printed JSON exceeds ${maxPrettyBytes} bytes`);
    }
    let keyBudget = total + closeIndent + 1;
    const keyBytes = new Array<number>(entries.length);
    for (let i = 0; i < entries.length; i++) {
      const [key, entryValue] = entries[i]!;
      if (entryValue === undefined) {
        throw new ProtocolError("invalid", "artifact reply object values must not be undefined");
      }
      if (hasLoneSurrogate(key)) {
        throw new ProtocolError("invalid", "artifact reply data keys must not contain lone surrogates");
      }
      const prefix = childIndent + utf8Length(JSON.stringify(key)) + 2; // "<indent><jsonKey>: "
      keyBytes[i] = prefix;
      keyBudget += prefix + 1 + (i === entries.length - 1 ? 1 : 2); // value>=1 byte + "\n"/ ",\n"
      if (keyBudget > maxPrettyBytes) {
        throw new ProtocolError("too_large", `artifact reply pretty-printed JSON exceeds ${maxPrettyBytes} bytes`);
      }
    }
    stack.push({ kind: "raw", bytes: closeIndent + 1 }); // "<indent>}"
    for (let i = entries.length - 1; i >= 0; i--) {
      const [, entryValue] = entries[i]!;
      stack.push({ kind: "raw", bytes: i === entries.length - 1 ? 1 : 2 }); // "\n" or ",\n"
      stack.push({ kind: "value", value: entryValue, depth: nextDepth });
      stack.push({ kind: "raw", bytes: keyBytes[i]! });
    }
  }

  return total;
}

/** Validates `{ text, data }` of an `artifact_reply` against presence, depth, wire byte, and pretty-print limits. */
export function checkArtifactReplyPayload(input: { text?: unknown; data?: unknown }): { text?: string; data?: unknown } {
  let text: string | undefined;
  if (input.text !== undefined) {
    if (typeof input.text !== "string") throw new ProtocolError("invalid", "artifact reply text must be a string");
    if (hasLoneSurrogate(input.text)) throw new ProtocolError("invalid", "artifact reply text must not contain lone surrogates");
    text = input.text;
  }
  const hasText = text !== undefined && text.trim().length > 0;
  const hasData = input.data !== undefined && input.data !== null;

  if (!hasText && !hasData) {
    throw new ProtocolError("invalid", "artifact reply requires non-empty text or non-null data");
  }
  if (text !== undefined && text.length > MAX_ARTIFACT_REPLY_BYTES) {
    throw new ProtocolError("too_large", `artifact reply payload exceeds ${MAX_ARTIFACT_REPLY_BYTES} bytes`);
  }

  // Validate depth and pretty-print byte ceiling BEFORE calling canonicalBytes (prevents stack overflow & memory spikes).
  if (hasData) {
    measurePrettyJsonBytes(input.data, MAX_ARTIFACT_REPLY_DEPTH, MAX_ARTIFACT_REPLY_PRETTY_BYTES);
  }

  // Account for explicit `data: null` in the wire byte check if present alongside text.
  const wirePayload: Record<string, unknown> = {};
  if (text !== undefined) wirePayload.text = text;
  if (input.data !== undefined) wirePayload.data = input.data;

  const wireBytes = canonicalBytes(wirePayload).byteLength;
  if (wireBytes > MAX_ARTIFACT_REPLY_BYTES) {
    throw new ProtocolError("too_large", `artifact reply payload exceeds ${MAX_ARTIFACT_REPLY_BYTES} bytes`);
  }

  return {
    ...(text !== undefined ? { text } : {}),
    ...(hasData ? { data: input.data } : {}),
  };
}

const ARTIFACT_REPLY_FIELDS: ReadonlySet<string> = new Set(["op", "thread", "artifact", "version", "text", "data", "origin"]);
const ARTIFACT_DELETE_FIELDS: ReadonlySet<string> = new Set(["op", "thread", "artifact", "origin"]);

/** Closed `artifact_reply` client command parser (§5.2), after `ckpt` has been verified and removed under §5.1. */
export function parseArtifactReplyCommand(value: unknown): ArtifactReplyCommand {
  if (!isObj(value)) throw new ProtocolError("invalid", "command body must be an object");
  for (const k of Object.keys(value)) {
    if (!ARTIFACT_REPLY_FIELDS.has(k)) throw new ProtocolError("invalid", `unknown artifact_reply field ${k}`);
  }
  if (value.op !== "artifact_reply") throw new ProtocolError("invalid", "op must be artifact_reply");
  if (value.origin !== "user") throw new ProtocolError("invalid", "origin must be user");
  if (!isDeviceOrThreadId(value.thread)) throw new ProtocolError("invalid", "thread must be an id");
  if (!isArtifactId(value.artifact)) throw new ProtocolError("invalid", "artifact must be an artifact id");
  if (!isSafePosInt(value.version)) throw new ProtocolError("invalid", "version must be a positive integer");

  const payload = checkArtifactReplyPayload({ text: value.text, data: value.data });
  return {
    op: "artifact_reply",
    thread: value.thread,
    artifact: value.artifact,
    version: value.version,
    ...(payload.text !== undefined ? { text: payload.text } : {}),
    ...(payload.data !== undefined ? { data: payload.data } : {}),
    origin: "user",
  };
}

/** Closed `artifact_delete` client command parser (§5.2), after `ckpt` has been verified and removed under §5.1. */
export function parseArtifactDeleteCommand(value: unknown): ArtifactDeleteCommand {
  if (!isObj(value)) throw new ProtocolError("invalid", "command body must be an object");
  for (const k of Object.keys(value)) {
    if (!ARTIFACT_DELETE_FIELDS.has(k)) throw new ProtocolError("invalid", `unknown artifact_delete field ${k}`);
  }
  if (value.op !== "artifact_delete") throw new ProtocolError("invalid", "op must be artifact_delete");
  if (value.origin !== "user") throw new ProtocolError("invalid", "origin must be user");
  if (!isDeviceOrThreadId(value.thread)) throw new ProtocolError("invalid", "thread must be an id");
  if (!isArtifactId(value.artifact)) throw new ProtocolError("invalid", "artifact must be an artifact id");
  return {
    op: "artifact_delete",
    thread: value.thread,
    artifact: value.artifact,
    origin: "user",
  };
}

/** Returns the length of the longest contiguous backtick run in `text`. */
export function longestBacktickRun(text: string): number {
  let max = 0;
  let cur = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 0x60) {
      cur += 1;
      if (cur > max) max = cur;
    } else {
      cur = 0;
    }
  }
  return max;
}

function fencedBlock(lang: "text" | "json", content: string): string {
  const fence = "`".repeat(Math.max(3, longestBacktickRun(content) + 1));
  const body = content.endsWith("\n") ? content : `${content}\n`;
  return `${fence}${lang}\n${body}${fence}`;
}

/**
 * Formats an `artifact_reply` payload into the runtime prompt text with a provenance banner
 * and dynamically sized backtick fences (`max(3, longestRun + 1)`) so artifact content cannot break out.
 */
export function formatArtifactReplyPrompt(input: {
  title: string;
  artifact: string;
  version: number;
  text?: string;
  data?: unknown;
}): string {
  const checked = checkArtifactReplyPayload({ text: input.text, data: input.data });
  const safeTitle = normalizeArtifactTitle(input.title).replaceAll('"', "'") || "Untitled artifact";
  const header = `[artifact reply] Sent from your published artifact "${safeTitle}" (${input.artifact}, v${input.version}) while you were viewing it in Bosun. What the page sent is below; page scripts can send without a click.`;

  const sections: string[] = [header];
  if (checked.text !== undefined && checked.text.trim().length > 0) {
    sections.push(fencedBlock("text", checked.text));
  }
  if (checked.data !== undefined) {
    sections.push(fencedBlock("json", JSON.stringify(checked.data, null, 2)));
  }
  return sections.join("\n\n");
}
