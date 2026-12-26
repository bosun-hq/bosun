import {
  parseScratchDirectories, readPermissionResult, readProjectWorkspaces, ProtocolError,
  type ManagedPermissionRule, type ProjectWorkspaces, type ScratchDirectory, type WorkspaceAction,
} from "@bosun/protocol";
import { MACHINE_CHANGE_TTL_MS, reachableMachine, type MachineChange } from "./machine-settings.ts";
import { rejectionText } from "./models/daemon-text.ts";
import type { McpToolSetting } from "./models/mcp-inventory.ts";
import type { Machine, MachineId, RuntimeId, ThreadId } from "./types.ts";

/** A folder is removed only while the user still means it. Machines refuse a deadline further away than five minutes. */
const REMOVAL_TTL_MS = 240_000;
/** Rules come in pages of 32. */
const MAX_RULE_PAGES = 20;

/** A URL that answers with usage figures. `fields` says where in the answer each figure is. */
export type UsageSourceInput = { url: string; header: string; key: string; runtime: string; fields: Readonly<Record<string, string>> };

const deadline = (ttl = MACHINE_CHANGE_TTL_MS) => Date.now() + ttl;

/** What a machine keeps besides its settings: usage sources, rules, MCP permissions, projects and folders. `send` answers with what the machine said. */
export class MachineTools {
  constructor(
    private readonly machine: (id: MachineId) => Machine | undefined,
    private readonly send: (id: MachineId, change: MachineChange) => Promise<Record<string, unknown>>,
  ) {}

  private ask(id: MachineId, change: MachineChange): Promise<Record<string, unknown>> {
    reachableMachine(this.machine(id));
    return this.send(id, change);
  }

  private async tell(id: MachineId, change: MachineChange): Promise<void> {
    await this.ask(id, change);
  }

  async setUsageConsent(id: MachineId, allowedRuntimes: readonly RuntimeId[]): Promise<void> {
    const revision = reachableMachine(this.machine(id)).usageConsent?.revision;
    if (revision === undefined) throw new ProtocolError("unsupported_op", rejectionText("unsupported_op"));
    await this.tell(id, { op: "machine_usage_consent_set", allowedRuntimes: [...allowedRuntimes], ifRevision: revision, expiresAt: deadline() });
  }

  importUsageHistory(id: MachineId): Promise<void> {
    return this.tell(id, { op: "usage_history_import", expiresAt: deadline() });
  }

  addUsageSource(id: MachineId, { url, header, key, runtime, fields }: UsageSourceInput): Promise<void> {
    return this.tell(id, { op: "machine_usage_source_add", url, header, key, runtime, fields: { ...fields }, expiresAt: deadline() });
  }

  refreshUsageSource(id: MachineId, sourceId: string): Promise<void> {
    return this.tell(id, { op: "machine_usage_source_refresh", sourceId, expiresAt: deadline() });
  }

  removeUsageSource(id: MachineId, sourceId: string): Promise<void> {
    return this.tell(id, { op: "machine_usage_source_remove", sourceId, expiresAt: deadline() });
  }

  async permissionRules(id: MachineId): Promise<ManagedPermissionRule[]> {
    const rules: ManagedPermissionRule[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_RULE_PAGES; page++) {
      const answer = await this.ask(id, { op: "permission_rule_list", ...(cursor ? { cursor } : {}) });
      const result = readPermissionResult(answer.permissions);
      if (!result || !("rules" in result)) throw new ProtocolError("invalid", "机器返回的规则列表无法识别");
      rules.push(...result.rules);
      if (!result.next) break;
      cursor = result.next;
    }
    return rules;
  }

  revokePermissionRule(id: MachineId, { id: rule, revision }: Pick<ManagedPermissionRule, "id" | "revision">): Promise<void> {
    return this.tell(id, { op: "permission_rule_revoke", rule, ifRevision: revision });
  }

  /** Forgets one approval that was given for more than this time. That it is gone already is fine too. */
  async revokeRememberedApproval(id: MachineId, rule: string): Promise<void> {
    try {
      await this.tell(id, { op: "native_rule_revoke", rule });
    } catch (error) {
      if (!(error instanceof ProtocolError && error.code === "unknown_rule")) throw error;
    }
  }

  setMcpTool(id: MachineId, server: string, tool: string, setting: McpToolSetting): Promise<void> {
    return this.tell(id, { op: "mcp_tool_setting", server, tool, ...setting });
  }

  revokeMcpRule(id: MachineId, rule: string): Promise<void> {
    return this.tell(id, { op: "mcp_rule_revoke", rule });
  }

  /** Forgets that a folder is a project. Its files stay. */
  removeProject(id: MachineId, project: string): Promise<void> {
    return this.tell(id, { op: "project_remove", project, expiresAt: deadline(REMOVAL_TTL_MS) });
  }

  async scratchDirectories(id: MachineId): Promise<ScratchDirectory[]> {
    return parseScratchDirectories((await this.ask(id, { op: "scratch_list" })).scratchDirectories);
  }

  /** Deletes the files for good. */
  removeScratchDirectory(id: MachineId, thread: ThreadId): Promise<void> {
    return this.tell(id, { op: "scratch_remove", thread, expiresAt: deadline(REMOVAL_TTL_MS) });
  }

  workspaceAction(id: MachineId, action: WorkspaceAction): Promise<void> {
    return this.tell(id, { op: "workspace_action", ...action });
  }

  /** The working trees, branches and recent commits of a project. */
  async projectWorkspaces(id: MachineId, project: string): Promise<ProjectWorkspaces> {
    const listing = readProjectWorkspaces((await this.ask(id, { op: "project_workspaces", project })).projectWorkspaces);
    if (!listing) throw new ProtocolError("invalid", "机器返回的工作树列表无法识别");
    return listing;
  }
}
