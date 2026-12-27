// The rows of the project palette: the projects of every machine, the one used last first. A repository on several
// machines is one row that opens into its machines.
import { isReachable } from "./machine-roster.ts";
import type { DiscoveredProject } from "@bosun/identity";
import type { Machine, MachineId, ProjectInfo, ThreadSummary } from "../types.ts";

export interface PickerEntry { machine: Machine; project: ProjectInfo; name: string; lastUsedAt: number }

interface RowBase { key: string; name: string; lastUsedAt: number; /** Its number for ⌘1…⌘9. */ shortcut: number | null }
export type SingleRow = RowBase & { kind: "single"; entry: PickerEntry };
export type GroupRow = RowBase & { kind: "group"; entries: PickerEntry[] };
export type PickerRow = SingleRow | GroupRow;

export interface PickerFound { machine: Machine; found: DiscoveredProject; key: string }
export interface PickerFilter { query: string; machineId: MachineId | null }

/** A line the keyboard moves through. */
export type PickerOption =
  | { kind: "none"; key: "none" }
  | { kind: "row"; key: string; row: PickerRow }
  | { kind: "member"; key: string; row: GroupRow; entry: PickerEntry }
  | { kind: "found"; key: string; item: PickerFound };

export const projectKey = (machineId: MachineId, projectId: string): string => `${machineId}/${projectId}`;

/** When each project last had a thread that did something, by `projectKey`. */
export function projectUses(threads: readonly Pick<ThreadSummary, "location" | "updatedAt">[]): ReadonlyMap<string, number> {
  const uses = new Map<string, number>();
  for (const { location, updatedAt } of threads) {
    if (!location.projectId) continue;
    const key = projectKey(location.machineId, location.projectId);
    uses.set(key, Math.max(uses.get(key) ?? 0, updatedAt));
  }
  return uses;
}

const folderOf = (path: string) => path.split("/").filter(Boolean).at(-1) ?? "";

/** The name, with what tells it apart from another project of the machine that is called the same. */
export function pickerName(project: ProjectInfo, machine: Pick<Machine, "projects">): string {
  if (!machine.projects.some(other => other.id !== project.id && other.name === project.name)) return project.name;
  const folder = folderOf(project.path);
  return `${project.name} (${folder && folder !== project.name ? folder : project.id.replace(/^prj_/, "")})`;
}

const latest = (entries: readonly PickerEntry[]) => Math.max(...entries.map(entry => entry.lastUsedAt));
const single = (entry: PickerEntry): SingleRow =>
  ({ kind: "single", key: projectKey(entry.machine.id, entry.project.id), name: entry.name, entry, lastUsedAt: entry.lastUsedAt, shortcut: null });

export function pickerRows(machines: readonly Machine[], uses: ReadonlyMap<string, number>, { query, machineId }: PickerFilter): PickerRow[] {
  const needle = query.trim().toLowerCase();
  const hit = (...texts: (string | undefined)[]) => texts.some(text => text?.toLowerCase().includes(needle));
  const entryHit = ({ project, machine, name }: PickerEntry) => hit(name, project.path, project.remote, machine.name);

  const rows: PickerRow[] = [];
  const repositories = new Map<string, PickerEntry[]>();
  for (const machine of machines) {
    if (machineId && machine.id !== machineId) continue;
    for (const project of machine.projects) {
      const entry = { machine, project, name: pickerName(project, machine), lastUsedAt: uses.get(projectKey(machine.id, project.id)) ?? 0 };
      const remote = project.remote?.toLowerCase();
      if (remote) repositories.set(remote, [...(repositories.get(remote) ?? []), entry]);
      else rows.push(single(entry));
    }
  }
  for (const [remote, entries] of repositories) {
    if (new Set(entries.map(entry => entry.machine.id)).size < 2) rows.push(...entries.map(single));
    else rows.push({ kind: "group", key: `remote:${remote}`, name: folderOf(remote), entries, lastUsedAt: latest(entries), shortcut: null });
  }

  const found = !needle ? rows : rows.flatMap((row): PickerRow[] => {
    if (row.kind === "single") return entryHit(row.entry) ? [row] : [];
    if (hit(row.name, row.key.slice("remote:".length))) return [row];
    const entries = row.entries.filter(entryHit);
    if (entries.length === 0) return [];
    return entries.length === 1 ? [single(entries[0]!)] : [{ ...row, entries, lastUsedAt: latest(entries) }];
  });
  return found
    .sort((a, b) => b.lastUsedAt - a.lastUsedAt || a.name.localeCompare(b.name))
    .map((row, i) => ({ ...row, shortcut: i < 9 ? i + 1 : null }));
}

