import { readNativeImportReport } from "@bosun/identity";
import type { RuntimeUpdateChecksSnapshot } from "@bosun/protocol";
import {
  isTerminalHandle,
  ProtocolError,
  readDevelopmentPorts,
  readMachineSettings,
  readRuntimeBilling,
  readPermissionCaps,
  readRuntimeUpdateChecks,
  readTerminalPolicy,
  readWorkspaceCleanup,
  TERMINAL_POLICY_SET,
  RUNTIME_SIGN_IN,
  type PermissionCaps,
} from "@bosun/protocol";
import { withUsageAllowed } from "./models/usage-history.ts";
import { readMcpServerSummaries } from "./models/mcp-inventory.ts";
import type { TaskPolicyEdit } from "./models/task-policy.ts";
import type { Machine, MachineId, RuntimeId } from "./types.ts";
import { rejectionText } from "./models/daemon-text.ts";

/** A change names what the user sees now, so the machine has to get it within a minute. This leaves room for a clock that is off. */
export const MACHINE_CHANGE_TTL_MS = 30_000;
/** A machine starts the CLI for a sign-in, and may ask its login shell for a key first. */
export const RUNTIME_SIGN_IN_TIMEOUT_MS = 60_000;

/**
 * `custom` is a server of the person's own. The first model is the default. With `test`, the machine only tries it out.
 * `own` goes back to what the CLI itself is signed in with. A key for OpenAI replaces that, so Codex then needs `chatgpt`.
 */
export type RuntimeSignIn =
  | { method: "api_key"; key: string }
  | { method: "custom"; key: string; url: string; models: readonly string[]; test?: true }
  | { method: "environment" | "chatgpt" | "own" };
export interface RuntimeSignInCode { url: string; code: string; expiresAt: number }

/** Without the secret, which each client seals to the machine in its own way. */
export const runtimeSignInCommand = (runtime: RuntimeId, how: RuntimeSignIn) =>
  ({ op: RUNTIME_SIGN_IN, runtime, method: how.method, expiresAt: Date.now() + RUNTIME_SIGN_IN_TIMEOUT_MS,
    ...(how.method === "custom" && how.test && { test: true }) });

/** What only the machine may read. The address is part of it, so that nobody can point the key somewhere else. */
export const runtimeSignInSecret = (how: RuntimeSignIn): string | undefined =>
  how.method === "api_key" ? how.key
    : how.method === "custom" ? JSON.stringify({ key: how.key, url: how.url, models: how.models }) : undefined;

/** Where a server of the person's own is. `path` is where it lists its models, if that is not `/v1/models`. */
export interface GatewayAddress { key: string; url: string; path?: string }

/** Asks for the models of a server with the command that signs in, sealed in the same way. */
export const gatewayModelsCommand = (runtime: RuntimeId) =>
  ({ op: RUNTIME_SIGN_IN, runtime, method: "models", expiresAt: Date.now() + RUNTIME_SIGN_IN_TIMEOUT_MS });
export const gatewayModelsSecret = ({ key, url, path }: GatewayAddress): string => JSON.stringify({ key, url, ...(path && { path }) });

export function readGatewayModels({ models }: Readonly<Record<string, unknown>>): string[] {
  const names = Array.isArray(models) ? models.filter((id): id is string => typeof id === "string" && /^\S{1,128}$/.test(id)) : [];
  if (names.length === 0) throw new ProtocolError("invalid", rejectionText("gateway_no_models"));
  return names;
}

export function readRuntimeSignInCode(answer: Readonly<Record<string, unknown>>): RuntimeSignInCode | undefined {
  if (answer.signIn === undefined) return undefined;
  const { url, code, expiresAt } = (answer.signIn ?? {}) as Record<string, unknown>;
  if (typeof url !== "string" || !url.startsWith("https://") || typeof code !== "string" || !code || typeof expiresAt !== "number") {
    throw new ProtocolError("invalid", rejectionText("sign_in_failed"));
  }
  return { url, code, expiresAt };
}

