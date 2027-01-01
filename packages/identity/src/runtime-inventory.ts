// BOS-303's machine runtime summary inside the encrypted §11.5 discovery body.
import { isProfileRuntime, readRuntimeProfiles, type ProfileId } from "@bosun/protocol";
import { readRuntimeUpdate, type RuntimeUpdate } from "./runtime-update.ts";

export const RUNTIME_IDS = [
  "claude", "codex", "dsh", "agy", "cursor", "opencode", "grok", "kiro", "pi", "muse", "fx", "devin",
] as const;
export const LIMIT_WINDOWS = ["five_hour", "weekly", "primary", "secondary", "unknown"] as const;
export const MODEL_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type ModelEffort = typeof MODEL_EFFORTS[number];

export interface RuntimeModel {
  id: string;
  label: string;
  description?: string;
  default?: boolean;
  efforts?: ModelEffort[];
  defaultEffort?: ModelEffort;
  /** The agent said that this model has no levels. Without it and without `efforts`, Antigravity has not told yet. */
  noEfforts?: boolean;
  fast?: boolean;
}

/** What a runtime with an API key says about its login. Codex keeps `unknown`, since it has no subscription then. */
const API_KEY_LOGIN: Partial<Record<typeof RUNTIME_IDS[number], RuntimeSummary["login"]>> = { codex: "unknown", claude: "logged_in" };
/** The server that gets the key, from a report that says the runtime runs with one. */
export const readApiKeyHost = (value: unknown): string | undefined =>
  typeof value === "string" && /^[\w.:[\]-]{1,260}$/.test(value) ? value : undefined;
const NO_RESET_MAX_AGE_MS = 15 * 60_000;

export interface RuntimeLimitSummary {
  window: typeof LIMIT_WINDOWS[number];
  remaining: number | null;
  resetAt: number | null;
  /** Expire a measurement even when the runtime gave no reset time. */
  observedAt?: number;
  limited: boolean;
}

export interface RuntimeQuotaWindow extends RuntimeLimitSummary {
  /** True when the window has not started consuming yet (100% left and resetAt ≈ observedAt + windowLength). */
  notStarted?: true;
}

export interface RuntimeQuotaGroup {
  /** Stable group key, e.g. "gemini", "3p", "default". */
  key: string;
  /** Human-readable group heading (e.g. "Gemini 模型", "Claude & GPT 模型"). Omit for single default group. */
  label?: string;
  windows: RuntimeQuotaWindow[];
}

export const QUOTA_ERROR_REASONS = ["network", "timeout", "failed", "unreadable", "stopped", "outdated", "rate_limited"] as const;
/** The last reading of the quota failed, so every number of the row is older than `at` (§11.5). */
export interface RuntimeQuotaError {
  reason: typeof QUOTA_ERROR_REASONS[number];
  at: number;
  /** The person refreshed a moment ago, and the machine does not ask again for them before this time. */
  retryAt?: number;
}

export interface SpentTokens {
  /** With the cached part. */
  input: number;
  output: number;
  cached: number;
  /** Null when one of the models has no known price. */
  costUsd: number | null;
}

export interface RuntimeSummary {
  id: typeof RUNTIME_IDS[number];
  version: string | null;
  login: "logged_in" | "logged_out" | "unknown";
  /** Runs with an API key. Grants no subscription, billing permission or quota. */
  apiKeyAuth?: true;
  /** The server that gets the key instead of OpenAI or Anthropic: its name, and its port if it names one (§5.19). */
  apiKeyHost?: string;
  /** A transient probe failure. Never a credential or permission to use the runtime. */
  loginProbeFailed?: true;
  nativeUsage?: { label: string; value: number; unit: "%" | "tokens" | "次"; at: number; resetAt?: number }[];
  /** Latest runtime reading. Older senders omit the thread and cannot populate thread details. */
  contextUsage?: { threadId?: string; used: number; size: number; at: number };
  /** Latest reading per thread, most recent first. */
  contextUsages?: { threadId: string; used: number; size: number; at: number }[];
  /** Empty thread denotes the daily total across all threads. */
  /** What each thread and its last turn used, most recent first. */
  threadUsages?: { threadId: string; at: number; total: SpentTokens; turn: SpentTokens }[];
  turnUsage?: { thread: string; day: string; at: number; input: number; output: number; cached: number }[];
  accountCount: number | null;
  /** Result of the local availability probe, when the machine reports it. */
  healthy?: boolean;
  /** The daemon's DSH launch settings. Older reports may omit them. */
  privacy?: { sessionLogUpload?: boolean; telemetry?: boolean };
  /** Windows observed for this runtime's active account on this machine. */
  limits: RuntimeLimitSummary[];
  /** Structured per-model-group quota windows (e.g. Antigravity Gemini vs Claude & GPT). */
  quotaGroups?: RuntimeQuotaGroup[];
  quotaError?: RuntimeQuotaError;
  /** The sign-in has no plan with a quota, for example because it is an API key. */
  quotaNone?: true;
  models?: RuntimeModel[];
  /** Native-mediated profiles (§5.3) the writer executes for this runtime now; only ids known for the runtime are kept. */
  profiles?: ProfileId[];
  /**
   * Why an installed CLI cannot run: its version is below the writer's supported minimum, the writer quarantined that
   * version, or could not save a quarantine it applied. The last two are kept for `agy` only (§10.5).
   */
  buildState?: RuntimeBuildState;
  /** §5.16: what the writer last learned about a newer release of this CLI. Only a legal object is kept. */
  update?: RuntimeUpdate;
  /** The writer relays this runtime's questions as question cards (§10.5, Questions); absent when it does not. */
  relaysQuestions?: true;
}

