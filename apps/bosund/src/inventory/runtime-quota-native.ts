import { isUsageModelId } from "@bosun/identity";
import {
  CLAUDE_QUOTA_FAMILIES, CLAUDE_QUOTA_PLANS, CODEX_QUOTA_PLANS, MAX_CLAUDE_QUOTA_WINDOWS,
  MAX_CODEX_RESET_CREDIT_COUNT, MAX_CODEX_RESET_CREDIT_ROWS, compareCodexResetCredits, isCodexResetCreditTitle,
  type ClaudeExtraUsage, type ClaudeQuotaScope, type ClaudeQuotaWindow, type ClaudeRuntimeQuota,
  type CodexPaidCredits, type CodexQuotaAccess, type CodexResetCredit, type CodexResetCreditDetails,
  type CodexRuntimeQuota, type RuntimeQuotaMoney,
} from "@bosun/protocol";
import { object, type JsonObject } from "../adapters/codex/rpc.ts";
import type { QuotaSnapshot } from "../adapters/types.ts";

/** Accounts and window IDs in this module are machine-local. The publisher substitutes sealed aliases. */
export type NativeCodexQuota = CodexRuntimeQuota;
export type NativeClaudeQuotaWindow = ClaudeQuotaWindow & { observedAt: number };
export type NativeClaudeQuota = Omit<ClaudeRuntimeQuota, "windows"> & { windows: NativeClaudeQuotaWindow[] };
export type NativeCodexResetCredits = Omit<CodexResetCreditDetails, "account">;
export interface NativeRuntimeQuota { codex?: NativeCodexQuota; claude?: NativeClaudeQuota }

const bool = (value: unknown): boolean | null => typeof value === "boolean" ? value : null;
const percent = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value >= 0
  ? Math.min(value, 100) : null;
const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function enumPlan<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  if (typeof value !== "string") return null;
  const normalized = value.toLowerCase();
  return allowed.find(plan => plan === normalized) ?? null;
}

function consistentPlan<T extends string>(preferred: unknown, alternate: unknown, allowed: readonly T[]): T | null {
  const first = enumPlan(preferred, allowed);
  const second = enumPlan(alternate, allowed);
  if (preferred === null || preferred === undefined) return second;
  return second !== null && second !== first ? null : first;
}

function creditBalance(raw: unknown): string | null {
  if (typeof raw !== "string" || !/^(0|[1-9][0-9]{0,11})(?:\.[0-9]+)?$/.test(raw)) return null;
  const [whole, decimal] = raw.split(".");
  const fractional = decimal?.replace(/0+$/, "");
  if (fractional && fractional.length > 6) return null;
  return whole + (fractional ? "." + fractional : "");
}

function paidCredits(raw: unknown): CodexPaidCredits | null {
  const state = object(raw);
  if (typeof state?.hasCredits !== "boolean" || typeof state.unlimited !== "boolean") return null;
  return { hasCredits: state.hasCredits, unlimited: state.unlimited, balance: creditBalance(state.balance) };
}

function resetCount(raw: unknown): number | null {
  const value = object(raw)?.availableCount;
  return integer(value) && value <= MAX_CODEX_RESET_CREDIT_COUNT ? value : null;
}

export function codexSpendControl(limits: JsonObject): boolean | null {
  const keyed = object(limits.rateLimitsByLimitId);
  const flags = [limits, object(limits.rateLimits), ...Object.values(keyed ?? {}).map(object)];
  return flags.some(value => value?.spendControlReached === true) ? true
    : flags.some(value => value?.spendControlReached === false) ? false : null;
}

export function codexQuotaAccess(limits: JsonObject): CodexQuotaAccess {
  const legacy = object(limits.rateLimits);
  const accountWide = legacy?.limitId === "codex" ? legacy : undefined;
  const keyed = object(object(limits.rateLimitsByLimitId)?.codex);
  const chosen = keyed ?? accountWide;
  const preferred = paidCredits(chosen?.credits);
  const alternative = keyed ? paidCredits(accountWide?.credits) : null;
  const ordinary = bool(limits.ordinaryUsageAllowed);
  const spend = codexSpendControl(limits);
  if (spend === true) return "blocked";
  if (ordinary === true) return "ordinary";
  if (ordinary !== false) return "unknown";
  const depleted = [keyed, accountWide].some(bucket => bucket?.rateLimitReachedType === "workspace_owner_credits_depleted" ||
    bucket?.rateLimitReachedType === "workspace_member_credits_depleted");
  if (depleted) return "blocked";
  const available = preferred ? preferred.hasCredits || preferred.unlimited : undefined;
  if (alternative && available !== (alternative.hasCredits || alternative.unlimited)) return "unknown";
  if (available === false) return "blocked";
  return available === true && spend === false ? "paid_only" : "unknown";
}

