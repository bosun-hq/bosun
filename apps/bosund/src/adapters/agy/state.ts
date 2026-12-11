// What every Antigravity CLI process this writer starts shares (protocol §10.5): the managed-ACP shared state with the
// agy dialect — the supported-version gate, the persisted quarantine (`agy-quarantine.json`), the model catalog
// (`agy-catalog.json`) and the cached sign-in check.
import { ManagedAcpState, type ManagedAcpLogin, type ManagedAcpStateOptions, type VersionGate } from "../managed-acp/state.ts";
import { AGY_DIALECT } from "./dialect.ts";

export { AGY_LOGIN_TTL_MS } from "./dialect.ts";

export type AgyLogin = ManagedAcpLogin;
export type AgyStateOptions = ManagedAcpStateOptions;
export type AgyVersionGate = VersionGate;

export class AgyState extends ManagedAcpState {
  constructor(options: AgyStateOptions) {
    super(AGY_DIALECT, options);
  }
}

/** The state a daemon opens at startup. */
export function openAgyState(options: AgyStateOptions): AgyState {
  return new AgyState(options);
}
