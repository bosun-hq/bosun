// Opening thread records and frames against the device list (§3.1, §4, §11.2). The writer is the authority pinned by
// the thread's keyring. A revoked writer's records are accepted only as a hash chain that ends exactly at the cutoff its
// revocation recorded; a record that cannot be linked to that anchor is an error, never a silent accept.
import { recordHash } from "@bosun/crypto";
import {
  fromB64u, headerOf, openFrame, openRecord, parseFrameEnvelope, parseRecordEnvelope, ProtocolError,
  type FrameBody, type FrameEnvelope, type OpenContext, type OpenedFrame, type OpenedRecord, type RecordEnvelope,
} from "@bosun/protocol";
import type { DeviceList } from "./device-list.ts";
import type { Keyring } from "./keys.ts";
import { equalBytes } from "./wire.ts";

/** openRecord context for an active writer. Throws `unknown_device`, `revoked_device`, `not_machine`, or `wrong_writer` if the keyring's authority differs. */
export function recordContext(list: DeviceList, keyring: Keyring, writer: string): OpenContext {
  if (keyring.writer && keyring.writer !== writer) throw new ProtocolError("wrong_writer", `${writer} is not the key authority of ${keyring.scope}`);
  return { thread: keyring.scope, writer: list.writer(writer), threadKeys: keyring.threadKeys };
}

function writerOf(env: RecordEnvelope, ctx: { list: DeviceList; keyring: Keyring }) {
  const writer = ctx.keyring.writer;
  if (!writer) throw new ProtocolError("missing_key", `no committed key for ${ctx.keyring.scope}`);
  if (env.thread !== ctx.keyring.scope) throw new ProtocolError("wrong_thread", `record belongs to ${env.thread}`);
  if (env.author !== writer) throw new ProtocolError("wrong_writer", `${env.author} is not the writer of ${env.thread}`);
  return ctx.list.requireKnown(writer, "machine");
}

const open = (raw: unknown, ctx: { keyring: Keyring }, writer: { device: string; sign: Uint8Array }) =>
  openRecord(raw, { thread: ctx.keyring.scope, writer: { deviceId: writer.device, publicKey: writer.sign }, threadKeys: ctx.keyring.threadKeys });

/**
 * Opens one record of the keyring's thread written by its (active) writer. A record of a revoked writer cannot be
 * judged on its own (its key is assumed stolen): this throws `unanchored`; use `openThreadHistory` with the range that
 * ends at the cutoff.
 */
export function openThreadRecord(raw: unknown, ctx: { list: DeviceList; keyring: Keyring }): OpenedRecord {
  const env = parseRecordEnvelope(raw);
  const writer = writerOf(env, ctx);
  if (writer.revokedSeq !== undefined) throw new ProtocolError("unanchored", `${writer.device} was revoked; its records are accepted only as a chain ending at the cutoff`);
  return open(raw, ctx, writer);
}

/** Verify one record for isolated staging. Publish staged history only at the exact signed cutoff. */
export function openRevokedRecordForStaging(raw: unknown, ctx: { list: DeviceList; keyring: Keyring }): OpenedRecord {
  ctx.list.requireOpen();
  const env = parseRecordEnvelope(raw);
  const writer = writerOf(env, ctx);
  const cutoff = ctx.list.cutoff(writer.device, ctx.keyring.scope);
  if (writer.revokedSeq === undefined || !cutoff || env.epoch > cutoff.epoch ||
      (env.epoch === cutoff.epoch && env.seq > cutoff.seq)) {
    throw new ProtocolError("unanchored", "Record is outside the signed writer cutoff");
  }
  return open(raw, ctx, writer);
}

/**
 * Opens a contiguous range of records of the keyring's thread, in order (`(epoch, seq)` consecutive; an epoch opens with
 * its seq 1). Every record's `prev` must equal the hash of the one before it (`chain_break`). If the writer is revoked,
 * the range must end exactly at the cutoff record and that record must hash to the cutoff hash (`unanchored`, `fork`),
 * so every record in the range is anchored to what the revoking client verified; records past the cutoff are refused.
 */
