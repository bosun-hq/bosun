// Cursor Agent CLI (`cursor-agent --disable-auto-update acp`, ACP v1) dialect of the generic managed-ACP adapter.
// Never invokes `authenticate` (which opens a browser and blocks when signed out); resumes via `session/load`.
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

export function cursorLaunchEnv(env: Env): Record<string, string> {
  return runtimeEnv(scrubRuntimeLaunchEnv(env)) as Record<string, string>;
}

export const CURSOR_DIALECT: ManagedAcpDialect<EditEffect[]> = {
  runtime: "cursor",
  displayName: "Cursor",
  logPrefix: "cursor",
  notices: standardNotices("cursor"),
  // Disables background self-update; never passes `-f`, `--force`, `--yolo`, or `--approve-mcps`.
  launch: {
    argv: ["--disable-auto-update", "acp"],
    env: cursorLaunchEnv,
    logPrefix: "cursor-agent acp",
    tempPrefix: "bosun-cursor-",
    close: STANDARD_CLOSE,
  },
  resumeMethod: "session/load",
  config: { model: "model", effort: "effort", mode: "mode", effortLabel: "effort" },
  versions: { minimum: "0.0.0", acceptAny: true, revision: 1, clears: [] },
  files: { quarantine: "cursor-quarantine.json", catalog: "cursor-catalog.json" },
  loginTtlMs: STANDARD_LOGIN_TTL_MS,
  idleReleaseMs: STANDARD_IDLE_RELEASE_MS,
  outcomes: { displayName: "Cursor", http429UsageLimit: false },
  sessionUpdates: STANDARD_SESSION_UPDATES,
  toolContent: STANDARD_TOOL_CONTENT,
  authenticationRequired: standardAuthenticationRequired,
  missingSession: standardMissingSession,
  shapes: GENERIC_ACP_SHAPES,
  unavailable: failure => new ManagedAcpUnavailable(failure),
};
