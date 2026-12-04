// "Is this machine THIS computer?" (the folder reveal icon, #605). Pure: no UI or native imports.
//
// The relay inventory has no "this device" marker: a machine row carries its device id (`machines[].id`, the id the
// signed device list gives the machine) and its name, nothing says which one is the computer the client runs on, and
// the protocol must not grow one (the relay learns nothing about where a client runs). The only authority for "this
// computer" is the local bosund: the desktop bridge checks its state directory against its live private socket
// before returning the machine's ID and any legacy ID. The editor targets and reveal icon use the same decision.

/** What the desktop bridge's `editor.discover()` reports about the local bosund. */
export type LocalHost = {
  /** The current ID confirmed by the live local daemon. */
  machineId: string | null;
  /** The old placeholder id from `config.json`, which bosund still accepts on its socket. */
  legacyMachineId?: string | null | undefined;
};

const usable = (id: unknown): id is string => typeof id === "string" && id.length > 0;

/** The id to give bosund for a machine, when that machine is this computer: the id bosund answers to, else undefined.
 * Never guesses: an unknown host (no bosund, an older bosund without `editor-machine-id`) is not this device. */
export function localIdFor(host: LocalHost | null | undefined, machineId: string): string | null {
  if (!host || !hostKnown(host) || !usable(machineId)) return null;
  // The legacy id only ever names a thread written under the old placeholder; the current id is the file's.
  if (usable(host.legacyMachineId) && machineId === host.legacyMachineId) return host.legacyMachineId;
  return machineId === host.machineId ? host.machineId : null;
}

/** Whether the local bosund has reported its current machine ID. */
export function hostKnown(host: LocalHost | null | undefined): boolean {
  return !!host && usable(host.machineId) && host.machineId !== host.legacyMachineId;
}

/** How long to wait before asking the local bosund again while its ID is still unknown. */
export function hostPollDelay(attempt: number): number {
  return Math.min(10_000, 5_000 * 2 ** Math.max(0, Math.min(attempt, 8)));
}
