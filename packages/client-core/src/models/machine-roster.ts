// Which machines of an account are in use, and which are old enrollments that the lists leave out. Two rules keep this safe:
// a machine counts as the same one only when both report the same physical log sources, never by its name or path, and a
// machine that is online is never left out.
import { isUsageLogSourceId } from "@bosun/identity";
import type { Machine, MachineId } from "../types.ts";

const MAX_RETIRED_MACHINES = 200;

export type InactiveMachineReason =
  | { reason: "superseded"; by: Machine }
  | { reason: "retired" }
  | { reason: "left" };

export type InactiveMachine = { machine: Machine } & InactiveMachineReason;

export type PartitionedMachines = {
  /** In use. */
  active: Machine[];
  /** Old enrollments that the settings can show again. */
  inactive: InactiveMachine[];
  /** Both, for history and lookups. */
  all: Machine[];
};

/** The hidden machines as stored. */
export function readRetiredMachines(value: unknown): MachineId[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: MachineId[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_RETIRED_MACHINES) break;
  }
  return out;
}

/** The physical log sources a machine reports, per agent. */
function authenticatedSources(machine: Pick<Machine, "usage">): Map<string, string> {
  const sources = new Map<string, string>();
  const raw = machine.usage?.sources;
  if (!raw || typeof raw !== "object") return sources;
  for (const [runtime, id] of Object.entries(raw)) {
    if (isUsageLogSourceId(id)) sources.set(runtime, id);
  }
  return sources;
}

/**
 * Offline machines that came back under another id, with that id. Every log source of the offline one has to be the online
 * one's for the same agent.
 */
export function supersededMachines(machines: readonly Machine[]): Map<MachineId, MachineId> {
  const onlineSources = machines
    .filter(m => m.online && !m.presenceUnknown)
    .map(m => ({ machine: m, sources: authenticatedSources(m) }))
    .filter(entry => entry.sources.size > 0);

  const superseded = new Map<MachineId, MachineId>();
  if (onlineSources.length === 0) return superseded;

  for (const candidate of machines) {
    if (candidate.online || candidate.presenceUnknown) continue;
    const offlineSrc = authenticatedSources(candidate);
    if (offlineSrc.size === 0) continue;

    let bestOnline: { machine: Machine; total: number } | null = null;
    for (const online of onlineSources) {
      if (online.machine.id === candidate.id) continue;
      let allMatch = true;
      for (const [rt, srcId] of offlineSrc) {
        if (online.sources.get(rt) !== srcId) {
          allMatch = false;
          break;
        }
      }
      if (!allMatch) continue;
      const rank = { machine: online.machine, total: online.sources.size };
      if (!bestOnline || rank.total > bestOnline.total ||
          (rank.total === bestOnline.total && rank.machine.id.localeCompare(bestOnline.machine.id) < 0)) {
        bestOnline = rank;
      }
    }
    if (bestOnline) superseded.set(candidate.id, bestOnline.machine.id);
  }
  return superseded;
}

/** A hidden machine that is online shows again at once. One whose presence is unknown stays hidden. */
export function isMachineRetired(
  machine: Pick<Machine, "id" | "online" | "presenceUnknown">,
  retiredIds: ReadonlySet<MachineId>,
): boolean {
  return (!machine.online || machine.presenceUnknown === true) && retiredIds.has(machine.id);
}

/** An id without its prefix. */
function strippedIdBody(id: string): string {
  const stripped = id.replace(/^dev_/i, "").replace(/[^a-zA-Z0-9]/g, "");
  return stripped || id;
}

/** The shortest endings, of at least 4 characters, that tell these ids apart. */
function distinguishingTags(ids: readonly string[]): Map<string, string> {
  const bodies = new Map(ids.map(id => [id, strippedIdBody(id)]));
  const maxLen = Math.max(4, ...[...bodies.values()].map(s => s.length));
  for (let len = 4; len <= maxLen; len++) {
    const tags = new Map<string, string>();
    const seen = new Set<string>();
    let unique = true;
    for (const id of ids) {
      const body = bodies.get(id)!;
      const suffix = (body.length <= len ? body : body.slice(-len)).toLowerCase();
      if (seen.has(suffix)) {
        unique = false;
        break;
      }
      seen.add(suffix);
      tags.set(id, suffix);
    }
    if (unique) return tags;
  }
  return new Map(ids.map((id, i) => [id, `${strippedIdBody(id).slice(-4).toLowerCase()}-${i + 1}`]));
}

/** Adds a short tag to machines that share a name, as in `mac-mini (lvus)`. Other names stay as they are. */
export function disambiguateMachineNames(machines: readonly Machine[]): Machine[] {
  const groups = new Map<string, Machine[]>();
  for (const machine of machines) {
    const base = (machine.rawName ?? machine.name).trim();
    const key = base.toLowerCase();
    if (!key) continue;
    const list = groups.get(key) ?? [];
    list.push(machine);
    groups.set(key, list);
  }
  const renamed = new Map<MachineId, { display: string; raw: string }>();
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    const tags = distinguishingTags(list.map(m => m.id));
    for (const machine of list) {
      const raw = (machine.rawName ?? machine.name).trim();
      const tag = tags.get(machine.id);
      if (tag) renamed.set(machine.id, { display: `${raw} (${tag})`, raw });
    }
  }
  if (renamed.size === 0) return [...machines];
  return machines.map(machine => {
    const change = renamed.get(machine.id);
    if (!change) return machine;
    return { ...machine, name: change.display, rawName: change.raw };
  });
}

/** Splits the machines of an account. Those in use are told apart only from each other, so that hiding a duplicate gives the other one its plain name back. */
export function partitionMachines(
  machines: readonly Machine[],
  retiredIds: ReadonlySet<MachineId>,
): PartitionedMachines {
  const supersededBy = supersededMachines(machines);

  const rawActive: Machine[] = [];
  const rawInactive: { raw: Machine; reason: "superseded" | "retired" | "left"; byId?: MachineId }[] = [];

  for (const raw of machines) {
    const supersedingId = supersededBy.get(raw.id);
    if (supersedingId) {
      rawInactive.push({ raw, reason: "superseded", byId: supersedingId });
      continue;
    }
    if (raw.leftAccount && (!raw.online || raw.presenceUnknown)) {
      rawInactive.push({ raw, reason: "left" });
      continue;
    }
    if (isMachineRetired(raw, retiredIds)) {
      rawInactive.push({ raw, reason: "retired" });
      continue;
    }
    rawActive.push(raw);
  }

  const active = disambiguateMachineNames(rawActive);
  const byIdActive = new Map(active.map(m => [m.id, m]));

  const allCollided = disambiguateMachineNames(machines);
  const byIdCollided = new Map(allCollided.map(m => [m.id, m]));

  const inactive: InactiveMachine[] = [];
  for (const entry of rawInactive) {
    const inactiveMachine = byIdCollided.get(entry.raw.id) ?? entry.raw;
    if (entry.reason === "superseded" && entry.byId) {
      const target = byIdActive.get(entry.byId);
      if (target) {
        inactive.push({ machine: inactiveMachine, reason: "superseded", by: target });
        continue;
      }
    }
    inactive.push({ machine: inactiveMachine, reason: entry.reason === "left" ? "left" : "retired" });
  }

  const all = machines.map(raw => byIdActive.get(raw.id) ?? byIdCollided.get(raw.id) ?? raw);

  return { active, inactive, all };
}
