// The 新建项目 dialog's pure parts: which directories it lists, how they group under their machines, and what an
// empty list says. No UI imports, so `bun test` covers it (tests/client-projects/).
import type { AddProjectError, DiscoveredProject } from "../data/projects";
import type { Machine, MachineId } from "../data/types";
import { machineName } from "../data/machine-name";

export const candidateKey = (found: Pick<DiscoveredProject, "machineId" | "path">) => `found:${found.machineId}:${found.path}`;

/** What happened to a directory the person added from the dialog. */
export type CandidateStatus = "adding" | "added" | AddProjectError;

/** A machine that reports itself offline. A machine whose presence is merely unknown (right after start-up) is not. */
export const knownOffline = (machine: Pick<Machine, "online" | "presenceUnknown"> | null | undefined): boolean =>
  !!machine && !machine.online && !machine.presenceUnknown;

/**
 * The listing after a fresh read. A directory the person is adding, or added, from the dialog stays in its row (so the
 * result does not vanish under the pointer) even after the machine stops proposing it, until the dialog closes.
 */
export function keepListed(previous: DiscoveredProject[], next: DiscoveredProject[], kept: ReadonlySet<string>): DiscoveredProject[] {
  const have = new Set(next.map(candidateKey));
  const out = [...next];
  previous.forEach((item, index) => {
    const key = candidateKey(item);
    if (kept.has(key) && !have.has(key)) out.splice(Math.min(index, out.length), 0, item);
  });
  return out;
}

export type CandidateRow = { found: DiscoveredProject; key: string; /** Another directory on the same machine has this name: show where it is. */ ambiguous: boolean };
export type CandidateGroup = { machineId: MachineId; name: string; machine: Machine | null; rows: CandidateRow[] };

/** Discovered directories that match the machine filter and the search. */
export function filterCandidates(items: DiscoveredProject[], machines: Machine[], machineId: MachineId | null, query: string): DiscoveredProject[] {
  const q = query.trim().toLowerCase();
  return items.filter(item => (!machineId || item.machineId === machineId) && (!q
    || [item.name, item.path, machines.find(m => m.id === item.machineId)?.name ?? ""].some(text => text.toLowerCase().includes(q))));
}

/** One group per machine, in the machines' own order; a machine nobody lists is not shown. */
export function candidateGroups(items: DiscoveredProject[], machines: Machine[]): CandidateGroup[] {
  const order = machines.map(m => m.id);
  const ids = [...new Set(items.map(item => item.machineId))].sort((a, b) => {
    const ia = order.indexOf(a), ib = order.indexOf(b);
    return (ia < 0 ? order.length : ia) - (ib < 0 ? order.length : ib);
  });
  const names = new Map<string, number>();
  for (const item of items) names.set(`${item.machineId}\0${item.name}`, (names.get(`${item.machineId}\0${item.name}`) ?? 0) + 1);
  return ids.map(machineId => {
    const machine = machines.find(m => m.id === machineId) ?? null;
    return {
      machineId, name: machineName(machine, machineId), machine,
      rows: items.filter(item => item.machineId === machineId).map(found => ({
        found, key: candidateKey(found), ambiguous: (names.get(`${machineId}\0${found.name}`) ?? 0) > 1,
      })),
    };
  });
}

/** The highlighted row after ↑ (-1) or ↓ (+1), wrapping; 0 when there is nothing to move through. */
export function moveHighlight(index: number, by: number, count: number): number {
  return count <= 0 ? 0 : (Math.min(Math.max(index, 0), count - 1) + by + count) % count;
}

/**
 * The candidate Enter adds, or null when it adds nothing: not while a folder pick is in flight, not while a button holds
 * focus (选择文件夹 or a row's 添加: Enter is that button's own), not with nothing highlighted, and not for a machine
 * known to be offline.
 */
export function enterTarget(input: { choosing: boolean; controlFocused: boolean; highlighted: DiscoveredProject | null; machines: Machine[] }): DiscoveredProject | null {
  const { highlighted } = input;
  if (input.choosing || input.controlFocused || !highlighted) return null;
  return knownOffline(input.machines.find(machine => machine.id === highlighted.machineId)) ? null : highlighted;
}

/** How long the dialog waits for an inventory before it says the machines have not published one. */
export const READ_WAIT_MS = 8_000;

export type NewProjectEmpty = "unavailable" | "failed" | "no-machines" | "offline" | "none-here" | "none" | "no-match" | "reading" | "stalled" | null;

/**
 * Why the list is empty, or null when it is not. The dialog never stays silent: no source to add through, a failed
 * read, no machine, only machines that are known offline, nothing found, or an inventory still being read (and, once
 * `waited` is true, an inventory a machine has not published).
 */
export function newProjectEmpty(input: { canAdd: boolean; loaded: boolean; loadFailed: boolean; waited: boolean; machines: Machine[];
  machineId: MachineId | null; query: string; count: number }): NewProjectEmpty {
  if (!input.canAdd) return "unavailable";
  if (input.count > 0) return null;
  if (input.loadFailed) return "failed";
  if (input.machines.length === 0) return "no-machines";
  if (input.query.trim()) return "no-match";
  const covered = input.machineId ? input.machines.filter(m => m.id === input.machineId) : input.machines;
  if (covered.length > 0 && covered.every(knownOffline)) return "offline";
  if (!input.loaded) return input.waited ? "stalled" : "reading";
  return input.machineId ? "none-here" : "none";
}

export const newProjectEmptyText: Record<Exclude<NewProjectEmpty, null | "no-match">, string> = {
  unavailable: "暂时不能添加项目",
  failed: "暂时无法读取项目",
  "no-machines": "还没有机器",
  offline: "没有在线的机器，上线后再添加",
  "none-here": "这台机器上没有发现新的项目",
  none: "没有发现新的项目",
  reading: "正在读取…",
  stalled: "机器还没有发布项目清单",
};
