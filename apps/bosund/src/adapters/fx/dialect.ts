// fx CLI (`fx acp --permission-mode ask`, ACP v1) dialect of the generic managed-ACP adapter.
// Verified against fx v0.0.20: forces `mode` = `"ask"` via `session/set_config_option` on every open/resume
// so saved defaults cannot override approval-required mode; session resume via `session/resume`.
import type { Env } from "../../config.ts";
import { runtimeEnv, scrubRuntimeLaunchEnv } from "../../runtime-launch-env.ts";
import { AcpRpcError } from "../acp/peer.ts";
import type { EditEffect, ManagedAcpDialect } from "../managed-acp/dialect.ts";
import { ManagedAcpUnavailable } from "../managed-acp/errors.ts";
import { GENERIC_ACP_SHAPES } from "../managed-acp/generic-shapes.ts";
import {
  STANDARD_CLOSE, STANDARD_IDLE_RELEASE_MS, STANDARD_LOGIN_TTL_MS,
  STANDARD_SESSION_UPDATES, STANDARD_TOOL_CONTENT,
  standardAuthenticationRequired, standardMissingSession, standardNotices,
} from "../managed-acp/standard-dialect.ts";

export function fxLaunchEnv(env: Env): Record<string, string> {
  return runtimeEnv(scrubRuntimeLaunchEnv(env)) as Record<string, string>;
}

const FX_AUTH_MESSAGE = /fx login|AI_GATEWAY_API_KEY|authentication|credential/i;

function fxAuthenticationRequired(error: unknown): boolean {
  if (standardAuthenticationRequired(error)) return true;
  return error instanceof AcpRpcError && error.code === -32600 && typeof error.detail === "string" && FX_AUTH_MESSAGE.test(error.detail);
}

export const FX_DIALECT: ManagedAcpDialect<EditEffect[]> = {
  runtime: "fx",
  displayName: "fx",
  logPrefix: "fx",
  notices: standardNotices("fx"),
  // Always pins `--permission-mode ask`; never passes `--full-access`, `--auto`, or `--yolo`.
  launch: {
    argv: ["acp", "--permission-mode", "ask"],
    env: fxLaunchEnv,
    logPrefix: "fx acp",
    tempPrefix: "bosun-fx-",
    close: STANDARD_CLOSE,
  },
  nativeMode: "ask",
  nativeModePin: { forceOnOpen: true, viaConfigOption: true },
  resumeMethod: "session/resume",
  config: { model: "model", effort: "effort", mode: "mode", effortLabel: "reasoning effort" },
  versions: { minimum: "0.0.0", acceptAny: true, revision: 1, clears: [] },
  files: { quarantine: "fx-quarantine.json", catalog: "fx-catalog.json" },
  loginTtlMs: STANDARD_LOGIN_TTL_MS,
  idleReleaseMs: STANDARD_IDLE_RELEASE_MS,
  outcomes: { displayName: "fx", http429UsageLimit: false },
  sessionUpdates: STANDARD_SESSION_UPDATES,
  toolContent: STANDARD_TOOL_CONTENT,
  authenticationRequired: fxAuthenticationRequired,
  missingSession: standardMissingSession,
  shapes: GENERIC_ACP_SHAPES,
  unavailable: failure => new ManagedAcpUnavailable(failure),
};
