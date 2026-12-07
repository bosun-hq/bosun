import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { PermissionMode, ProfileId, TaskPolicyRule } from "@bosun/protocol";
import { MODES } from "./adapters/mode.ts";
import type { PlanMode } from "./adapters/types.ts";

export const DEFAULT_TASK_POLICY: TaskPolicyRule = {
  decision: "ask",
  maxMode: "approval_required",
  projects: "all",
  runtimes: "all",
};

export interface PolicyContext {
  activeMachine(device: string): boolean;
  activeClient(device: string): boolean;
  projectDirectory(project: string): string | undefined;
  projectRefusal?(project: string): "unknown_project" | "unavailable" | undefined;
  supportedRuntime(runtime: string): boolean;
  runtimeCap?(runtime: string): PermissionMode | undefined;
  /** Whether this machine executes a profile now: implemented and not disabled by its operator. */
  profileEnabled?(profile: ProfileId): boolean;
}

export const isPolicyId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(id);

function allowlist(value: unknown): value is TaskPolicyRule["projects"] {
  return value === "all" || (Array.isArray(value) && value.length <= 512 && value.every(isPolicyId) &&
    new Set(value).size === value.length);
}

export function parsePolicyRule(body: Record<string, unknown>): TaskPolicyRule | null {
  const { decision, maxMode, projects, runtimes } = body;
  if ((decision !== "accept" && decision !== "ask" && decision !== "reject") ||
    typeof maxMode !== "string" || !MODES.includes(maxMode as PlanMode) || !allowlist(projects) || !allowlist(runtimes)) return null;
  return { decision, maxMode: maxMode as TaskPolicyRule["maxMode"], projects, runtimes };
}

/** Refuse a directory that no longer resolves to the registered location. */
export function isRegisteredTaskDirectory(path: string | undefined): boolean {
  if (!path || !isAbsolute(path)) return false;
  try {
    return realpathSync(path) === resolve(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function allows(rule: TaskPolicyRule["projects"], value: string): boolean {
  return rule === "all" || rule.includes(value);
}
