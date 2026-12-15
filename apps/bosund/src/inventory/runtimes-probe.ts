// Runtime inventory and health checks (BOS-303). No check spends a model turn, and Bosun never runs a
// runtime's own login commands (T3 Code / Orca, #126): it only reads what the runtime already exposes.
// - Claude Code: account metadata from its global config and plan utilization from the SDK's
//   local `get_usage` control request. No `claude auth status`.
// - Codex: `codex app-server` → `account/read` (login, plan, account ids) and `account/rateLimits/read`,
//   the protocol T3 Code reads too. No `codex login status` fallback.
// Login state is information only: it never marks a runtime unhealthy or hides it.
// - DSH: the existing credentials-file check (runtimes.ts); pay-as-you-go, no account or window.
// - Antigravity CLI: a parsable `--version` below the supported minimum or quarantined ends the probe. Otherwise a
//   short-lived `agy acp` answers `initialize`, whose reported version must be at least the minimum and not
//   quarantined (a check that ends before it reports one leaves the row unavailable), and only then `session/list` for sign-in (adapters/agy/login.ts). Never a turn,
//   never its credential files.
// Binaries are resolved exactly like the adapters resolve them (runtimes.ts `findBinary`).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { claudeConfigFile, claudeLaunchEnv, type ClaudeLaunchPolicy } from "../adapters/claude/launch.ts";
import { CODEX_NO_TELEMETRY_ARGS } from "../adapters/codex/launch.ts";
import { AppServer, RpcError } from "../adapters/codex/rpc.ts";
import { probeCatalog } from "../adapters/managed-acp/catalog-probe.ts";
import { type Env, userHome } from "../config.ts";
import { type Runner, runArgv } from "../exec.ts";
import { defaultExtraCandidates, defaultExtraDirs, findBinary, parseVersion } from "../runtimes.ts";
import { activeDescriptors, descriptor, type LoginState, type RuntimeDescriptor, type RuntimeId } from "../runtimes/registry.ts";
import { CLAUDE } from "../runtimes/claude.ts";
import { CODEX } from "../runtimes/codex.ts";
import { AGY } from "../runtimes/agy.ts";
import { accountId, claudeAccountKey, codexAccountKey } from "./accounts.ts";
import { claudeUsageObservations, readClaudeUsage, type ClaudeUsageReader } from "./claude-usage.ts";
import { normalizeModelCatalog, readClaudeModels, type ClaudeModelReader } from "./model-catalog.ts";
import { codexProbeObservations, type RateLimitObservation } from "./ratelimits.ts";
import { extractRateLimitWait, type QuotaRuntime } from "./runtime-quota-cadence.ts";
import {
  normalizeClaudeQuota, normalizeCodexQuota, normalizeCodexResetCredits,
  type NativeCodexResetCredits, type NativeRuntimeQuota,
} from "./runtime-quota-native.ts";
import type { AccountRef, HealthCheck, ModelCatalogProblem, RuntimeInventory, RuntimeModel } from "./types.ts";
import { checkAgyLogin, type AgyLoginResult } from "../adapters/agy/login.ts";
import { AgyState } from "../adapters/agy/state.ts";
import type { ManagedAcpState } from "../adapters/managed-acp/state.ts";
import { checkOpencodeLogin, probeOpencodeModels } from "../adapters/opencode/login.ts";
import { checkPiLogin, parsePiListModels, probePiRpc, type PiProbeResult } from "../adapters/pi/login.ts";
import type { LoginContext, LoginInfo } from "../runtimes/registry.ts";

/** What the probe learned about an account; `label` stays on this machine (AccountRegistry). */
export interface ProbedAccount extends AccountRef {
  label: string | null;
}

export interface ProbedRuntime extends Omit<RuntimeInventory, "accounts"> {
  accounts: ProbedAccount[];
}

export interface ProbeResult {
  runtimes: ProbedRuntime[];
  rateLimits: RateLimitObservation[];
  runtimeQuota: NativeRuntimeQuota;
}

/** Raw `account/read` + `account/rateLimits/read` results; injectable for tests. */
export interface CodexAccountResponse {
  account: unknown;
  rateLimits: unknown;
  models?: unknown;
  catalogProblem?: ModelCatalogProblem;
}
export type CodexAccountReader = (binary: string, env: Env, timeoutMs: number,
  mode?: "both" | "inventory" | "quota", expectedLocalAccount?: string) => Promise<CodexAccountResponse>;
export type CodexResetCreditReader = (binary: string, env: Env, timeoutMs: number, now: () => number, expectedLocalAccount: string)
  => Promise<(NativeCodexResetCredits & { account: string }) | null>;

