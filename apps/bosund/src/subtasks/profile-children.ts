// Subtasks that run under a native execution profile (§§8.4, 8.6): the wire form of their spawn and the target's
// consent to run one.
import { headerProfileState, isChildProfile, isWorkspaceCommit, PROFILE_RUNTIMES, type ProfileId, type TaskPolicyRule } from "@bosun/protocol";
import type { Spawn } from "./journal.ts";

/** How long an attempt may wait for its source consent before it ends `not_started` (`expired`). */
export const PROFILE_APPROVAL_WAIT = 24 * 60 * 60 * 1_000;

/**
 * The body sent for a spawn. The journal keeps a profile spawn at orchestration version 1 with `profile`, and an exact
 * one at version 1 with `exactStart`. On the wire a profile spawn is version 2, which is version 1 plus `profile`, and an
 * exact spawn is version 3, which is version 1 plus the exact-start requirement and may name `profile`. A target that
 * does not know the version refuses it, so it never runs without the profile or the check. Every dispatch kind
 * (ordinary, same-machine, and the sealed outbox entry of a user retry) signs this form.
 */
export function wireSpawn(spawn: Spawn):
  Spawn | (Omit<Spawn, "orchestrationVersion" | "exactStart"> & { orchestrationVersion: 2 | 3 }) {
  if (spawn.profile === undefined && !spawn.exactStart) return spawn;
  if (spawn.orchestrationVersion !== 1) throw new Error("a profile or exact spawn needs orchestration version 1");
  const { exactStart, ...body } = spawn;
  return { ...body, orchestrationVersion: exactStart ? 3 : 2 };
}

/**
 * The journal form of a received spawn on a writer that enforces profiles. Version 2 needs a subtask profile of the
 * spawn's runtime; version 1 never carries one. Version 3 is version 1 with an exact start: a worktree at a full
 * lowercase object ID, with or without that profile. Anything else is `invalid_schema`.
 */
export function receivedSpawn(body: Spawn): { spawn: Spawn } | { reason: "invalid_schema" } {
  const version = (body as { orchestrationVersion?: unknown }).orchestrationVersion;
  const named = Object.hasOwn(body, "profile");
  const profile: unknown = body.profile;
  const childProfile = isChildProfile(profile) && PROFILE_RUNTIMES[profile] === body.runtime ? profile : undefined;
  if (version === 2) {
    if (!named || childProfile === undefined) return { reason: "invalid_schema" };
    return { spawn: { ...body, orchestrationVersion: 1, profile: childProfile } };
  }
  if (version === 3) {
    if (body.workspace !== "worktree" || !isWorkspaceCommit(body.base) || body.base !== body.base.toLowerCase() ||
        named && childProfile === undefined) return { reason: "invalid_schema" };
    return { spawn: { ...body, orchestrationVersion: 1, exactStart: true } };
  }
  return named ? { reason: "invalid_schema" } : { spawn: body };
}

/**
 * Whether a target's rule itself permits this profile (§8.6): only an explicit `profiles` entry does. Runtimes `"all"`,
 * an explicit runtime list and remembered decisions never do; without the entry an eligible rule can only offer `ask`.
 */
export function targetProfileConsent(rule: Pick<TaskPolicyRule, "profiles">, profile: ProfileId): boolean {
  return rule.profiles?.includes(profile) === true;
}

/** A rule without its `profiles`, for readers whose rule shape is closed. */
export function withoutProfiles<T extends { profiles?: unknown }>(rule: T): Omit<T, "profiles"> {
  const { profiles: _profiles, ...rest } = rule;
  return rest;
}

/**
 * A child thread is reopened for a start only while it is still what the spawn created: the same runtime, and either
 * no profile for a spawn without one, or exactly the spawn's profile recorded in the first runtime epoch.
 */
export function childRuntimeMatches(header: Record<string, unknown>, runtime: string, spawn: Spawn): boolean {
  if (header.runtime !== spawn.runtime || runtime !== spawn.runtime) return false;
  const state = headerProfileState(header);
  if (spawn.profile === undefined) return state.state === "absent";
  return state.state === "valid" && state.profile.id === spawn.profile && state.profile.runtimeEpoch === 0;
}
