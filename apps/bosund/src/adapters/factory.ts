// Production adapter factory: maps a thread's runtime to its descriptor's adapter opener on the shared RuntimeAdapter
// contract (runtimes/registry.ts).
import type { RuntimeStatus } from "../runtimes.ts";
import { discoverRuntimes, runtimeEnv } from "../runtimes.ts";
import type { AdapterFactory } from "../thread.ts";
import type { RuntimeBillingRuntime } from "@bosun/protocol";
import type { LocalBillingCredential } from "../billing/dispatch.ts";
import type { ClaudeAdapterConfig } from "./claude/adapter.ts";
import { claudeLaunchEnv } from "./claude/launch.ts";
import { claudeNativeFork } from "./claude/native-fork.ts";
import type { CodexOptions } from "./codex/index.ts";
import type { CodexForkRuntime } from "./codex/reference-fork.ts";
import type { DshAdapterConfig } from "./dsh/adapter.ts";
import type { AgyAdapterConfig } from "./agy/adapter.ts";
import type { AgyState } from "./agy/state.ts";
import type { ManagedAcpAdapterConfig } from "./managed-acp/adapter.ts";
import type { ManagedAcpState } from "./managed-acp/state.ts";
import type { OpenCodeAdapterConfig } from "./opencode/adapter.ts";
import type { PiAdapterConfig } from "./pi/adapter.ts";
import type { RuntimeId } from "../runtimes/registry.ts";
import { probeClaude } from "../inventory/runtimes-probe.ts";
import { runArgv } from "../exec.ts";
import { normalizeApprovalMode } from "../approval-policy.ts";
import { can, descriptor } from "../runtimes/registry.ts";
import { CLAUDE } from "../runtimes/claude.ts";
import { CODEX } from "../runtimes/codex.ts";
import { effectiveMode } from "./mode.ts";
export { effectiveMode } from "./mode.ts";
export { codexPolicy } from "../runtimes/codex.ts";
import type { BosunMode } from "./types.ts";

export interface FactoryOptions {
  /** Trusted local provisioning, consulted only for runtimes with an effective-request verifier. */
  localBillingCredential?(runtime: RuntimeBillingRuntime): LocalBillingCredential | undefined;
  /** This machine's cap for every thread it writes (hard rule 4: modes only narrow). */
  modeCap?: BosunMode;
  /** Probes for a runtime are shared across its threads and native forks. */
  discover?: (only: RuntimeId) => Promise<RuntimeStatus[]>;
  discoveryTtlMs?: number;
  /** Extra Claude options (tests inject `query`). */
  claude?: Partial<ClaudeAdapterConfig>;
  /** Extra Codex options (tests inject `argv` for the fake app-server). */
  codex?: Partial<CodexOptions>;
  dsh?: Partial<DshAdapterConfig>;
  /**
   * The Antigravity CLI: the machine's shared state (version gate, quarantine, catalog) and its launch environment.
   * Without a state agy cannot run.
   */
  agy?: { state: AgyState; env?: Record<string, string | undefined> } & Partial<Pick<AgyAdapterConfig, "binary" | "log" | "timing">>;
  /** Shared states and launch options for other managed-ACP runtimes, keyed by runtime id. */
  managedAcp?: Partial<Record<RuntimeId, { state?: ManagedAcpState; env?: Record<string, string | undefined> }
    & Partial<Pick<ManagedAcpAdapterConfig, "binary" | "log" | "timing">>>>;
  /** Extra OpenCode options (binary, env, timing). */
  opencode?: Partial<OpenCodeAdapterConfig>;
  /** Extra Pi options (binary, env, sessionDir, timing). */
  pi?: Partial<PiAdapterConfig>;
}

export function runtimeAdapterFactory(opts: FactoryOptions = {}): AdapterFactory {
  const discover = opts.discover ?? ((only: RuntimeId) => discoverRuntimes({ only }));
  const ttl = opts.discoveryTtlMs ?? 60_000;
  const cache = new Map<RuntimeId, { expires: number; status: Promise<RuntimeStatus | undefined> }>();
  const statusOf = (id: RuntimeId) => {
    const existing = cache.get(id);
    if (existing && existing.expires > Date.now()) return existing.status;
    const status = discover(id).then(rows => rows.find(row => row.id === id));
    // Share the in-flight probe even across a TTL boundary. A failure or new install can retry immediately.
    const entry = { expires: Infinity, status };
    cache.set(id, entry);
    void status.then(row => {
      if (row?.installed && !row.error) entry.expires = Date.now() + ttl;
      else cache.delete(id);
    }, () => { cache.delete(id); });
    return status;
  };
  const factory: AdapterFactory = async (thread, config) => {
    // A runtime with Bosun permission modes runs the mode a parent thread explicitly chose, up to full access.
    const explicitMode = can(thread.runtime, "permissionModes") && !config.childThread &&
      (thread.mode === "auto_edit" || thread.mode === "full_access");
    const modeCap = opts.modeCap ?? (explicitMode ? "full_access" : "approval_required");
    const requested = config.continuationRoute ? effectiveMode(thread.mode, config.continuationRoute.mode) : thread.mode;
    const mode = effectiveMode(requested, modeCap);
    const runtime = descriptor(thread.runtime);
    if (!runtime) throw new Error(`runtime ${thread.runtime} has no adapter yet`);
    return runtime.open({
      thread, config, mode, modeCap, options: opts,
      status: () => statusOf(runtime.id),
    });
  };
  if (opts.claude?.attestBilling || opts.codex?.attestBilling) {
    factory.runtimeBillingState = runtime => {
      const verifier = runtime === CLAUDE.id ? opts.claude?.attestBilling : opts.codex?.attestBilling;
      if (verifier) return { localCredential: () => opts.localBillingCredential?.(runtime), busy: () => false };
    };
  }
  if (opts.agy) factory.agy = opts.agy.state;
  factory.permissionModeCap = runtime => can(runtime, "permissionModes") ? normalizeApprovalMode(opts.modeCap ?? "full_access") : undefined;
  factory.creationModeCap = () => opts.modeCap ?? "approval_required";
  factory.claudeNativeFork = async () => {
    const status = await statusOf(CLAUDE.id);
    const binary = status?.installed && status.path;
    if (!binary) return;
    const env = opts.claude?.env ?? process.env;
    const policy = opts.claude?.launchPolicy;
    return claudeNativeFork(claudeLaunchEnv(env, policy), binary,
      async () => (await probeClaude(binary, env, runArgv, 5_000, policy)).accounts[0]?.id ?? null);
  };
  factory.codexNativeFork = async (): Promise<CodexForkRuntime | undefined> => {
    const status = await statusOf(CODEX.id);
    if (opts.codex?.argv || !status?.installed || !status.path || status.version !== "0.172.0") return;
    return { executable: opts.codex?.executable ?? status.path, version: status.version, env: opts.codex?.env ?? runtimeEnv(process.env) };
  };
  return factory;
}
