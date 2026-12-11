import { canonicalBytes, sha256 } from "@bosun/crypto";
import { base32 } from "@bosun/identity";
import { b64u, MAX_ENVELOPE_BYTES, type CommandEnvelope, type CommandRef } from "@bosun/protocol";
import { BLOB_CHUNK_SIZE, BLOB_LIMIT, listProjectTree, ProjectFileError, readProjectBlob, readProjectFile, TEXT_LIMIT } from "./index.ts";
import { validProjectPath } from "./path-policy.ts";
import type { DirectoryIdentity } from "../terminal/cwd.ts";

export type FileOperation = "fs.listTree" | "fs.readFile" | "fs.readBlob";
export type FileRequest = { op: FileOperation; thread: string; epoch: number; path: string };
type Format = "tree" | "utf8" | "binary" | "blob";
export type SealedFrame = { id: string; text: string };

export function isFileOperation(op: string): op is FileOperation {
  return op === "fs.listTree" || op === "fs.readFile" || op === "fs.readBlob";
}

export function parseFileRequest(body: Record<string, unknown>): FileRequest | null {
  const { op, thread, epoch, path } = body;
  if (typeof op !== "string" || !isFileOperation(op) || typeof thread !== "string" ||
      !/^thr_[a-z2-7]{26}$/.test(thread) || typeof epoch !== "number" || !Number.isSafeInteger(epoch) ||
      epoch < 0 || Object.keys(body).length !== 4 || !Object.hasOwn(body, "path")) return null;
  if (!validProjectPath(path, op === "fs.listTree")) throw new ProjectFileError("invalid_path");
  return { op, thread, epoch, path };
}

export const FRAME_TTL_MS = 15 * 60 * 1000;

export function fileSpoolBudget(op: FileOperation): number {
  const raw = op === "fs.readBlob" ? BLOB_LIMIT : op === "fs.listTree" ? 4 * 1024 * 1024 : TEXT_LIMIT;
  // Reserve raw acquisition and sealed envelopes together, including the two base64url expansions.
  return 3 * raw + (raw / BLOB_CHUNK_SIZE) * 1024 + 1024;
}

const encoder = new TextEncoder();

export function resultFrameId({ from, to, id }: CommandRef, op: FileOperation, seq: number): string {
  const domain = encoder.encode(`bosun/result-frame/v0/${op}\0`);
  return `frm_${base32(sha256(domain, canonicalBytes({ from, to, id, seq }))).slice(0, 26)}`;
}

function* fragments(bytes: Uint8Array): Generator<Uint8Array> {
  for (let offset = 0; offset < bytes.length; offset += BLOB_CHUNK_SIZE) {
    yield bytes.subarray(offset, offset + BLOB_CHUNK_SIZE);
  }
}

export async function prepareFileResult(
  request: FileRequest,
  root: string,
  command: CommandRef,
  seal: (id: string, body: { op: string; [key: string]: unknown }) => CommandEnvelope,
  stillAuthorized: () => boolean,
  identity?: DirectoryIdentity,
) {
  let format: Format = "blob";
  let truncated = false;
  let chunks: Iterable<Uint8Array> | AsyncIterable<Uint8Array>;
  if (request.op === "fs.listTree") {
    const tree = await listProjectTree(root, request.path, identity);
    format = "tree";
    truncated = tree.truncated;
    chunks = fragments(canonicalBytes(tree.entries));
  } else if (request.op === "fs.readFile") {
    const preview = await readProjectFile(root, request.path, identity);
    truncated = preview.truncated;
    format = preview.kind === "text" ? "utf8" : "binary";
    chunks = preview.kind === "text" ? fragments(encoder.encode(preview.text)) : [];
  } else {
    chunks = readProjectBlob(root, request.path, identity);
  }

  const frames: SealedFrame[] = [];
  const hash = new Bun.CryptoHasher("sha256");
  let bytes = 0;
  for await (const chunk of chunks) {
    if (!stillAuthorized()) throw new ProjectFileError("not_found");
    const seq = frames.length;
    const id = resultFrameId(command, request.op, seq);
    hash.update(chunk);
    bytes += chunk.byteLength;
    const text = JSON.stringify(seal(id, { op: "result_frame", replyTo: command.id, seq, data: b64u(chunk) }));
    if (Buffer.byteLength(text) > MAX_ENVELOPE_BYTES) throw new ProjectFileError("too_large");
    frames.push({ id, text });
  }
  return { frames, blob: { format, count: frames.length, bytes, sha256: b64u(hash.digest()) }, file: { truncated } };
}
