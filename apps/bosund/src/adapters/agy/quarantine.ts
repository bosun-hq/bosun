// The writer's quarantine of Antigravity CLI versions (protocol §10.5): the managed-ACP quarantine with agy's mediation
// revision. Its file is `agy-quarantine.json` in the runtime cache, whose records name only a version: the runtime is
// implicit in the file.
import { ManagedAcpQuarantine } from "../managed-acp/quarantine.ts";
import { AGY_MEDIATION_REVISION } from "./versions.ts";

export { QUARANTINE_RETRY_MS, type QuarantineRecord, type QuarantineState } from "../managed-acp/quarantine.ts";

type Options = ConstructorParameters<typeof ManagedAcpQuarantine>[0];

export class AgyQuarantine extends ManagedAcpQuarantine {
  constructor(options: Omit<Options, "revision" | "logPrefix">) {
    super({ ...options, revision: AGY_MEDIATION_REVISION, logPrefix: "agy" });
  }
}