export const RUNTIME_BUILD_STATES = ["outdated", "quarantined", "quarantine_unsaved"] as const;
export type RuntimeBuildState = typeof RUNTIME_BUILD_STATES[number];

/** The local probe can fall back to arbitrary CLI output. Publish only version numbers. */
export function runtimeVersion(value: unknown): string | null {
  return typeof value === "string" && /^\d{1,8}\.\d{1,8}(?:\.\d{1,8})?(?:-(?:alpha|beta|rc|dev|canary)(?:\.?\d{1,8}(?:\.\d{1,8}){0,4})?)?$/.test(value)
    ? value : null;
}

export function runtimeLimitIsCurrent(limit: Pick<RuntimeLimitSummary, "resetAt" | "observedAt">, now: number): boolean {
  if (limit.resetAt !== null) return Number.isSafeInteger(limit.resetAt) && limit.resetAt > now && limit.resetAt <= 8.64e15;
  const at = limit.observedAt;
  return typeof at === "number" && Number.isSafeInteger(at) && at > 0 && now >= at && now - at < NO_RESET_MAX_AGE_MS;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

export function readRuntimeModels(raw: unknown): RuntimeModel[] | undefined {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 32) return undefined;
  const models: RuntimeModel[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const row = object(entry);
    if (!row) return undefined;
    const { id, label, description, default: isDefault, efforts, defaultEffort, noEfforts, fast } = row;
    if (typeof id !== "string" || !id || seen.has(id) ||
        typeof label !== "string" || label.length < 1 || label.length > 40 ||
        (description !== undefined && (typeof description !== "string" || description.length > 80)) ||
        (isDefault !== undefined && typeof isDefault !== "boolean") ||
        (fast !== undefined && typeof fast !== "boolean")) return undefined;
    const ordered = Array.isArray(efforts) ? MODEL_EFFORTS.filter(value => efforts.includes(value)) : [];
    if (efforts !== undefined && (!Array.isArray(efforts) || !ordered.length ||
        ordered.length !== efforts.length || ordered.some((value, i) => value !== efforts[i]))) return undefined;
    const defaultValue = ordered.find(value => value === defaultEffort);
    if (defaultEffort !== undefined && !defaultValue) return undefined;
    seen.add(id);
    models.push({ id, label, ...(description !== undefined && { description }),
      ...(isDefault !== undefined && { default: isDefault }), ...(ordered.length && { efforts: ordered }),
      ...(defaultValue && { defaultEffort: defaultValue }), ...(noEfforts === true && !ordered.length && { noEfforts }),
      ...(fast !== undefined && { fast }) });
  }
  return models.filter(model => model.default === true).length === 1 ? models : undefined;
}

/** A reason that this reader does not know is still a failure. */
export function readRuntimeQuotaError(raw: unknown): RuntimeQuotaError | undefined {
  const error = object(raw);
  const isTime = (at: unknown): at is number => typeof at === "number" && Number.isSafeInteger(at) && at > 0 && at <= 8.64e15;
  if (!error || typeof error.reason !== "string" || !isTime(error.at)) return undefined;
  return { reason: QUOTA_ERROR_REASONS.find(reason => reason === error.reason) ?? "failed", at: error.at,
    ...(isTime(error.retryAt) && { retryAt: error.retryAt }) };
}

