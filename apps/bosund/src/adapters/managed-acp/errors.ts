// The error of a managed ACP open refused before any session call. Kept apart so a dialect can name its own subclass
// without importing the adapter.
import type { Failure } from "../types.ts";

/** An open refused before any session call, with the failure the writer reports. */
export class ManagedAcpUnavailable extends Error {
  constructor(readonly failure: Failure) {
    super(failure.message);
    this.name = "ManagedAcpUnavailable";
  }
}
