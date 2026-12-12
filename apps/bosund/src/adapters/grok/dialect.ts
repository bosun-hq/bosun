// Grok Build CLI (`grok agent --no-leader stdio`, ACP v1) dialect of the generic managed-ACP adapter.
// Verified against @xai-official/grok v1.0.106: version reported in `initialize._meta.agentVersion`,
// session resume via `session/resume`, authentication errors use `-32000`.
import type { Env } from "../../config.ts";
import { runtimeEnv, scrubRuntimeLaunchEnv } from "../../runtime-launch-env.ts";
import { object } from "../acp/peer.ts";
import type { ManagedAcpDialect } from "../managed-acp/dialect.ts";
import { ManagedAcpUnavailable } from "../managed-acp/errors.ts";
import { GENERIC_ACP_SHAPES } from "../managed-acp/generic-shapes.ts";
import {
  STANDARD_CLOSE, STANDARD_IDLE_RELEASE_MS, STANDARD_LOGIN_TTL_MS,
  STANDARD_SESSION_UPDATES, STANDARD_TOOL_CONTENT,
  standardAuthenticationRequired, standardMissingSession, standardNotices,
} from "../managed-acp/standard-dialect.ts";

export function grokLaunchEnv(env: Env): Record<string, string> {
  return runtimeEnv(scrubRuntimeLaunchEnv(env)) as Record<string, string>;
}

export const GROK_DIALECT: ManagedAcpDialect<never> = {
  runtime: "grok",
  displayName: "Grok",
  logPrefix: "grok",
  notices: standardNotices("grok"),
  // Never passes `--always-approve`. `--no-leader` isolates each Bosun thread process.
  launch: {
    argv: ["agent", "--no-leader", "stdio"],
    env: grokLaunchEnv,
    logPrefix: "grok agent stdio",
    tempPrefix: "bosun-grok-",
    close: STANDARD_CLOSE,
  },
  resumeMethod: "session/resume",
  config: { model: "model", effort: "effort", mode: "mode", effortLabel: "reasoning effort" },
  versions: {
    minimum: "0.0.0",
    acceptAny: true,
    extractFromInit: initialized => {
      const fromInfo = object(initialized.agentInfo).version;
      if (typeof fromInfo === "string" && fromInfo) return fromInfo;
      const fromMeta = object(initialized._meta).agentVersion;
      return typeof fromMeta === "string" && fromMeta ? fromMeta : null;
    },
    revision: 1,
    clears: [],
  },
  files: { quarantine: "grok-quarantine.json", catalog: "grok-catalog.json" },
  loginTtlMs: STANDARD_LOGIN_TTL_MS,
  idleReleaseMs: STANDARD_IDLE_RELEASE_MS,
  outcomes: { displayName: "Grok", http429UsageLimit: false },
  sessionUpdates: STANDARD_SESSION_UPDATES,
  toolContent: STANDARD_TOOL_CONTENT,
  authenticationRequired: standardAuthenticationRequired,
  missingSession: standardMissingSession,
  shapes: GENERIC_ACP_SHAPES,
  unavailable: failure => new ManagedAcpUnavailable(failure),
};
