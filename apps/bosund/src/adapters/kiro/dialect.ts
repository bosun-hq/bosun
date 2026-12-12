// Kiro CLI (`kiro-cli acp --agent-engine=v3`, ACP v1) dialect of the generic managed-ACP adapter.
// Verified against Kiro CLI V3 ACP docs: resumes via `session/load`, effort option id is `effortLevel`.
import type { Env } from "../../config.ts";
import { runtimeEnv, scrubRuntimeLaunchEnv } from "../../runtime-launch-env.ts";
import type { ManagedAcpDialect } from "../managed-acp/dialect.ts";
import { ManagedAcpUnavailable } from "../managed-acp/errors.ts";
import { GENERIC_ACP_SHAPES } from "../managed-acp/generic-shapes.ts";
import {
  STANDARD_CLOSE, STANDARD_IDLE_RELEASE_MS, STANDARD_LOGIN_TTL_MS,
  STANDARD_SESSION_UPDATES, STANDARD_TOOL_CONTENT,
  standardAuthenticationRequired, standardMissingSession, standardNotices,
} from "../managed-acp/standard-dialect.ts";

export function kiroLaunchEnv(env: Env): Record<string, string> {
  return runtimeEnv(scrubRuntimeLaunchEnv(env)) as Record<string, string>;
}

export const KIRO_DIALECT: ManagedAcpDialect<never> = {
  runtime: "kiro",
  displayName: "Kiro",
  logPrefix: "kiro",
  notices: standardNotices("kiro"),
  // Explicitly starts V3 ACP harness; never passes `--trust-all-tools` or `--trust-tools`.
  launch: {
    argv: ["acp", "--agent-engine=v3"],
    env: kiroLaunchEnv,
    logPrefix: "kiro-cli acp",
    tempPrefix: "bosun-kiro-",
    close: STANDARD_CLOSE,
  },
  resumeMethod: "session/load",
  config: { model: "model", effort: "effortLevel", mode: "mode", effortLabel: "effort level" },
  versions: { minimum: "0.0.0", acceptAny: true, revision: 1, clears: [] },
  files: { quarantine: "kiro-quarantine.json", catalog: "kiro-catalog.json" },
  loginTtlMs: STANDARD_LOGIN_TTL_MS,
  idleReleaseMs: STANDARD_IDLE_RELEASE_MS,
  outcomes: { displayName: "Kiro", http429UsageLimit: false },
  sessionUpdates: STANDARD_SESSION_UPDATES,
  toolContent: STANDARD_TOOL_CONTENT,
  authenticationRequired: standardAuthenticationRequired,
  missingSession: standardMissingSession,
  shapes: GENERIC_ACP_SHAPES,
  unavailable: failure => new ManagedAcpUnavailable(failure),
};
