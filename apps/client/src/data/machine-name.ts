// What a machine is called wherever a person reads it (notifications, rows, banners, tooltips). The signed inventory names a
// machine; until it does (and for a machine the directory does not list) the neutral word below stands in. A raw `dev_…` id is
// never a name. Pure, no UI imports: the root `bun test` covers it (tests/client-names).
import { isOpaqueId } from "./threadTitle";

/** The word for a machine that has no name yet. */
export const UNNAMED_MACHINE = "另一台机器";

/** The stand-in for the `n`th machine (counting from 1) that has no name of its own, so two unnamed machines are told apart without
 * an id: 另一台机器, 另一台机器 2, … The directory counts in the account's own order of machines, which does not change from run to run. */
export const unnamedLabel = (n: number): string => n <= 1 ? UNNAMED_MACHINE : `${UNNAMED_MACHINE} ${n}`;

/** True for the stand-in itself (a field that would be filled with it starts empty instead: it is not a name anybody chose). */
export const isPlaceholderName = (name: string | null | undefined): boolean => new RegExp(`^${UNNAMED_MACHINE}(?: [0-9]+)?$`).test((name ?? "").trim());

/** True when `name` says something a person can read: not blank, not an id, and not the `dev_…` id of the very machine asked
 * about (the directory carries that id as the name until the inventory arrives; a short id such as `dev-vm` that a person chose
 * as a name stays a name). */
export function isMachineName(name: string | null | undefined, id?: string): name is string {
  const text = (name ?? "").trim();
  return text !== "" && !isOpaqueId(text) && !(text === id && /^dev_/.test(text));
}

/** The machine has a name of its own (not the stand-in, not its id): what an account page may show instead of the device's own label. */
export const hasOwnName = (machine: { id: string; name: string; unnamed?: true }): boolean => !machine.unnamed && machine.name !== machine.id && isMachineName(machine.name, machine.id);

/** The machine's name, else 另一台机器, never its id. `machine` is what the directory holds (its `name` is the id until the
 * inventory arrives); `id` is the machine asked about, for a machine that is not in the directory at all. */
export function machineName(machine: { id?: string; name?: string } | null | undefined, id: string | undefined = machine?.id): string {
  return isMachineName(machine?.name, id) ? machine!.name!.trim() : UNNAMED_MACHINE;
}
