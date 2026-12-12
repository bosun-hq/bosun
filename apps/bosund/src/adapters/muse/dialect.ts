// Muse Code CLI (`muse acp`, ACP v1) dialect of the generic managed-ACP adapter.
// Verified against Muse Code 1.4.28: native `muse acp` server, disables auto-update on launch/probe,
// pins `onRequest` via config option, session resume via `session/resume`, authentication errors use `-32000`.
import type { Env } from "../../config.ts";
import { runtimeEnv, scrubRuntimeLaunchEnv } from "../../runtime-launch-env.ts";
import type { EditEffect, ManagedAcpDialect } from "../managed-acp/dialect.ts";
import { ManagedAcpUnavailable } from "../managed-acp/errors.ts";
import { GENERIC_ACP_SHAPES } from "../managed-acp/generic-shapes.ts";
import {
  STANDARD_CLOSE, STANDARD_IDLE_RELEASE_MS, STANDARD_LOGIN_TTL_MS,
  STANDARD_SESSION_UPDATES, STANDARD_TOOL_CONTENT,
  standardAuthenticationRequired, standardMissingSession, standardNotices,
} from "../managed-acp/standard-dialect.ts";

export function museLaunchEnv(env: Env): Record<string, string> {
  return {
    ...(runtimeEnv(scrubRuntimeLaunchEnv(env)) as Record<string, string>),
    MUSE_NO_AUTO_UPDATE: "1",
  };
}

export const MUSE_DIALECT: ManagedAcpDialect<EditEffect[]> = {
  runtime: "muse",
  displayName: "Muse Code",
  logPrefix: "muse",
  notices: standardNotices("muse"),
  // Never passes `--yolo`, `--disable-approval`, or `--disable-sandbox`.
  launch: {
    argv: ["acp"],
    env: museLaunchEnv,
    logPrefix: "muse acp",
    tempPrefix: "bosun-muse-",
    close: STANDARD_CLOSE,
  },
  nativeMode: "onRequest",
  nativeModePin: { viaConfigOption: true },
  resumeMethod: "session/resume",
  config: { model: "model", effort: "effort", mode: "mode", effortLabel: "reasoning effort" },
  versions: { minimum: "0.0.0", acceptAny: true, revision: 1, clears: [] },
  files: { quarantine: "muse-quarantine.json", catalog: "muse-catalog.json" },
  loginTtlMs: STANDARD_LOGIN_TTL_MS,
  idleReleaseMs: STANDARD_IDLE_RELEASE_MS,
  outcomes: { displayName: "Muse Code", http429UsageLimit: false },
  sessionUpdates: STANDARD_SESSION_UPDATES,
  toolContent: STANDARD_TOOL_CONTENT,
  authenticationRequired: standardAuthenticationRequired,
  missingSession: standardMissingSession,
  shapes: GENERIC_ACP_SHAPES,
  unavailable: failure => new ManagedAcpUnavailable(failure),
};
