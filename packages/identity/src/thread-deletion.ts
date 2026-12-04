// Permanent thread deletion (§§5.2.4, 7.1). These codecs do not enable any transport or erase data.
import { b64u, envelopeBytes } from "@bosun/protocol";
import { exactFields, parseCheckpoint, type Checkpoint, type DeviceList } from "./device-list.ts";
import type { DeviceIdentity } from "./account.ts";
import { isAccountId, isDeviceId } from "./ids.ts";
import { threadIdOf } from "./keys.ts";
import { bin, closed, fail, int, isObj, sign, signingDigest, str, verify } from "./wire.ts";

export const THREAD_DELETE = "thread_delete";
export const THREAD_DELETE_MAX_TTL_MS = 300_000;
const MARKER_BYTES = 1_024;
const CONTROL_BYTES = 512;
export const THREAD_DELETION_PAGE_ROWS = 128;
export const THREAD_DELETION_PAGE_BYTES = 32 * 1_024;

const THREAD_ID = /^thr_[a-z2-7]{26}$/;
const isThreadId = (value: unknown) => typeof value === "string" && THREAD_ID.test(value);

export interface ThreadDeleteCommand {
  op: typeof THREAD_DELETE;
  thread: string;
  expiresAt: number;
  ckpt: Checkpoint;
}

export function parseThreadDeleteCommand(raw: unknown): ThreadDeleteCommand {
  const body = exactFields(raw, ["op", "thread", "expiresAt", "ckpt"], THREAD_DELETE);
  const { expiresAt } = body;
  if (body.op !== THREAD_DELETE || typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt)) {
    return fail("Invalid thread deletion command");
  }
  return { op: THREAD_DELETE, thread: str(body, "thread", isThreadId), expiresAt, ckpt: parseCheckpoint(body.ckpt) };
}

/** For a fresh authorization. A previously committed deletion resumes from its own journal. */
export function checkThreadDeleteDeadline(command: ThreadDeleteCommand, now: number): void {
  if (command.expiresAt <= now) fail("Thread deletion deadline elapsed", "expired");
  if (command.expiresAt - now > THREAD_DELETE_MAX_TTL_MS) fail("Thread deletion deadline too far ahead");
}

const REJECTION_REASONS = [
  "bad_thread_id", "missing_checkpoint", "wrong_account", "fork", "not_client",
  "busy", "unknown_thread", "not_target", "expired", "invalid", "unsupported_op", "unavailable", "internal_error",
] as const;
type DeleteRejection = (typeof REJECTION_REASONS)[number];
type ResultBase = { op: "command_result"; replyTo: string; at: number; ckpt: Checkpoint };
export type ThreadDeleteResult = ResultBase & (
  | { outcome: "accepted"; disposition: "applied"; thread: string }
  | { outcome: "indeterminate"; reason: "delivery_unknown"; thread: string }
  | { outcome: "rejected"; reason: DeleteRejection }
);

/** Parse only after authenticating the reply and binding it to the pending command envelope. */
export function parseThreadDeleteResult(raw: unknown, expectedThread: string): ThreadDeleteResult {
  if (!isObj(raw) || raw.op !== "command_result") return fail("Invalid thread deletion result");
  const fields = ["op", "replyTo", "outcome", "at", "ckpt"];
  const { outcome } = raw;
  const common: ResultBase = { op: "command_result", replyTo: str(raw, "replyTo"), at: int(raw, "at"), ckpt: parseCheckpoint(raw.ckpt) };
  if (outcome === "rejected") {
    exactFields(raw, [...fields, "reason"], "thread deletion rejection");
    const reason = REJECTION_REASONS.find(value => value === raw.reason);
    if (reason !== undefined) return { ...common, outcome, reason };
  }
  if (outcome === "accepted" || outcome === "indeterminate") {
    const detail = outcome === "accepted" ? "disposition" : "reason";
    exactFields(raw, [...fields, detail, "thread"], "thread deletion result");
    const thread = str(raw, "thread", isThreadId);
    if (thread !== expectedThread) return fail("Thread deletion result is for a different thread");
    if (outcome === "accepted" && raw.disposition === "applied") return { ...common, outcome, disposition: "applied", thread };
    if (outcome === "indeterminate" && raw.reason === "delivery_unknown") return { ...common, outcome, reason: "delivery_unknown", thread };
  }
  return fail("Invalid thread deletion outcome");
}

