// Native-mediated execution profiles on the writer (protocol §§5.3, 5.9, 10.5, 11.5): the operator setting, the legacy
// exception recorded for threads created before profiles existed, and the gate every execution handoff passes.
import type { Database } from "bun:sqlite";
import {
  headerProfileState, IMPLEMENTED_PROFILES, isProfileId, isProfileRuntime, runtimeProfile, type HeaderProfile, type ProfileId,
  type RecordBody,
} from "@bosun/protocol";
import { effectiveMode } from "./adapters/mode.ts";
import type { Failure } from "./adapters/types.ts";
import { CommandError } from "./commands.ts";
import { profilesEnforced } from "./profile-enforcement.ts";
import { can, runtimeIds } from "./runtimes/registry.ts";

export { NATIVE_PROFILE_ENFORCEMENT, profilesEnforced, setProfileEnforcement } from "./profile-enforcement.ts";

/** `nativeProfiles` in `config.json`: `true`, `false` or a list of profile ids. Absent means every implemented profile. */
export type NativeProfilesSetting = boolean | readonly string[];

/** The profiles this machine executes, fixed at startup. */
export interface ProfileMachine {
  enabled(profile: ProfileId): boolean;
}

/**
 * Read the operator setting once at startup. A value that is neither a boolean nor a list of strings disables every
 * profile: an unreadable setting never enables execution the operator may have turned off.
 */
export function profileMachine(setting: unknown): ProfileMachine {
  const enabled = new Set<ProfileId>(
    setting === undefined || setting === true ? IMPLEMENTED_PROFILES
      : Array.isArray(setting) && setting.every(id => typeof id === "string")
        ? IMPLEMENTED_PROFILES.filter(id => setting.includes(id)) : [],
  );
  return { enabled: profile => enabled.has(profile) };
}

/** The profiles a runtime inventory row advertises (§11.5): installed, usable and permitted by the operator. */
export function advertisedProfiles(
  runtime: { id: string; installed: boolean; login: string; health: { ok: boolean; failure?: { class: string } | null } },
  machine: ProfileMachine,
): ProfileId[] {
  const profile = runtimeProfile(runtime.id);
  if (!profile || !IMPLEMENTED_PROFILES.includes(profile) || !machine.enabled(profile)) return [];
  if (!runtime.installed || runtime.login === "logged_out" ||
      (!runtime.health.ok && runtime.health.failure?.class !== "unknown")) return [];
  return [profile];
}

/** The header profile written for a thread that runs under `profile` in `runtimeEpoch`. */
export function headerProfile(profile: ProfileId, runtimeEpoch: number): HeaderProfile {
  return { id: profile, runtimeEpoch };
}

// ── legacy exception ────────────────────────────────────────────────────────

const EXCEPTION_SCHEMA = `
CREATE TABLE IF NOT EXISTS dsh_legacy_exception (
  thread TEXT PRIMARY KEY,
  runtime_epoch INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('thread', 'prepare'))
) STRICT;
CREATE TABLE IF NOT EXISTS native_profile_migration (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS thread_creation_intent (
  thread TEXT PRIMARY KEY,
  runtime TEXT NOT NULL,
  profile TEXT
) STRICT;
`;

/** The runtime and profile a thread was created with, kept so a replayed create compares against what was signed. */
export type CreationIntent = { runtime: string; profile: ProfileId | null };

function tableExists(db: Database, name: string): boolean {
  return !!db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name);
}

function headerOf(db: Database, thread: string): RecordBody | undefined {
  const row = db.query<{ body: string }, [string]>("SELECT body FROM items WHERE thread = ? AND item = 'itm_thread'").get(thread);
  if (!row) return;
  try {
    const body = JSON.parse(row.body) as RecordBody;
    return body.kind === "thread" ? body : undefined;
  } catch { return; }
}

/**
 * Profile state the writer keeps beside its threads. Opened by the store before any adapter, command or task pump
 * runs, so the legacy exception is recorded before recovery.
 */
