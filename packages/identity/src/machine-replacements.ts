// §6.1.2 Which old enrollments of a computer a newer one replaced: one `acct` row per client, which only that client can
// write. Every client copies what the others know into its own row, so that removing one of them loses nothing.
import { canonicalBytes } from "@bosun/crypto";
import type { DeviceIdentity } from "./account.ts";
import {
  accountSecret, decryptAccountSetting, requireAccountSettingsWriteKey, sealAccountSetting, slotOf, verifyAccountSetting,
  type AccountSettingEnvelope, type AccountSettingsContext,
} from "./account-settings.ts";
import { exactFields } from "./device-list.ts";
import { equalBytes, fail, int, isObj, parseJson } from "./wire.ts";

export interface MachineReplacement {
  /** The enrollment that took over, or null when none did or that was withdrawn. */
  by: string | null;
  /** When this was decided, in ms. The newest decision about a machine counts. */
  at: number;
  /** The person said so. Otherwise a client saw the same log sources on both. */
  sure?: true;
  /** Enrollments that the person said are another computer. */
  not?: string[];
}
export type MachineReplacementMap = ReadonlyMap<string, MachineReplacement>;

export const MACHINE_REPLACEMENTS_FIELD = "settings.machine.replacements";
export const MAX_REPLACEMENTS = 48;
export const MAX_NOT_REPLACED_BY = 4;
/** A clock further ahead than this does not count yet. */
export const REPLACEMENT_SKEW_MS = 5 * 60_000;
const MAX_WAITING = 256;
const isId = (value: unknown): value is string => typeof value === "string" && /^dev_[A-Za-z0-9_-]{1,60}$/.test(value);

/** One decision as stored, or null. */
export function readReplacement(value: unknown, old: string): MachineReplacement | null {
  if (!isId(old) || !isObj(value)) return null;
  const { by, at, sure, not } = value;
  if (by !== null && (!isId(by) || by === old)) return null;
  if (typeof at !== "number" || !Number.isSafeInteger(at) || at < 0) return null;
  if (sure !== undefined && sure !== true) return null;
  if (not !== undefined && !(Array.isArray(not) && not.length <= MAX_NOT_REPLACED_BY && not.every(isId))) return null;
  return { by: by as string | null, at, ...(sure && { sure }), ...(not?.length && { not: [...not] as string[] }) };
}

/** Decisions by old enrollment. A newer client may write entries that this one does not know: it passes over them. */
export function readReplacements(value: unknown): Map<string, MachineReplacement> {
  const out = new Map<string, MachineReplacement>();
  if (!isObj(value)) return out;
  for (const [old, raw] of Object.entries(value).slice(0, MAX_REPLACEMENTS)) {
    const entry = readReplacement(raw, old);
    if (entry) out.set(old, entry);
  }
  return out;
}

const text = (entry: MachineReplacement) => new TextDecoder().decode(canonicalBytes({ ...entry }));
/** The same on every client, also for two decisions of one moment. */
const newer = (a: MachineReplacement, b: MachineReplacement) => a.at !== b.at ? a.at > b.at : text(a) > text(b);

export function mergeReplacements(maps: Iterable<MachineReplacementMap>, now: number): Map<string, MachineReplacement> {
  const out = new Map<string, MachineReplacement>();
  for (const map of maps) {
    for (const [old, entry] of map) {
      const known = out.get(old);
      if (entry.at <= now + REPLACEMENT_SKEW_MS && (!known || newer(entry, known))) out.set(old, entry);
    }
  }
  return out;
}

interface Row { key: string; rev: number; wall: number; entries: Map<string, MachineReplacement> }

export function openMachineReplacements(ctx: AccountSettingsContext, raw: unknown): Row & { device: string } {
  const { envelope, secret, plaintext } = decryptAccountSetting(ctx, raw);
  const body = exactFields(parseJson(plaintext, "machine replacements"), ["field", "value", "hlc"], "machine replacements");
  if (body.field !== MACHINE_REPLACEMENTS_FIELD) return fail("not machine replacements", "unknown_setting");
  if (!equalBytes(plaintext, canonicalBytes(body))) return fail("machine replacements are not canonical");
  if (slotOf(secret, envelope.key, MACHINE_REPLACEMENTS_FIELD) !== envelope.slot) return fail("machine replacements do not match their slot");
  const hlc = exactFields(body.hlc, ["wall", "n", "dev"], "machine replacements clock");
  if (hlc.dev !== envelope.author) return fail("machine replacements clock does not name its author");
  if (!isObj(body.value) || !isObj(body.value.entries)) return fail("machine replacements must be an object");
  return {
    device: envelope.author, key: envelope.key, rev: envelope.rev, wall: int(hlc, "wall"),
    entries: readReplacements(body.value.entries),
  };
}

