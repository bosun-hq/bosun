import { ProtocolError, type PermissionCaps, type ManagedPermissionRule, type ProjectWorkspaces, type ScratchDirectory, type UsageSourceReport, type WorkspaceAction } from "@bosun/protocol";
import type { MachineChange } from "./machine-settings.ts";
import { MachineTools } from "./machine-tools.ts";
import type { McpServerSummary, McpToolSummary } from "./models/mcp-inventory.ts";
import type { Machine, MachineId, ThreadSummary } from "./types.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const HEAD = "4f1c2d7a9b3e5f60718293a4b5c6d7e8f9012345";

const caps = (rules: boolean): PermissionCaps => ({
  modes: ["read_only", "approval_required", "auto_edit", "full_access"], scopes: ["once", "session", "project", "machine"], rules, cap: "full_access",
});

function mcpServers(): McpServerSummary[] {
  const tool = (id: string, risk: McpToolSummary["risk"], setting: McpToolSummary["setting"]): McpToolSummary => ({ id, name: id, risk, setting });
  return [
    {
      id: "mcp_github", name: "github", scope: "user", status: "connected",
      tools: [tool("list_issues", "read", "always_allow"), tool("create_pull_request", "write", "ask"), tool("delete_branch", "destructive", "deny")],
      rules: [
        { id: "mcpr_1", decision: "allow", scope: "machine", tool: "list_issues" },
        { id: "mcpr_2", decision: "deny", scope: "machine", tool: "delete_branch" },
      ],
    },
    { id: "mcp_linear", name: "linear", scope: "project", project: "prj_bosun", status: "needs_auth", tools: [tool("search", "unclassified", "ask")] },
    { id: "mcp_figma", name: "figma", scope: "user", status: "failed", tools: [] },
  ];
}

function permissionRules(machine: string, now: number): ManagedPermissionRule[] {
  const source = (ago: number) => ({ device: "dev_phone", at: now - ago });
  return [
    { id: "rule_rm", revision: 1, machine, scope: "machine", effect: "deny", tool: "Bash", pattern: { kind: "argv_prefix", argv: ["rm", "-rf"] }, source: source(6 * DAY) },
    { id: "rule_push", revision: 1, machine, scope: "machine", effect: "ask", tool: "Bash", pattern: { kind: "argv_prefix", argv: ["git", "push"] }, source: source(5 * DAY) },
    { id: "rule_test", revision: 1, machine, scope: "project", project: "prj_bosun", effect: "allow", tool: "Bash", pattern: { kind: "argv_prefix", argv: ["bun", "test"] }, source: source(DAY) },
    { id: "rule_src", revision: 1, machine, scope: "project", project: "prj_bosun", effect: "allow", tool: "Edit", pattern: { kind: "path_glob", glob: "src/**" }, source: source(2 * DAY) },
    { id: "rule_types", revision: 1, machine, scope: "session", thread: "thr_web_push", effect: "allow", tool: "Bash", pattern: { kind: "argv_prefix", argv: ["bun", "run", "typecheck"] }, source: source(HOUR) },
  ];
}

/** Answers for the machines of the demo as bosund would, and changes what they report. */
export class DemoMachineTools extends MachineTools {
  private readonly rules: ManagedPermissionRule[];
  private scratch: ScratchDirectory[];

  constructor(private readonly host: { machines: () => Machine[]; threads: () => ThreadSummary[]; now: () => number; changed: () => void }) {
    super(id => host.machines().find(machine => machine.id === id), async (id, change) => this.answer(id, change));
    const [laptop] = host.machines();
    const now = host.now();
    this.rules = laptop ? permissionRules(laptop.id, now) : [];
    this.scratch = host.threads().filter(thread => thread.location.workspaceMode === "scratch")
      .map((thread, index) => ({ thread: thread.id, bytes: index === 0 ? 12_400_000 : 640_000, state: "idle" }));
    for (const thread of host.threads()) {
      if (thread.location.workspaceMode !== "worktree") continue;
      thread.workspace = {
        id: thread.id, owner: thread.location.machineId, branch: `bosun/${thread.id}`, baseCommit: HEAD, pinned: false, bytes: 356_515_840,
        ...(thread.localChanges
          ? { state: "kept", cleanAt: null, cleanupBlockers: ["changes"], dirty: true }
          : { state: "active", cleanAt: null }),
      };
    }
    for (const machine of host.machines()) {
      Object.assign(machine, {
        supportsProjectRemoval: true, supportsScratchDirectories: true, supportsWorkspaceList: true, managesUsageSources: true,
        runsSubtasks: true, runsSubtaskProfiles: true, mergesStages: true,
        workspaceBytes: machine === laptop ? 1_288_490_188 : 356_515_840,
        usageImport: "idle", usageSources: [], nativeImportConsent: false,
        mcpServers: machine === laptop ? mcpServers() : [],
        modeCaps: { claude: caps(machine === laptop), codex: caps(machine === laptop) },
      } satisfies Partial<Machine>);
    }
    if (laptop) {
      laptop.usageSources = [{ id: "src_relay", runtime: "claude", host: "relay.example.test", values: { balance: 42.6 }, at: now - 4 * 60_000 }];
    }
  }