export class ProfileStore {
  constructor(private readonly db: Database, now: () => number) {
    db.run(EXCEPTION_SCHEMA);
    this.recordLegacyExceptions(now());
  }

  /**
   * Once per database, in one immediate transaction: every DSH thread whose header names no profile and agrees with the
   * thread state, and every durable DSH preparation without a profile, keeps the behaviour it had, bound to its current
   * runtime epoch. A header with a malformed or stale profile gets no exception.
   */
  private recordLegacyExceptions(at: number): void {
    const { db } = this;
    db.transaction(() => {
      if (db.query("SELECT 1 FROM native_profile_migration").get()) return;
      const insert = db.query("INSERT OR IGNORE INTO dsh_legacy_exception (thread, runtime_epoch, source) VALUES (?, ?, ?)");
      const legacy = runtimeIds(entry => entry.capabilities.legacyProfileException);
      for (const { thread, runtime } of legacy.flatMap(runtime =>
        db.query<{ thread: string }, [string]>("SELECT thread FROM thread_state WHERE runtime = ?").all(runtime).map(row => ({ ...row, runtime })))) {
        const header = headerOf(db, thread);
        if (!header || header.data.runtime !== runtime || headerProfileState(header.data).state !== "absent") continue;
        const epoch = header.data.runtimeEpoch ?? 0;
        if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 0) continue;
        insert.run(thread, epoch, "thread");
      }
      if (tableExists(db, "thread_prepare")) {
        for (const { thread, intent } of db.query<{ thread: string; intent: string }, []>("SELECT thread, intent FROM thread_prepare").all()) {
          let parsed: { runtime?: unknown; profile?: unknown; rejected?: unknown };
          try { parsed = JSON.parse(intent); } catch { continue; }
          if (!can(parsed.runtime, "legacyProfileException") || parsed.profile !== undefined || parsed.rejected !== undefined) continue;
          insert.run(thread, 0, "prepare");
        }
      }
      db.query("INSERT INTO native_profile_migration (singleton, at) VALUES (1, ?)").run(at);
    }).immediate();
  }

  /** A thread's exception holds only for a profile-absent DSH header in exactly the recorded epoch. */
  exceptionHolds(thread: string, header: { runtime?: unknown; runtimeEpoch?: unknown; profile?: unknown }): boolean {
    if (!can(header.runtime, "legacyProfileException") || headerProfileState(header).state !== "absent") return false;
    const row = this.db.query<{ runtime_epoch: number }, [string]>(
      "SELECT runtime_epoch FROM dsh_legacy_exception WHERE thread = ? AND source = 'thread'").get(thread);
    return !!row && row.runtime_epoch === (header.runtimeEpoch ?? 0);
  }

  /** Whether a preparation recorded before profiles existed may still complete. */
  preparedException(thread: string): boolean {
    return !!this.db.query("SELECT 1 FROM dsh_legacy_exception WHERE thread = ? AND source = 'prepare'").get(thread);
  }

  /** The exact preparation became its thread: the exception now covers the thread's first epoch. */
  convertPrepared(thread: string): void {
    this.db.query("UPDATE dsh_legacy_exception SET source = 'thread', runtime_epoch = 0 WHERE thread = ? AND source = 'prepare'").run(thread);
  }

  /** Removed when the thread switches runtime, records a profile, is deleted, or its preparation is abandoned. */
  dropException(thread: string): void {
    this.db.query("DELETE FROM dsh_legacy_exception WHERE thread = ?").run(thread);
  }

  recordCreation(thread: string, intent: CreationIntent): void {
    this.db.query("INSERT OR REPLACE INTO thread_creation_intent (thread, runtime, profile) VALUES (?, ?, ?)")
      .run(thread, intent.runtime, intent.profile);
  }

  creation(thread: string): CreationIntent | undefined {
    const row = this.db.query<{ runtime: string; profile: string | null }, [string]>(
      "SELECT runtime, profile FROM thread_creation_intent WHERE thread = ?").get(thread);
    if (!row) return;
    return { runtime: row.runtime, profile: isProfileId(row.profile) ? row.profile : null };
  }

}

