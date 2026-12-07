import { resolve } from "node:path";
import { NativeSessionMissing } from "./types.ts";
// Production adapter factory: maps a thread's runtime to its adapter on the shared RuntimeAdapter
// contract: Claude (BOS-103), Codex (BOS-301), DSH (BOS-302) and the Antigravity CLI.
import type { RuntimeStatus } from "../runtimes.ts";
import { discoverRuntimes, runtimeEnv } from "../runtimes.ts";
import type { AdapterFactory } from "../thread.ts";
import type { RuntimeBillingRuntime } from "@bosun/protocol";
import type { LocalBillingCredential } from "../billing/dispatch.ts";
import { type ClaudeAdapterConfig, openClaudeAdapter } from "./claude/adapter.ts";
import { claudeLaunchEnv, claudeStateHome } from "./claude/launch.ts";
import { claudeNativeFork } from "./claude/native-fork.ts";
import { type CodexOptions, openCodexAdapter } from "./codex/index.ts";
import type { CodexForkRuntime } from "./codex/reference-fork.ts";
import { openDshAdapter, type DshAdapterConfig } from "./dsh/adapter.ts";
import { agyStateKey, openAgyAdapter, type AgyAdapterConfig } from "./agy/adapter.ts";
import type { AgyState } from "./agy/state.ts";
import { probeClaude } from "../inventory/runtimes-probe.ts";
import { dshAccount } from "../inventory/accounts.ts";
import { runArgv } from "../exec.ts";
import { projectGit } from "../projects/git.ts";
import { userHome } from "../config.ts";
import { normalizeApprovalMode } from "../approval-policy.ts";
import { effectiveMode } from "./mode.ts";
export { effectiveMode } from "./mode.ts";
import type { BosunMode } from "./types.ts";

export interface FactoryOptions {
  /** Trusted local provisioning, consulted only for runtimes with an effective-request verifier. */
  localBillingCredential?(runtime: RuntimeBillingRuntime): LocalBillingCredential | undefined;
  /** This machine's cap for every thread it writes (hard rule 4: modes only narrow). */
  modeCap?: BosunMode;
  /** Runtime discovery, cached for `discoveryTtlMs`. */
  discover?: () => Promise<RuntimeStatus[]>;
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
}

/** Native Codex approval knobs. An untrusted command is routed to Bosun for a single decision. */
export function codexPolicy(mode: BosunMode): Pick<CodexOptions, "sandbox" | "approvalPolicy"> {
  switch (mode) {
    case "read_only":
      return { sandbox: "read-only", approvalPolicy: "never" };
    case "approval_required":
      return { sandbox: "read-only", approvalPolicy: "untrusted" };
    case "auto":
    case "auto_edit":
      return { sandbox: "workspace-write", approvalPolicy: "untrusted" };
    case "full_access":
      return { sandbox: "danger-full-access", approvalPolicy: "never" };
  }
}

