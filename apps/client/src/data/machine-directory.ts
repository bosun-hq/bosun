import { isDeviceId, readDiscoveredProjects, readNativeImportReport, readProjectSummaries, readRuntimeSummaries, readUsageSummary, type DiscoveredProject as VerifiedCandidate, type ProjectSummary } from "@bosun/identity";
import { isTerminalHandle, ProtocolError, readMachineSettings, readPermissionCaps, readRuntimeBilling, readRuntimeUpdateChecks, readTaskProfilePolicy, readTerminalPolicy, readWorkspaceCleanup, type DirectLanInventory } from "@bosun/protocol";
import { isSshHost } from "../editorTargets";
import type { ClientIdentityPort } from "../identity";
import { isMachineName, machineName, unnamedLabel } from "./machine-name";
import type { AddProjectResult, DiscoveredProject, Project, ProjectFolderPort, ProjectSource } from "./projects";
import type { RemoveProjectOutcome } from "./project-removal";
import { readMcpServerSummaries } from "./mcp-inventory";
import { runtimeNames } from "./runtime-labels";
import type { DataEvent, Machine } from "./types";

type Discovery = Awaited<ReturnType<ClientIdentityPort["openMachineDiscovery"]>>;
type MachineSummary = Pick<Machine, "name" | "runtimes" | "runtimeScanPending" | "usageImport" | "sshHost" | "homeDirectory" | "usage" | "runtimeBilling" | "runtimeUpdateChecks" |
  "machineSettings" | "worktreeWorkspace" | "workspaceAttach" | "workspaceCleanup" | "mcpServers" | "permissionCaps" | "clientTaskSend" | "taskOrchestrationV1" | "taskUserRetry" | "pauseActions" | "threadFork" | "taskProfileChildren" | "taskProfilePolicy" | "nativeImport" | "terminalPolicy" |
  "terminalInstance" | "scratchThreads" | "scratchDirectoryManagement" | "projectRemoval" | "projectFolders" | "prCheckoutRefusalDetails" | "threadDeletion"> & {
  seq: number;
  developmentPortPreviews?: true;
  directLan?: DirectLanInventory;
  projects: ProjectSummary[];
  candidates: VerifiedCandidate[];
};

function enabledRuntimes(summary?: MachineSummary) {
  return summary?.runtimes?.filter(row => !summary.machineSettings?.runtimePreferences?.disabled.includes(row.id)) ?? null;
}

type RuntimePermissionCaps = NonNullable<Machine["permissionCaps"]>;

function projectPermissionCaps(raw: unknown, runtimes: Machine["runtimes"]): RuntimePermissionCaps | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !runtimes?.length) return;

  const ids = new Set<string>(runtimes.map(runtime => runtime.id));
  const entries = Object.entries(raw);
  if (entries.length > 3 || entries.some(([id]) => !ids.has(id))) return;

  const result: RuntimePermissionCaps = {};
  for (const { id } of runtimes) {
    if (!Object.hasOwn(raw, id)) continue;
    const caps = readPermissionCaps((raw as Record<string, unknown>)[id]);
    if (caps) result[id] = caps;
  }
  if (Object.keys(result).length > 0) return result;
}

/** Only signed, active machine devices can contribute a row. Relay presence is advisory. */
export class MachineDirectory implements ProjectSource {
  private ids: string[] = [];
  private readonly localProjects = new Map<string, Map<string, Project>>();
  private key: string | undefined;
  private readonly summaries = new Map<string, MachineSummary>();
  private readonly awaitingTerminalInventory = new Map<string, "offline" | "reconnect">();
  private online: Set<string> | null = null;
  private discoveryLoading = true;
  private readonly contact = new Map<string, { verified?: number; publication?: number }>();
  private readonly listeners = new Set<(event: DataEvent) => void>();

  readonly folders?: ProjectFolderPort;

  constructor(
    private readonly registerCandidate?: (machine: string, candidate: string) => Promise<string>,
    private readonly canApplyLocalProjectResult = (machine: string) => this.ids.includes(machine),
    /** Signs `project_remove` for one registration (§5.2.3). Without it the directory offers no removal. */
    removeRegistration?: (machine: string, project: string) => Promise<RemoveProjectOutcome>,
    folders?: { list: ProjectFolderPort["list"]; add(machine: string, folder: string): Promise<string> },
  ) {
    if (folders) this.folders = {
      list: async (machine, navigation) => {
        this.requireFolderMachine(machine);
        const page = await folders.list(machine, navigation);
        this.requireFolderMachine(machine);
        return page;
      },
      add: async (machine, folder, name) => {
        this.requireFolderMachine(machine);
        const id = await folders.add(machine, folder);
        const current = this.requireFolderMachine(machine);
        if (this.retired.has(`${machine}/${id}`)) throw new ProtocolError("unknown_candidate", "Project was removed");
        return this.inventoryProject(machine, current.projects.find(p => p.id === id) ?? { id, name });
      },
    };
    if (removeRegistration) this.removeProject = (machine, project) => this.remove(removeRegistration, machine, project);
  }

