// The sidebar's project group header as data (Main.png): the project name on its own line, and under it the
// machine the project lives on, with its presence. Pure and free of UI imports, so the root `bun test` covers it
// (tests/client-scratch/sidebar-machines.test.ts). The machine text never joins the name: a name only truncates
// by the sidebar's own width.
import { machineName } from "../data/machine-name";
import type { Machine } from "../data/types";

export type GroupPresence = "online" | "offline" | "unknown";

export type GroupHeader = {
  /** The project's name, exactly as grouped. */
  name: string;
  /** The machine's name from the inventory; 另一台机器 while the inventory has none, never the raw id. */
  machine: string;
  presence: GroupPresence;
  /** The whole second line: the machine, then ` · 离线` for a machine known to be offline. */
  machineLine: string;
  /** The accessibility label of the header: project, machine and presence in words (the dot alone says it to the eye). */
  label: string;
};

type Presence = Pick<Machine, "name" | "online" | "presenceUnknown">;

/** Online is a fact only when presence is known: a live directory without relay presence, or a machine the
 * inventory does not list, is neither online nor offline. */
export function groupPresence(machine: Pick<Machine, "online" | "presenceUnknown"> | null | undefined): GroupPresence {
  if (!machine || machine.presenceUnknown) return "unknown";
  return machine.online ? "online" : "offline";
}

/** Presence in words, as the details card and the thread view say it. */
export const PRESENCE_TEXT: Record<GroupPresence, string> = { online: "在线", offline: "离线", unknown: "在线状态未知" };

/** `Mac mini · 在线`: the machine and its presence in full, for the hover card (Desktop-Navigation) and the accessibility label. */
export function machineStatus(machine: Presence | null | undefined, machineId: string): string {
  return `${machineName(machine, machineId)} · ${PRESENCE_TEXT[groupPresence(machine)]}`;
}

export function groupHeader(group: { name: string; machineId: string }, machine: Presence | null | undefined): GroupHeader {
  const presence = groupPresence(machine);
  const name = machineName(machine, group.machineId);
  return {
    name: group.name, machine: name, presence, machineLine: presence === "offline" ? `${name} · 离线` : name,
    label: `${group.name}，${name}，${PRESENCE_TEXT[presence]}`,
  };
}