export function normalizeCodexQuota(account: string, accountResponse: unknown, limits: JsonObject | null, observedAt: number): NativeCodexQuota | undefined {
  const fallbackPlan = object(object(accountResponse)?.account)?.planType;
  const legacy = object(limits?.rateLimits);
  const accountWide = legacy?.limitId === "codex" ? legacy : undefined;
  const keyed = object(object(limits?.rateLimitsByLimitId)?.codex);
  const chosen = keyed ?? accountWide;
  const plan = consistentPlan(chosen?.planType, fallbackPlan, CODEX_QUOTA_PLANS);
  if (!limits && plan === null) return undefined;
  return { account, observedAt, plan, ordinaryUsageAllowed: bool(limits?.ordinaryUsageAllowed),
    spendControlReached: limits ? codexSpendControl(limits) : null,
    paidCredits: paidCredits(chosen?.credits), resetCreditCount: resetCount(limits?.rateLimitResetCredits),
    access: limits ? codexQuotaAccess(limits) : "unknown" };
}

function epochSeconds(raw: unknown): number | null {
  if (!integer(raw) || raw === 0 || raw > Math.floor(Number.MAX_SAFE_INTEGER / 1_000)) return null;
  return raw * 1_000;
}

function creditTitle(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const encoder = new TextEncoder();
  const projected = raw.replace(/[\p{Cc}\p{Cf}]/gu, "").normalize("NFC").trim();
  let title = "";
  let bytes = 0;
  for (const scalar of projected) {
    bytes += encoder.encode(scalar).length;
    if (bytes > 120) break;
    title += scalar;
  }
  title = title.trimEnd();
  return isCodexResetCreditTitle(title) ? title : null;
}

export function normalizeCodexResetCredits(limits: JsonObject, observedAt: number): NativeCodexResetCredits | null {
  const summary = object(limits.rateLimitResetCredits);
  const availableCount = resetCount(summary);
  if (availableCount === null) return null;
  if (!Array.isArray(summary?.credits)) {
    return { observedAt, availableCount, earliestExpiryAt: null, credits: null, complete: false };
  }
  const ids = new Set<string>();
  const rows: CodexResetCredit[] = [];
  let lost = false;
  for (const raw of summary.credits) {
    const credit = object(raw);
    if (!credit || typeof credit.status !== "string" || typeof credit.resetType !== "string") {
      lost = true;
      continue;
    }
    if (credit.status !== "available" || credit.resetType !== "codexRateLimits") continue;
    const expiresAt = epochSeconds(credit.expiresAt);
    const id = credit.id;
    if (typeof id !== "string" || !id.length || (expiresAt === null && credit.expiresAt !== null)) {
      lost = true;
      continue;
    }
    if ((expiresAt !== null && expiresAt <= observedAt) || ids.has(id)) continue;
    ids.add(id);
    rows.push({ title: creditTitle(credit.title), expiresAt });
  }
  rows.sort(compareCodexResetCredits);
  const credits = rows.slice(0, MAX_CODEX_RESET_CREDIT_ROWS);
  const complete = !lost && rows.length === availableCount && credits.length === rows.length;
  return { observedAt, availableCount, earliestExpiryAt: complete ? credits[0]?.expiresAt ?? null : null, credits, complete };
}

type Family = Extract<ClaudeQuotaScope, { kind: "family" }>["family"];
type WindowDescription = Pick<ClaudeQuotaWindow, "id" | "kind" | "scope">;
const familyOf = (raw: unknown): Family | undefined => CLAUDE_QUOTA_FAMILIES.find(family => family === raw);

function windowDescription(kind: ClaudeQuotaWindow["kind"], scope: ClaudeQuotaScope, slot?: string): WindowDescription {
  const discriminator = scope.kind === "family" ? scope.family : scope.kind === "models" ? scope.models.join(",") : "";
  return { id: [kind, scope.kind, discriminator, slot].filter(Boolean).join(":"), kind, scope };
}