export function runtimeAdapterFactory(opts: FactoryOptions = {}): AdapterFactory {
  const discover = opts.discover ?? (() => discoverRuntimes());
  const ttl = opts.discoveryTtlMs ?? 60_000;
  let cached: { at: number; runtimes: Promise<RuntimeStatus[]> } | null = null;
  const runtimes = () => {
    if (!cached || Date.now() - cached.at > ttl) cached = { at: Date.now(), runtimes: discover() };
    return cached.runtimes;
  };
  const factory: AdapterFactory = async (thread, config) => {
    const explicitClaudeMode = thread.runtime === "claude" && !config.childThread &&
      (thread.mode === "auto_edit" || thread.mode === "full_access");
    const modeCap = opts.modeCap ?? (explicitClaudeMode ? "full_access" : "approval_required");
    const requested = config.continuationRoute ? effectiveMode(thread.mode, config.continuationRoute.mode) : thread.mode;
    const mode = effectiveMode(requested, modeCap);
    switch (thread.runtime) {
      case "claude": {
        const status = (await runtimes()).find((r) => r.id === "claude");
        if (!opts.claude?.query && (!status?.installed || !status.path)) throw new Error("Claude Code is not installed");
        const binary = status?.path;
        const env = opts.claude?.env ?? process.env;
        const launchPolicy = opts.claude?.launchPolicy;
        const state = claudeStateHome(claudeLaunchEnv(env, launchPolicy));
        const activeAccount = config.activeAccount ?? (async () => binary
          ? (await probeClaude(binary, env, runArgv, 5_000, launchPolicy)).accounts[0]?.id ?? null : null);
        const account = config.authorizeBilling && config.billingMode === "api_key" ? null : await activeAccount();
        const hookConfig = await runArgv(projectGit(thread.cwd, ["config", "--null", "--path", "--get", "core.hooksPath"]), {
          cwd: "/", env: { HOME: userHome(env), PATH: env.PATH }, timeoutMs: 2_000,
        });
        const hooksPath = hookConfig.exitCode === 0 && hookConfig.stdout.endsWith("\0")
          ? hookConfig.stdout.slice(0, -1) : "";
        return openClaudeAdapter({
          ...config,
          executable: status?.path ?? null,
          ...opts.claude,
          ...(config.authorizeBilling && { authorizeBilling: config.authorizeBilling }),
          ...(config.billingMode && { billingMode: config.billingMode }),
          protectedPaths: [...(opts.claude?.protectedPaths ?? []), ...(hooksPath ? [hooksPath] : [])],
          nativeStateKey: state,
          mode, modeCap, activeAccount, account: account ?? undefined,
        });
      }
      case "codex": {
        const status = (await runtimes()).find((r) => r.id === "codex");
        if (!opts.codex?.argv && (!status?.installed || !status.path)) throw new Error("Codex is not installed");
        return openCodexAdapter({
          ...config,
          ...(status?.path ? { executable: status.path } : {}),
          env: runtimeEnv(process.env),
          ...opts.codex,
          ...(config.authorizeBilling && { authorizeBilling: config.authorizeBilling }),
          ...(config.billingMode && { billingMode: config.billingMode }),
          ...codexPolicy(mode),
          projectReadVersion: opts.codex?.executable ? undefined : status?.version,
          mode,
        });
      }
      case "dsh": {
        const status = (await runtimes()).find(r => r.id === "dsh");
        const binary = opts.dsh?.binary ?? status?.path;
        if (!binary || mode === "read_only") throw new Error("DSH is unavailable for this permission mode");
        const env = { ...process.env, ...opts.dsh?.env };
        const nativeStateKey = resolve(thread.cwd, env.DSH_HOME || (env.HOME ?? "") + "/.dsh");
        const activeAccount = () => dshAccount(env);
        if (config.resume && config.expectedSession &&
            (config.expectedSession.state !== nativeStateKey || config.expectedSession.account !== await activeAccount())) {
          throw new NativeSessionMissing();
        }
        return openDshAdapter({ ...config, ...opts.dsh, binary, env, nativeStateKey, activeAccount });
      }
      case "agy": {
        const state = opts.agy?.state;
        const status = (await runtimes()).find(r => r.id === "agy");
        const binary = opts.agy?.binary ?? status?.path;
        if (!state || !binary || mode !== "approval_required") throw new Error("Antigravity is unavailable for this permission mode");
        const env = { ...process.env, ...opts.agy?.env };
        const nativeStateKey = agyStateKey(env);
        if (config.resume && config.expectedSession && config.expectedSession.state !== nativeStateKey) throw new NativeSessionMissing();
        const { state: _state, env: _env, ...rest } = opts.agy!;
        return openAgyAdapter({
          ...config, ...rest, binary, env, state, nativeStateKey,
          ...(status && { discoveredVersion: status.version }),
        });
      }
      default:
        throw new Error(`runtime ${thread.runtime} has no adapter yet`);
    }
  };
  if (opts.claude?.attestBilling || opts.codex?.attestBilling) {
    factory.runtimeBillingState = runtime => {
      const verifier = runtime === "claude" ? opts.claude?.attestBilling : opts.codex?.attestBilling;
      if (verifier) return { localCredential: () => opts.localBillingCredential?.(runtime), busy: () => false };
    };
  }
  if (opts.agy) factory.agy = opts.agy.state;
  factory.permissionModeCap = runtime => runtime === "claude" ? normalizeApprovalMode(opts.modeCap ?? "full_access") : undefined;
  factory.creationModeCap = () => opts.modeCap ?? "approval_required";
  factory.claudeNativeFork = async () => {
    const binary = (await runtimes()).find(runtime => runtime.id === "claude" && runtime.installed)?.path;
    if (!binary) return;
    const env = opts.claude?.env ?? process.env;
    const policy = opts.claude?.launchPolicy;
    return claudeNativeFork(claudeLaunchEnv(env, policy), binary,
      async () => (await probeClaude(binary, env, runArgv, 5_000, policy)).accounts[0]?.id ?? null);
  };
  factory.codexNativeFork = async (): Promise<CodexForkRuntime | undefined> => {
    const status = (await runtimes()).find(runtime => runtime.id === "codex");
    if (opts.codex?.argv || !status?.installed || !status.path || status.version !== "0.172.0") return;
    return { executable: opts.codex?.executable ?? status.path, version: status.version, env: opts.codex?.env ?? runtimeEnv(process.env) };
  };
  return factory;
}
