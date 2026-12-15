// The daemon's runtime descriptor registry: the only closed list of runtime ids in the daemon. Every other module asks
// a descriptor what a runtime is, where it is installed, how its login is read, how it launches and which of Bosun's
// features it takes part in. What a runtime does once it runs (launch details, authentication, permission semantics,
// typed shapes, catalog, outcome mapping, resume and notices) stays in its own modules under `adapters/<id>/` and
// `runtimes/<id>.ts`. The wire validators in `@bosun/protocol` and `@bosun/identity` keep their own closed lists.
import type { ProfileId } from "@bosun/protocol";
import type { RuntimeSummary } from "@bosun/identity";

export type UsageReading = NonNullable<RuntimeSummary["nativeUsage"]>[number];
import type { Env } from "../config.ts";
import type { ClaudeLaunchPolicy } from "../adapters/claude/launch.ts";
import type { Runner } from "../exec.ts";
import type { AdapterConfig, BosunMode, RuntimeAdapter } from "../adapters/types.ts";
import type { ElicitationCapability } from "../adapters/acp/acp.ts";
import type { FactoryOptions } from "../adapters/factory.ts";
import type { AdapterFactory } from "../thread.ts";
import type { ProbeContext, ProbeOptions, ProbeRow } from "../inventory/runtimes-probe.ts";
import type { RuntimeUpdateFields } from "../runtime-updates/sources.ts";
import type { RuntimeStatus } from "../runtimes.ts";
import { AGY } from "./agy.ts";
import { CLAUDE } from "./claude.ts";
import { CODEX } from "./codex.ts";
import { CURSOR } from "./cursor.ts";
import { DSH } from "./dsh.ts";
import { FX } from "./fx.ts";
import { GROK } from "./grok.ts";
import { KIRO } from "./kiro.ts";
import { MUSE } from "./muse.ts";
import { OPENCODE } from "./opencode.ts";
import { PI } from "./pi.ts";

export type LoginState = "logged_in" | "logged_out" | "unknown";

export interface LoginInfo {
  state: LoginState;
  /** Short, non-secret method label (e.g. "claude.ai", "auth.json"). */
  method: string | null;
  /** Human-readable explanation. Never contains credential contents. */
  detail: string;
}

export interface LoginContext {
  env: Env;
  home: string;
  binary: string;
  run: Runner;
  timeoutMs: number;
  /** The Claude launch policy, so a login check reads the home a launch would use. */
  claudeLaunchPolicy?: ClaudeLaunchPolicy;
}

/** What `bosund status` gives a runtime that asks its own process who is signed in. */
export interface StatusLoginContext {
  env: Env;
  binary: string;
  timeoutMs: number;
  options: Pick<ProbeOptions, "readCodexAccount">;
}

/** What an adapter opener gets from the production factory. */
export interface OpenContext {
  thread: Parameters<AdapterFactory>[0];
  config: AdapterConfig;
  /** The thread's mode, narrowed by the continuation route and the writer's cap. */
  mode: BosunMode;
  /** The writer's cap that narrowed `mode`. */
  modeCap: BosunMode;
  /** The production factory's options. */
  options: FactoryOptions;
  /** This runtime's cached discovery status. */
  status(): Promise<RuntimeStatus | undefined>;
}

