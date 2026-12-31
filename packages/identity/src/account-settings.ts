// §6.1 account settings. Client publication requires a verified activation and a local journal.
import {
  canonicalBytes, hkdfSha256, hmacSha256, xchacha20poly1305Open, xchacha20poly1305Seal,
} from "@bosun/crypto";
import {
  b64u, compareHlc, fromB64u, MAX_ENVELOPE_BYTES, parseUserS3Config, PERMISSION_MODES, ProtocolError,
  USER_S3_SETTING_FIELD, type Hlc, type UserS3StorageConfig,
} from "@bosun/protocol";
import type { DeviceIdentity } from "./account.ts";
import { exactFields, type DeviceList } from "./device-list.ts";
import { base32, isAccountId, isDeviceId, isKeyId } from "./ids.ts";
import { keyCommit, type Keyring } from "./keys.ts";
import { bin, closed, equalBytes, fail, int, parseJson, randomBytes, sign, str, verify, without } from "./wire.ts";

export interface AccountSettingEnvelope {
  v: 0;
  t: "acct";
  account: string;
  key: string;
  slot: string;
  author: string;
  rev: number;
  nonce: string;
  ct: string;
  sig: string;
}

const FIELDS = ["v", "t", "account", "key", "slot", "author", "rev", "nonce", "ct", "sig"];
const SLOT = /^slt_[a-z2-7]{26}$/;
// Maximum value bytes plus the bounded field name, clock and AEAD tag.
const MAX_CIPHERTEXT_BYTES = 16 * 1024 + 256 + 16;
export const ACCOUNT_SETTINGS_CLOCK_SKEW_MS = 5 * 60_000;

// Deliberately narrow until BOS-702 defines the full set. Local, notification and authorization fields stay local.
const VALUES = {
  "settings.chat.usageLimit.onLimit": ["ask", "auto"],
  "settings.chat.usageLimit.subtasks": ["on", "off"],
  "settings.chat.defaultPermissionMode": PERMISSION_MODES,
  "settings.chat.defaultRuntime": ["claude", "codex", "dsh"],
  "settings.chat.defaultReplyTarget": ["thread", "subtask"],
} as const;

/** Whether the pages of agents get a public address, and the account's own key for here.now. */
export const WEBSITE_SETTING_FIELD = "settings.publish.web";
export interface WebsiteSetting { v: 1; auto: boolean; key?: string }

export type ScalarAccountSettingField = keyof typeof VALUES;
export type AccountSettingField = ScalarAccountSettingField | typeof USER_S3_SETTING_FIELD | typeof WEBSITE_SETTING_FIELD;
export type AccountSettingValue = string | UserS3StorageConfig | WebsiteSetting | null;
export interface AccountSetting {
  field: AccountSettingField;
  value: AccountSettingValue;
  hlc: Hlc;
}
export type UserS3StorageSettingState =
  | { status: "none" }
  | { status: "configured"; config: UserS3StorageConfig }
  | { status: "unsupported" };
export { USER_S3_SETTING_FIELD };
export interface AccountSettingsContext {
  list: DeviceList;
  // Populate from verified grants addressed to the local device. Keep earlier keys for catch-up.
  accountKeys: Keyring;
}
type ReadSetting = Omit<AccountSetting, "value"> & { value: unknown };
type OpenedSetting = { envelope: AccountSettingEnvelope; setting: ReadSetting };

const utf8 = new TextEncoder();

export function slotOf(secret: Uint8Array, key: string, field: string): string {
  const slotKey = hkdfSha256(secret, utf8.encode("bosun/acct-slot/v0"), utf8.encode(key), 32);
  return `slt_${base32(hmacSha256(slotKey, utf8.encode(field))).slice(0, 26)}`;
}