/** What a machine says about its own settings. */
export type MachineReport = Pick<Machine,
  | "taskPolicy" | "ownTaskDecision" | "supportsTaskPolicyReset" | "developmentPorts" | "usageConsent" | "usageImport"
  | "runtimeUpdateChecks" | "runtimeBilling" | "runtimePreferencesRevision" | "labelRevision" | "daemonVersion"
  | "usageSources" | "managesUsageSources" | "nativeImportConsent" | "nativeImport" | "workspaceCleanup" | "workspaceBytes" | "supportsWorkspaceList"
  | "supportsScratchDirectories" | "supportsProjectRemoval" | "supportsThreadDeletion" | "supportsRuntimeSignIn" | "supportsGatewayModels" | "mcpServers" | "modeCaps"
  | "runsSubtasks" | "runsSubtaskProfiles" | "mergesStages" | "terminalInstance" | "terminalPolicy" | "sshHost" | "homeDirectory" | "leftAccount">;

const SSH_HOST = /^(?:[a-z\d_][a-z\d_.-]*@)?[a-z\d_][a-z\d_.-]*$/i;

/** Reads it from the inventory. Unknown or malformed parts are left out. */
export function readMachineReport(inventory: Readonly<Record<string, unknown>>): MachineReport {
  const settings = readMachineSettings(inventory.machineSettings);
  const developmentPorts = readDevelopmentPorts(inventory.developmentPorts);
  const runtimeUpdateChecks = readRuntimeUpdateChecks(inventory.runtimeUpdateChecks);
  const runtimeBilling = readRuntimeBilling(inventory.runtimeBilling);
  const ownTaskDecision = (["accept", "ask", "reject"] as const).find(decision => decision === inventory.ownTaskDecision);
  const terminalPolicy = readTerminalPolicy(inventory.terminalPolicy);
  const terminalsOff = terminalPolicy && (terminalPolicy.localOverride ?? terminalPolicy.mode) === "disabled";
  const usageImport = (["idle", "running", "complete", "failed"] as const).find(state => state === inventory.usageImport);
  const cleanup = readWorkspaceCleanup(inventory.workspaceCleanup);
  const mcpServers = readMcpServerSummaries(inventory.mcpServers);
  const modeCaps = readModeCaps(inventory.permissionCaps);
  const nativeImport = readNativeImportReport(inventory.nativeImport);
  const { sshHost, homeDirectory } = inventory;
  return {
    ...(settings && { labelRevision: settings.labelRevision, daemonVersion: settings.daemonVersion }),
    ...(settings?.runtimePreferences && { runtimePreferencesRevision: settings.runtimePreferences.revision }),
    ...(settings?.taskPolicy && { taskPolicy: settings.taskPolicy }),
    ...(settings?.usageConsent && { usageConsent: settings.usageConsent }),
    ...(ownTaskDecision && { ownTaskDecision }),
    ...(inventory.taskPolicyPeerReset === true && { supportsTaskPolicyReset: true }),
    ...(developmentPorts && { developmentPorts }),
    ...(isTerminalHandle(inventory.terminalInstance) && !terminalsOff && { terminalInstance: inventory.terminalInstance }),
    ...(terminalPolicy && { terminalPolicy }),
    ...(usageImport && { usageImport }),
    ...(runtimeUpdateChecks && { runtimeUpdateChecks }),
    ...(runtimeBilling && { runtimeBilling }),
    ...(settings?.usageSources && { usageSources: settings.usageSources }),
    ...(settings?.usageSourceActions && { managesUsageSources: true }),
    ...(settings?.nativeImportConsent !== undefined && { nativeImportConsent: settings.nativeImportConsent }),
    ...(nativeImport && { nativeImport }),
    ...(typeof sshHost === "string" && sshHost.length <= 255 && SSH_HOST.test(sshHost) && { sshHost }),
    ...(typeof homeDirectory === "string" && /^\/(?!\/)/.test(homeDirectory) && { homeDirectory }),
    ...(cleanup && { workspaceCleanup: cleanup.after, workspaceBytes: cleanup.bytes }),
    ...(inventory.leftAccount === true && { leftAccount: true }),
    ...(inventory.workspaceAttach === true && { supportsWorkspaceList: true }),
    ...(inventory.scratchDirectoryManagement === true && { supportsScratchDirectories: true }),
    ...(inventory.projectRemoval === true && { supportsProjectRemoval: true }),
    ...(inventory.attachmentRead === true && { supportsAttachmentRead: true }),
    ...(inventory.threadDeletion === true && { supportsThreadDeletion: true }),
    ...(inventory.threadFork === true && { supportsFork: true }),
    ...(inventory.runtimeSignIn === true && { supportsRuntimeSignIn: true }),
    ...(inventory.gatewayModels === true && { supportsGatewayModels: true }),
    ...(inventory.taskOrchestrationV1 === true && { runsSubtasks: true }),
    ...(inventory.taskIntegration === true && { mergesStages: true }),
    ...(inventory.taskProfileChildren === true && { runsSubtaskProfiles: true }),
    ...(mcpServers && { mcpServers }),
    ...(modeCaps && { modeCaps }),
  };
}

