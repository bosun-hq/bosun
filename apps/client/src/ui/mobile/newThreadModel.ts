// Pure parts of the iPhone new-thread page (Mobile-NewThread) and its project sheet (Mobile-Picker): what each line of
// the sheet says, which runtime names it shows, and which permission modes a new thread may start in. Nothing here
// reads message content; every string comes from names the machine inventory already holds.
import { MODE_RANK, offers, PERMISSION_MODES, type PermissionCaps, type PermissionMode } from "../../data/permissions";
import { newThreadMode } from "../../data/modePicker";
import { runtimeShort } from "../../threadPicker";
import { groupMembers, offlineText, type PickerEntry, type PickerRow } from "../../projects/picker";
import { machineName } from "../../data/machine-name";

export { runtimeShort } from "../../threadPicker";

/** "Claude、DSH": the runtimes a project can start, in the board's list form. */
export const runtimeList = (runtimes: readonly string[]): string => runtimes.map((runtime) => runtimeShort(runtime)).join("、");

const machineNameOf = (entry: PickerEntry) => machineName(entry.machine, entry.project.machineId);

/** The `machine · runtimes` line under a project (online), or `machine 离线 2 小时，上线后发送` (offline: the task waits). */
export function entryLine(entry: PickerEntry): string {
  if (entry.online) return `${machineNameOf(entry)} · ${runtimeList(entry.project.runtimes)}`;
  return `${machineNameOf(entry)} ${offlineText(entry.machine)}，上线后发送`;
}

/** What a machine row of an expanded group says after the machine's name: its path, or that the task waits. */
export function memberDetail(entry: PickerEntry): string | null {
  if (!entry.online) return "离线，上线后发送";
  return entry.project.path ?? null;
}

/** The line under a same-repository group: "同一仓库，2 台机器". */
export const groupLine = (row: Extract<PickerRow, { kind: "group" }>): string =>
  `同一仓库，${new Set(row.entries.map((entry) => entry.project.machineId)).size} 台机器`;

/** A group is dimmed only when none of its machines is online. */
export const groupOnline = (row: Extract<PickerRow, { kind: "group" }>): boolean => groupMembers(row).some((entry) => entry.online);

/** The machine the sheet chips filter by, with the presence dot the board shows. */
export type MachineChip = { id: string | null; label: string; online: boolean | null };

export function machineChips(machines: readonly { id: string; name: string; online: boolean }[]): MachineChip[] {
  return [{ id: null, label: "全部", online: null }, ...machines.map((machine) => ({ id: machine.id, label: machine.name, online: machine.online }))];
}

/** The modes the selector offers a new thread: those the machine advertises that are no wider than the mode a new thread
 * starts in (the contract's 需审批, never above the machine's cap). Permissions only narrow: a new thread never starts
 * wider than the default; widening happens later on the thread page, with its own confirmation. */
export function startModes(caps: PermissionCaps | null): PermissionMode[] {
  const start = newThreadMode(caps);
  if (!start) return [];
  return PERMISSION_MODES.filter((mode) => offers.mode(caps, mode) && MODE_RANK[mode] <= MODE_RANK[start]);
}

/** The mode a new thread starts in: the person's pick when the machine still offers it, else the default. Null without caps. */
export function chosenMode(caps: PermissionCaps | null, requested: PermissionMode | null): PermissionMode | null {
  const start = newThreadMode(caps);
  if (!start) return null;
  return requested && startModes(caps).includes(requested) ? requested : start;
}