/** `at` is the inventory's own timestamp; it bounds how far ahead an update check's time may be (§11.5). */
export function readRuntimeSummaries(raw: unknown, at?: number): RuntimeSummary[] | null {
  if (!Array.isArray(raw)) return null;
  const rows = raw.map(object);
  const runtimes = RUNTIME_IDS.flatMap<RuntimeSummary>(id => {
    const row = rows.find(entry => entry?.id === id);
    if (!row) return [];
    const login = row.login === "logged_in" || row.login === "logged_out" || row.login === "unknown" ? row.login :
      row.loggedIn === true ? "logged_in" : row.loggedIn === false ? "logged_out" : "unknown";
    const accountCount = row.accountCount;
    const count = typeof accountCount === "number" && Number.isSafeInteger(accountCount) &&
      (login === "logged_in" ? accountCount > 0 : login === "logged_out" && accountCount === 0) ? accountCount : null;
    const entries = Array.isArray(row.limits) && login === "logged_in" ? row.limits.map(object) : [];
    const limits = LIMIT_WINDOWS.flatMap(window => {
      const limit = entries.find(entry => entry?.window === window);
      if (!limit) return [];
      const { remaining, resetAt, limited, observedAt } = limit;
      const ratio = typeof remaining === "number" && remaining >= 0 && remaining <= 1 ? remaining : null;
      const reset = typeof resetAt === "number" && Number.isSafeInteger(resetAt) && resetAt > 0 && resetAt <= 8.64e15 ? resetAt : null;
      const observed = typeof observedAt === "number" && Number.isSafeInteger(observedAt) &&
        observedAt > 0 && observedAt <= 8.64e15;
      return ratio !== null || limited === true ? [{
        window, remaining: ratio, resetAt: reset, limited: limited === true, ...(observed && { observedAt }),
      }] : [];
    });
    const privacy = id === "dsh" ? object(row.privacy) : undefined;
    const sessionLogUpload = privacy?.sessionLogUpload;
    const telemetry = privacy?.telemetry;
    const models = readRuntimeModels(row.models);
    const profiles = readRuntimeProfiles(id, row.profiles);
    const buildState = (isProfileRuntime(id) || (id === "claude" && row.buildState === "outdated")) && (RUNTIME_BUILD_STATES as readonly unknown[]).includes(row.buildState)
      ? row.buildState as RuntimeBuildState : undefined;
    const version = runtimeVersion(row.version);
    const validCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
    const readSpent = (value: unknown): SpentTokens | undefined => {
      const spent = object(value);
      if (!spent || !validCount(spent.input) || !validCount(spent.output) || !validCount(spent.cached)) return;
      const { input, output, cached, costUsd } = spent;
      return { input, output, cached, costUsd: typeof costUsd === "number" && Number.isFinite(costUsd) && costUsd >= 0 ? costUsd : null };
    };
    const readContext = (value: unknown) => {
      const context = object(value);
      if (!context || !validCount(context.used) || !validCount(context.size) || !context.size || !validCount(context.at)) return;
      const threadId = context.threadId;
      if (threadId !== undefined && (typeof threadId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(threadId))) return;
      return {used: context.used, size: context.size, at: context.at, ...(threadId && {threadId})};
    };
    const quotaGroups = Array.isArray(row.quotaGroups) && login !== "logged_out"
      ? row.quotaGroups.slice(0, 16).flatMap<RuntimeQuotaGroup>(entry => {
          const group = object(entry);
          if (!group || typeof group.key !== "string" || !group.key.trim() || group.key.length > 64 || !Array.isArray(group.windows)) return [];
          const label = typeof group.label === "string" && group.label.trim() ? group.label.trim().slice(0, 64) : undefined;
          const seenWindows = new Set<string>();
          const windows = group.windows.slice(0, 16).flatMap<RuntimeQuotaWindow>(wEntry => {
            const w = object(wEntry);
            if (!w || typeof w.window !== "string" || !(LIMIT_WINDOWS as readonly string[]).includes(w.window)) return [];
            if (seenWindows.has(w.window)) return [];
            const { remaining, resetAt, limited, observedAt, notStarted } = w;
            const ratio = typeof remaining === "number" && Number.isFinite(remaining) && remaining >= 0 && remaining <= 1 ? remaining : null;
            const reset = typeof resetAt === "number" && Number.isSafeInteger(resetAt) && resetAt > 0 && resetAt <= 8.64e15 ? resetAt : null;
            const observed = typeof observedAt === "number" && Number.isSafeInteger(observedAt) && observedAt > 0 && observedAt <= 8.64e15;
            if (ratio === null && limited !== true) return [];
            seenWindows.add(w.window);
            return [{
              window: w.window as RuntimeLimitSummary["window"],
              remaining: ratio,
              resetAt: reset,
              limited: limited === true,
              ...(observed && { observedAt }),
              ...(notStarted === true && { notStarted: true as const }),
            }];
          });
          return windows.length > 0 ? [{ key: group.key.trim(), ...(label && { label }), windows }] : [];
        })
      : undefined;
    const quotaError = login === "logged_out" ? undefined : readRuntimeQuotaError(row.quotaError);
    const contextUsage = readContext(row.contextUsage);
    const update = readRuntimeUpdate(row.update, { id, version }, at);
    const apiKeyHost = readApiKeyHost(row.apiKeyHost);
    const withKey = row.login === API_KEY_LOGIN[id] && row.healthy === true && row.apiKeyAuth === true;
    return [{ id, version, login, accountCount: count, limits,
      ...(quotaGroups && quotaGroups.length > 0 && { quotaGroups }),
      ...(quotaError && { quotaError }),
      ...(row.quotaNone === true && login !== "logged_out" && { quotaNone: true as const }),
      ...(withKey && { apiKeyAuth: true as const }),
      ...(withKey && apiKeyHost && { apiKeyHost }),
      // Codex says `unknown` too before anybody signed in. The others only say it when the machine could not find out,
      // and not all of them say so in a field of its own.
      ...(row.login === "unknown" && (id !== "codex" || (row.apiKeyAuth !== true && row.loginProbeFailed === true)) &&
        { loginProbeFailed: true as const }),
      ...(contextUsage && { contextUsage }),
      ...(Array.isArray(row.contextUsages) && {contextUsages: row.contextUsages.slice(0, 128).flatMap(entry => {
        const context = readContext(entry);
        return context?.threadId ? [{ ...context, threadId: context.threadId }] : [];
      })}),
      ...(Array.isArray(row.threadUsages) && {threadUsages: row.threadUsages.slice(0, 64).flatMap(entry => {
        const v = object(entry);
        const [total, turn] = [readSpent(v?.total), readSpent(v?.turn)];
        if (!v || !total || !turn || typeof v.threadId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(v.threadId) || !validCount(v.at)) return [];
        return [{ threadId: v.threadId, at: v.at, total, turn }];
      })}),
      ...(Array.isArray(row.nativeUsage) && {nativeUsage: row.nativeUsage.slice(0,64).flatMap(entry => {
        const v = object(entry);
        if (!v || typeof v.label !== "string" || v.label.length > 100 || typeof v.value !== "number" || !Number.isFinite(v.value) ||
            (v.unit !== "%" && v.unit !== "tokens" && v.unit !== "次") || !validCount(v.at)) return [];
        return [{label:v.label, value:v.value, unit:v.unit, at:v.at, ...(validCount(v.resetAt) && {resetAt:v.resetAt})}];
      })}),
      ...(Array.isArray(row.turnUsage) && { turnUsage: row.turnUsage.slice(0, 218).flatMap(entry => {
        const v = object(entry);
        if (!v || typeof v.thread !== "string" || !/^[A-Za-z0-9_-]{0,128}$/.test(v.thread) ||
            typeof v.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v.day)) return [];
        const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
        if (!count(v.at) || !count(v.input) || !count(v.output) || !count(v.cached)) return [];
        return [{ thread: v.thread, day: v.day, at: v.at, input: v.input, output: v.output, cached: v.cached }];
      }) }),
      ...(update && { update }),
      ...(models && { models }), ...(profiles && { profiles }), ...(buildState && { buildState }),
      ...(typeof row.healthy === "boolean" && { healthy: row.healthy }),
      ...(row.relaysQuestions === true && { relaysQuestions: true as const }),
      ...((typeof sessionLogUpload === "boolean" || typeof telemetry === "boolean") && { privacy: {
        ...(typeof sessionLogUpload === "boolean" && { sessionLogUpload }),
        ...(typeof telemetry === "boolean" && { telemetry }),
      } }),
    }];
  });
  return raw.length > 0 && runtimes.length === 0 ? null : runtimes;
}
