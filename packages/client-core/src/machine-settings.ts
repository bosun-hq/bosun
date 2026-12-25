import type { RuntimeUpdateChecksSnapshot } from "@bosun/protocol";
import {
  ProtocolError,
  readDevelopmentPorts,
  readMachineSettings,
  readRuntimeBilling,
  readRuntimeUpdateChecks,
} from "@bosun/protocol";
import type { TaskPolicyEdit } from "./models/task-policy.ts";
import type { Machine, MachineId, RuntimeId } from "./types.ts";
import { rejectionText } from "./models/daemon-text.ts";

/** A change names what the user sees now, so the machine has to get it within a minute. This leaves room for a clock that is off. */
export const MACHINE_CHANGE_TTL_MS = 30_000;

/** What a machine says about its own settings. */
export type MachineReport = Pick<Machine,
  | "taskPolicy" | "ownTaskDecision" | "supportsTaskPolicyReset" | "developmentPorts" | "usageConsent" | "usageImport"
  | "runtimeUpdateChecks" | "runtimeBilling" | "runtimePreferencesRevision" | "labelRevision" | "daemonVersion">;

/** Reads it from the inventory. Unknown or malformed parts are left out. */
export function readMachineReport(inventory: Readonly<Record<string, unknown>>): MachineReport {
  const settings = readMachineSettings(inventory.machineSettings);
  const developmentPorts = readDevelopmentPorts(inventory.developmentPorts);
  const runtimeUpdateChecks = readRuntimeUpdateChecks(inventory.runtimeUpdateChecks);
  const runtimeBilling = readRuntimeBilling(inventory.runtimeBilling);
  const ownTaskDecision = (["accept", "ask", "reject"] as const).find(decision => decision === inventory.ownTaskDecision);
  const usageImport = (["idle", "running", "complete", "failed"] as const).find(state => state === inventory.usageImport);
  return {
    ...(settings && { labelRevision: settings.labelRevision, daemonVersion: settings.daemonVersion }),
    ...(settings?.runtimePreferences && { runtimePreferencesRevision: settings.runtimePreferences.revision }),
    ...(settings?.taskPolicy && { taskPolicy: settings.taskPolicy }),
    ...(settings?.usageConsent && { usageConsent: settings.usageConsent }),
    ...(ownTaskDecision && { ownTaskDecision }),
    ...(inventory.taskPolicyPeerReset === true && { supportsTaskPolicyReset: true }),
    ...(developmentPorts && { developmentPorts }),
    ...(usageImport && { usageImport }),
    ...(runtimeUpdateChecks && { runtimeUpdateChecks }),
    ...(runtimeBilling && { runtimeBilling }),
  };
}

export type MachineChange = { op: string; [key: string]: unknown };

/**
 * The changes a user makes to a machine's settings. `send` signs one and waits for the machine's answer. Each names the revision
 * the user saw, so that a change made elsewhere meanwhile is refused instead of overwritten.
 */
export class MachineChanges {
  constructor(
    private readonly machine: (id: MachineId) => Machine | undefined,
    private readonly send: (id: MachineId, change: MachineChange) => Promise<unknown>,
  ) {}

  /** A command to an offline machine would wait in its mailbox and could apply long after it was given up on. */
  private online(id: MachineId): Machine {
    const machine = this.machine(id);
    if (!machine?.online || machine.presenceUnknown) throw new ProtocolError("target_offline", rejectionText("target_offline"));
    return machine;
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

  async allowUsage(id: MachineId, runtimes: readonly RuntimeId[]): Promise<void> {
    const consent = this.online(id).usageConsent;
    await this.change(id, consent?.revision, {
      op: "machine_usage_consent_set",
      allowedRuntimes: [...new Set([...consent?.allowedRuntimes ?? [], ...runtimes])],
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
}

/** Off for a machine whose operator turned the checks off there. */
export type UpdateChecksState = "unsupported" | "operator_off" | "off" | "on";

export function updateChecksState(checks: RuntimeUpdateChecksSnapshot | undefined): UpdateChecksState {
  if (!checks) return "unsupported";
  if (checks.localOff) return "operator_off";
  return checks.enabled ? "on" : "off";
}
