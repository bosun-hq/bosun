// Verified physical-source supersession, safe reversible offline device retirement,
// and honest same-name host disambiguation.
//
// Strictly pure TypeScript (zero NSH imports) so Bun tests verify every boundary directly:
// - NEVER merges hosts by name, hostname, path, or counter pattern.
// - Automatic supersession requires matching authenticated `logsrc_*` source IDs between an
//   offline duplicate and an online device (covering every authenticated runtime source on the
//   offline device, with zero conflicts).
// - Reversible retirement only hides OFFLINE enrollments; if a retired device returns online,
//   it surfaces immediately so an active daemon is never silently hidden.
// - Separate same-name hosts remain distinct and receive a compact non-`dev_` suffix only
//   when two or more machines share the exact same display name.
import { isUsageLogSourceId } from "@bosun/identity";
import type { Machine, MachineId } from "./types";

const MAX_RETIRED_MACHINES = 200;

export type InactiveMachineReason =
  | { reason: "superseded"; by: Machine }
  | { reason: "retired" };

export type InactiveMachine = { machine: Machine } & InactiveMachineReason;

export type PartitionedMachines = {
  /** Active non-superseded, non-retired-offline machines (with same-name disambiguation). */
  active: Machine[];
  /** Superseded or user-retired offline machines, inspectable and restorable in Settings. */
  inactive: InactiveMachine[];
  /** Full roster with same-name disambiguation preserved across all machines (for Usage History & lookups). */
  all: Machine[];
  /** Map of offline machineId -> superseding online machineId (authenticated `logsrc_*` proof only). */
  supersededBy: ReadonlyMap<MachineId, MachineId>;
};

/** Validates and deduplicates persisted retired machine IDs. */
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

/** Extracts validated authenticated physical log source IDs (`logsrc_*`) per runtime. */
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
 * Finds offline machines whose physical log sources are cryptographically proven to be superseded
 * by an online machine in the same roster (`usage.sources` authenticated `logsrc_*` equality).
 *
 * Rules:
 * - Only considers an offline machine (`!online && !presenceUnknown`) against an online machine
 *   (`online && !presenceUnknown`) with a different `id`.
 * - The offline machine MUST publish at least 1 valid `logsrc_*`, and EVERY valid `logsrc_*` it
 *   publishes must match the exact same `logsrc_*` on the candidate online machine for that runtime.
 * - Never matches by machine name, hostname, SSH host, home directory, or token counts.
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

    // Require every authenticated runtime source on the offline machine to match the same online device.
    let bestOnline: { machine: Machine; overlap: number; total: number } | null = null;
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
      const rank = { machine: online.machine, overlap: offlineSrc.size, total: online.sources.size };
      if (!bestOnline || rank.total > bestOnline.total ||
          (rank.total === bestOnline.total && rank.machine.id.localeCompare(bestOnline.machine.id) < 0)) {
        bestOnline = rank;
      }
    }
    if (bestOnline) superseded.set(candidate.id, bestOnline.machine.id);
  }
  return superseded;
}

/**
 * True when a user-retired machine should currently be hidden from active operational surfaces.
 * Safety invariant: a retired device that is confirmed online (`online && !presenceUnknown`)
 * surfaces immediately so an active daemon is never silently swallowed; when `presenceUnknown`
 * is true, the retired flag is preserved without ever rewriting `presenceUnknown` into offline.
 */
export function isMachineRetired(
  machine: Pick<Machine, "id" | "online" | "presenceUnknown">,
  retiredIds: ReadonlySet<MachineId>,
): boolean {
  return (!machine.online || machine.presenceUnknown === true) && retiredIds.has(machine.id);
}

/** Strips any opaque `dev_` prefix and produces a compact distinguishing suffix without revealing a raw device ID. */
function strippedIdBody(id: string): string {
  const stripped = id.replace(/^dev_/i, "").replace(/[^a-zA-Z0-9]/g, "");
  return stripped || id;
}

/** Computes minimal unique short suffixes (at least 4 chars) for a colliding same-name group. */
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

/**
 * Disambiguates distinct machines that share the exact same display name without merging them.
 * - Unique names are returned completely unchanged (zero visual noise).
 * - Colliding names receive a compact distinguishing suffix (e.g. `demo-Mac-mini.local (lvus)`),
 *   never printing a raw `dev_` ID, while preserving original `rawName` for rename dialogs.
 */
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

/**
 * Partitions raw machines into active operational machines vs inactive (verified-superseded or
 * user-retired offline) enrollments:
 * - Active machines are disambiguated ONLY against other active machines, so retiring/superseding
 *   a duplicate restores the surviving active host's single canonical name everywhere (`active`,
 *   `all`, `store.machine(id)`, `store.machineLabel(id)`, and `superseded.by`).
 * - Genuine active same-name hosts still receive distinct compact suffixes in both `active` and `all`.
 * - Inactive machines preserve distinguishing suffixes whenever they share a base name with any
 *   other machine in the full roster (so historical views remain unambiguous).
 */
export function partitionMachines(
  machines: readonly Machine[],
  retiredIds: ReadonlySet<MachineId>,
): PartitionedMachines {
  const supersededBy = supersededMachines(machines);

  const rawActive: Machine[] = [];
  const rawInactive: { raw: Machine; reason: "superseded" | "retired"; byId?: MachineId }[] = [];

  for (const raw of machines) {
    const supersedingId = supersededBy.get(raw.id);
    if (supersedingId) {
      rawInactive.push({ raw, reason: "superseded", byId: supersedingId });
      continue;
    }
    if (isMachineRetired(raw, retiredIds)) {
      rawInactive.push({ raw, reason: "retired" });
      continue;
    }
    rawActive.push(raw);
  }

  // Canonicalize active machine names among active machines alone.
  const active = disambiguateMachineNames(rawActive);
  const byIdActive = new Map(active.map(m => [m.id, m]));

  // Disambiguate across the full roster ONLY to give inactive history entries distinct suffixes
  // when they collide with an active or another inactive host.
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
    inactive.push({ machine: inactiveMachine, reason: "retired" });
  }

  // Active IDs in `all` carry the exact canonical active Machine entry so `store.machine(id)` and
  // `store.machineLabel(id)` agree with `store.machines()` across quota, tasks, and sidebar.
  const all = machines.map(raw => byIdActive.get(raw.id) ?? byIdCollided.get(raw.id) ?? raw);

  return { active, inactive, all, supersededBy };
}