function parseEnvelope(raw: unknown): AccountSettingEnvelope {
  let value = raw;
  if (typeof raw === "string") {
    if (raw.length > MAX_ENVELOPE_BYTES) return fail("account setting envelope exceeds its wire budget");
    try { value = JSON.parse(raw); } catch { return fail("account setting envelope is not JSON"); }
  }
  const env = closed(value, "acct", FIELDS);
  if (typeof env.ct !== "string" || env.ct.length > Math.ceil(MAX_CIPHERTEXT_BYTES * 4 / 3)) {
    return fail("account setting ciphertext is too large or malformed");
  }
  const ct = bin(env, "ct", { min: 17 });
  const envelope: AccountSettingEnvelope = {
    v: 0, t: "acct", account: str(env, "account", isAccountId), key: str(env, "key", isKeyId),
    slot: str(env, "slot", (v) => typeof v === "string" && SLOT.test(v)),
    author: str(env, "author", isDeviceId), rev: int(env, "rev", 1),
    nonce: bin(env, "nonce", { exact: 24 }), ct, sig: bin(env, "sig", { exact: 64 }),
  };
  if (typeof raw === "string" && JSON.stringify(value) !== raw) {
    return fail("account setting envelope must be compact JSON without duplicate keys or escapes");
  }
  return envelope;
}

function parseWebsiteSetting(value: unknown): WebsiteSetting | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { v, auto, key } = value as Record<string, unknown>;
  if (v !== 1 || typeof auto !== "boolean") return undefined;
  if (key === undefined) return { v, auto };
  return typeof key === "string" && /^[A-Za-z0-9_-]{16,256}$/.test(key) ? { v, auto, key } : undefined;
}

function parseSetting(raw: unknown, author: string, reading = false): ReadSetting {
  const body = exactFields(raw, ["field", "value", "hlc"], "account setting");
  const field = str(body, "field");
  let value: unknown = body.value;
  if (field === USER_S3_SETTING_FIELD) {
    if (canonicalBytes(value).length > 16 * 1024) return fail("account setting value exceeds its size bound");
    if (!reading && value !== null) {
      value = parseUserS3Config(value, { strict: true });
    }
  } else if (field === WEBSITE_SETTING_FIELD) {
    if (canonicalBytes(value).length > 16 * 1024) return fail("account setting value exceeds its size bound");
    if (!reading && value !== null && !parseWebsiteSetting(value)) return fail("unsupported account setting value");
  } else {
    if (!Object.hasOwn(VALUES, field)) return fail("unknown account setting field", "unknown_setting");
    const allowed = VALUES[field as ScalarAccountSettingField] as readonly string[];
    if (reading && field.startsWith("settings.chat.usageLimit.")) {
      if (canonicalBytes(value).length > 16 * 1024) return fail("account setting value exceeds its size bound");
    } else if (value !== null && (typeof value !== "string" || !allowed.includes(value))) {
      return fail("unsupported account setting value");
    }
  }
  const hlc = exactFields(body.hlc, ["wall", "n", "dev"], "account setting clock");
  if (hlc.dev !== author) return fail("account setting clock does not name its author");
  return { field: field as AccountSettingField, value, hlc: { wall: int(hlc, "wall"), n: int(hlc, "n"), dev: author } };
}

export function accountSecret({ list, accountKeys }: AccountSettingsContext, key: string): Uint8Array {
  if (accountKeys.scope !== list.account) return fail("settings need the account's keyring", "wrong_scope");
  const held = accountKeys.get(key);
  if (!held) return fail("account settings key is missing", "missing_key");
  // Check the actual material against the signed commitment, even if a caller mutated the keyring's byte array.
  if (held.fromEpoch !== 0 || keyCommit(held.secret) !== list.accountKeyCommit(key)) {
    return fail("account settings key differs from its commitment", "key_conflict");
  }
  return held.secret;
}

/** A commitment alone never authorizes publication. */
export function requireAccountSettingsWriteKey(list: DeviceList): string {
  list.requireOpen();
  return list.accountKeyForPublication() ?? fail("account settings are waiting for key activation", "rotation_pending");
}

