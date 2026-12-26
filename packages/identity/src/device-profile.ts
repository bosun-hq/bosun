// §6.1.1 What a client calls itself: one `acct` row per client, which only that client can write.
import { canonicalBytes } from "@bosun/crypto";
import { compareHlc, type Hlc } from "@bosun/protocol";
import type { DeviceIdentity } from "./account.ts";
import {
  accountSecret, decryptAccountSetting, requireAccountSettingsWriteKey, sealAccountSetting, slotOf, verifyAccountSetting,
  type AccountSettingEnvelope, type AccountSettingsContext,
} from "./account-settings.ts";
import { exactFields } from "./device-list.ts";
import { displayName } from "./pairing.ts";
import { equalBytes, fail, int, isObj, parseJson, str } from "./wire.ts";

export interface DeviceProfile { name: string; platform: string }
interface Row { key: string; rev: number; hlc: Hlc; profile: DeviceProfile }

export const DEVICE_PROFILE_FIELD = "settings.device.profile";
const MAX_TEXT_BYTES = 256;
const MAX_WAITING = 4_096;
const profileText = (value: unknown): value is string =>
  displayName(value) && value.trim() === value && new TextEncoder().encode(value).length <= MAX_TEXT_BYTES;

export function openDeviceProfile(ctx: AccountSettingsContext, raw: unknown): Row & { device: string } {
  const { envelope, secret, plaintext } = decryptAccountSetting(ctx, raw);
  const parsed = parseJson(plaintext, "device profile");
  const body = exactFields(parsed, ["field", "value", "hlc"], "device profile");
  if (body.field !== DEVICE_PROFILE_FIELD) return fail("not a device profile", "unknown_setting");
  if (!equalBytes(plaintext, canonicalBytes(body))) return fail("device profile is not canonical");
  if (slotOf(secret, envelope.key, DEVICE_PROFILE_FIELD) !== envelope.slot) return fail("device profile does not match its slot");
  const hlc = exactFields(body.hlc, ["wall", "n", "dev"], "device profile clock");
  if (hlc.dev !== envelope.author) return fail("device profile clock does not name its author");
  if (!isObj(body.value)) return fail("device profile value must be an object");
  const value = body.value;
  return {
    device: envelope.author, key: envelope.key, rev: envelope.rev,
    hlc: { wall: int(hlc, "wall"), n: int(hlc, "n"), dev: envelope.author },
    profile: { name: str(value, "name", profileText), platform: str(value, "platform", profileText) },
  };
}

export function sealDeviceProfile(
  ctx: AccountSettingsContext, author: DeviceIdentity, profile: DeviceProfile, rev: number, wall: number,
): AccountSettingEnvelope {
  ctx.list.requireActive(author.device, "client");
  if (!profileText(profile.name) || !profileText(profile.platform)) return fail("invalid device profile");
  const key = requireAccountSettingsWriteKey(ctx.list);
  return sealAccountSetting(ctx, author, {
    field: DEVICE_PROFILE_FIELD,
    value: { name: profile.name, platform: profile.platform },
    hlc: { wall, n: 0, dev: author.device },
  }, key, accountSecret(ctx, key), rev);
}

/** The names that the clients of one account gave themselves. */
export class DeviceProfiles {
  private readonly rows = new Map<string, Row>();
  /** Rows whose account key has not arrived yet, by author and key. */
  private readonly waiting = new Map<string, unknown>();

  constructor(private readonly ctx: AccountSettingsContext) {}

  /** Whether a name changed. Rows of other settings and rows that do not verify are ignored. */
  receive(raw: unknown): boolean {
    let row: ReturnType<typeof openDeviceProfile>;
    try {
      const { author, key, slot } = verifyAccountSetting(this.ctx.list, raw);
      if (!this.ctx.accountKeys.get(key)) {
        if (this.waiting.size < MAX_WAITING) this.waiting.set(`${author}/${key}/${slot}`, raw);
        return false;
      }
      row = openDeviceProfile(this.ctx, raw);
    } catch {
      return false;
    }
    const known = this.rows.get(row.device);
    // Revisions start again under a new account key.
    if (known && (known.key === row.key ? row.rev <= known.rev : compareHlc(row.hlc, known.hlc) <= 0)) return false;
    this.rows.set(row.device, row);
    return known?.profile.name !== row.profile.name || known.profile.platform !== row.profile.platform;
  }

  retryWaiting(): boolean {
    const rows = [...this.waiting.values()];
    this.waiting.clear();
    return rows.map(raw => this.receive(raw)).includes(true);
  }

  get(device: string): DeviceProfile | undefined {
    return this.rows.get(device)?.profile;
  }

  /** The key and lowest free revision for `profile`, or null when the account has it already or cannot be written yet. */
  next(device: string, profile: DeviceProfile): { key: string; rev: number } | null {
    let key: string;
    try {
      key = requireAccountSettingsWriteKey(this.ctx.list);
      accountSecret(this.ctx, key);
    } catch {
      return null;
    }
    const own = this.rows.get(device);
    if (own?.key !== key) return { key, rev: 1 };
    return own.profile.name === profile.name && own.profile.platform === profile.platform ? null : { key, rev: own.rev + 1 };
  }
}
