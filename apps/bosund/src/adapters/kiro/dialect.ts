// Kiro CLI (`kiro-cli acp --agent-engine=v3 --auth-method=cli`, ACP v1) dialect of the generic managed-ACP adapter.
// Pins `autopilot` to `"off"` on every session open/resume (V3 sessions start with autopilot on by default),
// normalizes `file://` URI paths in diff tool updates, and resumes via `session/load`.
import { fileURLToPath } from "node:url";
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

export function kiroLaunchEnv(env: Env): Record<string, string> {
  return runtimeEnv(scrubRuntimeLaunchEnv(env)) as Record<string, string>;
}

/** Kiro V3 emits `file://` URIs in `diff.path`; normalize to local filesystem paths before grant/row checks. */
export function normalizeKiroToolUpdate(update: Record<string, unknown>): Record<string, unknown> {
  const content = update.content;
  if (!Array.isArray(content)) return update;
  let changed = false;
  const normalized = content.map(entry => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
    const block = entry as Record<string, unknown>;
    if (block.type !== "diff" || typeof block.path !== "string" || !block.path.startsWith("file:")) return entry;
    try {
      changed = true;
      return { ...block, path: fileURLToPath(block.path) };
    } catch {
      return entry;
    }
  });
  return changed ? { ...update, content: normalized } : update;
}

export const KIRO_DIALECT: ManagedAcpDialect<EditEffect[]> = {
  runtime: "kiro",
  displayName: "Kiro",
  logPrefix: "kiro",
  notices: standardNotices("kiro"),
  // Explicitly requests V3 ACP harness with CLI-managed auth; never passes `--trust-all-tools` or `--trust-tools`.
  launch: {
    argv: ["acp", "--agent-engine=v3", "--auth-method=cli"],
    env: kiroLaunchEnv,
    logPrefix: "kiro-cli acp",
    tempPrefix: "bosun-kiro-",
    close: STANDARD_CLOSE,
  },
  // Kiro V3 sessions start with autopilot `"on"`; pin `"off"` so tool calls route through Bosun approval cards.
  pinConfigOptions: [{ configId: "autopilot", value: "off", forceOnOpen: true, guardDrift: true }],
  resumeMethod: "session/load",
  normalizeToolUpdate: normalizeKiroToolUpdate,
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
