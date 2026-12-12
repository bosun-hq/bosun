import { isBlobId, isStorageId, MAX_BLOB_PLAINTEXT_BYTES } from "@bosun/crypto";
import { isImplementedProfile, MAX_COMMAND_TEXT_UNITS, normalizePermissionMode, PROFILE_RUNTIMES } from "@bosun/protocol";
import { isAccountId, isDeviceId, MODEL_EFFORTS, threadIdOf } from "@bosun/identity";
import { fromB64u, ProtocolError, resultCommandId, userMessageItemId, type CommandEnvelope } from "@bosun/protocol";
import type { ChatSettingsBridge } from "../data/chatSettings";
import type { CommandResult } from "./result";
import { parseThreadProject, threadCreateBody } from "./thread-creation";
import type { MessageInput, NewThread } from "./types";

export type FirstMessageInput = Readonly<NewThread & {
  thread: string;
  nonce: string;
  mode: NonNullable<NewThread["mode"]>;
  text: string;
  attachments?: MessageInput["attachments"];
  createId: string;
  sendId: string;
}>;

type Phase = "create" | "send";
type Failure = "rejected" | "indeterminate" | "expired";
type Pending = Readonly<{ phase: Phase }>;
type Unresolved = Readonly<{ phase: "unresolved"; during: Phase; failure: Failure }>;
export type FirstMessageEntry = FirstMessageInput & Readonly<{ since: number }> & (Pending | Unresolved);

const COMMAND_ID = /^cmd_[A-Za-z0-9_-]{32}$/;
const WIRE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const NONCE = /^[A-Za-z0-9_-]{22}$/;
const MAX_ENTRIES = 32;
const MAILBOX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const writes = new WeakMap<ChatSettingsBridge, Promise<unknown>>();

const invalid = () => new ProtocolError("invalid", "Invalid first-message journal data");

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}

function timestamp(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw invalid();
  return value;
}

function isThreadNonce(value: unknown): value is string {
  if (typeof value !== "string" || !NONCE.test(value)) return false;
  try { return fromB64u(value).length === 16; } catch { return false; }
}

function parseJournalAttachments(value: unknown): MessageInput["attachments"] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > 32) throw invalid();
  return value.map((entry) => {
    const raw = object(entry);
    const { id, name, mime, size, blob, fileKey, storageId } = raw;
    if (typeof id !== "string" || !WIRE_ID.test(id) ||
        typeof name !== "string" || !name.length || name.length > 256 ||
        typeof mime !== "string" || !mime.length || mime.length > 128 ||
        typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || size > MAX_BLOB_PLAINTEXT_BYTES ||
        !isBlobId(blob) || !isBlobId(fileKey) ||
        (storageId !== undefined && !isStorageId(storageId))) {
      throw invalid();
    }
    return {
      id, name, mime, size, blob, fileKey,
      ...(storageId !== undefined ? { storageId } : {}),
    };
  });
}

function parseInput(value: unknown, account: string): FirstMessageInput {
  const raw = object(value);
  const { machineId, thread, nonce, runtime, model, effort, fast, mode, text, createId, sendId, profile } = raw;
  const parsedAttachments = parseJournalAttachments(raw.attachments);
  const permissionMode = mode === "auto" ? mode : normalizePermissionMode(mode);
  if (!isDeviceId(machineId) || !isThreadNonce(nonce) || thread !== threadIdOf({ account, writer: machineId, nonce }) ||
      typeof runtime !== "string" || !WIRE_ID.test(runtime) ||
      (model !== undefined && (typeof model !== "string" || !model.length || model.length > MAX_COMMAND_TEXT_UNITS)) ||
      (effort !== undefined && !MODEL_EFFORTS.some(value => value === effort)) ||
      (fast !== undefined && typeof fast !== "boolean") ||
      permissionMode === undefined ||
      typeof text !== "string" || (!parsedAttachments?.length && !text.length) || text.length > MAX_COMMAND_TEXT_UNITS ||
      typeof createId !== "string" || !COMMAND_ID.test(createId) ||
      typeof sendId !== "string" || !COMMAND_ID.test(sendId) || createId === sendId ||
      (profile !== undefined && (!isImplementedProfile(profile) || PROFILE_RUNTIMES[profile] !== runtime))) throw invalid();
  return { ...parseThreadProject(raw), machineId, thread, nonce, runtime, ...(model === undefined ? {} : { model }),
    ...(typeof effort === "string" && { effort }), ...(typeof fast === "boolean" && { fast }),
    ...(isImplementedProfile(profile) && { profile }),
    ...(parsedAttachments?.length ? { attachments: parsedAttachments } : {}),
    mode: permissionMode, text, createId, sendId };
}

function parseEntry(value: unknown, account: string): FirstMessageEntry {
  const { phase, since, during, failure } = object(value);
  const input = parseInput(value, account);
  if (phase === "create" || phase === "send") return { ...input, phase, since: timestamp(since) };
  if (phase === "unresolved" && (during === "create" || during === "send") &&
      (failure === "rejected" || failure === "indeterminate" || failure === "expired")) {
    return { ...input, phase, during, failure, since: timestamp(since) };
  }
  throw invalid();
}