  // The threads of the demo have names for ids, which the readers of a machine's answer refuse.
  override async scratchDirectories(id: MachineId): Promise<ScratchDirectory[]> {
    return this.scratch.filter(entry => this.thread(entry.thread)?.location.machineId === id);
  }

  override async projectWorkspaces(id: MachineId, project: string): Promise<ProjectWorkspaces> {
    return this.workspaces(this.host.machines().find(machine => machine.id === id)!, project);
  }

  private answer(id: string, change: MachineChange): Record<string, unknown> {
    const result = this.apply(this.host.machines().find(machine => machine.id === id)!, change);
    this.host.changed();
    return result ?? {};
  }

  private apply(machine: Machine, change: Record<string, any>): Record<string, unknown> | void {
    const sources = machine.usageSources ?? [];
    switch (change.op) {
      case "machine_usage_consent_set": {
        const revision = machine.usageConsent?.revision ?? 0;
        machine.usageConsent = { decided: true, allowedRuntimes: change.allowedRuntimes, revision: revision + 1 };
        return;
      }
      case "usage_history_import": {
        machine.usageImport = "running";
        setTimeout(() => {
          machine.usageImport = "complete";
          this.host.changed();
        }, 1500);
        return;
      }
      case "machine_usage_source_add": {
        const report: UsageSourceReport = { id: `src_${sources.length + 1}_${this.host.now()}`, runtime: change.runtime, host: new URL(change.url).host, values: {} };
        machine.usageSources = [...sources, report];
        return;
      }
      case "machine_usage_source_refresh":
        machine.usageSources = sources.map(source => source.id === change.sourceId ? { ...source, at: this.host.now() } : source);
        return;
      case "machine_usage_source_remove":
        machine.usageSources = sources.filter(source => source.id !== change.sourceId);
        return;
      case "permission_rule_list":
        return { permissions: { rules: this.rules.filter(rule => rule.machine === machine.id), next: null } };
      case "permission_rule_revoke": {
        const index = this.rules.findIndex(rule => rule.id === change.rule);
        if (index < 0) throw new ProtocolError("unknown_rule", "这条规则已经不存在。");
        this.rules.splice(index, 1);
        return;
      }
      case "native_rule_revoke":
        return;
      case "mcp_tool_setting":
        machine.mcpServers = (machine.mcpServers ?? []).map(server => server.id !== change.server ? server : {
          ...server, tools: server.tools.map(tool => tool.id === change.tool ? { ...tool, setting: change.setting } : tool),
        });
        return;
      case "mcp_rule_revoke":
        machine.mcpServers = (machine.mcpServers ?? []).map(server => ({ ...server, rules: (server.rules ?? []).filter(rule => rule.id !== change.rule) }));
        return;
      case "project_remove":
        machine.projects = machine.projects.filter(project => project.id !== change.project);
        return;
      case "scratch_remove":
        this.scratch = this.scratch.filter(entry => entry.thread !== change.thread);
        return;
      case "workspace_action":
        this.changeWorkspace(change as WorkspaceAction);
        return;
    }
  }

  private thread(id: string): ThreadSummary | undefined {
    return this.host.threads().find(thread => thread.id === id);
  }

  private changeWorkspace({ action, workspace }: WorkspaceAction): void {
    const thread = workspace && this.host.threads().find(entry => entry.workspace?.id === workspace);
    if (!thread || !thread.workspace) return;
    const { id, owner, branch, baseCommit, pinned } = thread.workspace;
    thread.workspace = action === "pin" || action === "unpin"
      ? { ...thread.workspace, pinned: action === "pin" }
      : { id, owner, branch, baseCommit, pinned, state: "cleaned", cleanAt: null, bytes: 0 };
  }

  private workspaces(machine: Machine, project: string): ProjectWorkspaces {
    const { branch = "main", dirty = false } = machine.projects.find(entry => entry.id === project) ?? {};
    const here = this.host.threads().filter(thread => thread.location.machineId === machine.id && thread.location.projectId === project);
    const at = this.host.now() - HOUR;
    return {
      checkout: { branch: `refs/heads/${branch}`, head: HEAD, dirty, threads: [], threadCount: 0 },
      worktrees: here.flatMap(({ id, workspace }) => !workspace || workspace.state === "cleaned" ? [] : [{
        worktree: workspace.id, source: "managed" as const, owner: id, branch: `refs/heads/${workspace.branch}`, head: HEAD, dirty: workspace.dirty ?? false,
        threads: [id], threadCount: 1, locked: false, state: workspace.state, pinned: workspace.pinned, attachedCount: 0, lastUsedAt: at,
      }]),
      branches: ["refs/heads/main", "refs/remotes/origin/main"].map(ref => ({ ref, head: HEAD, at })),
      commits: [{ commit: HEAD, subject: "Web: deliver push messages while the page is closed", at }],
      retained: [],
      truncated: { worktrees: false, branches: false, commits: false, retained: false },
    };
  }
}