/** Verify routing, authorization and signature without accessing a key or the body. */
export function verifyAccountSetting(list: DeviceList, raw: unknown): AccountSettingEnvelope {
  list.requireOpen();
  const env = parseEnvelope(raw);
  if (env.account !== list.account) return fail("account setting is from another account", "wrong_account");
  const author = list.requireActive(env.author, "client");
  if (!list.accountKeyCommit(env.key)) return fail("account settings key is uncommitted", "unknown_key");
  if (!verify(author.sign, without(env, "ct", "sig"), env.sig, fromB64u(env.ct))) {
    return fail("account setting signature does not verify", "bad_signature");
  }
  return env;
}

/** Verifies and decrypts. The caller checks the body, and that it is canonical and belongs to its slot. */
export function decryptAccountSetting(ctx: AccountSettingsContext, raw: unknown) {
  const envelope = verifyAccountSetting(ctx.list, raw);
  const secret = accountSecret(ctx, envelope.key);
  const header = without(envelope, "ct", "sig");
  let plaintext: Uint8Array;
  try {
    plaintext = xchacha20poly1305Open(secret, fromB64u(header.nonce), fromB64u(envelope.ct), canonicalBytes(header));
  } catch {
    return fail("account setting does not decrypt", "decrypt_failed");
  }
  return { envelope, secret, plaintext };
}

export function openAccountSetting(ctx: AccountSettingsContext, raw: unknown): OpenedSetting {
  const { envelope, secret, plaintext } = decryptAccountSetting(ctx, raw);
  const setting = parseSetting(parseJson(plaintext, "account setting"), envelope.author, true);
  if (!equalBytes(plaintext, canonicalBytes(setting))) return fail("account setting body is not canonical");
  if (slotOf(secret, envelope.key, setting.field) !== envelope.slot) return fail("account setting does not match its slot");
  return { envelope, setting };
}

export function sealAccountSetting(
  ctx: AccountSettingsContext, author: DeviceIdentity, setting: { field: string; value: unknown; hlc: Hlc }, key: string, secret: Uint8Array, revision: number,
): AccountSettingEnvelope {
  const nonce = randomBytes(24);
  const header = {
    v: 0 as const, t: "acct" as const, account: ctx.list.account, key,
    slot: slotOf(secret, key, setting.field), author: author.device,
    rev: int({ revision }, "revision", 1), nonce: b64u(nonce),
  };
  const ct = xchacha20poly1305Seal(secret, nonce, canonicalBytes(setting), canonicalBytes(header));
  const envelope = { ...header, ct: b64u(ct), sig: b64u(sign(author.sign.seed, header, ct)) };
  return verifyAccountSetting(ctx.list, envelope);
}

/**
 * The client supplies an encrypted local journal. update must atomically read and replace the latest per
 * (account, author, field), returning the exact persisted frame only after commit. Retrying a delivery uses
 * that frame as-is. The journal must be restored before publishing after a restart.
 */
export interface AccountSettingsJournal {
  update(
    id: { account: string; author: string; field: AccountSettingField },
    stage: (previous: unknown | undefined) => AccountSettingEnvelope,
  ): Promise<AccountSettingEnvelope>;
}

/** Stage a new edit, or migrate the journal's latest edit (including a reset) with its original clock. */
export function stageAccountSetting(
  ctx: AccountSettingsContext, journal: AccountSettingsJournal, author: DeviceIdentity,
  field: AccountSettingField, edit?: { value: AccountSettingValue; hlc: Hlc },
): Promise<AccountSettingEnvelope> {
  const desired = edit && parseSetting({ field, value: edit.value, hlc: edit.hlc }, author.device);
  return journal.update({ account: ctx.list.account, author: author.device, field }, (raw) => {
    ctx.list.requireActive(author.device, "client");
    const key = requireAccountSettingsWriteKey(ctx.list);
    const secret = accountSecret(ctx, key);
    const previous = raw === undefined ? undefined : openAccountSetting(ctx, raw);
    if (previous && (previous.envelope.author !== author.device || previous.setting.field !== field)) {
      return fail("local settings journal entry has the wrong author or field");
    }
    if (desired) {
      if (previous && compareHlc(desired.hlc, previous.setting.hlc) <= 0) {
        return fail("local settings clock must advance on edit", "stale");
      }
      const revision = previous?.envelope.key === key ? previous.envelope.rev + 1 : 1;
      return sealAccountSetting(ctx, author, desired, key, secret, revision);
    }
    if (!previous) return fail("no local setting is available to migrate", "missing_setting");
    if (previous.envelope.key === key) return previous.envelope;
    return sealAccountSetting(ctx, author, parseSetting(previous.setting, author.device), key, secret, 1);
  });
}

