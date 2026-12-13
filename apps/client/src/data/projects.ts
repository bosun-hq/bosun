// Registered projects across the account's machines (BOS-210).
import type { FolderNavigation, ProjectFolders } from "@bosun/protocol";
import type { RemoveProjectOutcome } from "./project-removal";
import type { MachineId, Runtime } from "./types";

export type Project = {
  /** The id the machine registered it under (`prj_…`, bosund's registry). Unique per machine only:
   * two machines may both have `prj_berth`. A thread is created on `{ machine, project: id }`, never
   * on a path (protocol `thread_create`, #117). */
  id: string;
  machineId: MachineId;
  name: string;
  /** Used by the simulated picker. Live discovery does not publish checkout paths. */
  path?: string;
  /** `host/owner/repo`; the same remote on several machines merges into one picker row. */
  remote: string | null;
  branch: string | null;
  /** Runtimes installed and logged in on that machine. */
  runtimes: Runtime[];
  /** Milliseconds since the epoch; null when no thread ran there yet. */
  lastUsedAt: number | null;
  /** Whether the primary checkout currently has uncommitted git changes. */
  dirty?: boolean;
  /** Alias accepted from external metadata sources. */
  uncommittedChanges?: boolean;
};

/** Why bosund refused a path (apps/bosund/src/projects/validate.ts), plus what the client knows. */
export type AddProjectError = "empty" | "not_absolute" | "not_found" | "not_directory" | "not_readable" | "too_broad" | "inside_bosun_home" | "duplicate" | "machine_offline" | "unavailable" | "unsupported" | "gone" | "busy";

export type AddProjectResult = { ok: true; project: Project } | { ok: false; reason: AddProjectError };

/** A directory a machine found (a Git checkout it has not registered). Adding it registers it there. */
export type DiscoveredProject = { machineId: MachineId; name: string; path: string };

export interface ProjectFolderPort {
  list(machine: MachineId, navigation?: FolderNavigation): Promise<ProjectFolders>;
  add(machine: MachineId, folder: string, name: string): Promise<Project>;
}

export interface ProjectSource {
  folders?: ProjectFolderPort;
  projects(): Promise<Project[]>;
  /** Directories a machine found but has not registered. Sources without discovery omit it. */
  discovered?(): Promise<DiscoveredProject[]>;
  /** Registers a candidate from the machine's verified discovery inventory. */
  addDiscovered?(machineId: MachineId, displayPath: string): Promise<AddProjectResult>;
  /** Fixture-only path registration. The paired desktop uses its native folder picker. */
  addProject?(machineId: MachineId, path: string): Promise<AddProjectResult>;
  /** Signs `project_remove` (§5.2.3, #730) for the machine after the person confirmed. Only the registration goes: the
   * files stay. The page draws the menu only for a registration on a machine whose signed inventory advertises
   * `projectRemoval: true`, and only while this port exists. */
  removeProject?(machineId: MachineId, project: string): Promise<RemoveProjectOutcome>;
  subscribeProjects?(listener: () => void): () => void;
  /** False while that machine's inventory has not arrived yet, so an empty list does not yet mean it has no projects. */
  inventoryReady?(machine: MachineId): boolean;
  /** Whether the relay's initial inventory pages are still being read. */
  discoveryPending?(): boolean;
}

/** Unique across machines: the machine and its project id. */
export function projectKey(p: Pick<Project, "machineId" | "id">): string {
  return `${p.machineId}/${p.id}`;
}
