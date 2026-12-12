// OpenCode CLI (`opencode acp`, ACP v1) dialect of the generic managed-ACP adapter.
// Verified live against opencode v2.2.0: nativeMode `"build"`, configOptions `model`, `effort`, `mode`,
// session resume via `session/resume`, and `OPENCODE_CONFIG_CONTENT` `{"permission":"ask"}` to route tool approvals to Bosun.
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

/** Launch environment: scrubbed login shell env with `permission: "ask"` merged into `OPENCODE_CONFIG_CONTENT`. */
export function opencodeLaunchEnv(env: Env): Record<string, string> {
  const base = runtimeEnv(scrubRuntimeLaunchEnv(env)) as Record<string, string>;
  let merged: Record<string, unknown> = { permission: "ask" };
  if (typeof base.OPENCODE_CONFIG_CONTENT === "string" && base.OPENCODE_CONFIG_CONTENT.trim()) {
    try {
      const parsed = JSON.parse(base.OPENCODE_CONFIG_CONTENT);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        merged = { ...(parsed as Record<string, unknown>), permission: "ask" };
      }
    } catch { /* Replace invalid inline config with ask policy. */ }
  }
  return { ...base, OPENCODE_CONFIG_CONTENT: JSON.stringify(merged) };
}

export const OPENCODE_DIALECT: ManagedAcpDialect<never> = {
  runtime: "opencode",
  displayName: "OpenCode",
  logPrefix: "opencode",
  notices: standardNotices("opencode"),
  // Never passes `--auto`.
  launch: {
    argv: ["acp"],
    env: opencodeLaunchEnv,
    logPrefix: "opencode acp",
    tempPrefix: "bosun-opencode-",
    close: STANDARD_CLOSE,
  },
  nativeMode: "build",
  resumeMethod: "session/resume",
  config: { model: "model", effort: "effort", mode: "mode", effortLabel: "effort" },
  versions: { minimum: "0.0.0", acceptAny: true, revision: 1, clears: [] },
  files: { quarantine: "opencode-quarantine.json", catalog: "opencode-catalog.json" },
  loginTtlMs: STANDARD_LOGIN_TTL_MS,
  idleReleaseMs: STANDARD_IDLE_RELEASE_MS,
  outcomes: { displayName: "OpenCode", http429UsageLimit: false },
  sessionUpdates: STANDARD_SESSION_UPDATES,
  toolContent: STANDARD_TOOL_CONTENT,
  authenticationRequired: standardAuthenticationRequired,
  missingSession: standardMissingSession,
  shapes: GENERIC_ACP_SHAPES,
  unavailable: failure => new ManagedAcpUnavailable(failure),
};
