// Which machines of an account are in use, and which are old enrollments that the lists leave out. Two rules keep this safe:
// a machine counts as the same one only when both report the same physical log sources or the person said so, never by its
// name or path alone, and a machine that is online is never left out. Once found, a replacement is kept with the settings of
// the account (`docs/protocol.md` §6.1.2), so that a source that goes missing does not bring the old enrollment back.
import { isUsageLogSourceId } from "@bosun/identity";
import { MAX_NOT_REPLACED_BY, type MachineReplacement, type MachineReplacementMap } from "@bosun/identity/machine-replacements";
import type { BosunDataSource, Machine, MachineId } from "../types.ts";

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

/** The machine is known to be online, so work can start on it now. */
export const isReachable = (machine: Pick<Machine, "online" | "presenceUnknown">): boolean =>
  machine.online && machine.presenceUnknown !== true;

/** Known to be offline. Neither this nor `isReachable` holds while the presence is unknown. */
const isAway = (machine: Pick<Machine, "online" | "presenceUnknown">): boolean => !machine.online && machine.presenceUnknown !== true;

/** The machine to show or use when the person named none: this computer if it can be reached, else another that can. */
export function preferredMachine(machines: readonly Machine[]): Machine | undefined {
  return machines.find(m => m.isLocal && isReachable(m)) ?? machines.find(isReachable) ??
    machines.find(m => m.isLocal) ?? machines[0];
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

const NO_REPLACEMENTS: MachineReplacementMap = new Map();

/** How the log sources of two enrollments compare. Ids that were made under different account keys say nothing. */
function compareSources(old: Machine, now: Machine): { shared: number; conflict: boolean } {
  const result = { shared: 0, conflict: false };
  if (old.usageKey !== now.usageKey) return result;
  const theirs = authenticatedSources(now);
  for (const [runtime, id] of authenticatedSources(old)) {
    const other = theirs.get(runtime);
    if (other === id) result.shared += 1;
    else if (other !== undefined) result.conflict = true;
  }
  return result;
}

/** The enrollment in the list that a kept decision leads to, through the ones in between. */
function replacedBy(id: MachineId, byId: ReadonlyMap<MachineId, Machine>, replacements: MachineReplacementMap): Machine | undefined {
  const seen = new Set([id]);
  let found: Machine | undefined;
  for (let next = replacements.get(id)?.by; next && !seen.has(next); next = replacements.get(next)?.by) {
    seen.add(next);
    found = byId.get(next) ?? found;
    // One that is online is in use, whatever was decided about it before.
    if (found?.id === next && isReachable(found)) break;
  }
  return found;
}

/**
 * Offline machines that came back under another id, with that id. Every log source of the offline one has to be the online
 * one's for the same agent.
 */
export function supersededMachines(
  machines: readonly Machine[],
  replacements: MachineReplacementMap = NO_REPLACEMENTS,
): Map<MachineId, MachineId> {
  const superseded = matchedMachines(machines, replacements);
  const byId = new Map(machines.map(m => [m.id, m]));
  for (const old of machines) {
    if (isReachable(old)) continue;
    const kept = replacements.get(old.id);
    const by = replacedBy(old.id, byId, replacements);
    if (by && (kept?.sure || !compareSources(old, by).conflict)) superseded.set(old.id, by.id);
  }
  // A match may lead to one that was itself replaced.
  for (const [old, by] of superseded) {
    const seen = new Set([old]);
    let last = by;
    while (superseded.has(last) && !seen.has(last)) {
      seen.add(last);
      last = superseded.get(last)!;
    }
    if (superseded.has(last)) superseded.delete(old);
    else superseded.set(old, last);
  }
  return superseded;
}

function matchedMachines(machines: readonly Machine[], replacements: MachineReplacementMap): Map<MachineId, MachineId> {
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
      if (online.machine.id === candidate.id || candidate.usageKey !== online.machine.usageKey) continue;
      if (replacements.get(candidate.id)?.not?.includes(online.machine.id)) continue;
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

/** The id of the current machine of each old enrollment that was replaced. */
export const currentMachines = (source: Pick<BosunDataSource, "machines" | "machineReplacements">): Map<MachineId, MachineId> =>
  supersededMachines(source.machines(), source.machineReplacements?.());

/** The current machine of each old enrollment that was replaced. */
export function replacedMachines(roster: Pick<PartitionedMachines, "inactive">): Map<MachineId, Machine> {
  return new Map(roster.inactive.flatMap(entry => (entry.reason === "superseded" ? [[entry.machine.id, entry.by] as const] : [])));
}

/** Changes to the kept decisions, by old enrollment. */
export type ReplacementChanges = Map<MachineId, Pick<MachineReplacement, "by" | "sure" | "not">>;

/**
 * What a connected client has to write down by itself: matches it sees, decisions that lead through a machine that was
 * replaced since, and the end of a decision about a machine that came back online or whose log sources now contradict it.
 */
export function replacementUpdates(machines: readonly Machine[], replacements: MachineReplacementMap): ReplacementChanges {
  const changes: ReplacementChanges = new Map();
  const superseded = supersededMachines(machines, replacements);
  const matched = matchedMachines(machines, replacements);
  const byId = new Map(machines.map(m => [m.id, m]));
  for (const old of machines) {
    const kept = replacements.get(old.id);
    const not = kept?.not && { not: kept.not };
    const by = superseded.get(old.id);
    if (isReachable(old)) {
      if (kept?.by) changes.set(old.id, { by: null, ...not });
    } else if (!isAway(old)) {
      continue;
    } else if (by) {
      if (kept?.by !== by && (kept?.by || matched.has(old.id))) changes.set(old.id, { by, ...(kept?.by && kept.sure && { sure: true as const }), ...not });
    } else if (kept?.by && !kept.sure && replacedBy(old.id, byId, replacements)) {
      changes.set(old.id, { by: null, ...not });
    }
  }
  return changes;
}

export interface ReplacementQuestion { old: Machine; now: Machine }

const plainName = (machine: Machine): string => (machine.rawName ?? machine.name).trim().toLowerCase();

/**
 * Offline machines that may be an earlier enrollment of one that is online, which only the person can tell: they share a
 * name and a system, or some of their log sources.
 */
export function replacementQuestions(
  machines: readonly Machine[],
  replacements: MachineReplacementMap,
  retiredIds: ReadonlySet<MachineId>,
): ReplacementQuestion[] {
  const { active } = partitionMachines(machines, retiredIds, replacements);
  const questions: ReplacementQuestion[] = [];
  for (const old of active) {
    if (!isAway(old)) continue;
    const not = replacements.get(old.id)?.not ?? [];
    let best: { now: Machine; score: number } | undefined;
    for (const now of active) {
      if (now.id === old.id || !isReachable(now) || not.includes(now.id)) continue;
      const { shared } = compareSources(old, now);
      const sameName = plainName(old) !== "" && plainName(old) === plainName(now) && old.os === now.os;
      const score = shared * 2 + (sameName ? 1 : 0);
      if (score > 0 && (!best || score > best.score)) best = { now, score };
    }
    if (best) questions.push({ old, now: best.now });
  }
  return questions;
}

/** `changes` as decisions of this moment, which is later than what they change also when a clock is behind. */
export function stampReplacements(changes: ReplacementChanges, known: MachineReplacementMap, now: number): Map<MachineId, MachineReplacement> {
  return new Map([...changes].map(([old, change]) => [old, { ...change, at: Math.max(now, (known.get(old)?.at ?? 0) + 1) }]));
}

/** The answer to a question, as a change to keep. */
export function answerReplacement(old: MachineId, now: MachineId, same: boolean, replacements: MachineReplacementMap): ReplacementChanges {
  const others = (replacements.get(old)?.not ?? []).filter(id => id !== now);
  const not = same ? others : [now, ...others].slice(0, MAX_NOT_REPLACED_BY);
  return new Map([[old, { by: same ? now : null, ...(same && { sure: true as const }), ...(not.length > 0 && { not }) }]]);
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

/** What an old enrollment of this machine is called. */
export const earlierName = (now: Machine): string => `${now.name}（重装前）`;

/** Splits the machines of an account. Those in use are told apart only from each other, so that hiding a duplicate gives the other one its plain name back. */
export function partitionMachines(
  machines: readonly Machine[],
  retiredIds: ReadonlySet<MachineId>,
  replacements: MachineReplacementMap = NO_REPLACEMENTS,
): PartitionedMachines {
  const supersededBy = supersededMachines(machines, replacements);

  const rawActive: Machine[] = [];
  const rawInactive: { raw: Machine; reason: "superseded" | "retired" | "left"; byId?: MachineId }[] = [];

  for (const raw of machines) {
    const supersedingId = supersededBy.get(raw.id);
    if (supersedingId) {
      rawInactive.push({ raw, reason: "superseded", byId: supersedingId });
      continue;
    }
    if (raw.leftAccount && !isReachable(raw)) {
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
      const target = byIdActive.get(entry.byId) ?? byIdCollided.get(entry.byId);
      if (target) {
        inactive.push({ machine: inactiveMachine, reason: "superseded", by: target });
        continue;
      }
    }
    inactive.push({ machine: inactiveMachine, reason: entry.reason === "left" ? "left" : "retired" });
  }

  // Next to current machines, a tag would make an old enrollment look like another computer.
  const earlier = new Map(inactive.flatMap(entry => (entry.reason === "superseded"
    ? [[entry.machine.id, { ...entry.machine, name: earlierName(entry.by), rawName: entry.machine.rawName ?? entry.machine.name }] as const]
    : [])));
  const all = machines.map(raw => byIdActive.get(raw.id) ?? earlier.get(raw.id) ?? byIdCollided.get(raw.id) ?? raw);

  return { active, inactive, all };
}

export type { MachineReplacement, MachineReplacementMap };