  private requireFolderMachine(machine: string) {
    const summary = this.summaries.get(machine);
    if (!this.ids.includes(machine) || !this.online?.has(machine)) throw new ProtocolError("machine_offline", "Machine is offline");
    if (!summary?.projectFolders) throw new ProtocolError("unsupported_op", "Folder browsing is unavailable");
    return summary;
  }

  /** Registrations whose removal the machine confirmed with a signed `applied` reply. A retired ID is never reused (§5.2.3), so
   * the row stays out of the list even if an inventory published before the removal still names it. */
  private readonly retired = new Set<string>();

  removeProject?: (machineId: string, project: string) => Promise<RemoveProjectOutcome>;

  private async remove(send: (machine: string, project: string) => Promise<RemoveProjectOutcome>, machineId: string, project: string): Promise<RemoveProjectOutcome> {
    if (!this.ids.includes(machineId)) return { kind: "not_target" };
    // Presence not known yet (right after start-up) is not offline: the command is sent and waits like any other.
    if (this.online !== null && !this.online.has(machineId)) return { kind: "offline" };
    // Capability is read from the machine's current verified inventory at the moment of sending.
    const summary = this.summaries.get(machineId);
    if (summary?.projectRemoval !== true) return { kind: "unsupported" };
    if (!summary.projects.some(row => row.id === project) && !this.localProjects.get(machineId)?.has(project)) return { kind: "not_sent" };
    const outcome = await send(machineId, project);
    if (outcome.kind === "removed") {
      this.retired.add(`${machineId}/${project}`);
      this.localProjects.get(machineId)?.delete(project);
      this.emit();
    }
    return outcome;
  }