function unique(entries: readonly FirstMessageEntry[]): boolean {
  return new Set(entries.map(entry => entry.thread)).size === entries.length &&
    new Set(entries.flatMap(entry => [entry.createId, entry.sendId])).size === entries.length * 2;
}

function requestId(entry: FirstMessageEntry) {
  if (entry.phase === "create") return entry.createId;
  if (entry.phase === "send") return entry.sendId;
}

function expired(entry: FirstMessageEntry, now: number) {
  return now < entry.since || now - entry.since >= MAILBOX_TTL_MS;
}

/** Rebuild the same operation and id. The signer may use a newer verified checkpoint. */
export function firstMessageCommand(entry: FirstMessageEntry) {
  const { machineId: target, thread, text } = entry;
  if (entry.phase === "create") {
    return { target, id: entry.createId, body: threadCreateBody(entry, entry) };
  }
  if (entry.phase === "send") {
    return {
      target,
      id: entry.sendId,
      body: {
        op: "send",
        thread,
        text,
        delivery: "new",
        ...(entry.attachments?.length ? { attachments: entry.attachments } : {}),
      },
    } as const;
  }
}

/** The native store locks the database across processes. Serialize journal mutations on each bridge. */
export class FirstMessageJournal {
  private readonly key: string;

  constructor(private readonly storage: ChatSettingsBridge, private readonly scope: Readonly<{ account: string; deviceId: string }>) {
    if (!isAccountId(scope.account) || !isDeviceId(scope.deviceId)) throw invalid();
    this.scope = { account: scope.account, deviceId: scope.deviceId };
    this.key = "commands.first-message.v1." + scope.deviceId;
  }

  list(): Promise<FirstMessageEntry[]> { return this.serial(() => this.read()); }

  prepare(input: FirstMessageInput, now = Date.now()): Promise<FirstMessageEntry> {
    const entry = { ...parseInput(input, this.scope.account), phase: "create", since: timestamp(now) } as const;
    return this.serial(async () => {
      const entries = [...await this.read(), entry];
      if (entries.length > MAX_ENTRIES) throw new ProtocolError("backpressure", "First-message journal is full");
      if (!unique(entries)) throw invalid();
      await this.write(entries);
      return entry;
    });
  }

  /** Call after authenticating the machine reply and before acknowledging it to the relay. */
  recordResult(reply: Pick<CommandEnvelope, "from" | "to" | "id">, result: CommandResult, now = Date.now()): Promise<{ next: FirstMessageEntry | undefined } | undefined> {
    timestamp(now);
    return this.serial(async () => {
      const entries = await this.read();
      const index = entries.findIndex(entry => requestId(entry) === result.replyTo);
      const entry = entries[index];
      if (!entry || entry.phase === "unresolved") return undefined;
      const ref = { from: this.scope.deviceId, to: entry.machineId, id: result.replyTo };
      if (reply.from !== ref.to || reply.to !== ref.from || reply.id !== resultCommandId(ref) ||
          (result.thread !== undefined && result.thread !== entry.thread)) return undefined;
      if (result.outcome === "accepted") {
        if (result.thread !== entry.thread) return undefined;
        if (entry.phase === "create") {
          if (result.disposition !== "applied") return undefined;
          entries[index] = expired(entry, now)
            ? { ...entry, phase: "unresolved", during: "create", failure: "expired" }
            : { ...entry, phase: "send", since: now };
        } else {
          if (result.disposition === "applied" || result.item !== userMessageItemId(ref)) return undefined;
          entries.splice(index, 1);
        }
      } else {
        entries[index] = { ...entry, phase: "unresolved", during: entry.phase, failure: result.outcome };
      }
      await this.write(entries);
      return { next: entry.phase === "create" ? entries[index] : undefined };
    });
  }

  /** A relay expiry notice must name the exact pending command and recipient. */
  markExpired(machineId: string, commandId: string): Promise<void> {
    return this.expireWhere(entry => entry.machineId === machineId && requestId(entry) === commandId);
  }

  expire(now = Date.now()): Promise<void> {
    timestamp(now);
    return this.expireWhere(entry => expired(entry, now));
  }

  private expireWhere(matches: (entry: FirstMessageEntry) => boolean): Promise<void> {
    return this.serial(async () => {
      const entries = await this.read();
      let changed = false;
      const next = entries.map(entry => {
        if (entry.phase === "unresolved" || !matches(entry)) return entry;
        changed = true;
        return { ...entry, phase: "unresolved", during: entry.phase, failure: "expired" } as const;
      });
      if (changed) await this.write(next);
    });
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const next = (writes.get(this.storage) ?? Promise.resolve()).then(operation);
    writes.set(this.storage, next.catch(() => undefined));
    return next;
  }

  private async read(): Promise<FirstMessageEntry[]> {
    const value = await this.storage.getSetting(this.scope.account, this.key);
    if (value === null || value === undefined) return [];
    const { account, deviceId, entries: raw } = object(value);
    if (account !== this.scope.account || deviceId !== this.scope.deviceId || !Array.isArray(raw) || raw.length > MAX_ENTRIES) {
      throw invalid();
    }
    const entries = raw.map(value => parseEntry(value, this.scope.account));
    if (!unique(entries)) throw invalid();
    return entries;
  }

  private write(entries: FirstMessageEntry[]): Promise<void> {
    return this.storage.setSetting(this.scope.account, this.key, { ...this.scope, entries });
  }
}
