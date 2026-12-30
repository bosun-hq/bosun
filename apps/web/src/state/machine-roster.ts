import { useMemo, useSyncExternalStore } from "react";
import {
  partitionMachines,
  readRetiredMachines,
  replacedMachines,
  type BosunDataSource,
  type InactiveMachine,
  type Machine,
  type MachineId,
  type MachineReplacementMap,
  type PartitionedMachines,
} from "@bosun/client-core";

/** The old machines that the user hid on this device, by account. */
const KEY = "bosun.web.retired-machines.v1";
type RetiredByAccount = Record<string, unknown>;

const listeners = new Set<() => void>();
/** What is stored, or what this visit hid when the browser refuses to store it. */
let kept: string | null = null;

function stored(): string {
  if (kept !== null) return kept;
  try {
    return window.localStorage.getItem(KEY) ?? "{}";
  } catch {
    return "{}";
  }
}

function parse(text: string): RetiredByAccount {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value as RetiredByAccount : {};
  } catch {
    return {};
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

const accountOf = (source: BosunDataSource): string => source.accountId ?? source.mode;

function change(source: BosunDataSource, edit: (ids: MachineId[]) => MachineId[]): void {
  const all = parse(stored());
  const account = accountOf(source);
  const text = JSON.stringify({ ...all, [account]: edit(readRetiredMachines(all[account])) });
  try {
    window.localStorage.setItem(KEY, text);
    kept = null;
  } catch {
    kept = text;
  }
  for (const listener of listeners) listener();
}

const NONE: MachineReplacementMap = new Map();
export const replacementsOf = (source: BosunDataSource): MachineReplacementMap => source.machineReplacements?.() ?? NONE;
export const hiddenMachines = (source: BosunDataSource, text = stored()): ReadonlySet<MachineId> =>
  new Set(readRetiredMachines(parse(text)[accountOf(source)]));

function partition(source: BosunDataSource, text: string): PartitionedMachines {
  return partitionMachines(source.machines(), hiddenMachines(source, text), replacementsOf(source));
}

/** The machines to offer or count: without the old ones that are hidden or came back under another id. */
export function machinesInUse(source: BosunDataSource): Machine[] {
  return partition(source, stored()).active;
}

/** What the lists of machines call this one: two that share a name have a tag. */
export const listedName = (source: BosunDataSource, id: MachineId): string | undefined => partition(source, stored()).all.find(m => m.id === id)?.name;

/** The current machine that took over from this old enrollment, if one did. */
export const replacedBy = (source: BosunDataSource, id: MachineId): Machine | undefined => replacedMachines(partition(source, stored())).get(id);

export interface MachineRoster extends PartitionedMachines {
  inactiveOf: (id: MachineId | undefined) => InactiveMachine | undefined;
  /** The current machine of each old enrollment. */
  replaced: ReadonlyMap<MachineId, Machine>;
  hide: (id: MachineId) => void;
  restore: (id: MachineId) => void;
}

export function useMachineRoster(source: BosunDataSource): MachineRoster {
  const text = useSyncExternalStore(subscribe, stored);
  const actions = useMemo(() => ({
    // The newest first: the oldest fall out of a full list.
    hide: (id: MachineId) => change(source, ids => [id, ...ids.filter(other => other !== id)]),
    restore: (id: MachineId) => change(source, ids => ids.filter(other => other !== id)),
  }), [source]);
  const roster = partition(source, text);
  return { ...roster, ...actions, replaced: replacedMachines(roster), inactiveOf: id => roster.inactive.find(entry => entry.machine.id === id) };
}

/** What a list says next to an old machine. */
export const inactiveLabel = (entry: InactiveMachine): string =>
  entry.reason === "superseded" ? "已合并" : entry.reason === "left" ? "已退出账号" : entry.machine.presenceUnknown ? "状态未知 · 已停用" : "已停用";

/** Its name in a list that also has machines in use. */
export const oldMachineName = (entry: InactiveMachine): string =>
  `${entry.machine.name}（${entry.reason === "superseded" ? "已合并" : entry.reason === "left" ? "已退出账号" : "已停用"}）`;
