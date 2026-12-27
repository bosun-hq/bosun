import type { Machine, MachineId, ProjectInfo, ThreadLocation } from "../types.ts";

/** One project as the user sees it. It can span several registered directories on several machines. */
export interface LogicalProject {
  key: string;
  name: string;
  scratch: boolean;
  /** Registered directories in this project. Empty for scratch and unregistered projects. */
  members: { machineId: MachineId; projectId: string }[];
}

type ProjectLocation = Pick<ThreadLocation, "machineId" | "project" | "projectId" | "workspaceMode">;

export interface ProjectIndex {
  /** Every registered project, each once. */
  registered: readonly LogicalProject[];
  resolve(location: ProjectLocation): LogicalProject;
}

const NO_PROJECT_NAME = "无项目";

const normalizeName = (name: string): string => name.trim().toLowerCase();
const memberKey = (machineId: MachineId, projectId: string): string => `${machineId}:${projectId}`;

interface RegisteredEntry {
  machineId: MachineId;
  projectId: string;
  name: string;
  /** The directory on the computer it is on now, the same for every enrollment of that computer. */
  place: string;
}

function hasTwoOnOneMachine(entries: readonly RegisteredEntry[]): boolean {
  return new Set(entries.map(e => e.machineId)).size < entries.length;
}

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

/**
 * Groups registered directories into the projects a user recognizes.
 *
 * - The same Git remote on different machines is one project, whatever each machine calls it.
 * - Two directories of one remote on the same machine (a monorepo's packages, or two clones) stay apart. Their
 *   names then decide which directory on another machine they belong with.
 * - A directory without a remote belongs only to the computer it is on. When that was set up again, the same path is the
 *   same directory. `replaced` has the current machine of each old enrollment, from `currentMachines`.
 */
export function buildProjectIndex(machines: readonly Machine[], replaced: ReadonlyMap<MachineId, MachineId> = new Map()): ProjectIndex {
  const projects = new Map<string, LogicalProject>();
  const byMember = new Map<string, LogicalProject>();
  const byName = new Map<string, Set<LogicalProject>>();

  const add = (key: string, name: string, entry: RegisteredEntry) => {
    let project = projects.get(key);
    if (!project) {
      project = { key, name, scratch: false, members: [] };
      projects.set(key, project);
    }
    project.members.push({ machineId: entry.machineId, projectId: entry.projectId });
    byMember.set(memberKey(entry.machineId, entry.projectId), project);
    const nameKey = normalizeName(entry.name);
    byName.set(nameKey, (byName.get(nameKey) ?? new Set()).add(project));
  };

  /** Adds same-named entries under `key`, keeping a second directory on one machine as its own project. */
  const addNamed = (key: string, entries: readonly RegisteredEntry[]) => {
    const seenMachines = new Set<MachineId>();
    for (const entry of entries) {
      const repeated = seenMachines.has(entry.machineId);
      seenMachines.add(entry.machineId);
      add(repeated ? memberKey(entry.machineId, entry.projectId) : key, entry.name, entry);
    }
  };

  const withRemote: (RegisteredEntry & { remote: string })[] = [];
  const withoutRemote: RegisteredEntry[] = [];
  /** The first directory without a remote, or a current one with it, that is known at each place. */
  const atPlace = new Map<string, RegisteredEntry>();
  const again: { entry: RegisteredEntry; first: RegisteredEntry }[] = [];
  for (const machine of [...machines].sort((a, b) => Number(replaced.has(a.id)) - Number(replaced.has(b.id)))) {
    for (const p of machine.projects) {
      const place = `${replaced.get(machine.id) ?? machine.id}:${p.path || p.id}`;
      const entry = { machineId: machine.id, projectId: p.id, name: p.name.trim() || p.id, place };
      const first = replaced.has(machine.id) && !p.remote ? atPlace.get(place) : undefined;
      if (first) {
        again.push({ entry, first });
        continue;
      }
      if (!replaced.has(machine.id) || !p.remote) atPlace.set(place, entry);
      if (p.remote) withRemote.push({ ...entry, remote: p.remote.toLowerCase() });
      else withoutRemote.push(entry);
    }
  }

  for (const [remote, entries] of groupBy(withRemote, e => e.remote)) {
    const names = groupBy(entries, e => normalizeName(e.name));
    if (hasTwoOnOneMachine(entries)) {
      for (const [name, named] of names) addNamed(`remote:${remote}#${name}`, named);
      continue;
    }
    const displayName = names.size === 1 ? entries[0]!.name : remote.slice(remote.lastIndexOf("/") + 1);
    for (const entry of entries) add(`remote:${remote}`, displayName, entry);
  }
  for (const [name, entries] of groupBy(withoutRemote, e => normalizeName(e.name))) {
    for (const entry of entries) {
      add(entries.length === 1 ? `project:${name}` : memberKey(entry.machineId, entry.projectId), entry.name, entry);
    }
  }

  for (const { entry, first } of again) {
    const project = byMember.get(memberKey(first.machineId, first.projectId))!;
    add(project.key, project.name, entry);
  }

  const registered = [...projects.values()];

  return {
    registered,
    resolve(location) {
      const name = location.project.trim();
      if (location.workspaceMode === "scratch" || !name) {
        return { key: `scratch:${location.machineId}`, name: name || NO_PROJECT_NAME, scratch: true, members: [] };
      }
      const known = location.projectId && byMember.get(memberKey(location.machineId, location.projectId));
      if (known) return known;
      // An old enrollment may no longer list its directories. The id comes from the path, so the computer has it still.
      const now = replaced.get(location.machineId);
      const same = now && location.projectId && byMember.get(memberKey(now, location.projectId));
      if (same) return same;

      // The machine's inventory is missing or no longer lists this directory, so only the name is left. Join a
      // registered project when the name can mean only one, and this machine has no other directory in it.
      const candidates = byName.get(normalizeName(name)) ?? new Set<LogicalProject>();
      const [only] = candidates;
      const taken = only?.members.some(m => m.machineId === location.machineId) && location.projectId !== undefined;
      if (only && candidates.size === 1 && !taken) return only;
      const key = only
        ? memberKey(location.machineId, location.projectId ?? normalizeName(name))
        : `project:${normalizeName(name)}`;
      return { key, name, scratch: false, members: [] };
    },
  };
}

/** The directory on the current machine that a project of its old enrollment is in: the one with the same path. */
export function sameDirectory(old: Machine | undefined, projectId: string, now: Machine): ProjectInfo | undefined {
  const path = old?.projects.find(p => p.id === projectId)?.path;
  // The id comes from the path. An old enrollment may no longer list its directories.
  return now.projects.find(p => (path ? p.path === path : p.id === projectId));
}