interface Received { latest: OpenedSetting; fallback?: OpenedSetting }

/** A client projection for one verified account. Account keys are kept for historical rows during rotation. */
export class AccountSettingsProjection {
  private readonly streams = new Map<string, Received>();

  constructor(private readonly ctx: AccountSettingsContext, private readonly now: () => number = Date.now) {}

  private eligible(setting: ReadSetting, now: number): boolean {
    return setting.hlc.wall <= now + ACCOUNT_SETTINGS_CLOCK_SKEW_MS;
  }

  receive(raw: unknown): "accepted" | "deferred" | "duplicate" | "stale" {
    const next = openAccountSetting(this.ctx, raw);
    const { key, slot, author, rev, sig } = next.envelope;
    const id = `${key}/${slot}/${author}`;
    const known = this.streams.get(id);
    const now = this.now();
    if (known) {
      if (rev < known.latest.envelope.rev) {
        // A delayed eligible frame can establish the visible baseline while a higher revision is pending.
        // It cannot change the authenticated high-water mark.
        if (this.eligible(known.latest.setting, now) || !this.eligible(next.setting, now)) return "stale";
        const fallback = known.fallback;
        if (fallback && rev === fallback.envelope.rev) {
          if (sig === fallback.envelope.sig) return "duplicate";
          return fail("conflicting account setting at the same revision", "revision_conflict");
        }
        if (fallback && rev < fallback.envelope.rev) return "stale";
        known.fallback = next;
        return "accepted";
      }
      if (rev === known.latest.envelope.rev) {
        if (sig === known.latest.envelope.sig) return "duplicate";
        return fail("conflicting account setting at the same revision", "revision_conflict");
      }
    }
    if (this.eligible(next.setting, now)) {
      this.streams.set(id, { latest: next });
      return "accepted";
    }
    // Keep the last displayable value until the new value comes within the clock bound.
    const fallback = known && this.eligible(known.latest.setting, now) ? known.latest : known?.fallback;
    this.streams.set(id, { latest: next, ...(fallback && { fallback }) });
    return "deferred";
  }

  /** Includes reset tombstones. An absent field has no verified value to apply. */
  snapshot(): ReadonlyMap<AccountSettingField, ReadSetting> {
    this.ctx.list.requireOpen();
    const now = this.now();
    const winners = new Map<AccountSettingField, ReadSetting>();
    const conflicts = new Set<AccountSettingField>();
    for (const { latest, fallback } of this.streams.values()) {
      if (!this.ctx.list.isActive(latest.envelope.author)) continue;
      const candidate = this.eligible(latest.setting, now) ? latest.setting : fallback?.setting;
      if (!candidate || !this.eligible(candidate, now)) continue;
      const current = winners.get(candidate.field);
      const order = current ? compareHlc(candidate.hlc, current.hlc) : 1;
      if (order > 0) {
        winners.set(candidate.field, candidate);
        conflicts.delete(candidate.field);
      } else if (order === 0 && !equalBytes(canonicalBytes(candidate.value), canonicalBytes(current?.value))) {
        // A migration may repeat a clock, but a different value at that clock is equivocation.
        conflicts.add(candidate.field);
      }
    }
    for (const field of conflicts) {
      if (field.startsWith("settings.chat.usageLimit.")) winners.set(field, { ...winners.get(field)!, value: false });
      else winners.delete(field);
    }
    return new Map([...winners].map(([field, setting]) => [field, { ...setting, hlc: { ...setting.hlc } }]));
  }
}