  subscribe(listener: (event: DataEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  subscribeProjects(listener: () => void): () => void {
    return this.subscribe(listener);
  }

  sync(directory: ReturnType<ClientIdentityPort["discoveryDirectory"]>): void {
    if (directory.key !== this.key) {
      this.summaries.clear();
      this.awaitingTerminalInventory.clear();
    }
    this.key = directory.key;
    this.ids = directory.machines;
    for (const id of this.summaries.keys()) if (!this.ids.includes(id)) this.summaries.delete(id);
    for (const id of this.awaitingTerminalInventory.keys()) if (!this.ids.includes(id)) this.awaitingTerminalInventory.delete(id);
    for (const id of this.localProjects.keys()) if (!this.ids.includes(id)) this.localProjects.delete(id);
    for (const id of this.contact.keys()) if (!this.ids.includes(id)) this.contact.delete(id);
    this.emit();
  }

  welcome(online: unknown): void {
    this.discoveryLoading = true;
    this.online = new Set(Array.isArray(online) ? online.filter(isDeviceId) : []);
    this.emit();
  }

  discoveryPending(): boolean {
    return this.discoveryLoading;
  }

  finishDiscovery(): void {
    if (!this.discoveryLoading) return;
    this.discoveryLoading = false;
    this.emit();
  }

  presence(device: unknown, online: unknown): void {
    if (!this.online || !isDeviceId(device) || typeof online !== "boolean") return;
    if (online) this.online.add(device);
    else {
      this.online.delete(device);
      // A reconnect can announce presence before discovery from the new daemon.
      // Retain the signed sequence fence, but stop offering the old terminal instance.
      if (this.summaries.get(device)?.terminalInstance) this.awaitingTerminalInventory.set(device, "offline");
    }
    if (this.ids.includes(device)) this.emit();
  }

  disconnect(): void {
    this.discoveryLoading = false;
    this.online = null;
    for (const [id, summary] of this.summaries) {
      if (summary.terminalInstance && !this.awaitingTerminalInventory.has(id)) this.awaitingTerminalInventory.set(id, "reconnect");
    }
    this.emit();
  }

  apply({ envelope, inventory }: Discovery): void {
    const { author, key, seq } = envelope;
    const previous = this.summaries.get(author)?.seq ?? 0;
    if (key !== this.key || !this.ids.includes(author) || seq < previous) return;
    if (seq === previous) {
      // The verified snapshot can re-deliver the same signed inventory after a
      // client reconnect. An observed writer outage still requires a new seq.
      if (this.awaitingTerminalInventory.get(author) === "reconnect") {
        this.awaitingTerminalInventory.delete(author);
        this.emit();
      }
      return;
    }
    this.awaitingTerminalInventory.delete(author);
    const { sshHost, homeDirectory, terminalInstance } = inventory;
    const terminalPolicy = readTerminalPolicy(inventory.terminalPolicy);
    const runtimeBilling = readRuntimeBilling(inventory.runtimeBilling);
    const terminalMode = terminalPolicy && (terminalPolicy.localOverride ?? terminalPolicy.mode);
    const workspaceCleanup = inventory.worktreeWorkspace === true && readWorkspaceCleanup(inventory.workspaceCleanup);
    const mcpServers = readMcpServerSummaries(inventory.mcpServers);
    const usage = readUsageSummary(inventory.usage, inventory.at);
    const runtimes = readRuntimeSummaries(inventory.runtimes, inventory.at);
    const runtimeUpdateChecks = readRuntimeUpdateChecks(inventory.runtimeUpdateChecks);
    const permissionCaps = projectPermissionCaps(inventory.permissionCaps, runtimes);
    const nativeImport = readNativeImportReport(inventory.nativeImport);
    const machineSettings = readMachineSettings(inventory.machineSettings);
    const taskProfilePolicy = readTaskProfilePolicy(inventory.taskProfilePolicy);
    const at = inventory.at;
    if (Number.isSafeInteger(at) && at >= 0 && at <= Date.now()) {
      const contact = this.contact.get(author) ?? {};
      this.contact.set(author, { ...contact, publication: Math.max(at, contact.publication ?? 0) });
    }
    this.summaries.set(author, {
      seq, name: inventory.name.trim().slice(0, 128) || author, runtimes,
      ...(inventory.usageImport && { usageImport: inventory.usageImport }),
      ...(inventory.runtimeScanPending === true && { runtimeScanPending: true as const }),
      ...(inventory.directLan && { directLan: inventory.directLan }),
      ...(permissionCaps && { permissionCaps }),
      ...(isSshHost(sshHost) && { sshHost }),
      ...(typeof homeDirectory === "string" && homeDirectory.startsWith("/") && !homeDirectory.startsWith("//") &&
        homeDirectory.length <= 4096 && !/[\u0000-\u001F\u007F]/.test(homeDirectory) && { homeDirectory }),
      projects: readProjectSummaries(inventory.projects),
      candidates: readDiscoveredProjects(inventory.discovered) ?? [],
      ...(inventory.developmentPortPreviews === true && { developmentPortPreviews: true as const }),
      ...(inventory.clientTaskSend === true && { clientTaskSend: true as const }),
      ...(inventory.taskOrchestrationV1 === true && { taskOrchestrationV1: true as const }),
      // §11.5: a parent writer that applies `task_retry` advertises the literal `true`.
      ...(inventory.taskUserRetry === true && { taskUserRetry: true as const }),
      ...(inventory.pauseActions === true && { pauseActions: true as const }),
      ...(inventory.threadFork === true && { threadFork: true as const }),
      ...(inventory.taskProfileChildren === true && { taskProfileChildren: true as const }),
      ...(taskProfilePolicy && { taskProfilePolicy }),
      ...(mcpServers && { mcpServers }),
      ...(usage && { usage }),
      ...(terminalPolicy && { terminalPolicy }),
      ...(runtimeBilling && { runtimeBilling }),
      ...(runtimeUpdateChecks && { runtimeUpdateChecks }),
      ...(terminalMode !== "disabled" && isTerminalHandle(terminalInstance) && { terminalInstance }),
      ...(inventory.worktreeWorkspace === true && { worktreeWorkspace: true as const }),
      ...(inventory.worktreeWorkspace === true && inventory.workspaceAttach === true && { workspaceAttach: true as const }),
      ...(workspaceCleanup && { workspaceCleanup }),
      ...(nativeImport && { nativeImport }),
      ...(machineSettings && { machineSettings }),
      // §11.5: only the literal `true`, and management depends on scratch creation.
      ...(inventory.scratchThreads === true && { scratchThreads: true as const,
        ...(inventory.scratchDirectoryManagement === true && { scratchDirectoryManagement: true as const }) }),
      // §11.5: each is advertised only by the literal `true` in the signed, encrypted inventory of a machine.
      ...(inventory.projectFolders === true && { projectFolders: true as const }),
      ...(inventory.projectRemoval === true && { projectRemoval: true as const }),
      ...(inventory.prCheckoutRefusalDetails === true && { prCheckoutRefusalDetails: true as const }),
      ...(inventory.threadDeletion === true && { threadDeletion: true as const }),
    });
    const pending = this.localProjects.get(author);
    if (pending) {
      for (const { id } of this.summaries.get(author)!.projects) pending.delete(id);
      if (pending.size === 0) this.localProjects.delete(author);
    }
    this.emit();
  }

  confirmContact(id: string, at: number): boolean {
    if (!this.ids.includes(id)) return false;
    const contact = this.contact.get(id) ?? {};
    this.contact.set(id, { ...contact, verified: Math.max(at, contact.verified ?? 0) });
    this.emit();
    return true;
  }

  developmentPortPreviews(id: string): boolean {
    return this.summaries.get(id)?.developmentPortPreviews === true;
  }

  isOnline(id: string): boolean {
    return this.ids.includes(id) && this.online?.has(id) === true;
  }

  privateNetwork(id: string): (DirectLanInventory & { seq: number }) | undefined {
    const summary = this.summaries.get(id);
    if (summary?.directLan) return { ...summary.directLan, seq: summary.seq };
  }

  /** Undefined means that the current discovery inventory has yet to arrive. */
  terminalProject(machine: string, project: string): string | null | undefined {
    if (this.awaitingTerminalInventory.has(machine)) return;
    const summary = this.summaries.get(machine);
    if (summary) return summary.projects.some(row => row.id === project) ? summary.terminalInstance ?? null : null;
  }

  /** Undefined while inventory is unknown. Null is a known missing GitHub link. */
  registeredRemote(machine: string, project: string): string | null | undefined {
    const inventory = this.summaries.get(machine);
    return inventory && (inventory.projects.find(row => row.id === project)?.remote ?? null);
  }

  inventoryReady(machine: string): boolean {
    return this.ids.includes(machine) && this.summaries.has(machine);
  }

  isRegisteredProject(machine: string, project: string): boolean {
    return this.summaries.get(machine)?.projects.some(row => row.id === project) ?? false;
  }

  private inventoryProject(machineId: string, { id, name, remote, dirty }: ProjectSummary): Project {
    const runtimes = enabledRuntimes(this.summaries.get(machineId))?.filter(runtime => runtime.healthy !== false)
      .map(runtime => runtimeNames[runtime.id]) ?? [];
    return {
      id, name, machineId, remote: remote ?? null, branch: null, lastUsedAt: null, runtimes,
      ...(typeof dirty === "boolean" && { dirty, uncommittedChanges: dirty }),
    };
  }

  addLocalProject(machineId: string, id: string, name: string): Project | undefined {
    if (!this.canApplyLocalProjectResult(machineId)) return;
    const verified = this.summaries.get(machineId)?.projects.find(project => project.id === id);
    if (verified) return this.inventoryProject(machineId, verified);
    const project = this.inventoryProject(machineId, { id, name });
    const pending = this.localProjects.get(machineId) ?? new Map<string, Project>();
    pending.set(id, project);
    this.localProjects.set(machineId, pending);
    this.emit();
    return project;
  }

  async projects(): Promise<Project[]> {
    return [...new Set([...this.ids, ...this.localProjects.keys()])].flatMap(machineId => {
      const pending = this.localProjects.get(machineId);
      return [
        ...(this.summaries.get(machineId)?.projects ?? []).map(project => this.inventoryProject(machineId, project)),
        ...(pending && this.canApplyLocalProjectResult(machineId) ? pending.values() : []),
      ].filter(project => !this.retired.has(`${machineId}/${project.id}`));
    });
  }

  async discovered(): Promise<DiscoveredProject[]> {
    return this.ids.flatMap(machineId => (this.summaries.get(machineId)?.candidates ?? []).map(({ name, path }) => ({
      machineId, name, path,
    })));
  }

  async addDiscovered(machineId: string, displayPath: string): Promise<AddProjectResult> {
    // Presence not known yet (right after start-up) is not offline: the command is sent and waits like any other.
    if (!this.ids.includes(machineId) || (this.online !== null && !this.online.has(machineId))) return { ok: false, reason: "machine_offline" };
    const summary = this.summaries.get(machineId);
    const candidate = summary?.candidates.find(entry => entry.path === displayPath);
    if (!this.registerCandidate) return { ok: false, reason: "unavailable" };
    // The machine no longer proposes it (§11.5.2: a candidate it never advertised, or advertised over 24 hours ago).
    if (!summary || !candidate) return { ok: false, reason: "gone" };
    try {
      const id = await this.registerCandidate(machineId, candidate.candidate);
      const runtimes = enabledRuntimes(summary)?.filter(runtime => runtime.healthy !== false)
        .map(runtime => runtimeNames[runtime.id]) ?? [];
      return { ok: true, project: { id, machineId, name: candidate.name, remote: candidate.remote ?? null,
        branch: candidate.branch ?? null, lastUsedAt: candidate.lastUsedAt, runtimes } };
    } catch (error) {
      const code = error instanceof ProtocolError ? error.code : null;
      const reason = code === "not_readable" || code === "busy" ? code : code === "unknown_candidate" ? "gone"
        : code === "unsupported_op" ? "unsupported" : "unavailable";
      return { ok: false, reason };
    }
  }

  machines(): Machine[] {
    let unnamed = 0;
    return this.ids.map(id => {
      const summary = this.summaries.get(id);
      const contact = this.contact.get(id);
      const lastSeenAt = contact?.verified ?? contact?.publication;
      const runtimeBilling = readRuntimeBilling(summary?.runtimeBilling);
      return {
        id, name: isMachineName(summary?.name, id) ? machineName(summary, id) : unnamedLabel(++unnamed), ...(!isMachineName(summary?.name, id) && { unnamed: true as const }), online: this.online?.has(id) ?? false,
        presenceUnknown: this.online === null, lastSeen: "", ...(lastSeenAt !== undefined && { lastSeenAt }),
        ...(summary && { inventorySeq: summary.seq }), ...(summary?.machineSettings && { machineSettings: summary.machineSettings }),
        ...(summary?.runtimes && { installedRuntimes: summary.runtimes }),
        ...(summary?.usageImport && { usageImport: summary.usageImport }),
        ...(summary?.runtimeScanPending && { runtimeScanPending: true as const }),
        runtimes: enabledRuntimes(summary),
        ...(summary?.directLan && { directLanEnabled: summary.directLan.enabled }),
        ...(summary?.sshHost && { sshHost: summary.sshHost }),
        ...(summary?.homeDirectory && { homeDirectory: summary.homeDirectory }),
        ...(summary?.clientTaskSend && { clientTaskSend: true as const }),
        ...(summary?.taskOrchestrationV1 && { taskOrchestrationV1: true as const }),
        ...(summary?.taskUserRetry && { taskUserRetry: true as const }),
        ...(summary?.pauseActions && { pauseActions: true as const }),
        ...(summary?.threadFork && { threadFork: true as const }),
        ...(summary?.taskProfileChildren && { taskProfileChildren: true as const }),
        ...(summary?.taskProfilePolicy && { taskProfilePolicy: summary.taskProfilePolicy }),
        ...(summary?.mcpServers && { mcpServers: summary.mcpServers }),
        ...(summary?.usage && { usage: summary.usage }),
        ...(summary?.terminalPolicy && { terminalPolicy: { ...summary.terminalPolicy } }),
        ...(runtimeBilling && { runtimeBilling }),
        ...(summary?.runtimeUpdateChecks && { runtimeUpdateChecks: { ...summary.runtimeUpdateChecks } }),
        ...(this.awaitingTerminalInventory.has(id) ? { terminalInventoryPending: true as const }
          : summary?.terminalInstance && { terminalInstance: summary.terminalInstance }),
        ...(summary?.worktreeWorkspace && { worktreeWorkspace: true as const }),
        ...(summary?.workspaceAttach && { workspaceAttach: true as const }),
        ...(summary?.workspaceCleanup && { workspaceCleanup: summary.workspaceCleanup }),
        ...(summary?.permissionCaps && { permissionCaps: summary.permissionCaps }),
        ...(summary?.nativeImport && { nativeImport: summary.nativeImport }),
        ...(summary?.scratchThreads && { scratchThreads: true as const }),
        ...(summary?.scratchDirectoryManagement && { scratchDirectoryManagement: true as const }),
        ...(summary?.projectFolders && { projectFolders: true as const }),
        ...(summary?.projectRemoval && { projectRemoval: true as const }),
        ...(summary?.prCheckoutRefusalDetails && { prCheckoutRefusalDetails: true as const }),
        ...(summary?.threadDeletion && { threadDeletion: true as const }),
      };
    });
  }

  private emit(): void {
    const event: DataEvent = { type: "machines", machines: this.machines(), discoveryPending: this.discoveryLoading };
    for (const listener of this.listeners) {
      try { listener(event); } catch { /* A UI listener must not interrupt sync. */ }
    }
  }
}