export interface RuntimeDescriptor {
  readonly id: RuntimeId;
  /** Display name, used in discovery rows and in neutral failure text. */
  readonly name: string;
  readonly binary: {
    /** The command looked up in `PATH`, then in the extra directories. */
    readonly command: string;
    /** This runtime's own absolute install locations, tried last. */
    candidates(home: string): string[];
  };
  /** How this CLI is installed and updated, for the update checks. */
  readonly update: RuntimeUpdateFields;
  /** Discovery and the inventory probe run this runtime in the writer's login-shell environment when one is given. */
  readonly loginShellEnv: boolean;
  /** The environment of `--version`, in runtime discovery and in the inventory probe. */
  readonly versionEnv: { discovery(env: Env): Env; probe(env: Env): Env };
  /**
   * How the inventory probe reads `--version`: parsed loosely from stdout or stderr, or as its literal first line, which
   * the runtime's own version gate then checks (`probe`).
   */
  readonly version: "parsed" | "first_line";
  /** Read-only login check from the runtime's own files; it never reads secret values. */
  login(ctx: LoginContext): Promise<LoginInfo>;
  /**
   * For a runtime whose login files cannot tell what the inventory publishes: `bosund status` asks the runtime itself.
   * Returns the state and where it came from, or undefined where it does not answer.
   */
  statusLogin?(ctx: StatusLoginContext): Promise<{ state: LoginState; detail: string } | undefined>;
  /** The inventory probe after `--version`: login, accounts, catalog and quota. Without it, `login` alone. */
  probe?(ctx: ProbeContext): Promise<ProbeRow>;
  /** Where the model catalog comes from. `observed`: what the runtime reported to Bosun, from its upfront inventory probe
   * (a prompt-free discovery before the first thread, cached per version) and from real sessions. */
  readonly catalog: "sdk_init" | "app_server_list" | "observed" | "none";
  /** A documented noninteractive usage command, run at most once per inventory interval while signed in. */
  readonly usageCommand?: { readonly args: readonly string[]; readonly minimumVersion?: string; parse(raw: unknown, at: number): UsageReading[] };
  /** Its token usage comes from its own session history (the usage views), not from Bosun's per-turn usage records. */
  readonly sessionHistoryUsage?: true;
  /** The privacy launch policy the discovery row publishes. */
  readonly privacy?: { readonly sessionLogUpload: false; readonly telemetry: false };
  /** The execution profile this runtime runs only under. */
  readonly profile?: ProfileId;
  /** Its discovery row publishes the runtime's own build state (version gate and quarantine). */
  readonly buildState: boolean;
  readonly capabilities: {
    /** A writer-local route change, which carries no client signature, may select it. */
    readonly localRoute: boolean;
    /** A runtime switch may choose its effort and fast mode. */
    readonly switchEffort: boolean;
    /** `thread_settings` applies to its live session. */
    readonly liveSettings: boolean;
    /** Bosun's task tools are attached. */
    readonly taskTools: boolean;
    /** How Bosun's MCP servers reach it: called in process by its SDK, or served on a loopback endpoint. */
    readonly mcpTransport: "in_process" | "endpoint";
    /** Task tool calls are bounded by Bosun's tool timeout. */
    readonly taskToolTimeout: boolean;
    /** It can be a subtask target, and a task policy can name it. */
    readonly subtaskTarget: boolean;
    /** A child on it can return a structured result. */
    readonly structuredResults: boolean;
    /** Bosun's recall and artifact MCP servers are attached. */
    readonly bosunMcp: boolean;
    /** Project MCP registrations are forwarded to it. */
    readonly projectMcp: boolean;
    /** Bosun permission modes apply beyond `approval_required`; published as `permissionCaps`. */
    readonly permissionModes: boolean;
    /** Imported native history continues on it. */
    readonly nativeHistory: boolean;
    /**
     * The writer checks the runtime's own conditions at creation, switch and every turn: a version its shared state
     * lets run, and no applicable approval rule it cannot enforce.
     */
    readonly runtimeGate: boolean;
    /** A profile-absent thread recorded before profiles existed keeps its behaviour. */
    readonly legacyProfileException: boolean;
    /** What its ACP `elicitation/create` requests get: question cards (`form`) or a refusal. Compared, never tested as a flag. */
    readonly elicitation: ElicitationCapability;
  };
  /** Opens its adapter for one thread. */
  open(ctx: OpenContext): Promise<RuntimeAdapter>;
}

/** The id of every runtime this daemon knows; `descriptors()` holds exactly one descriptor for each. */
export type RuntimeId = "claude" | "codex" | "dsh" | "agy" | "cursor" | "opencode" | "grok" | "kiro" | "pi" | "muse" | "fx";

/** V1 active runtimes: Claude Code, Codex, and Antigravity. Other runtimes are hidden from discovery and UI in V1. */
export const ACTIVE_RUNTIME_IDS: readonly RuntimeId[] = ["claude", "codex", "agy"] as const;
const ACTIVE_RUNTIME_SET: ReadonlySet<unknown> = new Set(ACTIVE_RUNTIME_IDS);

type Descriptors = readonly RuntimeDescriptor[];

let known: Descriptors | undefined;
let active: Descriptors | undefined;

/**
 * Every runtime this daemon knows, in discovery order. The list is built on first use: the per-runtime modules import
 * modules that import this one, so nothing here reads them while modules are still loading.
 */
export function descriptors(): Descriptors {
  return known ??= [CLAUDE, CODEX, DSH, AGY, CURSOR, OPENCODE, GROK, KIRO, PI, MUSE, FX];
}

/** The V1 active runtimes probed and advertised by default (Claude Code, Codex, Antigravity). */
export function activeDescriptors(): Descriptors {
  return active ??= [CLAUDE, CODEX, AGY];
}

export function isActiveRuntime(id: unknown): id is RuntimeId {
  return ACTIVE_RUNTIME_SET.has(id);
}

/** The descriptor of `id`, or undefined for a runtime this daemon does not know. */
export function descriptor(id: unknown): RuntimeDescriptor | undefined {
  return descriptors().find(entry => entry.id === id);
}

export function isRuntimeId(id: unknown): id is RuntimeId {
  return descriptor(id) !== undefined;
}

/** The ids of the runtimes a capability holds for, in discovery order. */
export function runtimeIds(where: (entry: RuntimeDescriptor) => boolean = () => true): RuntimeId[] {
  return descriptors().filter(where).map(entry => entry.id);
}

type Capabilities = RuntimeDescriptor["capabilities"];
/** The capabilities that are yes or no; the others are compared by value. */
type CapabilityFlag = { [K in keyof Capabilities]: Capabilities[K] extends boolean ? K : never }[keyof Capabilities];

/** Whether `id` is a known runtime whose capability `key` holds. */
export function can(id: unknown, key: CapabilityFlag): boolean {
  return !!descriptor(id)?.capabilities[key];
}
