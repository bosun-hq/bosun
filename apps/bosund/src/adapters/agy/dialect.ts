// The Antigravity CLI's dialect of the generic managed-ACP adapter (protocol §10.5): `agy acp` with no other argument,
// its environment, native mode `default`, its configuration option ids, the version rule and quarantine files, its error
// predicates and outcome tables, and the typed shapes of `shapes.ts`. Everything else is `adapters/managed-acp/`.
import { AGY, agyLaunchEnv } from "../../runtimes/agy.ts";
import type { Failure } from "../types.ts";
import type { ManagedAcpDialect } from "../managed-acp/dialect.ts";
import { ManagedAcpUnavailable } from "../managed-acp/errors.ts";
import { AGY_QUESTIONS } from "./questions.ts";
import { AGY_OUTCOMES, AGY_SESSION_UPDATES, AGY_TOOL_CONTENT, authenticationRequired, missingSession } from "./outcome.ts";
import { CARD_ACTION_BYTES, canonicalPath, classify, editEffects, exactFields, sameEdit, type GrantedEdit } from "./shapes.ts";
import { AGY_MEDIATION_REVISION, AGY_MINIMUM_VERSION, AGY_QUARANTINE_CLEARS } from "./versions.ts";

/** Closing ends stdin first; the CLI was observed to exit within about 1.2 s, even with a permission request open. */
export const AGY_CLOSE = { termAfterMs: 2_000, killAfterMs: 2_000 } as const;

/** An idle `agy acp` process holds about 160 MiB; the writer releases it after this long without work. */
export const AGY_IDLE_RELEASE_MS = 10 * 60_000;

/** How long a sign-in check is reused. Each check starts an `agy acp` process of about 160 MiB for a few seconds. */
export const AGY_LOGIN_TTL_MS = 10 * 60_000;

/** An open refused before any session call, with the failure the writer reports. */
export class AgyUnavailable extends ManagedAcpUnavailable {
  constructor(failure: Failure) {
    super(failure);
    this.name = "AgyUnavailable";
  }
}

export const AGY_DIALECT: ManagedAcpDialect<GrantedEdit> = {
  runtime: AGY.id,
  displayName: AGY.name,
  logPrefix: "agy",
  notices: {
    permissionUnavailable: { notice: "agy_permission_unavailable" },
    configChanged: { notice: "agy_config_changed" },
    modeChanged: { notice: "agy_mode_changed" },
    rulesChanged: { notice: "agy_rules_changed" },
    unmediatedAction: { notice: "agy_unmediated_action" },
    quarantined: { notice: "agy_quarantined" },
  },
  // One process serves one thread adapter, never with `--dangerously-skip-permissions`, `--process-per-session`,
  // `--sandbox` or `--add-dir`: nothing but `acp` is ever passed.
  launch: { argv: ["acp"], env: env => agyLaunchEnv(env), logPrefix: "agy acp", tempPrefix: "bosun-agy-", close: AGY_CLOSE },
  nativeMode: "default",
  config: { model: "model", effort: "thought_level", mode: "mode", effortLabel: "thought level" },
  versions: { minimum: AGY_MINIMUM_VERSION, revision: AGY_MEDIATION_REVISION, clears: AGY_QUARANTINE_CLEARS },
  files: { quarantine: "agy-quarantine.json", catalog: "agy-catalog.json" },
  loginTtlMs: AGY_LOGIN_TTL_MS,
  idleReleaseMs: AGY_IDLE_RELEASE_MS,
  outcomes: AGY_OUTCOMES,
  sessionUpdates: AGY_SESSION_UPDATES,
  toolContent: AGY_TOOL_CONTENT,
  authenticationRequired,
  missingSession,
  questions: AGY_QUESTIONS,
  shapes: {
    classify, exactFields, sameEdit, editEffects, canonicalPath, cardActionBytes: CARD_ACTION_BYTES,
    // A command's shell source is its `CommandLine`; it names no directory and runs in the session's.
    commandLine: rawInput => typeof rawInput.CommandLine === "string" ? rawInput.CommandLine : undefined,
  },
  unavailable: failure => new AgyUnavailable(failure),
};