export interface ProbeOptions {
  env?: Env;
  nativeEnv?: Env;
  run?: Runner;
  extraDirs?: readonly string[];
  extraCandidates?: Partial<Record<RuntimeId, readonly string[]>>;
  timeoutMs?: number;
  readCodexAccount?: CodexAccountReader;
  readCodexResetCreditDetails?: CodexResetCreditReader;
  readClaudeModels?: ClaudeModelReader;
  readClaudeUsage?: ClaudeUsageReader;
  now?: () => number;
  /** The daemon drives background usage reads independently of catalog refresh. */
  skipQuota?: boolean;
  /** The Claude launch policy, so the sign-in probe reads the home a launch would use. */
  claudeLaunchPolicy?: ClaudeLaunchPolicy;
  /** The machine's Antigravity CLI state. Without it, an in-memory state with no quarantine. */
  agy?: AgyState;
  /** Replaces the Antigravity sign-in check (tests). */
  checkAgyLogin?: (options: Parameters<typeof checkAgyLogin>[0]) => Promise<AgyLoginResult>;
  /** Shared managed-ACP states for other ACP runtimes, keyed by runtime id. */
  managedAcp?: Partial<Record<RuntimeId, ManagedAcpState>>;
  /** Replaces the Pi RPC login/model probe (tests). */
  probePi?: (binary: string, env: Env, timeoutMs: number) => Promise<PiProbeResult>;
}

let defaultAgy: AgyState | undefined;

const gateHealth = (at: number, failure: { class: string; retryable: boolean; message: string }): HealthCheck =>
  failed(at, { class: failure.class as NonNullable<HealthCheck["failure"]>["class"], retryable: failure.retryable, message: failure.message });

/**
 * The Antigravity CLI row: version gate, then the cached or fresh sign-in check, then the catalog of that version.
 * `version` is the literal first line `agy --version` printed, or null when the invocation failed. It may only end the
 * probe early, for a parsable version below the minimum or a quarantined one; a failed invocation, or an empty or
 * unparsable first line, starts the process, and the version `initialize` reports decides (§10.5).
 */
async function probeAgy(binary: string, env: Env, version: string | null, options: ProbeOptions, timeoutMs: number, at: number) {
  const state = options.agy ?? (defaultAgy ??= new AgyState({ cacheDirectory: null }));
  // What the row shows of a printed line that did not decide: bounded, and nothing for an empty one.
  const shown = (reported: string | null) => reported === null ? null : reported.slice(0, 80) || null;
  const gated = (reported: string | null, gate: NonNullable<ReturnType<AgyState["versionGate"]>>) => ({
    login: "unknown" as const, version: shown(reported), health: gateHealth(at, gate.failure), ...(gate.state && { buildState: gate.state }),
  });
  const early = state.versionGate(version);
  if (early?.state) return gated(version, early);
  let login = early ? undefined : state.cachedLogin(binary, version!);
  let reported = version;
  if (login === undefined) {
    const result = await (options.checkAgyLogin ?? checkAgyLogin)({ binary, env, cwd: userHome(env), state, timeoutMs });
    // Only a version `initialize` reported makes the row healthy: a printed one alone was never checked over ACP.
    if (result.version === null) return gated(version, state.versionGate(null)!);
    reported = result.version;
    if (result.gate) return gated(reported, result.gate);
    login = result.login;
    if (!early && reported === version) state.rememberLogin(binary, version!, login);
  }
  // The quarantine may have changed while the check ran.
  const final = state.versionGate(reported);
  if (final) return gated(reported, final);
  const models = login === "logged_in" && reported ? await probeCatalog(state.catalog, reported, binary, env, options.timeoutMs ?? 45_000, state).catch(() => undefined) : undefined;
  const afterProbe = state.versionGate(reported);
  if (afterProbe) return gated(reported, afterProbe);
  // An open advertises form elicitation for the printed version and relays only if the reported one is listed too.
  const relays = login !== "logged_out" && state.relaysQuestions(version) && state.relaysQuestions(reported);
  return { login, version: reported, health: healthy(at), ...(models && { models }), ...(relays && { relaysQuestions: true as const }) };
}

/** The Antigravity CLI row as the quarantine stands now, which may be later than its probe. */
export function currentAgyRow<T extends RuntimeInventory>(row: T, state: AgyState | undefined, at: number): T {
  if (row.id !== AGY.id || !row.installed || !state) return row;
  const gate = state.versionGate(row.version);
  if (!gate) return row;
  const { models: _models, relaysQuestions: _relays, ...rest } = row;
  return { ...rest, health: gateHealth(at, gate.failure), ...(gate.state && { buildState: gate.state }) } as T;
}

