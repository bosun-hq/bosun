// Grok Build CLI (`grok agent --no-leader stdio`, ACP v1) dialect of the generic managed-ACP adapter.
// Verified against @xai-official/grok v1.0.106: version reported in `initialize._meta.agentVersion`,
// non-interactive auth selection (`xai.api_key` or `cached_token`), rate-limit code `-32003`,
// session resume via `session/resume`.
import type { Env } from "../../config.ts";
import { runtimeEnv, scrubRuntimeLaunchEnv } from "../../runtime-launch-env.ts";
import { object } from "../acp/peer.ts";
import type { EditEffect, ManagedAcpDialect } from "../managed-acp/dialect.ts";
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

/** Prefer non-interactive API key when present in launch env, else cached token; never trigger interactive login. */
export function selectGrokAuthMethod(advertised: readonly string[], env: Env): string | undefined {
  if (env.XAI_API_KEY?.trim() && advertised.includes("xai.api_key")) return "xai.api_key";
  if (advertised.includes("cached_token")) return "cached_token";
  return undefined;
}

export const GROK_DIALECT: ManagedAcpDialect<EditEffect[]> = {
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
  authenticate: { selectMethod: selectGrokAuthMethod },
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
  outcomes: { displayName: "Grok", http429UsageLimit: true, rateLimitCodes: [-32003] },
  sessionUpdates: STANDARD_SESSION_UPDATES,
  toolContent: STANDARD_TOOL_CONTENT,
  authenticationRequired: standardAuthenticationRequired,
  missingSession: standardMissingSession,
  shapes: GENERIC_ACP_SHAPES,
  unavailable: failure => new ManagedAcpUnavailable(failure),
};