// ── gate ───────────────────────────────────────────────────────────────────

const UNAUTHORIZED: Failure = {
  class: "permission_error", retryable: false, message: "This thread has no authorized execution profile",
};
const DISABLED: Failure = {
  class: "runtime_unavailable", retryable: false, message: "Native execution profiles are disabled on this machine",
};
const CEILING: Failure = {
  class: "permission_error", retryable: false, message: "The thread's permission ceiling does not allow its execution profile",
};

const GATE_FAILURES = new WeakSet<Failure>([UNAUTHORIZED, DISABLED, CEILING]);

/** An Antigravity refusal of the gate: an outdated or quarantined version, or a restrictive rule. */
function runtimeRefusal(failure: Failure): Failure {
  const refusal = { ...failure, retryable: false };
  GATE_FAILURES.add(refusal);
  return refusal;
}

/** The gate failure a refused submission carries, if it was refused by the gate. */
export function gateFailure(failure: Failure | undefined): Failure | undefined {
  return failure && GATE_FAILURES.has(failure) ? failure : undefined;
}

/**
 * A definite refusal before any native handoff. The work it refused stays queued or undelivered. Its command reason is
 * one every client already reads: `denied` for authorization, `runtime_unavailable` for an operator or build refusal.
 */
export class ProfileRefusal extends CommandError {
  constructor(readonly failure: Failure) {
    super(failure.class === "runtime_unavailable" ? "runtime_unavailable" : "denied", failure.message);
    this.name = "ProfileRefusal";
  }
}

export interface GateInput {
  thread: string;
  runtime: string;
  mode: string;
  header: { runtime?: unknown; runtimeEpoch?: unknown; profile?: unknown } | undefined;
}

/** What the gate checks for a runtime with an operational state of its own (the Antigravity CLI, §10.5). */
export interface RuntimeChecks {
  /** The installed version is outdated, unparsable or quarantined, or the CLI is signed out: `runtime_unavailable`. */
  build?(): Failure | undefined;
  /** An applicable `deny` or `ask` rule the runtime cannot enforce: `permission_error`. */
  rules?(): Failure | undefined;
}

/**
 * The writer gate (§5.3): authorization, then the operator setting, then the runtime's build, then the ceiling, then
 * rules the runtime cannot enforce. Runtimes that need no profile always pass. Returns the refusal, or `undefined` when
 * the thread may run.
 */
export function profileGate(input: GateInput, machine: ProfileMachine, store: ProfileStore | undefined,
  checks: RuntimeChecks = {}): ProfileRefusal | undefined {
  if (!profilesEnforced() || !isProfileRuntime(input.runtime)) return;
  const header = input.header;
  const profile = runtimeProfile(input.runtime)!;
  const state = header && header.runtime === input.runtime ? headerProfileState(header) : { state: "invalid" as const };
  const authorized = state.state === "valid" && state.profile.id === profile ||
    !!header && !!store && can(input.runtime, "legacyProfileException") && store.exceptionHolds(input.thread, header);
  if (!authorized) return new ProfileRefusal(UNAUTHORIZED);
  if (!IMPLEMENTED_PROFILES.includes(profile) || !machine.enabled(profile)) return new ProfileRefusal(DISABLED);
  const build = checks.build?.();
  if (build) return new ProfileRefusal(runtimeRefusal(build));
  if (effectiveMode(input.mode, "auto") === "read_only") return new ProfileRefusal(CEILING);
  const rules = checks.rules?.();
  if (rules) return new ProfileRefusal(runtimeRefusal(rules));
  return;
}

/** Every implemented profile on; the machine default when the operator set nothing. */
export const ALL_PROFILES: ProfileMachine = profileMachine(undefined);
