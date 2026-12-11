// The one switch for thread fork (protocol, *Thread fork*).

/**
 * Whether this build forks threads. While it is off, the writer refuses both fork commands, creates neither fork fence
 * table, does not know their names (a store that holds one is refused) and does not advertise `threadFork`.
 */
export const THREAD_FORK_ENABLED = false;

let enabled = THREAD_FORK_ENABLED;

export function threadForkEnabled(): boolean {
  return enabled;
}

/** Replace the build setting for this process. Takes effect for stores and daemons created afterwards. */
export function setThreadForkEnabled(on: boolean): void {
  enabled = on;
}
