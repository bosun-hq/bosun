import { canonicalBytes } from "@bosun/crypto";
import { PERMISSION_MODES, type PermissionMode } from "./permissions.ts";
import { isChildProfile, MAX_PROFILE_LIST, type ProfileId } from "./profiles.ts";
import { isPolicyRevision, type TaskPolicyRule, type TaskPolicySummary } from "./task-policy.ts";
import { ProtocolError } from "./validate.ts";

export const MACHINE_SETTINGS_NETWORK_OPS: ReadonlySet<string> = new Set([
  "machine_status_get", "machine_usage_source_add", "machine_usage_source_refresh", "machine_usage_source_remove",
  "machine_runtime_set", "machine_usage_consent_set", "machine_rename", "machine_task_policy_set",
]);
export const MACHINE_SETTINGS_TTL_MS = 300_000;
export const MAX_MACHINE_TASK_POLICY_BYTES = 64 * 1024;

const machineId = (value: unknown): value is string =>
  typeof value === "string" && /^dev_[a-z2-7]{26}$/.test(value);
const policyId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
const decision = (value: unknown): value is TaskPolicyRule["decision"] =>
  value === "accept" || value === "ask" || value === "reject";
const mode = (value: unknown): value is PermissionMode => PERMISSION_MODES.some(entry => entry === value);
const modeOrNull = (value: unknown): value is PermissionMode | null => value === null || mode(value);
const allowlist = (value: unknown): value is TaskPolicyRule["projects"] =>
  value === "all" || (Array.isArray(value) && value.length <= 512 &&
    value.every(policyId) && new Set(value).size === value.length);

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function only(value: Record<string, unknown>, ...fields: string[]): boolean {
  return Object.keys(value).every(field => fields.includes(field));
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 &&
    !/[\p{Cc}\u2028\u2029\p{Cs}]/u.test(value) && new TextEncoder().encode(value).length <= 128;
}

export interface MachineTaskPolicy {
  revision: number;
  cap: PermissionMode | null;
  localCap: PermissionMode | null;
  default: Omit<TaskPolicyRule, "maxMode"> & { maxMode: PermissionMode };
  peers: TaskPolicySummary[];
}

export interface UsageSourceReport {
  id: string; runtime: string; host: string; values: Record<string, number>; at?: number; error?: string;
}

export interface UsageConsentState {
  decided: boolean;
  allowedRuntimes: string[];
  revision: number;
}

export interface MachineSettings {
  usageSources?: UsageSourceReport[];
  usageSourceActions?: true;
  usageConsent?: UsageConsentState;
  runtimePreferences?: { revision: number; disabled: string[] };
  daemonVersion: string;
  registeredProjects: number;
  labelRevision: number;
  nativeImportConsent?: boolean;
  taskPolicy?: MachineTaskPolicy;
}

export type MachineTaskPolicyPatch =
  | { cap: PermissionMode }
  | { default: { decision?: TaskPolicyRule["decision"]; projects?: TaskPolicyRule["projects"] } }
  | { peer: TaskPolicySummary }
  /** The subtask profiles one rule accepts (§8.6): the default rule or one peer's. Sent only to a writer that enforces them. */
  | { profiles: { source: "default" | string; profiles: ProfileId[] } };

/** Readers that know subtask profiles pass `profiles` to accept the profiles patch kind; others keep it closed. */
export interface MachineSettingsReadOptions { profiles?: boolean }

type Revisioned = { ifRevision: number; expiresAt: number };
export type MachineSettingsCommand =
  | { op: "machine_status_get"; expiresAt: number }
  | { op: "machine_usage_source_refresh"; sourceId: string; expiresAt: number }
  | { op: "machine_usage_source_remove"; sourceId: string; expiresAt: number }
  | ({ op: "machine_runtime_set"; runtime: string; enabled: boolean } & Revisioned)
  | ({ op: "machine_usage_consent_set"; allowedRuntimes: string[] } & Revisioned)
  | ({ op: "machine_rename"; name: string } & Revisioned)
  | ({ op: "machine_task_policy_set"; patch: MachineTaskPolicyPatch } & Revisioned)
  | { op: "machine_remove"; machine: string; expiresAt: number };