export function sealMachineReplacements(
  ctx: AccountSettingsContext, author: DeviceIdentity, entries: MachineReplacementMap, rev: number, wall: number,
): AccountSettingEnvelope {
  ctx.list.requireActive(author.device, "client");
  if (entries.size > MAX_REPLACEMENTS) return fail("too many machine replacements");
  const key = requireAccountSettingsWriteKey(ctx.list);
  return sealAccountSetting(ctx, author, {
    field: MACHINE_REPLACEMENTS_FIELD,
    value: { entries: Object.fromEntries([...entries].map(([old, entry]) => [old, { ...entry }])) },
    hlc: { wall, n: 0, dev: author.device },
  }, key, accountSecret(ctx, key), rev);
}

/** What the clients of one account know about replaced machines. */
export class MachineReplacements {
  private readonly rows = new Map<string, Row>();
  /** Rows whose account key has not arrived yet, by author and key. */
  private readonly waiting = new Map<string, unknown>();

  /** `kept` is what this client last knew, for the time before the rows arrive. */
  constructor(private readonly ctx: AccountSettingsContext, private kept: MachineReplacementMap = new Map()) {}

  /** Whether the row was one of these and counted. */
  receive(raw: unknown): boolean {
    let row: ReturnType<typeof openMachineReplacements>;
    try {
      const { author, key, slot } = verifyAccountSetting(this.ctx.list, raw);
      if (!this.ctx.accountKeys.get(key)) {
        if (this.waiting.size < MAX_WAITING) this.waiting.set(`${author}/${key}/${slot}`, raw);
        return false;
      }
      row = openMachineReplacements(this.ctx, raw);
    } catch {
      return false;
    }
    const known = this.rows.get(row.device);
    // Revisions start again under a new account key.
    if (known && (known.key === row.key ? row.rev <= known.rev : row.wall <= known.wall)) return false;
    this.rows.set(row.device, row);
    return true;
  }

  retryWaiting(): boolean {
    const rows = [...this.waiting.values()];
    this.waiting.clear();
    return rows.map(raw => this.receive(raw)).includes(true);
  }

  keep(entries: MachineReplacementMap): void {
    this.kept = mergeReplacements([this.kept, entries], Number.MAX_SAFE_INTEGER - REPLACEMENT_SKEW_MS);
  }

  /** The newest decision about each machine, of the clients that still belong to the account. */
  merged(now: number): Map<string, MachineReplacement> {
    const rows = [...this.rows].filter(([author]) => {
      try {
        this.ctx.list.requireActive(author, "client");
        return true;
      } catch {
        return false;
      }
    });
    return mergeReplacements([this.kept, ...rows.map(([, row]) => row.entries)], now);
  }

  /** What `device` has to write so that its own row says all of `wanted`, or null when it does or cannot be written yet. */
  next(device: string, wanted: MachineReplacementMap): { key: string; rev: number; entries: Map<string, MachineReplacement> } | null {
    let key: string;
    try {
      key = requireAccountSettingsWriteKey(this.ctx.list);
      accountSecret(this.ctx, key);
    } catch {
      return null;
    }
    const entries = new Map([...wanted]
      .filter(([old]) => this.ctx.list.get(old)?.role === "machine")
      .sort(([, a], [, b]) => b.at - a.at)
      .slice(0, MAX_REPLACEMENTS));
    const own = this.rows.get(device);
    if (own?.key === key) {
      const same = own.entries.size === entries.size &&
        [...entries].every(([old, entry]) => { const mine = own.entries.get(old); return mine && text(mine) === text(entry); });
      return same ? null : { key, rev: own.rev + 1, entries };
    }
    return entries.size === 0 ? null : { key, rev: 1, entries };
  }
}
