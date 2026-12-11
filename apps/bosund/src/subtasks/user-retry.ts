import { commandDigest, isChildProfile, isWorkspaceCommit, normalizePermissionMode, parseAnyRetryAction, runtimeProfile, type CommandEnvelope,
  type PermissionMode, type ProfileId, type ResultReason, type RetryAction, type RetryActionV2 } from "@bosun/protocol";
import { effectiveMode } from "../adapters/mode.ts";
import type { BosunMode } from "../adapters/types.ts";
import type { ParentAttempt, ResultClaim, Spawn } from "./journal.ts";
import type { TaskTarget } from "./tools.ts";

/** States a user may retry (§8.8). `declined` and `done` are not retryable. */
export const RETRYABLE_STATES: ReadonlySet<string> = new Set(["failed", "cancelled", "not_started"]);

/** A target that accepts a worktree retry: it runs worktrees and exact starts (§11.5). */
export function exactStartTarget(machine: TaskTarget | undefined): boolean {
  return machine?.worktreeWorkspace === true && machine.worktreeBaseExact === true;
}

/** Thrown for a failure after the apply transaction began to change state. It is never a routine refusal. */
export class RetryInvariantError extends Error {
  constructor(cause?: unknown) {
    super("user retry invariant failed", { cause });
    this.name = "RetryInvariantError";
  }
}

/** The signed, sealed outbox entry checked before the first mutation and persisted unchanged. */
export interface SealedSpawn {
  spawn: Spawn;
  envelope: CommandEnvelope;
  /** Admission time the outbox expiry and grant checks used. */
  at: number;
}

/** Daemon checks a user retry shares between apply and dequeue. All of them only read. */
export interface UserRetryHost {
  /** Active, verified task targets: the same inventory target selection reads. */
  targets(): readonly TaskTarget[];
  /** The target's mode cap. Undefined keeps the strict approval-required ceiling. */
  cap(target: string): BosunMode | undefined;
  /** A configured task directory admits a target whose policy is unknown. */
  readonly unknownPolicyAdmitted: boolean;
  /** The parent thread's persisted permission mode. */
  parentMode(thread: string): string | undefined;
  /** The parent thread is itself a task's child thread. */
  childThread(thread: string): boolean;
  allowChildSpawn(): boolean;
  /** The parent's current adapter generation, or "" when none is loaded. */
  runtimeGen(thread: string): string;
  /**
   * Everything staging and the sealed outbox would check, with the real command id; nothing is written. `replaces`: the
   * attempt a reassign cancels as it creates this one.
   */
  sealSpawn(spawn: Spawn, commandId: string, replaces?: string): SealedSpawn | { reason: ResultReason };
  /**
   * How a `claimed` result of the ended attempt is withdrawn: `busy` when a handoff is in progress or its message
   * cannot be matched, otherwise a function that cancels the still pending, never dispatched message.
   */
  withdrawal(row: ParentAttempt, claim: ResultClaim): "busy" | (() => void);
  /** A queued retry keeps its place while the parent writer, identity or deletion fences are not ready. */
  dequeueReady(row: ParentAttempt): boolean;
  /** This writer implements the actions on paused work (§11.5 `pauseActions`). */
  pauseActions?(): boolean;
}

/**
 * A replacement that ended before it was sent, behind an attempt it was waiting for (§8.2): cancelled or expired while
 * the old attempt retired. Nothing of it ran, so it is as eligible for the person's retry and reassign as an ended one.
 */
export function endedUnsent(row: ParentAttempt): boolean {
  return row.retiring !== undefined && row.proof === "unsent" && row.sentText === undefined;
}

/** The text a retry or reassign repeats: what the attempt was sent, or, for one that ended unsent, what it was to send. */
export function offeredText(row: ParentAttempt): string | undefined {
  return row.sentText ?? (endedUnsent(row) ? row.delegation?.input.text : undefined);
}

/** The part of the action fixed by the ended attempt alone. */
export type RowAction = (Omit<RetryAction, "model" | "modelSource"> | Omit<RetryActionV2, "model" | "modelSource">) & { model?: string };

/**
 * Form the row-only part of the action (§8.8). This version covers a version-1 attempt sent its text unchanged with
 * no attachments, references, dependencies or peers, in an absent or shared workspace, or, on a writer that enforces
 * profiles, in a worktree at a full lowercase object ID, which is kept as it was sent. On a writer that enforces
 * profiles, an attempt whose runtime runs only under a profile gets the version-2 action naming that runtime's subtask
 * profile, including an attempt sent before profiles existed; a runtime without a subtask profile offers no retry.
 */