export interface ThreadDeletionHead { epoch: number; seq: number; hash: string }
export interface ThreadDeletionPin { writer: string; tnonce: string }
export interface ThreadDeleted extends ThreadDeletionPin {
  v: 0;
  t: "thread_deleted";
  account: string;
  thread: string;
  head: ThreadDeletionHead;
  ckpt: Checkpoint;
  sig: string;
}

export function parseThreadDeleted(raw: unknown): ThreadDeleted {
  const o = closed(raw, "thread_deleted", ["v", "t", "account", "thread", "writer", "tnonce", "head", "ckpt", "sig"]);
  const head = exactFields(o.head, ["epoch", "seq", "hash"], "thread deletion head");
  const marker: ThreadDeleted = {
    v: 0, t: "thread_deleted", account: str(o, "account", isAccountId), thread: str(o, "thread", isThreadId),
    writer: str(o, "writer", isDeviceId), tnonce: bin(o, "tnonce", { exact: 16 }),
    head: { epoch: int(head, "epoch"), seq: int(head, "seq", 1), hash: bin(head, "hash", { exact: 32 }) },
    ckpt: parseCheckpoint(o.ckpt), sig: bin(o, "sig", { exact: 64 }),
  };
  if (envelopeBytes(marker) > MARKER_BYTES) fail("Thread deletion marker exceeds its byte limit");
  return marker;
}

/** The caller must already have reconciled and frozen the exact final head. */
export function signThreadDeleted(
  list: DeviceList, writer: DeviceIdentity, thread: string, tnonce: string, head: ThreadDeletionHead,
): ThreadDeleted {
  list.requireOpen();
  list.requireActive(writer.device, "machine");
  const account = list.account;
  if (threadIdOf({ account, writer: writer.device, nonce: tnonce }) !== thread) fail("Thread does not bind to the deletion writer");
  const fields = { v: 0, t: "thread_deleted", account, thread, writer: writer.device, tnonce, head, ckpt: list.checkpoint() };
  return parseThreadDeleted({ ...fields, sig: b64u(sign(writer.sign.seed, fields)) });
}

/**
 * Verify a marker without a thread key. Select authenticated_journal only for replay authenticated
 * by the configured account service. A direct subscriber response or peer cannot prove historical admission.
 */
export function verifyThreadDeleted(raw: unknown, context: {
  list: DeviceList;
  source?: "authenticated_journal";
  pin?: ThreadDeletionPin;
  cursor?: ThreadDeletionHead;
}): { marker: ThreadDeleted; digest: string } {
  const marker = parseThreadDeleted(raw);
  const { list, source, pin, cursor } = context;
  list.requireOpen();
  const { sig, ...header } = marker;
  const { account, writer, tnonce, thread, ckpt, head } = header;
  if (account !== list.account || ckpt.account !== account) fail("Thread deletion is for a different account", "wrong_account");
  if (threadIdOf({ account, writer, nonce: tnonce }) !== thread) fail("Thread does not bind to the deletion writer");
  if (pin && (pin.writer !== writer || pin.tnonce !== tnonce)) fail("Thread deletion contradicts its writer pin", "not_writer");
  const author = list.requireKnown(writer, "machine");
  if (author.addedSeq > ckpt.seq) fail("Writer was not active at the deletion checkpoint", "not_writer");
  if (author.revokedSeq !== undefined && (source !== "authenticated_journal" || author.revokedSeq <= ckpt.seq)) {
    fail("Writer was revoked", "revoked_device");
  }
  if (!verify(author.sign, header, sig)) fail("Thread deletion signature does not verify", "bad_signature");
  list.acceptCheckpoint(ckpt);
  if (cursor && (cursor.epoch > head.epoch || (cursor.epoch === head.epoch &&
      (cursor.seq > head.seq || (cursor.seq === head.seq && cursor.hash !== head.hash))))) {
    fail("Thread deletion contradicts the verified record cursor", "head_mismatch");
  }
  return { marker, digest: b64u(signingDigest(marker)) };
}