function readModeCaps(raw: unknown): Readonly<Partial<Record<RuntimeId, PermissionCaps>>> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const caps = Object.entries(raw).flatMap(([runtime, value]) => {
    const read = readPermissionCaps(value);
    return read ? [[runtime, read]] : [];
  });
  return caps.length > 0 ? Object.fromEntries(caps) : undefined;
}

export type MachineChange = { op: string; [key: string]: unknown };

/** A command to an offline machine would wait in its mailbox and could apply long after it was given up on. */
export function reachableMachine(machine: Machine | undefined): Machine {
  if (!machine?.online || machine.presenceUnknown) throw new ProtocolError("target_offline", rejectionText("target_offline"));
  return machine;
}

/**
 * The changes a user makes to a machine's settings. `send` signs one and waits for the machine's answer. Each names the revision
 * the user saw, so that a change made elsewhere meanwhile is refused instead of overwritten.
 */
export class MachineChanges {
  constructor(
    private readonly machine: (id: MachineId) => Machine | undefined,
    private readonly send: (id: MachineId, change: MachineChange) => Promise<unknown>,
  ) {}

  private online(id: MachineId): Machine {
    return reachableMachine(this.machine(id));
  }

  private async change(id: MachineId, revision: number | undefined, change: MachineChange): Promise<void> {
    if (revision === undefined) throw new ProtocolError("unsupported_op", rejectionText("unsupported_op"));
    await this.send(id, { ...change, ifRevision: revision, expiresAt: Date.now() + MACHINE_CHANGE_TTL_MS });
  }

  async setRuntimeEnabled(id: MachineId, runtime: RuntimeId, enabled: boolean): Promise<void> {
    await this.change(id, this.online(id).runtimePreferencesRevision, { op: "machine_runtime_set", runtime, enabled });
  }

  async rename(id: MachineId, name: string): Promise<void> {
    await this.change(id, this.online(id).labelRevision, { op: "machine_rename", name });
  }

  async allowUsage(id: MachineId, runtimes: readonly RuntimeId[], allowed = true): Promise<void> {
    const consent = this.online(id).usageConsent;
    await this.change(id, consent?.revision, {
      op: "machine_usage_consent_set",
      allowedRuntimes: withUsageAllowed(consent?.allowedRuntimes ?? [], runtimes, allowed),
    });
  }

  async setTaskPolicy(id: MachineId, patch: TaskPolicyEdit): Promise<void> {
    await this.change(id, this.online(id).taskPolicy?.revision, { op: "machine_task_policy_set", patch });
  }

  async setRuntimeUpdateChecks(id: MachineId, enabled: boolean): Promise<void> {
    await this.change(id, this.online(id).runtimeUpdateChecks?.revision, { op: "runtime_update_checks_set", enabled });
  }

  async setDevelopmentPorts(id: MachineId, enabled: boolean): Promise<void> {
    this.online(id);
    await this.send(id, { op: "development_ports_set", enabled });
  }

  async setTerminalsAllowed(id: MachineId, allowed: boolean): Promise<void> {
    await this.change(id, this.online(id).terminalPolicy?.revision, { op: TERMINAL_POLICY_SET, mode: allowed ? "account" : "disabled" });
  }
}

/** Off for a machine whose operator turned the checks off there. */
export type UpdateChecksState = "unsupported" | "operator_off" | "off" | "on";

export function updateChecksState(checks: RuntimeUpdateChecksSnapshot | undefined): UpdateChecksState {
  if (!checks) return "unsupported";
  if (checks.localOff) return "operator_off";
  return checks.enabled ? "on" : "off";
}