export function openThreadHistory(raws: readonly unknown[], ctx: { list: DeviceList; keyring: Keyring }): OpenedRecord[] {
  if (!raws.length) return [];
  const envs = raws.map(parseRecordEnvelope);
  const writer = writerOf(envs[0]!, ctx);
  for (const env of envs) writerOf(env, ctx);
  for (let i = 1; i < envs.length; i++) {
    const a = envs[i - 1]!, b = envs[i]!;
    const next = (b.epoch === a.epoch && b.seq === a.seq + 1) || (b.epoch === a.epoch + 1 && b.seq === 1);
    if (!next) throw new ProtocolError("chain_break", `record ${b.epoch}/${b.seq} does not follow ${a.epoch}/${a.seq}`);
  }
  const opened = raws.map((raw) => open(raw, ctx, writer));
  for (let i = 1; i < opened.length; i++) {
    if (!equalBytes(fromB64u(envs[i]!.prev), opened[i - 1]!.hash)) throw new ProtocolError("chain_break", `record ${envs[i]!.epoch}/${envs[i]!.seq} does not chain to the one before it`);
  }
  if (writer.revokedSeq !== undefined) {
    const cutoff = ctx.list.cutoff(writer.device, ctx.keyring.scope);
    if (!cutoff) throw new ProtocolError("revoked_device", `${writer.device} was revoked without keeping ${ctx.keyring.scope}`);
    const last = envs.at(-1)!;
    if (last.epoch !== cutoff.epoch || last.seq !== cutoff.seq) throw new ProtocolError("unanchored", `a revoked writer's range must end at the cutoff ${cutoff.epoch}/${cutoff.seq}`);
    const hash = recordHash(headerOf(last), fromB64u(last.ct), fromB64u(last.sig));
    if (!equalBytes(hash, fromB64u(cutoff.hash))) throw new ProtocolError("fork", "the record at the revocation cutoff differs from the one the revoking client saw");
  }
  return opened;
}

type FrameReplayInput = FrameBody["fctr"] & Pick<FrameEnvelope, "thread" | "author"> & { at: number; now: number };
export type AcceptFrame = (input: FrameReplayInput) => string | Promise<string>;

/**
 * Opens a frame from an active signer using the applied epoch's key. After authentication and authorization,
 * the replay store checks freshness and commits the receiver clock floor and high-water marks before dispatch.
 */
export async function openThreadFrame(raw: unknown, ctx: {
  list: DeviceList; keyring: Keyring; appliedEpoch: number; appliedKey: string; acceptFrame: AcceptFrame; now?: () => number;
}): Promise<OpenedFrame> {
  ctx.list.requireOpen();
  const env = parseFrameEnvelope(raw);
  if (env.thread !== ctx.keyring.scope) throw new ProtocolError("wrong_thread", `frame belongs to ${env.thread}`);
  if (ctx.keyring.writer) ctx.list.requireActive(ctx.keyring.writer, "machine");
  const author = ctx.list.requireActive(env.author);
  const key = ctx.keyring.frameKey(ctx.appliedEpoch);
  const opened = openFrame(raw, {
    thread: env.thread, author: { deviceId: author.device, publicKey: author.sign },
    frameKeys: (id) => key?.key === id && id === ctx.appliedKey ? key.secret : undefined,
  });
  const { body } = opened;
  if (body.kind === "typing") {
    if (author.role !== "client") throw new ProtocolError("not_client", "typing frames come from clients");
    if (body.device !== author.device) throw new ProtocolError("wrong_author", "typing device does not match the signer");
  } else if (author.role !== "machine" || env.author !== ctx.keyring.writer) {
    throw new ProtocolError("wrong_writer", `${env.author} is not the writer of ${env.thread}`);
  }
  const result = await ctx.acceptFrame({
    thread: env.thread, author: env.author, ...body.fctr, at: body.at, now: (ctx.now ?? Date.now)(),
  });
  if (result !== "accepted") {
    throw new ProtocolError(result, "frame rejected by the replay store");
  }
  return opened;
}