export interface ThreadDeleteStatus { v: 0; t: "thread_delete_status"; thread: string; digest: string }
export interface ThreadDeleteState { v: 0; t: "thread_delete_state"; thread: string; digest: string; state: "pending" | "purged" }
export interface ThreadDeletions { v: 0; t: "thread_deletions"; id: string; after: number }
export interface ThreadDeletionsPage {
  v: 0; t: "thread_deletions_page"; id: string; after: number; next: number; head: number; entries: ThreadDeleted[];
}

export function parseThreadDeleteStatus(raw: unknown): ThreadDeleteStatus {
  const o = closed(raw, "thread_delete_status", ["v", "t", "thread", "digest"]);
  const query: ThreadDeleteStatus = { v: 0, t: "thread_delete_status", thread: str(o, "thread", isThreadId), digest: bin(o, "digest", { exact: 32 }) };
  if (envelopeBytes(query) > CONTROL_BYTES) fail("Thread deletion status query exceeds its byte limit");
  return query;
}

export function parseThreadDeleteState(raw: unknown, expected: Pick<ThreadDeleteStatus, "thread" | "digest">): ThreadDeleteState {
  const o = closed(raw, "thread_delete_state", ["v", "t", "thread", "digest", "state"]);
  const { state } = o;
  if (state !== "pending" && state !== "purged") return fail("Invalid thread deletion state");
  const reply: ThreadDeleteState = {
    v: 0, t: "thread_delete_state", thread: str(o, "thread", isThreadId), digest: bin(o, "digest", { exact: 32 }), state,
  };
  if (envelopeBytes(reply) > CONTROL_BYTES || reply.thread !== expected.thread || reply.digest !== expected.digest) {
    fail("Thread deletion state does not match the query");
  }
  return reply;
}

export function parseThreadDeletions(raw: unknown): ThreadDeletions {
  const o = closed(raw, "thread_deletions", ["v", "t", "id", "after"]);
  const query: ThreadDeletions = { v: 0, t: "thread_deletions", id: bin(o, "id", { exact: 16 }), after: int(o, "after") };
  if (envelopeBytes(query) > CONTROL_BYTES) fail("Thread deletion replay request exceeds its byte limit");
  return query;
}

export function parseThreadDeletionsPage(raw: unknown, expected: Pick<ThreadDeletions, "id" | "after">): ThreadDeletionsPage {
  const o = closed(raw, "thread_deletions_page", ["v", "t", "id", "after", "next", "head", "entries"]);
  const id = bin(o, "id", { exact: 16 });
  const after = int(o, "after"), next = int(o, "next"), head = int(o, "head");
  if (id !== expected.id || after !== expected.after || !Array.isArray(o.entries) ||
      o.entries.length > THREAD_DELETION_PAGE_ROWS || next !== after + o.entries.length ||
      next > head || (next === after && next < head)) {
    return fail("Invalid thread deletion replay page");
  }
  const page: ThreadDeletionsPage = { v: 0, t: "thread_deletions_page", id, after, next, head, entries: o.entries.map(parseThreadDeleted) };
  if (envelopeBytes(page) > THREAD_DELETION_PAGE_BYTES) fail("Thread deletion replay page exceeds its byte limit");
  return page;
}

/** Use only with the welcome on an authenticated connection to the configured account service. */
export function hasThreadDeleteWelcome(raw: unknown, authenticatedMode: string | undefined): boolean {
  return authenticatedMode === "device" && isObj(raw) && raw.v === 0 && raw.t === "welcome" && raw.threadDelete === true;
}