/** The literal first line of `output`, without its line terminator (`\n` or `\r\n`) and nothing else removed. */
const firstLine = (output: string): string => {
  const line = output.split("\n", 1)[0]!;
  return line.endsWith("\r") && output.length > line.length ? line.slice(0, -1) : line;
};

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : undefined;
const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
const SAFE_LABEL = /^[A-Za-z0-9_.-]{1,40}$/;
const safe = (v: unknown): string | null => {
  const s = str(v);
  return s && SAFE_LABEL.test(s) ? s : null;
};

function healthy(at: number): HealthCheck {
  return { ok: true, checkedAt: at, failure: null };
}

function failed(at: number, failure: NonNullable<HealthCheck["failure"]>): HealthCheck {
  return { ok: false, checkedAt: at, failure };
}

async function readCodexModelPages(server: Pick<AppServer, "request">): Promise<unknown[] | undefined> {
  const models: unknown[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  // Scan past the 32-row wire limit so a later advertised default can still be retained.
  // The account probe's deadline bounds the entire scan.
  for (let page = 0; page < 8; page++) {
    const { data, nextCursor } = await server.request("model/list", {
      limit: 32, includeHidden: false, ...(cursor !== undefined && { cursor }),
    });
    if (!Array.isArray(data) || data.length > 32) return undefined;
    models.push(...data);
    if (nextCursor === null) break;
    if (typeof nextCursor !== "string" || !nextCursor || cursors.has(nextCursor)) return undefined;
    cursors.add(nextCursor);
    cursor = nextCursor;
  }
  return models;
}

/** Default Codex reader: one short-lived `codex app-server` over stdio. */
export const readCodexAccountViaAppServer: CodexAccountReader = async (binary, env, timeoutMs, mode = "both", expectedLocalAccount) => {
  let accountRevision = 0;
  let catalogRevision = 0;
  const server = new AppServer([binary, "app-server", "--listen", "stdio://", ...CODEX_NO_TELEMETRY_ARGS], userHome(env), env,
    event => {
      if (event.id !== undefined || event.method !== "account/updated") return;
      accountRevision++;
      // Codex 0.172 reports initial routing readiness for the same owner. The
      // catalog still needs matching before/after identities; quota stays strict.
      if (event.params.reason !== "workspaceRoutingReady") catalogRevision++;
    }, () => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  let quota: CodexAccountResponse | undefined;
  let quotaRevision = 0;
  let modelRevision = 0;
  const changedAccount = (account: unknown = null): CodexAccountResponse =>
    ({ account, rateLimits: null, catalogProblem: "account_changed" });
  const timeout = new Promise<CodexAccountResponse>((resolve, reject) => {
    timer = setTimeout(() => {
      if (!quota) reject(new Error("codex app-server probe timed out"));
      else if (mode === "quota") resolve(quotaRevision === accountRevision ? quota : { account: null, rateLimits: null });
      else resolve(modelRevision === catalogRevision ? { ...quota, catalogProblem: "timeout" } : changedAccount());
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      (async (): Promise<CodexAccountResponse> => {
        await server.initialize();
        quotaRevision = accountRevision;
        modelRevision = catalogRevision;
        const restartAfterRouting = () => {
          // Only a single routing-ready notice during the initial identity read
          // may start a new read. Never retry a quota RPC or an account switch.
          if (mode !== "quota" || !expectedLocalAccount || catalogRevision !== modelRevision ||
              accountRevision !== quotaRevision + 1) return false;
          quotaRevision = accountRevision;
          return true;
        };
        quota = mode === "inventory"
          ? { account: await server.request("account/read", { refreshToken: false }), rateLimits: null }
          : await readBoundCodexQuota(server, true, () => accountRevision !== quotaRevision,
            expectedLocalAccount, mode === "quota", restartAfterRouting);
        if (mode === "quota") return quota;
        if (mode === "inventory" && modelRevision !== catalogRevision) return changedAccount(quota.account);
        if (!obj(obj(quota.account)?.account)) return quota;
        try {
          const models = await readCodexModelPages(server);
          const after = await server.request("account/read", { refreshToken: false });
          const beforeAccount = obj(obj(quota.account)?.account);
          const afterAccount = obj(after.account);
          if (catalogRevision !== modelRevision || !afterAccount || codexIdentity(after) !== codexIdentity(quota.account)
            || beforeAccount?.type !== afterAccount.type || beforeAccount?.email !== afterAccount.email) {
            return changedAccount(after);
          }
          return models ? { ...quota, models } : { ...quota, catalogProblem: "invalid_response" };
        } catch (error) {
          return catalogRevision === modelRevision
            ? { ...quota, catalogProblem: error instanceof RpcError ? "rpc_error" : "transport" }
            : changedAccount();
        }
      })(),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
    await server.close(true).catch(() => {});
  }
};

/** Read fresh account and quota metadata through the same non-turn RPCs used by inventory. */
export async function readCodexQuota(server: Pick<AppServer, "request">): Promise<CodexAccountResponse> {
  const account = await server.request("account/read", { refreshToken: false });
  const active = activeCodexAccount(account);
  if (!active) return { account, rateLimits: null };
  const rateLimits = await server.request("account/rateLimits/read", { excludeResetCreditDetails: true, supportsLunaReserve: false }).catch(() => null);
  if (!rateLimits) return { account, rateLimits: null };
  const after = await server.request("account/read", { refreshToken: false }).catch(() => null);
  return activeCodexAccount(after) === active ? { account: after, rateLimits } : { account: after, rateLimits: null };
}

async function readBoundCodexQuota(server: Pick<AppServer, "request">, excludeResetCreditDetails: boolean,
  accountChanged: () => boolean, expectedLocalAccount?: string, propagateRateLimit = false,
  restartAfterRouting?: () => boolean): Promise<CodexAccountResponse> {
  const account = await server.request("account/read", { refreshToken: false });
  const active = activeCodexAccount(account);
  if (!active || (expectedLocalAccount !== undefined && active !== expectedLocalAccount)) return { account, rateLimits: null };
  if (accountChanged()) {
    if (!restartAfterRouting?.()) return { account, rateLimits: null };
    return readBoundCodexQuota(server, excludeResetCreditDetails, accountChanged, active, propagateRateLimit);
  }
  const rateLimits = await server.request("account/rateLimits/read", { excludeResetCreditDetails, supportsLunaReserve: false }).catch((error: unknown) => {
    if (propagateRateLimit && extractRateLimitWait(error, Date.now()).rateLimited) throw error;
    return null;
  });
  if (!rateLimits) return { account, rateLimits: null };
  // The response can assert the workspace, but it never identifies the user within that workspace.
  const after = await server.request("account/read", { refreshToken: false }).catch(() => null);
  if (accountChanged() || activeCodexAccount(after) !== active) return { account: after, rateLimits: null };
  const summary = obj(rateLimits.rateLimitResetCredits);
  // Some implementations can include details even on a count-only read. Drop them at the boundary.
  return { account: after, rateLimits: excludeResetCreditDetails && summary
    ? { ...rateLimits, rateLimitResetCredits: { availableCount: summary.availableCount } } : rateLimits };
}

async function readCodexResetCreditDetailsViaAppServer(binary: string, env: Env, timeoutMs: number, now: () => number, expectedLocalAccount: string) {
  let accountRevision = 0;
  const server = new AppServer([binary, "app-server", "--listen", "stdio://", ...CODEX_NO_TELEMETRY_ARGS], userHome(env), env,
    event => { if (event.id === undefined && event.method === "account/updated") accountRevision++; }, () => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        await server.initialize();
        const revision = accountRevision;
        const snapshot = await readBoundCodexQuota(server, false, () => accountRevision !== revision, expectedLocalAccount);
        const account = activeCodexAccount(snapshot.account);
        const limits = boundCodexQuota(snapshot);
        if (account !== expectedLocalAccount || !limits) return null;
        const details = normalizeCodexResetCredits(limits, now());
        return details ? { account, ...details } : null;
      })(),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
    await server.close(true).catch(() => {});
  }
}

/** Use only for the authenticated on-demand command after admission in the writer. */
export async function readCodexResetCreditDetails(options: ProbeOptions, expectedLocalAccount: string): Promise<(NativeCodexResetCredits & { account: string }) | null> {
  const inherited = options.env ?? process.env;
  const env = options.nativeEnv ?? inherited;
  const binary = findBinary(CODEX.binary.command, env, options.extraDirs ?? defaultExtraDirs(inherited),
    (options.extraCandidates ?? defaultExtraCandidates(inherited))[CODEX.id] ?? []);
  if (binary === null) return null;
  const result = await (options.readCodexResetCreditDetails ?? readCodexResetCreditDetailsViaAppServer)(
    binary, env, Math.min(options.timeoutMs ?? 10_000, 10_000), options.now ?? Date.now, expectedLocalAccount,
  ).catch(() => null);
  return result?.account === expectedLocalAccount ? result : null;
}

export function activeCodexAccount(raw: unknown): string | null {
  const identity = codexIdentity(raw);
  const type = obj(obj(raw)?.account)?.type;
  return identity && type === "chatgpt" ? accountId(CODEX.id, identity) : null;
}

export function matchedCodexQuota(response: CodexAccountResponse): Json | null {
  if (!activeCodexAccount(response.account)) return null;
  const limits = obj(response.rateLimits);
  const workspace = str(obj(obj(response.account)?.workspaceRouting)?.chatgptAccountId);
  const claimed = str(limits?.accountId);
  return limits && (!claimed || claimed === workspace) ? limits : null;
}

function boundCodexQuota(response: CodexAccountResponse): Json | null {
  if (!activeCodexAccount(response.account)) return null;
  const limits = obj(response.rateLimits);
  const workspace = str(obj(obj(response.account)?.workspaceRouting)?.chatgptAccountId);
  const claimed = limits?.accountId;
  return limits && (claimed === undefined || claimed === null || claimed === workspace) ? limits : null;
}

interface ClaudeOAuthAccount {
  accountUuid?: string;
  emailAddress?: string;
}

/** Only `oauthAccount.accountUuid` and `emailAddress` are kept from the Claude global config. Exactly one file is read,
 * the one the launch uses: a missing or unreadable one never falls through to another home's account. */
function readClaudeOAuthAccount(env: Env): ClaudeOAuthAccount {
  try {
    const account = obj(obj(JSON.parse(readFileSync(claudeConfigFile(env), "utf8")))?.oauthAccount);
    if (!account) return {};
    const out: ClaudeOAuthAccount = {};
    const uuid = str(account.accountUuid);
    const email = str(account.emailAddress);
    if (uuid) out.accountUuid = uuid;
    if (email) out.emailAddress = email;
    return out;
  } catch {
    return {};
  }
}

export async function probeClaude(_binary: string, inherited: Env, _run: Runner, _timeoutMs: number, policy?: ClaudeLaunchPolicy) {
  // Read-only: the account Claude Code itself recorded. No CLI command is run (T3 Code / Orca, #126).
  const env = claudeLaunchEnv(inherited, policy);
  const oauth = readClaudeOAuthAccount(env);
  // Claude Code's own record of the claude.ai account it is signed in to (the same record
  // `claude auth status` reads). The plan is not recorded there, so it stays unknown.
  if (!oauth.accountUuid) return { login: "unknown" as const, accounts: [] as ProbedAccount[], problem: null };
  const account: ProbedAccount = {
    id: accountId(CLAUDE.id, claudeAccountKey(oauth.accountUuid)),
    runtime: CLAUDE.id,
    plan: null,
    method: "claude.ai",
    label: oauth.emailAddress ?? null,
  };
  return { login: "logged_in" as const, accounts: [account], problem: null };
}

function codexIdentity(raw: unknown): string | null {
  const result = obj(raw);
  const user = str(result?.userId);
  const workspace = str(obj(result?.workspaceRouting)?.chatgptAccountId);
  return user && workspace ? codexAccountKey(user, workspace) : null;
}

async function probeCodex(
  binary: string,
  env: Env,
  timeoutMs: number,
  read: CodexAccountReader,
  now: () => number,
  mode: "both" | "inventory" | "quota",
  expectedLocalAccount?: string,
) {
  let response: CodexAccountResponse;
  try {
    response = await read(binary, env, timeoutMs, mode, expectedLocalAccount);
  } catch (error) {
    const { rateLimited } = extractRateLimitWait(error, now());
    if (mode === "quota" && rateLimited) throw error;
    // The app-server did not answer: login state stays unknown. Bosun runs no login command of its own.
    return { login: "unknown" as const, accounts: [], rateLimits: [], problem: "transport" as const,
      ...(mode === "inventory" && !rateLimited && !(error instanceof RpcError) && { catalogProblem: "transport" as const }) };
  }
  const result = obj(response.account) ?? {};
  const account = obj(result.account);
  const catalogProblem = response.catalogProblem;
  if (!account) return { login: catalogProblem === "account_changed" && !Object.hasOwn(result, "account")
    ? "unknown" as const : "logged_out" as const, accounts: [], rateLimits: [], problem: null, catalogProblem };
  const type = safe(account.type);
  const models = normalizeModelCatalog(response.models, CODEX.id);
  const modelProblem = catalogProblem ?? (Array.isArray(response.models) && !models
    ? response.models.every(row => obj(row)?.hidden === true) ? "empty" : "invalid_response"
    : undefined);
  const id = activeCodexAccount(result);
  // An API-key login is not a subscription sign-in: it reads as unknown, which blocks nothing (dispatch stops only on
  // logged_out). Another login without a verified identity is still a sign-in.
  if (!id) return { login: type === "apiKey" ? "unknown" as const : "logged_in" as const, accounts: [], rateLimits: [],
    ...(type === "apiKey" && { apiKeyAuth: true as const }),
    problem: null, models, catalogProblem: modelProblem };
  const probed: ProbedAccount = {
    id,
    runtime: CODEX.id,
    plan: safe(account.planType),
    method: type,
    label: str(account.email) ?? (type === "apiKey" ? "API key" : null),
  };
  const limits = mode === "inventory" ? null : matchedCodexQuota(response);
  const at = now();
  const rateLimits = limits ? codexProbeObservations(probed.id, limits, at) : [];
  const display = mode === "inventory" ? null : boundCodexQuota(response);
  const hasQuota = display && (obj(display.rateLimits) || obj(display.rateLimitsByLimitId) ||
    typeof display.ordinaryUsageAllowed === "boolean" || typeof display.spendControlReached === "boolean" ||
    typeof obj(display.rateLimitResetCredits)?.availableCount === "number");
  const runtimeQuota = hasQuota ? normalizeCodexQuota(probed.id, result, display, at) : undefined;
  return { login: "logged_in" as const, accounts: [probed], rateLimits, runtimeQuota, problem: null, models, catalogProblem: modelProblem };
}

/** Read the subscribed runtime only, without catalog, login, or turn work. */
export async function probeRuntimeQuota(
  runtime: QuotaRuntime, binary: string, expected: ProbedAccount, options: ProbeOptions,
): Promise<{ quota: NativeRuntimeQuota; rateLimits: RateLimitObservation[] } | undefined> {
  const env = options.nativeEnv ?? options.env ?? process.env;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? 15_000;
  if (runtime === CODEX.id) {
    const result = await probeCodex(binary, env, timeoutMs, options.readCodexAccount ?? readCodexAccountViaAppServer, now, "quota", expected.id);
    if (result.accounts[0]?.id !== expected.id || !result.runtimeQuota) return;
    return { quota: { codex: result.runtimeQuota }, rateLimits: result.rateLimits };
  }
  if (!expected.label) return;
  const verify = () => probeClaude(binary, env, options.run ?? runArgv, timeoutMs, options.claudeLaunchPolicy);
  const matches = (account: ProbedAccount | undefined) => account?.id === expected.id && account.label === expected.label;
  if (!matches((await verify()).accounts[0])) return;
  const raw = await (options.readClaudeUsage ?? readClaudeUsage)(binary, env, timeoutMs, expected.label);
  if (!matches((await verify()).accounts[0])) return;
  const at = now();
  const claude = normalizeClaudeQuota(expected.id, raw, at);
  if (!claude) return;
  return { quota: { claude }, rateLimits: claudeUsageObservations(expected.id, raw, at) };
}

/** What a runtime's inventory probe gets: its binary, environment and the result sinks of this probe. */
export interface ProbeContext {
  binary: string;
  env: Env;
  run: Runner;
  timeoutMs: number;
  at: number;
  now: () => number;
  options: ProbeOptions;
  rateLimits: RateLimitObservation[];
  runtimeQuota: NativeRuntimeQuota;
  /** For a runtime that reads `--version` as its literal first line: that line, or null when the invocation failed. */
  printed: string | null;
  /** Parsed `--version` string for `version: "parsed"` runtimes. */
  parsedVersion?: string | null;
}

/** What a runtime's probe adds to its row. */
export type ProbeRow = { [K in Exclude<keyof ProbedRuntime, "id" | "name" | "installed" | "path">]?: ProbedRuntime[K] | undefined };

/** Claude Code: its recorded account, the SDK's model catalog and, unless skipped, its plan utilization. */
export async function probeClaudeRow({ binary, env, run, timeoutMs, now, options, rateLimits, runtimeQuota }: ProbeContext) {
  let { login, accounts } = await probeClaude(binary, env, run, timeoutMs, options.claudeLaunchPolicy);
  const active = accounts[0];
  const usage = !options.skipQuota && active?.label
    ? (options.readClaudeUsage ?? readClaudeUsage)(binary, env, timeoutMs, active.label).catch(() => undefined)
    : undefined;
  const [catalog, snapshot] = await Promise.all([(options.readClaudeModels ?? readClaudeModels)(binary, env, timeoutMs).catch(() => undefined), usage]);
  const models = normalizeModelCatalog(catalog, CLAUDE.id);
  if (active && usage) {
    const current = await probeClaude(binary, env, run, timeoutMs, options.claudeLaunchPolicy);
    if (current.accounts[0]?.id === active.id && current.accounts[0]?.label === active.label) {
      const observedAt = now();
      const normalized = normalizeClaudeQuota(active.id, snapshot, observedAt);
      if (normalized) runtimeQuota.claude = normalized;
      rateLimits.push(...claudeUsageObservations(active.id, snapshot, observedAt));
    } else ({ login, accounts } = current);
  }
  return { login, accounts, models };
}

/** Distinguish an unavailable login probe from an API key or a confirmed sign-out. */
export function codexLoginProbeFailed(row: RuntimeInventory): boolean {
  return row.id === CODEX.id && row.login === "unknown" && !row.apiKeyAuth &&
    (row.catalogProblem === "transport" || row.health.failure?.class === "transport_error");
}

/** Codex: one app-server read of account, catalog and, unless skipped, quota. */
export async function probeCodexRow({ binary, env, timeoutMs, now, options, rateLimits, runtimeQuota }: ProbeContext) {
  const codex = await probeCodex(binary, env, timeoutMs, options.readCodexAccount ?? readCodexAccountViaAppServer, now,
    options.skipQuota ? "inventory" : "both");
  rateLimits.push(...codex.rateLimits);
  if (codex.runtimeQuota) runtimeQuota.codex = codex.runtimeQuota;
  return { login: codex.login, accounts: codex.accounts, models: codex.models, catalogProblem: codex.catalogProblem,
    ...("apiKeyAuth" in codex && codex.apiKeyAuth && { apiKeyAuth: true as const }) };
}

/** The Antigravity CLI: its version gate, then the cached or fresh sign-in check over ACP. */
export function probeAgyRow({ binary, env, printed, options, timeoutMs, at }: ProbeContext) {
  return probeAgy(binary, env, printed, options, timeoutMs, at);
}

/** OpenCode CLI probe: CLI-reported sign-in (`opencode auth list`) plus passive model catalog (`opencode models`). */
export async function probeOpencodeRow(ctx: ProbeContext): Promise<ProbeRow> {
  const loginCtx: LoginContext = {
    env: ctx.env, home: userHome(ctx.env), binary: ctx.binary, run: ctx.run, timeoutMs: ctx.timeoutMs,
  };
  const info = await checkOpencodeLogin(loginCtx).catch((): LoginInfo => ({
    state: "unknown", method: null, detail: "login check failed",
  }));
  const models = info.state !== "logged_out"
    ? await probeOpencodeModels(loginCtx).catch(() => undefined)
    : undefined;
  return {
    login: info.state,
    accounts: [],
    ...(models && { models }),
  };
}

/** Generic managed-ACP runtime probe: CLI-reported login check plus upfront and observed model catalog. */
export async function probeManagedAcpRow(
  ctx: ProbeContext,
  spec: {
    id: RuntimeId;
    login: (loginCtx: LoginContext) => Promise<LoginInfo>;
    probeModels?: (loginCtx: LoginContext) => Promise<RuntimeModel[] | undefined>;
    normalizeVersion?: (version: string | null) => string | null;
  },
): Promise<ProbeRow> {
  const loginCtx: LoginContext = {
    env: ctx.env, home: userHome(ctx.env), binary: ctx.binary, run: ctx.run, timeoutMs: ctx.timeoutMs,
  };
  const info = await spec.login(loginCtx).catch((): LoginInfo => ({
    state: "unknown", method: null, detail: "login check failed",
  }));
  const version = spec.normalizeVersion ? spec.normalizeVersion(ctx.parsedVersion ?? null) : (ctx.parsedVersion ?? null);
  const probedModels = spec.probeModels && info.state !== "logged_out"
    ? await spec.probeModels(loginCtx).catch(() => undefined)
    : undefined;
  const models = probedModels ?? ctx.options.managedAcp?.[spec.id]?.catalog.models(version);
  return {
    login: info.state,
    accounts: [],
    ...(models && { models }),
    ...(spec.normalizeVersion && { version }),
  };
}

/** Pi coding agent probe: short-lived RPC `get_available_models` for login state and catalog, falling back to `--list-models`. */
export async function probePiRow(ctx: ProbeContext): Promise<ProbeRow> {
  const rpc = await (ctx.options.probePi ?? probePiRpc)(ctx.binary, ctx.env, ctx.timeoutMs).catch((): PiProbeResult => ({ login: "unknown" }));
  if (rpc.login !== "unknown") {
    return { login: rpc.login, accounts: [], ...(rpc.models && { models: rpc.models }) };
  }
  const loginCtx: LoginContext = {
    env: ctx.env, home: userHome(ctx.env), binary: ctx.binary, run: ctx.run, timeoutMs: ctx.timeoutMs,
  };
  const fallback = await checkPiLogin(loginCtx).catch((): LoginInfo => ({ state: "unknown", method: null, detail: "login check failed" }));
  const models = fallback.state === "logged_in"
    ? await parsePiListModels(loginCtx).catch(() => undefined)
    : undefined;
  return { login: fallback.state, accounts: [], ...(models && { models }) };
}

/**
 * The sign-in state the inventory publishes for a Codex install, asked of its app-server the same way, or undefined where it
 * does not answer. `bosund status` shows it, so that an API-key login reads there as it does everywhere else.
 */
export async function probeCodexLogin(binary: string, env: Env, timeoutMs: number,
  read: CodexAccountReader = readCodexAccountViaAppServer): Promise<LoginState | undefined> {
  const codex = await probeCodex(binary, env, timeoutMs, read, Date.now, "inventory");
  return codex.problem === "transport" ? undefined : codex.login;
}

/** Locate each runtime, read its version, login and account, and run a health check. */
export async function probeRuntimes(options: ProbeOptions = {}, onProbed?: (row: ProbedRuntime) => void, only?: RuntimeId): Promise<ProbeResult> {
  const inheritedEnv = options.env ?? process.env;
  const run = options.run ?? runArgv;
  const extraDirs = options.extraDirs ?? defaultExtraDirs(inheritedEnv);
  const extraCandidates = options.extraCandidates ?? defaultExtraCandidates(inheritedEnv);
  const timeoutMs = options.timeoutMs ?? 15_000;
  const now = options.now ?? Date.now;
  const rateLimits: RateLimitObservation[] = [];
  const runtimeQuota: NativeRuntimeQuota = {};

  const selected = only !== undefined
    ? [descriptor(only)].filter((spec): spec is RuntimeDescriptor => spec !== undefined)
    : activeDescriptors();
  const probes = selected.map(async (spec): Promise<ProbedRuntime> => {
    const env = spec.loginShellEnv ? options.nativeEnv ?? inheritedEnv : inheritedEnv;
    const at = now();
    const base = { id: spec.id, name: spec.name };
    const binary = findBinary(spec.binary.command, env, extraDirs, extraCandidates[spec.id] ?? []);
    if (binary === null) {
      return {
        ...base, installed: false, path: null, version: null, login: "unknown", accounts: [],
        health: failed(at, { class: "runtime_unavailable", retryable: false, message: "not installed" }),
      };
    }
    const versionRes = await run([binary, "--version"], { env: spec.versionEnv.probe(env), timeoutMs });
    const context: ProbeContext = { binary, env, run, timeoutMs, at, now, options, rateLimits, runtimeQuota, printed: null };
    if (spec.version === "first_line") {
      // The literal first line printed is the version the runtime's own grammar checks. A failed invocation does not
      // decide either: the runtime's probe starts the process and the version it reports decides.
      const printed = versionRes.timedOut || versionRes.exitCode !== 0 ? null : firstLine(versionRes.stdout);
      const row = await spec.probe!({ ...context, printed });
      return { ...base, installed: true, path: binary, accounts: [], ...row } as ProbedRuntime;
    }
    const version = versionRes.exitCode !== 0 ? null : (parseVersion(versionRes.stdout) ?? parseVersion(versionRes.stderr));
    if (versionRes.timedOut || versionRes.exitCode !== 0) {
      return {
        ...base, installed: true, path: binary, version: null, login: "unknown", accounts: [],
        health: versionRes.timedOut
          ? failed(at, { class: "transport_error", retryable: true, message: "--version timed out" })
          : failed(at, { class: "runtime_unavailable", retryable: false, message: `--version exited with ${versionRes.exitCode}` }),
      };
    }
    let login: RuntimeInventory["login"];
    let accounts: ProbedAccount[] = [];
    let models: RuntimeModel[] | undefined;
    let catalogProblem: ModelCatalogProblem | undefined;
    let apiKeyAuth: true | undefined;
    let finalVersion = version;
    if (spec.probe) {
      const probed = await spec.probe({ ...context, parsedVersion: version }) as ProbeRow & { login: RuntimeInventory["login"]; accounts: ProbedAccount[] };
      ({ login, accounts, models, catalogProblem, apiKeyAuth } = probed);
      if (probed.version !== undefined) finalVersion = probed.version;
    } else {
      const info = await spec
        .login({ env, home: userHome(env), binary, run, timeoutMs })
        .catch(() => ({ state: "unknown" as const }));
      login = info.state;
    }
    // Health means the installed CLI runs (`--version` answered above). Login and account reads are
    // information only and never make a runtime unhealthy (T3 Code / Orca, #126).
    const health: HealthCheck = healthy(at);
    return { ...base, installed: true, path: binary, version: finalVersion, login, accounts, health,
      ...(apiKeyAuth && { apiKeyAuth }), ...(models && { models }), ...(catalogProblem && { catalogProblem }) };
  });
  const runtimes = await Promise.all(probes.map(async probe => {
    const row = await probe;
    onProbed?.(row);
    return row;
  }));
  return { runtimes, rateLimits, runtimeQuota };
}