function flatClaudeWindow(name: string): WindowDescription | undefined {
  if (name === "five_hour") return windowDescription("five_hour", { kind: "account" });
  if (name === "seven_day") return windowDescription("weekly", { kind: "account" });
  if (name === "seven_day_overage_included") return windowDescription("weekly", { kind: "unresolved" }, "overage_included");
  if (!name.startsWith("seven_day_")) return undefined;
  const family = familyOf(name.slice("seven_day_".length));
  return family && windowDescription("weekly", { kind: "family", family });
}

/** Accept named public native models and exact first-party display names, stripping deployment suffixes. */
export function normalizePublicClaudeQuotaModel(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length > 120) return undefined;
  const label = raw.trim().toLowerCase().replace(/\[1m\]$/, "");
  const display = /^(?:claude )?(opus|sonnet|haiku|fable|mythos) (\d{1,4}(?:[.-]\d{1,4}){0,2})$/.exec(label);
  const unwrapped = label.replace(/^(?:(?:us|eu|apac|global)\.)?anthropic\./, "").replace(/^anthropic\//, "")
    .replace(/-v\d+:\d+$/, "");
  const suffix = /-(20[2-9]\d)(\d{2})(\d{2})$/.exec(unwrapped);
  if (suffix) {
    const day = `${suffix[1]}-${suffix[2]}-${suffix[3]}`;
    const time = Date.parse(day + "T00:00:00Z");
    if (!Number.isFinite(time) || !new Date(time).toISOString().startsWith(day + "T")) return undefined;
  }
  const id = display ? `claude-${display[1]}-${display[2]!.replaceAll(".", "-")}`
    : suffix ? unwrapped.slice(0, suffix.index) : unwrapped;
  return isUsageModelId("claude", id) ? id : undefined;
}

function structuredScope(entry: JsonObject, isModelScoped: boolean): ClaudeQuotaScope {
  const scope = object(entry.scope);
  if (!isModelScoped && (entry.scope === "account" || scope?.kind === "account")) return { kind: "account" };
  const family = familyOf(scope?.family ?? object(scope?.model)?.family ?? entry.model_family);
  if (family) return { kind: "family", family };
  const explicit = Array.isArray(scope?.models) ? scope.models : [scope?.model ?? entry.model ?? entry];
  if (explicit.length < 1 || explicit.length > 8) return { kind: "unresolved" };
  const models = explicit.map(value => {
    const model = object(value);
    return model ? normalizePublicClaudeQuotaModel(model.model_slug ?? model.id ?? model.display_name) : normalizePublicClaudeQuotaModel(value);
  }).filter(model => model !== undefined);
  if (models.length !== explicit.length) return { kind: "unresolved" };
  return { kind: "models", models: [...new Set(models)].sort() };
}

function resetIso(raw: unknown): number | null {
  if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(raw)) return null;
  const day = raw.slice(0, 10);
  const midnight = new Date(day + "T00:00:00Z");
  if (!Number.isFinite(midnight.getTime()) || !midnight.toISOString().startsWith(day + "T")) return null;
  const value = Date.parse(raw);
  return integer(value) && value > 0 ? value : null;
}

function blocked(raw: unknown): boolean | null {
  if (raw === "rejected") return true;
  if (raw === "allowed" || raw === "allowed_warning") return false;
  return null;
}

function windowData(description: WindowDescription, entry: JsonObject, observedAt: number): NativeClaudeQuotaWindow | undefined {
  const used = percent(entry.utilization ?? entry.percent);
  const resetAt = resetIso(entry.resets_at);
  const denied = bool(entry.blocked) ?? blocked(entry.status);
  if (used === null && resetAt === null && denied === null) return undefined;
  return { ...description, remaining: used === null ? null : 1 - used / 100, resetAt, blocked: denied, observedAt };
}

function money(raw: unknown): RuntimeQuotaMoney | null {
  const value = object(raw);
  if (!integer(value?.amount_minor) || !integer(value?.exponent) || value.exponent > 6 ||
      typeof value.currency !== "string" || !/^[A-Z]{3}$/.test(value.currency)) return null;
  return { amountMinor: value.amount_minor, currency: value.currency, exponent: value.exponent };
}