export function rowAction(row: ParentAttempt, profiles = false): RowAction | undefined {
  const plan = row.delegation;
  const input = plan?.input;
  const sent = offeredText(row);
  if (row.orchestrationVersion !== 1 || !plan || !input || sent === undefined || sent !== input.text ||
      plan.dependencies.length || plan.includeResults !== false || row.dependencyAttempts?.length ||
      input.handoff !== undefined || input.refs.length || input.attachments.length || plan.peers?.length || row.peers?.length ||
      (input.model !== undefined && (typeof input.model !== "string" || !input.model.length))) return;
  const worktree = input.workspace === "worktree";
  if (worktree
    // The base is never normalized: an action binds the exact string the ended attempt was sent.
    ? !profiles || !isWorkspaceCommit(input.base) || input.base !== input.base.toLowerCase()
    : (input.workspace !== undefined && input.workspace !== "shared") || input.base !== undefined) return;
  const profile = profiles ? runtimeProfile(input.runtime) : undefined;
  if (profile !== undefined && !isChildProfile(profile)) return;
  const fields = {
    thread: row.parentThread, task: row.task, from: row.attempt, target: row.target,
    project: input.project, runtime: input.runtime, ...(input.model !== undefined && { model: input.model }),
    workspace: worktree ? "worktree" as const : "shared" as const, base: worktree ? input.base! : null, returns: input.returns === undefined ? null : commandDigest(input.returns),
    text: commandDigest(sent), attachments: [] as [], refs: [] as [], dependencies: [] as [], peers: [] as [], includeResults: false as const,
  };
  const action: RowAction = profile === undefined ? { v: 1, orchestrationVersion: 1, ...fields }
    : { v: 2, orchestrationVersion: 2, ...fields, profile };
  try {
    parseAnyRetryAction({ ...action, model: action.model ?? "default", modelSource: "sent" });
  } catch {
    return;
  }
  return action;
}

/** Complete the action with the sent model, or the single default the target publishes for that runtime. */
export function resolveAction(partial: RowAction, targets: readonly TaskTarget[]): RetryAction | RetryActionV2 | undefined {
  const { model, ...rest } = partial;
  const resolved = model ?? targets.find(target => target.device === partial.target)?.defaultModels?.[partial.runtime];
  if (resolved === undefined) return;
  try { return parseAnyRetryAction({ ...rest, model: resolved, modelSource: model === undefined ? "default" : "sent" }); }
  catch { return; }
}

/** Target admission shared by apply and dequeue, in the §5.5 order. */
export function admitTarget(
  action: Pick<RetryAction, "target" | "project" | "runtime"> & { profile?: ProfileId; workspace?: string },
  host: Pick<UserRetryHost, "targets" | "unknownPolicyAdmitted">,
): ResultReason | undefined {
  const machine = host.targets().find(target => target.device === action.target);
  if (!machine) return "unknown_target";
  if (machine.policy === "reject") return "policy_rejected";
  if (machine.policy === "unknown" && !host.unknownPolicyAdmitted) return "runtime_unavailable";
  if (machine.taskOrchestrationV1 !== true) return "unsupported_target";
  if (action.profile !== undefined && !profileChildTarget(machine, action.runtime, action.profile)) return "unsupported_target";
  if (action.workspace === "worktree" && !exactStartTarget(machine)) return "unsupported_target";
  if (!machine.projects.some(project => project.id === action.project)) return "unknown_project";
  if (!machine.runtimes.some(runtime => runtime.id === action.runtime)) return "runtime_unavailable";
}

/**
 * The model must still be published. A resolved default needs a non-empty catalog that contains it; a sent model
 * follows the ordinary spawn rule, where an empty catalog accepts an explicit id. A model is never substituted.
 */
export function modelPublished(action: Pick<RetryAction, "target" | "runtime" | "model" | "modelSource">,
  targets: readonly TaskTarget[]): boolean {
  const runtime = targets.find(target => target.device === action.target)?.runtimes.find(entry => entry.id === action.runtime);
  if (!runtime) return false;
  return action.modelSource === "default"
    ? runtime.models.includes(action.model)
    : !runtime.models.length || runtime.models.includes(action.model);
}

/** The strictest of the given modes, as a version-1 permission mode. */
export function strictestMode(first: string, ...others: (string | undefined)[]): PermissionMode {
  let mode: BosunMode = normalizePermissionMode(first) ?? "read_only";
  for (const other of others) if (other !== undefined) mode = effectiveMode(mode, normalizePermissionMode(other) ?? "read_only");
  return normalizePermissionMode(mode) ?? "read_only";
}

/** Rank comparison for validated version-1 modes. */
export function modeAtMost(mode: string, ceiling: string): boolean {
  const narrow = normalizePermissionMode(mode);
  const wide = normalizePermissionMode(ceiling);
  return narrow === mode && wide === ceiling && effectiveMode(narrow, wide) === narrow;
}

/**
 * A profile attempt goes only to a target whose current advertisement admits profile subtasks and lists the profile on
 * that runtime's row (§8.4): the accepted inventory under the active account key, or this machine's own inventory.
 */
export function profileChildTarget(machine: TaskTarget, runtime: string, profile: ProfileId): boolean {
  return machine.taskProfileChildren === true &&
    machine.runtimes.some(entry => entry.id === runtime && entry.profiles?.includes(profile) === true);
}