/** Directories that a machine proposes. One that is offline cannot register them. */
export function pickerFound(machines: readonly Machine[], { query, machineId }: PickerFilter): PickerFound[] {
  const needle = query.trim().toLowerCase();
  return machines
    .filter(machine => isReachable(machine) && (!machineId || machine.id === machineId))
    .flatMap(machine => (machine.discovered ?? []).map(found => ({ machine, found, key: `found:${machine.id}/${found.candidate}` })))
    .filter(({ machine, found }) => [found.name, found.path, machine.name].some(text => text.toLowerCase().includes(needle)));
}

/** The machines of a group: those that are online first, then the one used last. */
export const groupMembers = (row: GroupRow): PickerEntry[] =>
  [...row.entries].sort((a, b) => Number(b.machine.online) - Number(a.machine.online) || b.lastUsedAt - a.lastUsedAt);

/** The lines in keyboard order. */
export function pickerOptions(rows: readonly PickerRow[], expanded: ReadonlySet<string>, none: boolean, found: readonly PickerFound[]): PickerOption[] {
  return [
    ...(none ? [{ kind: "none" as const, key: "none" as const }] : []),
    ...rows.flatMap((row): PickerOption[] => [
      { kind: "row", key: row.key, row },
      ...(row.kind === "group" && expanded.has(row.key)
        ? groupMembers(row).map(entry => ({ kind: "member" as const, key: `${row.key}@${projectKey(entry.machine.id, entry.project.id)}`, row, entry }))
        : []),
    ]),
    ...found.map(item => ({ kind: "found" as const, key: item.key, item })),
  ];
}

/** Two letters for the tile of a project: `pay-gateway` is PG, `berth` is BH. */
export function projectInitials(name: string): string {
  const base = folderOf(name) || name;
  const words = base.split(/[-_.\s]+/).filter(Boolean);
  const letters = [...(words[0] ?? base)];
  return (words.length > 1 ? letters[0]! + [...words[1]!][0]! : letters.length > 1 ? letters[0]! + letters.at(-1)! : letters.join("")).toUpperCase();
}

export const TILE_TONES = 6;

/** The colour of the tile. A name always gets the same one. */
export const toneIndex = (name: string): number =>
  [...name].reduce((hash, char) => (hash * 14 + char.charCodeAt(0)) >>> 0, 0) % TILE_TONES;

const FILLER = /^(?:请帮我|帮我|麻烦帮我|麻烦|请)(?:看一下|看看|查看一下|查看|查一下|修一下|修复一下|修复|处理一下|处理|解决一下|解决|实现一下|实现|做一下|做)[：:\s,，]*/;

/** What a task is called that is saved without being started: the first line, without a pasted address and polite openings. */
export function todoTitle(prompt: string): string {
  const line = prompt.split(/\r?\n/).map(text => text.trim()).find(Boolean) ?? "";
  const slug = /\/issue\/[A-Za-z]{2,10}-\d{1,6}\/([A-Za-z0-9][\w-]{2,80})/.exec(line)?.[1];
  const title = line.replace(/https?:\/\/\S+/gi, " ").replace(FILLER, "").replace(/\s+/g, " ").trim();
  return [...(title || slug?.replace(/[-_]+/g, " ").trim() || line)].slice(0, 80).join("");
}