export function usageLimitDefaults(settings: ReturnType<AccountSettingsProjection["snapshot"]>, child: boolean): boolean {
  if (settings.get("settings.chat.usageLimit.onLimit")?.value !== "auto") return false;
  const subtasks = settings.get("settings.chat.usageLimit.subtasks")?.value;
  return !child || subtasks === undefined || subtasks === null || subtasks === "on";
}

/** Interprets the LWW winner of `settings.storage.s3` (§6.1). Invalid or newer-version winners shadow older values safely. */
export function readUserS3StorageSetting(
  settings: ReturnType<AccountSettingsProjection["snapshot"]>,
): UserS3StorageSettingState {
  const entry = settings.get(USER_S3_SETTING_FIELD);
  if (!entry || entry.value === null) return { status: "none" };
  try {
    return { status: "configured", config: parseUserS3Config(entry.value, { strict: false }) };
  } catch {
    return { status: "unsupported" };
  }
}

/** Pages go public unless the account said no. What a newer version wrote counts as no. */
export function readWebsiteSetting(settings: ReturnType<AccountSettingsProjection["snapshot"]>): WebsiteSetting {
  const value = settings.get(WEBSITE_SETTING_FIELD)?.value ?? null;
  return value === null ? { v: 1, auto: true } : parseWebsiteSetting(value) ?? { v: 1, auto: false };
}

/** One authenticated subscription, including paged catch-up and updates interleaved with pages. */
export class AccountSettingsSubscription {
  private readonly projection: AccountSettingsProjection;
  private readonly pending = new Map<string, AccountSettingEnvelope>();
  private readonly cursors = new Set<string>();
  private ready = false;
  private failed = false;

  constructor(
    private readonly ctx: AccountSettingsContext,
    private readonly request: (after?: string) => boolean,
    now?: () => number,
  ) {
    this.projection = new AccountSettingsProjection(ctx, now);
    this.failed = !request();
  }

  receive(message: Record<string, unknown>): void {
    if (this.failed || message.account !== this.ctx.list.account) return;
    if (message.t === "acct") {
      try {
        const envelope = verifyAccountSetting(this.ctx.list, message);
        const id = `${envelope.key}/${envelope.slot}/${envelope.author}`;
        if (!this.ctx.accountKeys.get(envelope.key)) {
          const previous = this.pending.get(id);
          if (!previous || previous.rev < envelope.rev) this.pending.set(id, envelope);
          if (this.pending.size > 16384) this.failed = true;
        } else this.projection.receive(envelope);
      } catch (error) {
        if (error instanceof ProtocolError && error.code === "revision_conflict") this.failed = true;
      }
    } else if (message.t === "accts_end" && !this.ready) {
      const { more, next, count } = message;
      if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || count > 64 ||
          (more !== true && more !== false)) {
        this.failed = true;
      } else if (!more) {
        this.ready = true;
      } else if (count === 0 || typeof next !== "string" || !/^[A-Za-z0-9_-]{11}$/.test(next) ||
                 this.cursors.has(next) || this.cursors.size >= 16384) {
        this.failed = true;
      } else {
        this.cursors.add(next);
        this.failed = !this.request(next);
      }
    }
  }

  snapshot(): ReturnType<AccountSettingsProjection["snapshot"]> | undefined {
    if (!this.ready || this.failed || this.ctx.list.frozen) return;
    for (const [id, envelope] of this.pending) {
      if (!this.ctx.list.isActive(envelope.author)) this.pending.delete(id);
      else if (this.ctx.accountKeys.get(envelope.key)) {
        this.pending.delete(id);
        this.receive({ ...envelope });
      }
    }
    if ([...this.pending.values()].some(({ key }) => key === this.ctx.list.currentAccountKey)) return;
    return this.projection.snapshot();
  }
}
