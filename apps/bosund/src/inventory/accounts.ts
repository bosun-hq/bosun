import { join } from "node:path";
import { userHome, type Env } from "../config.ts";
// Opaque account ids and the machine-local label registry.
//
// An account id is derived from the runtime's own stable account key (Claude `accountUuid`, Codex
// `userId` + ChatGPT account id), never from anything the user types. The same account gets the same id
// on every machine, so clients can merge usage per account; the id reveals nothing without the key.
// The display label (usually the login email) is written only to `~/.bosun/accounts.json` (0600) and
// never enters a snapshot, a log line or a network payload.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { RuntimeId } from "../runtimes.ts";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

function base32(bytes: Uint8Array): string {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(buffer >>> (bits - 5)) & 31];
      bits -= 5;
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) out += BASE32[(buffer << (5 - bits)) & 31];
  return out;
}

/** `acct_` + base32(sha256("bosun.account.v1" ∅ runtime ∅ key))[0:26]. */
export function accountId(runtime: RuntimeId, nativeKey: string): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(`bosun.account.v1\0${runtime}\0${nativeKey}`);
  return `acct_${base32(new Uint8Array(hasher.digest())).slice(0, 26)}`;
}

/** Stable Claude key: the OAuth account uuid (also written as `session-owner.accountUuid` in session logs). */
export function claudeAccountKey(accountUuid: string): string {
  return `uuid:${accountUuid}`;
}

/** Stable Codex key: ChatGPT user id + account id (`session_meta.creator_user_id` / `creator_account_id`). */
export function codexAccountKey(userId: string, chatgptAccountId: string): string {
  return `user:${userId}:${chatgptAccountId}`;
}

export interface AccountLabel {
  runtime: RuntimeId;
  /** Local display label (e.g. the login email). Never leaves this machine. */
  label: string | null;
  plan: string | null;
  firstSeen: number;
  lastSeen: number;
}

/**
 * `~/.bosun/accounts.json`: account id → local label. Only bosund on this machine reads it; the file is
 * created with mode 0600 and replaced atomically.
 */
export class AccountRegistry {
  private entries: Record<string, AccountLabel> = {};

  constructor(private readonly file: string | null) {
    if (file && existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as { accounts?: Record<string, AccountLabel> };
        this.entries = parsed.accounts ?? {};
      } catch {
        this.entries = {};
      }
    }
  }

  get(id: string): AccountLabel | undefined {
    return this.entries[id];
  }

  /** Remember (or refresh) an account. Writes the file only when something changed. */
  note(id: string, runtime: RuntimeId, label: string | null, plan: string | null, now: number): void {
    const previous = this.entries[id];
    const next: AccountLabel = {
      runtime,
      label: label ?? previous?.label ?? null,
      plan: plan ?? previous?.plan ?? null,
      firstSeen: previous?.firstSeen ?? now,
      lastSeen: now,
    };
    const changed =
      !previous || previous.label !== next.label || previous.plan !== next.plan || now - previous.lastSeen > 3_600_000;
    this.entries[id] = next;
    if (changed) this.save();
  }

  // Synchronous node:fs write + rename: Bun.write has no atomic replace, and this file must never be
  // observed half-written or with a wider mode.
  private save(): void {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ version: 1, accounts: this.entries }, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
  }
}

/** DSH exposes no account API. Record an opaque credential and configuration identity for the active route. */
export async function dshAccount(env: Env): Promise<string | null> {
  const directory = env.DSH_HOME ?? join(userHome(env), ".dsh");
  try {
    const credentials = await Bun.file(join(directory, ".credentials.yaml")).text();
    if (!credentials.trim()) return null;
    const settings = await Bun.file(join(directory, "settings.yaml")).text().catch(() => "");
    return accountId("dsh", JSON.stringify([credentials, settings]));
  } catch {
    return null;
  }
}
