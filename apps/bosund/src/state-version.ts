import type { Database } from "bun:sqlite";
import { profilesEnforced } from "./profile-enforcement.ts";

// The numbered local state versions (protocol §8.8). Each means particular state on disk; an older writer refuses a
// version above its own newest. Version 9 is not a state: it says the store's named fences are authoritative
// (local-fences.ts). No feature takes a new number again.

export const EVENT_LOG_SCHEMA_VERSION = 1;
export const PREPARED_THREAD_SCHEMA_VERSION = 2;
export const SCRATCH_THREAD_SCHEMA_VERSION = 3;
export const SCRATCH_REMOVAL_SCHEMA_VERSION = 4;
export const THREAD_DELETE_SCHEMA_VERSION = 6;
/** A user retry is waiting in a parent queue; an older writer would dispatch it without its stored approval. */
export const USER_RETRY_SCHEMA_VERSION = 7;
/**
 * A native execution profile is disabled by the operator, or a profile subtask attempt is unsent or unlaunched; an
 * older writer would run it without the profile checks.
 */
export const NATIVE_PROFILE_SCHEMA_VERSION = 8;
/** The store holds named local fences, and the names say what it holds. Reserved above: changes to the mechanism. */
export const LOCAL_STATE_VERSION = 9;

/** The newest numbered state this process opens. A writer that does not enforce profiles refuses profile state. */
export function legacyCeiling(): number {
  return profilesEnforced() ? NATIVE_PROFILE_SCHEMA_VERSION : USER_RETRY_SCHEMA_VERSION;
}

/**
 * The lowest numbered version (1 to 8) that the rows now on disk require, so an older binary refuses them. It is safe
 * before any of the tables it reads exist.
 */
export function legacyRequiredVersion(db: Database): number {
  const table = db.query<{ found: number }, [string]>("SELECT 1 AS found FROM sqlite_schema WHERE type = 'table' AND name = ?");
  const any = (name: string, sql = `SELECT 1 FROM ${name} LIMIT 1`) => !!table.get(name) && !!db.query(sql).get();
  if (any("native_profile_fence")) return NATIVE_PROFILE_SCHEMA_VERSION;
  if (any("subtask_user_retry_fence")) return USER_RETRY_SCHEMA_VERSION;
  if (any("thread_delete_journal")) return THREAD_DELETE_SCHEMA_VERSION;
  if (any("scratch_removal")) return SCRATCH_REMOVAL_SCHEMA_VERSION;
  const scratch = !!table.get("thread_state") && !!table.get("scratch_removal") && !!db.query(`SELECT 1 FROM thread_state t WHERE scratch IS NOT NULL AND NOT EXISTS
    (SELECT 1 FROM scratch_removal s WHERE s.thread = t.thread AND json_extract(s.intent, '$.phase') = 'removed') LIMIT 1`).get();
  if (scratch || any("thread_prepare", "SELECT 1 FROM thread_prepare WHERE json_type(intent, '$.scratch') = 'object' LIMIT 1")) {
    return SCRATCH_THREAD_SCHEMA_VERSION;
  }
  if (any("thread_prepare")) return PREPARED_THREAD_SCHEMA_VERSION;
  return EVENT_LOG_SCHEMA_VERSION;
}

export function userVersion(db: Database): number {
  return db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
}