function peer(value: unknown): value is TaskPolicySummary {
  return object(value) && only(value, "source", "decision") &&
    machineId(value.source) && decision(value.decision);
}

function profilesPatch(value: unknown): value is { source: string; profiles: ProfileId[] } {
  if (!object(value) || Object.keys(value).length !== 2 || !only(value, "source", "profiles")) return false;
  const { source, profiles } = value;
  return (source === "default" || machineId(source)) && Array.isArray(profiles) && profiles.length <= MAX_PROFILE_LIST &&
    new Set(profiles).size === profiles.length && profiles.every(isChildProfile);
}

function readPatch(value: unknown, options: MachineSettingsReadOptions): MachineTaskPolicyPatch | undefined {
  if (!object(value) || Object.keys(value).length !== 1) return;
  if (mode(value.cap)) return { cap: value.cap };
  if (peer(value.peer)) return { peer: value.peer };
  if (options.profiles === true && profilesPatch(value.profiles)) {
    return { profiles: { source: value.profiles.source, profiles: [...value.profiles.profiles] } };
  }
  const rule = value.default;
  if (!object(rule) || !Object.keys(rule).length || !only(rule, "decision", "projects")) return;
  if (Object.hasOwn(rule, "decision") && !decision(rule.decision)) return;
  if (Object.hasOwn(rule, "projects") && !allowlist(rule.projects)) return;
  return { default: { ...(decision(rule.decision) && { decision: rule.decision }),
    ...(allowlist(rule.projects) && { projects: rule.projects }) } };
}

export function parseMachineSettingsCommand(body: Record<string, unknown>, options: MachineSettingsReadOptions = {}): MachineSettingsCommand {
  const { op, expiresAt, ifRevision, machine } = body;
  const invalid = () => new ProtocolError("invalid", "Invalid machine settings command");
  if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt)) throw invalid();
  const common = ["op", "ckpt", "expiresAt"];
  if (op === "machine_status_get" && only(body, ...common)) return { op, expiresAt };
  if (op === "machine_usage_source_refresh" || op === "machine_usage_source_remove") {
    if (!only(body, ...common, "sourceId") || typeof body.sourceId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(body.sourceId)) throw invalid();
    return { op, sourceId: body.sourceId, expiresAt };
  }
  if (op === "machine_remove" && only(body, ...common, "machine") && machineId(machine)) return { op, machine, expiresAt };
  if (!isPolicyRevision(ifRevision)) throw invalid();
  if (op === "machine_runtime_set" && only(body, ...common, "ifRevision", "runtime", "enabled") &&
      policyId(body.runtime) && typeof body.enabled === "boolean") {
    return { op, runtime: body.runtime, enabled: body.enabled, ifRevision, expiresAt };
  }
  if (op === "machine_usage_consent_set" && only(body, ...common, "ifRevision", "allowedRuntimes") &&
      Array.isArray(body.allowedRuntimes) && body.allowedRuntimes.length <= 16 &&
      body.allowedRuntimes.every(policyId) && new Set(body.allowedRuntimes).size === body.allowedRuntimes.length) {
    return { op, allowedRuntimes: [...body.allowedRuntimes], ifRevision, expiresAt };
  }
  if (op === "machine_rename" && only(body, ...common, "ifRevision", "name")) {
    const name = typeof body.name === "string" ? body.name.trim() : undefined;
    if (text(name)) return { op, name, ifRevision, expiresAt };
  }
  if (op === "machine_task_policy_set" && only(body, ...common, "ifRevision", "patch")) {
    const patch = readPatch(body.patch, options);
    if (patch) return { op, patch, ifRevision, expiresAt };
  }
  throw invalid();
}