function normalizeExtraUsage(limits: JsonObject): ClaudeExtraUsage | null {
  const extra = object(limits.extra_usage);
  const spend = object(limits.spend);
  const enabled = bool(extra?.is_enabled) ?? bool(spend?.enabled);
  if (enabled === null) return null;
  const usedMoney = money(spend?.used);
  const limitMoney = money(spend?.limit);
  const sameUnit = usedMoney !== null && limitMoney !== null && usedMoney.currency === limitMoney.currency &&
    usedMoney.exponent === limitMoney.exponent;
  const used = sameUnit ? usedMoney : null;
  const limit = sameUnit ? limitMoney : null;
  const usedPercent = used !== null && limit !== null && limit.amountMinor > 0
    ? percent(used.amountMinor / limit.amountMinor * 100) : percent(extra?.utilization);
  const flags = [bool(spend?.blocked), blocked(spend?.status), bool(extra?.spend_blocked), blocked(extra?.status)];
  const spendBlocked = flags.includes(true) || (enabled === true && (limit?.amountMinor === 0 || extra?.monthly_limit === 0))
    ? true : flags.includes(false) ? false : null;
  return { enabled, spendBlocked, usedPercent, used, limit };
}

const scopePriority = (scope: ClaudeQuotaScope) => scope.kind === "account" ? 0 : scope.kind === "unresolved" ? 2 : 1;

export function normalizeClaudeQuota(account: string, raw: unknown, observedAt: number): NativeClaudeQuota | undefined {
  const response = object(raw);
  const plan = consistentPlan(response?.subscription_type, response?.initializationPlan, CLAUDE_QUOTA_PLANS);
  const limits = response?.rate_limits_available === true ? object(response.rate_limits) : undefined;
  if (!limits && plan === null) return undefined;
  const windows = new Map<string, NativeClaudeQuotaWindow>();
  const put = (description: WindowDescription, entry: JsonObject) => {
    const row = windowData(description, entry, observedAt);
    if (row) windows.set(row.id, row);
  };
  if (limits) {
    for (const name of ["five_hour", "seven_day", ...CLAUDE_QUOTA_FAMILIES.map(family => `seven_day_${family}`), "seven_day_overage_included"]) {
      const entry = object(limits[name]);
      if (entry) put(flatClaudeWindow(name)!, entry);
    }
    const structured = Array.isArray(limits.limits) ? limits.limits : [];
    const scoped = Array.isArray(limits.model_scoped) ? limits.model_scoped : [];
    for (const [entries, legacy] of [[scoped, true], [structured, false]] as const) {
      for (const [index, value] of entries.entries()) {
        const entry = object(value);
        if (!entry) continue;
        const kind = legacy || entry.kind === "weekly_scoped" || entry.kind === "weekly" || entry.kind === "seven_day" ? "weekly"
          : entry.kind === "five_hour" ? "five_hour" : entry.kind === "other" ? "other" : undefined;
        if (!kind) continue;
        const scope = structuredScope(entry, legacy || entry.kind === "weekly_scoped");
        const locator = entry.id ?? object(object(entry.scope)?.model)?.display_name ?? entry.display_name;
        const slot = scope.kind === "unresolved" ? (typeof locator === "string" && locator.length <= 256
          ? new Bun.CryptoHasher("sha256").update(locator).digest("hex") : `${legacy ? "model_scoped" : "limits"}:${index}`) : undefined;
        put(windowDescription(kind, scope, slot), entry);
      }
    }
  }
  return { account, observedAt, plan, windows: [...windows.values()].sort((a, b) =>
    scopePriority(a.scope) - scopePriority(b.scope) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(0, MAX_CLAUDE_QUOTA_WINDOWS),
    extraUsage: limits ? normalizeExtraUsage(limits) : null };
}

export function normalizeClaudeQuotaEvent(snapshot: QuotaSnapshot): NativeClaudeQuotaWindow | undefined {
  if (snapshot.runtime !== "claude" || !snapshot.window) return undefined;
  const description = flatClaudeWindow(snapshot.window);
  if (!description) return undefined;
  const used = percent(snapshot.utilization === null ? null : snapshot.utilization * 100);
  return { ...description, remaining: used === null ? null : 1 - used / 100, resetAt: snapshot.resetsAt,
    blocked: blocked(snapshot.status), observedAt: snapshot.at };
}
