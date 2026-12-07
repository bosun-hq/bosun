// The one switch for native execution profiles (protocol §§5.3, 10.5, 11.5).

/**
 * Whether this build enforces native execution profiles. While it is off, the writer accepts, stores and publishes
 * exactly what earlier releases did: no profile is parsed, recorded, advertised or required, and state that needs a
 * profile-enforcing writer is refused.
 */
export const NATIVE_PROFILE_ENFORCEMENT = true;

let enforcement = NATIVE_PROFILE_ENFORCEMENT;

export function profilesEnforced(): boolean {
  return enforcement;
}

/** Replace the build setting for this process. Takes effect for stores, daemons and commands created afterwards. */
export function setProfileEnforcement(on: boolean): void {
  enforcement = on;
}
