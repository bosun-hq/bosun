// What one managed ACP runtime supplies to the generic adapter (protocol §10.5): its launch, names, version rule,
// configuration option ids, the files its shared state keeps, its outcome mapping and error predicates, its typed
// shapes and, when it asks questions, how they read. Everything else (version gate, quarantine, grant integrity, cards, modes, rules, turns, records, lifecycle)
// is the generic adapter's. The Antigravity CLI (`adapters/agy/dialect.ts`) is the only dialect.
import type { Env } from "../../config.ts";
import type { RuntimeId } from "../../runtimes/registry.ts";
import type { SESSION_UPDATES, TOOL_CONTENT } from "../acp/acp.ts";
import type { QuestionHooks } from "../acp/elicitation.ts";
import type { AcpOutcomeProfile } from "../acp/outcome.ts";
import type { Failure } from "../types.ts";
import type { QuarantineClear } from "./versions.ts";

type Json = Record<string, unknown>;

/** The configuration option ids that carry the model, the effort and the mode. */
export interface ConfigOptionIds {
  model: string;
  effort: string;
  mode: string;
}

/** A card's classification, made once when it is published. */
export interface Classified<GrantedEdit> {
  shape?: { kind: string };
  /** A known edit: the change the card shows and the diff a grant of it binds. */
  edit?: { change: unknown; granted: GrantedEdit };
}

/** One diff block of an edit as reported. */
export interface EditEffect {
  path: string;
  oldText?: string;
  newText: string;
}

/** The runtime's typed shapes: which requests get a typed card and what a grant binds. */
export interface ShapeRules<GrantedEdit = unknown> {
  classify(call: Json, root?: string): Classified<GrantedEdit>;
  /** The bound fields of a call, exactly, as one string. */
  exactFields(call: Json): string;
  /** Whether a reported edit's `content` is still the granted diff. */
  sameEdit(granted: GrantedEdit, content: unknown): boolean;
  /** The diff blocks of a call's `content`, or undefined when it carries none that parse. */
  editEffects(content: unknown): EditEffect[] | undefined;
  /** The canonical form of an absolute path, or undefined. */
  canonicalPath(path: string): string | undefined;
  /** The largest bound action a card carries. */
  cardActionBytes: number;
  /** The shell command line of an execute call's `rawInput`. */
  commandLine(rawInput: Json): string | undefined;
}

/** The notices the generic adapter writes under the runtime's own codes. */
export type NoticeKind = "permissionUnavailable" | "configChanged" | "modeChanged" | "rulesChanged" | "unmediatedAction" | "quarantined";

type Tiers<T> = { readonly [K in keyof T]: readonly [string, string] };

export interface ManagedAcpDialect<GrantedEdit = unknown> {
  /** The runtime id: the adapter's runtime, its records' native provider and its tool rows' server. */
  readonly runtime: RuntimeId;
  /** The name every failure, notice and transport message starts with. */
  readonly displayName: string;
  /** Prefix of the runtime's daemon log lines. */
  readonly logPrefix: string;
  /** The runtime's own notice codes, each written as a `notice` record. */
  readonly notices: { readonly [K in NoticeKind]: { readonly notice: string } };
  readonly launch: {
    /** The arguments after the binary; nothing else is ever passed. */
    readonly argv: readonly string[];
    /** The environment of every process, discovery's included. */
    env(env: Env): Record<string, string>;
    /** Prefix of the transport's log lines. */
    readonly logPrefix: string;
    /** Prefix of the private temporary directory of a process. */
    readonly tempPrefix: string;
    /** Close: stdin first, then SIGTERM, then SIGKILL. */
    readonly close: { readonly termAfterMs: number; readonly killAfterMs: number };
  };
  /** The native mode the session is pinned to; any other mode stops the turn. Absent when the runtime pins its own default mode. */
  readonly nativeMode?: string;
  /** How `nativeMode` is written on open: force-write even when already reported, or use `session/set_config_option`. */
  readonly nativeModePin?: {
    readonly forceOnOpen?: boolean;
    readonly viaConfigOption?: boolean;
  };
  /** Additional session config options pinned on every open/resume (e.g. disabling autopilot), with optional drift guard. */
  readonly pinConfigOptions?: readonly {
    readonly configId: string;
    readonly value: string;
    readonly forceOnOpen?: boolean;
    readonly guardDrift?: boolean;
  }[];
  /** Optional ACP `authenticate` call after `initialize` before opening a session (never interactive). */
  readonly authenticate?: {
    readonly methodId?: string;
    readonly selectMethod?: (advertised: readonly string[], env: Env) => string | undefined;
  };
  /** ACP method used to resume an existing session; defaults to `session/resume`. */
  readonly resumeMethod?: "session/resume" | "session/load";
  /** Optional normalizer applied to `tool_call` / `tool_call_update` payloads before grant checks and row rendering. */
  readonly normalizeToolUpdate?: (update: Json) => Json;
  /** Configuration option ids, and how the effort is named in messages. */
  readonly config: ConfigOptionIds & { readonly effortLabel: string };
  readonly versions: {
    /** The oldest reported version this release runs. */
    readonly minimum: string;
    /** Accept any reported version format (only quarantine checks apply). */
    readonly acceptAny?: boolean;
    /** Optional custom extractor for the runtime version from `initialize` result. */
    readonly extractFromInit?: (initialized: Json) => string | null;
    /** The writer's mediation revision, kept in each quarantine record. */
    readonly revision: number;
    /** Quarantine records this release supersedes. */
    readonly clears: readonly QuarantineClear[];
  };
  /** The file names of the runtime's shared state in the writer's runtime cache. */
  readonly files: { readonly quarantine: string; readonly catalog: string };
  /** How long a sign-in check is reused. */
  readonly loginTtlMs: number;
  /** How long an idle process is kept. */
  readonly idleReleaseMs: number;
  readonly outcomes: AcpOutcomeProfile;
  readonly sessionUpdates: Tiers<typeof SESSION_UPDATES>;
  readonly toolContent: Tiers<typeof TOOL_CONTENT>;
  /** The CLI is not signed in, whichever call reported it. */
  authenticationRequired(error: unknown): boolean;
  /** `session/resume` reported the session missing. */
  missingSession(error: unknown): boolean;
  readonly shapes: ShapeRules<GrantedEdit>;
  /** Its questions (§10.5, Questions): absent for a runtime whose questions Bosun neither relays nor presents. */
  readonly questions?: QuestionHooks;
  /** The error an open refused before any session call throws. */
  unavailable(failure: Failure): Error;
}