export function checkMachineSettingsDeadline(expiresAt: number, now: number): void {
  if (expiresAt <= now) throw new ProtocolError("expired", "Machine settings command expired");
  if (expiresAt - now > MACHINE_SETTINGS_TTL_MS) throw new ProtocolError("invalid", "Machine settings deadline is too far ahead");
}

function readTaskPolicy(value: unknown): MachineTaskPolicy | undefined {
  if (!object(value) || !only(value, "revision", "cap", "localCap", "default", "peers")) return;
  const { revision, cap, localCap, default: rule, peers } = value;
  if (!isPolicyRevision(revision) || !modeOrNull(cap) || !modeOrNull(localCap) ||
      !object(rule) || !only(rule, "decision", "maxMode", "projects", "runtimes") ||
      !decision(rule.decision) || !mode(rule.maxMode) || !allowlist(rule.projects) || !allowlist(rule.runtimes) ||
      !Array.isArray(peers) || !peers.every(peer) ||
      peers.some((entry, index) => index > 0 && entry.source <= peers[index - 1]!.source)) return;
  const policy = { revision, cap, localCap, default: {
    decision: rule.decision, maxMode: rule.maxMode, projects: rule.projects, runtimes: rule.runtimes,
  }, peers };
  if (canonicalBytes(policy).length <= MAX_MACHINE_TASK_POLICY_BYTES) return policy;
}

export function readMachineSettings(value: unknown): MachineSettings | undefined {
  if (!object(value) || !only(value, "daemonVersion", "registeredProjects", "labelRevision", "usageSources", "usageSourceActions", "usageConsent", "runtimePreferences", "nativeImportConsent", "taskPolicy")) return;
  const { daemonVersion, registeredProjects, labelRevision, nativeImportConsent } = value;
  if (!text(daemonVersion) || !isPolicyRevision(registeredProjects) || !isPolicyRevision(labelRevision)) return;
  const taskPolicy = readTaskPolicy(value.taskPolicy);
  const usageSources = Array.isArray(value.usageSources) ? value.usageSources.slice(0, 16).filter((v): v is UsageSourceReport =>
    object(v) && policyId(v.id) && policyId(v.runtime) && typeof v.host === "string" && v.host.length <= 260 && object(v.values) &&
    Object.entries(v.values).every(([k,n]) => ["used","limit","reset","tokens","balance"].includes(k) && typeof n === "number" && Number.isFinite(n)) &&
    (v.error === undefined || typeof v.error === "string" && v.error.length <= 128) && (v.at === undefined || isPolicyRevision(v.at))) : undefined;
  const rawConsent = value.usageConsent;
  const usageConsent = object(rawConsent) && only(rawConsent, "decided", "allowedRuntimes", "revision") &&
    typeof rawConsent.decided === "boolean" && isPolicyRevision(rawConsent.revision) &&
    Array.isArray(rawConsent.allowedRuntimes) && rawConsent.allowedRuntimes.length <= 16 &&
    rawConsent.allowedRuntimes.every(policyId) && new Set(rawConsent.allowedRuntimes).size === rawConsent.allowedRuntimes.length
    ? { decided: rawConsent.decided, allowedRuntimes: [...rawConsent.allowedRuntimes], revision: rawConsent.revision }
    : undefined;
  const prefs = value.runtimePreferences;
  const runtimePreferences = object(prefs) && isPolicyRevision(prefs.revision) && Array.isArray(prefs.disabled) &&
    prefs.disabled.length <= 64 && prefs.disabled.every(policyId) ? { revision: prefs.revision, disabled: prefs.disabled } : undefined;
  return { daemonVersion, registeredProjects, labelRevision, ...(usageSources && { usageSources }),
    ...(value.usageSourceActions === true && { usageSourceActions: true }), ...(usageConsent && { usageConsent }),
    ...(runtimePreferences && { runtimePreferences }),
    ...(typeof nativeImportConsent === "boolean" && { nativeImportConsent }), ...(taskPolicy && { taskPolicy }) };
}
