import { canonicalBytes } from "@bosun/crypto";
import { ProtocolError } from "./errors.ts";

export const CODEX_RESET_CREDIT_DETAILS = "codex_reset_credit_details";
export const CODEX_RESET_CREDIT_DETAILS_TTL_MS = 60_000;
export const CODEX_RESET_CREDIT_RESULT_FRESHNESS_MS = 5 * 60_000;
export const MAX_CODEX_RESET_CREDIT_ROWS = 16;
export const MAX_CODEX_RESET_CREDIT_COUNT = 1_000_000;
export const MAX_RUNTIME_QUOTA_BYTES = 24 * 1024;
export const MAX_CLAUDE_QUOTA_WINDOWS = 32;
export const RUNTIME_QUOTA_FRESHNESS_MS = 15 * 60_000;
export const RUNTIME_QUOTA_CLOCK_SKEW_MS = 5 * 60_000;

export const CODEX_QUOTA_PLANS = [
  "free", "go", "plus", "pro", "prolite", "promax", "team", "self_serve_business_prolite",
  "self_serve_business_usage_based", "business", "ent26", "enterprise_cbp_automation",
  "enterprise_cbp_usage_based", "enterprise", "edu", "edu_plus", "edu_pro", "sci", "sci_plus",
] as const;
export const CLAUDE_QUOTA_PLANS = ["pro", "max", "team", "enterprise"] as const;
export const CLAUDE_QUOTA_FAMILIES = ["opus", "sonnet", "haiku", "fable", "mythos"] as const;
const CLAUDE_QUOTA_KINDS = ["five_hour", "weekly", "other"] as const;
const CLAUDE_QUOTA_SCOPES = ["account", "family", "models", "unresolved"] as const;
const CODEX_QUOTA_ACCESS = ["ordinary", "paid_only", "blocked", "unknown"] as const;
const aliasPattern = /^use_[a-z2-7]{26}$/;
const windowPattern = /^qw_[a-z2-7]{26}$/;
const modelPattern = /^claude-(opus|sonnet|haiku|fable|mythos)-[0-9]{1,4}(-[0-9]{1,4}){0,2}$/;
const balancePattern = /^(0|[1-9][0-9]{0,11})(\.[0-9]{0,5}[1-9])?$/;
const wireId = /^[A-Za-z0-9_.:-]{1,128}$/;
const encoder = new TextEncoder();

export type CodexQuotaPlan = (typeof CODEX_QUOTA_PLANS)[number];
export type ClaudeQuotaPlan = (typeof CLAUDE_QUOTA_PLANS)[number];
export type ClaudeQuotaFamily = (typeof CLAUDE_QUOTA_FAMILIES)[number];
export type ClaudeQuotaWindowKind = (typeof CLAUDE_QUOTA_KINDS)[number];
export type CodexQuotaAccess = (typeof CODEX_QUOTA_ACCESS)[number];

export interface CodexPaidCredits {
  hasCredits: boolean;
  unlimited: boolean;
  balance: string | null;
}

export interface CodexRuntimeQuota {
  account: string;
  observedAt: number;
  plan: CodexQuotaPlan | null;
  ordinaryUsageAllowed: boolean | null;
  spendControlReached: boolean | null;
  paidCredits: CodexPaidCredits | null;
  resetCreditCount: number | null;
  access: CodexQuotaAccess;
}

export type ClaudeQuotaScope =
  | { kind: "account" }
  | { kind: "family"; family: ClaudeQuotaFamily }
  | { kind: "models"; models: string[] }
  | { kind: "unresolved" };

export interface ClaudeQuotaWindow {
  id: string;
  kind: ClaudeQuotaWindowKind;
  scope: ClaudeQuotaScope;
  remaining: number | null;
  resetAt: number | null;
  blocked: boolean | null;
}

export interface RuntimeQuotaMoney {
  amountMinor: number;
  currency: string;
  exponent: number;
}

export interface ClaudeExtraUsage {
  enabled: boolean;
  spendBlocked: boolean | null;
  usedPercent: number | null;
  used: RuntimeQuotaMoney | null;
  limit: RuntimeQuotaMoney | null;
}

export interface ClaudeRuntimeQuota {
  account: string;
  observedAt: number;
  plan: ClaudeQuotaPlan | null;
  windows: ClaudeQuotaWindow[];
  extraUsage: ClaudeExtraUsage | null;
}

export interface RuntimeQuotaSnapshot {
  v: 1;
  codex?: CodexRuntimeQuota;
  claude?: ClaudeRuntimeQuota;
}

export interface CodexResetCredit {
  title: string | null;
  expiresAt: number | null;
}

export interface CodexResetCreditDetails {
  account: string;
  observedAt: number;
  availableCount: number;
  earliestExpiryAt: number | null;
  credits: CodexResetCredit[] | null;
  complete: boolean;
}

export interface CodexResetCreditDetailsCommand {
  op: typeof CODEX_RESET_CREDIT_DETAILS;
  account: string;
  expiresAt: number;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exact(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

const int = (value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const stamp = (value: unknown): value is number => int(value, 1);
const stampOrNull = (value: unknown): value is number | null => value === null || stamp(value);
const boolOrNull = (value: unknown): value is boolean | null => value === null || typeof value === "boolean";
const metricOrNull = (value: unknown, max: number): value is number | null =>
  value === null || typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max;

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.exec(value)?.[0] === value;
}

function member<T extends string>(value: unknown, kinds: readonly T[]): value is T {
  return kinds.some(kind => kind === value);
}

export function isRuntimeQuotaAccountAlias(value: unknown): value is string {
  return matches(value, aliasPattern);
}

/** The approved public Claude model ID subset in §11.5.1 and §11.5.4. */
export function isPublicClaudeModelId(value: unknown): value is string {
  return matches(value, modelPattern);
}

export function runtimeQuotaIsCurrent(observedAt: number, now: number): boolean {
  return stamp(observedAt) && observedAt - now <= RUNTIME_QUOTA_CLOCK_SKEW_MS && now - observedAt < RUNTIME_QUOTA_FRESHNESS_MS;
}

function observedWithInventory(observedAt: unknown, publishedAt: number): observedAt is number {
  return stamp(observedAt) && observedAt - publishedAt <= RUNTIME_QUOTA_CLOCK_SKEW_MS;
}

function readPaidCredits(value: unknown): CodexPaidCredits | null | undefined {
  if (value === null) return null;
  if (!object(value) || !exact(value, ["hasCredits", "unlimited", "balance"])) return;
  const { hasCredits, unlimited, balance } = value;
  if (typeof hasCredits !== "boolean" || typeof unlimited !== "boolean" ||
      !(balance === null || matches(balance, balancePattern))) return;
  return { hasCredits, unlimited, balance };
}

function codexAccessAgrees(row: CodexRuntimeQuota): boolean {
  const { spendControlReached, ordinaryUsageAllowed, access, paidCredits } = row;
  if (spendControlReached === true) return access === "blocked";
  if (ordinaryUsageAllowed === true) return access === "ordinary";
  if (ordinaryUsageAllowed === null) return access === "unknown";
  if (access === "ordinary") return false;
  if (access === "paid_only") {
    return spendControlReached === false && !!paidCredits && (paidCredits.hasCredits || paidCredits.unlimited);
  }
  // Depletion and disagreement can only be evaluated from the writer's native response.
  return true;
}

function readCodex(value: unknown, publishedAt: number): CodexRuntimeQuota | undefined {
  if (!object(value) || !exact(value, [
    "account", "observedAt", "plan", "ordinaryUsageAllowed", "spendControlReached", "paidCredits", "resetCreditCount", "access",
  ])) return;
  const { account, observedAt, plan, ordinaryUsageAllowed, spendControlReached, resetCreditCount, access } = value;
  const paidCredits = readPaidCredits(value.paidCredits);
  if (!isRuntimeQuotaAccountAlias(account) || !observedWithInventory(observedAt, publishedAt) ||
      !(plan === null || typeof plan === "string") ||
      !boolOrNull(ordinaryUsageAllowed) || !boolOrNull(spendControlReached) || paidCredits === undefined ||
      !(resetCreditCount === null || int(resetCreditCount, 0, MAX_CODEX_RESET_CREDIT_COUNT)) ||
      typeof access !== "string") return;
  const known = member(access, CODEX_QUOTA_ACCESS);
  const row: CodexRuntimeQuota = { account, observedAt, plan: member(plan, CODEX_QUOTA_PLANS) ? plan : null,
    ordinaryUsageAllowed, spendControlReached, paidCredits, resetCreditCount, access: known ? access : "unknown" };
  if (!known || access === "unknown" || codexAccessAgrees(row)) return row;
}

function readClaudeScope(value: unknown): ClaudeQuotaScope | undefined {
  if (!object(value)) return;
  const { kind, models, family } = value;
  if (kind === "account" || kind === "unresolved") {
    if (exact(value, ["kind"])) return { kind };
  } else if (kind === "family") {
    if (exact(value, ["kind", "family"]) && member(family, CLAUDE_QUOTA_FAMILIES)) return { kind, family };
  } else if (kind === "models" && exact(value, ["kind", "models"]) &&
      Array.isArray(models) && models.length >= 1 && models.length <= 8 && models.every(isPublicClaudeModelId) &&
      models.every((model, index) => index === 0 || models[index - 1]! < model)) {
    return { kind, models: [...models] };
  } else if (typeof kind === "string" && !member(kind, CLAUDE_QUOTA_SCOPES)) return { kind: "unresolved" };
}

/** Apply a scope only to a normalized public Claude model ID (§11.5.4). */
export function claudeQuotaScopeMatches(scope: ClaudeQuotaScope, model: string | null): boolean {
  if (scope.kind === "account") return true;
  if (scope.kind === "unresolved" || !isPublicClaudeModelId(model)) return false;
  return scope.kind === "models" ? scope.models.includes(model) : model.split("-")[1] === scope.family;
}

/** Account-wide, then identifiable scoped, then unresolved, with canonical ID order in each group. */
export function compareClaudeQuotaWindows(a: ClaudeQuotaWindow, b: ClaudeQuotaWindow): number {
  const rank = (scope: ClaudeQuotaScope) => scope.kind === "account" ? 0 : scope.kind === "unresolved" ? 2 : 1;
  return rank(a.scope) - rank(b.scope) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function readClaudeWindow(value: unknown): ClaudeQuotaWindow | undefined {
  if (!object(value) || !exact(value, ["id", "kind", "scope", "remaining", "resetAt", "blocked"])) return;
  const { id, kind, remaining, resetAt, blocked } = value;
  const scope = readClaudeScope(value.scope);
  if (!matches(id, windowPattern) || typeof kind !== "string" || !scope || !metricOrNull(remaining, 1) ||
      !stampOrNull(resetAt) || !boolOrNull(blocked) || (remaining === null && resetAt === null && blocked === null)) return;
  return { id, kind: member(kind, CLAUDE_QUOTA_KINDS) ? kind : "other", scope, remaining, resetAt, blocked };
}

function readMoney(value: unknown): RuntimeQuotaMoney | null | undefined {
  if (value === null) return null;
  if (!object(value) || !exact(value, ["amountMinor", "currency", "exponent"])) return;
  const { amountMinor, currency, exponent } = value;
  if (int(amountMinor, 0) && matches(currency, /^[A-Z]{3}$/) && int(exponent, 0, 6)) {
    return { amountMinor, currency, exponent };
  }
}

function readExtraUsage(value: unknown): ClaudeExtraUsage | null | undefined {
  if (value === null) return null;
  if (!object(value) || !exact(value, ["enabled", "spendBlocked", "usedPercent", "used", "limit"])) return;
  const { enabled, spendBlocked, usedPercent } = value;
  const used = readMoney(value.used);
  const limit = readMoney(value.limit);
  if (typeof enabled === "boolean" && boolOrNull(spendBlocked) && metricOrNull(usedPercent, 100) &&
      used !== undefined && limit !== undefined) {
    return { enabled, spendBlocked, usedPercent, used, limit };
  }
}

function readClaude(value: unknown, publishedAt: number): ClaudeRuntimeQuota | undefined {
  if (!object(value) || !exact(value, ["account", "observedAt", "plan", "windows", "extraUsage"])) return;
  const { account, observedAt, plan, windows } = value;
  const extraUsage = readExtraUsage(value.extraUsage);
  if (!isRuntimeQuotaAccountAlias(account) || !observedWithInventory(observedAt, publishedAt) ||
      !(plan === null || typeof plan === "string") ||
      !Array.isArray(windows) || windows.length > MAX_CLAUDE_QUOTA_WINDOWS || extraUsage === undefined) return;
  const parsed: ClaudeQuotaWindow[] = [];
  const ids = new Set<string>();
  let lastKnown: ClaudeQuotaWindow | undefined;
  for (const raw of windows) {
    const row = readClaudeWindow(raw);
    if (!row || ids.has(row.id)) return;
    if (object(raw) && object(raw.scope) && member(raw.scope.kind, CLAUDE_QUOTA_SCOPES)) {
      if (lastKnown && compareClaudeQuotaWindows(lastKnown, row) > 0) return;
      lastKnown = row;
    }
    ids.add(row.id);
    parsed.push(row);
  }
  return { account, observedAt, plan: member(plan, CLAUDE_QUOTA_PLANS) ? plan : null,
    windows: parsed.sort(compareClaudeQuotaWindows), extraUsage };
}

/** Validate the sealed discovery extension without rejecting other sections on malformed rows. */
export function readRuntimeQuota(value: unknown, publishedAt: number, now?: number): RuntimeQuotaSnapshot | undefined {
  if (!object(value) || !Object.hasOwn(value, "v") || value.v !== 1 || !stamp(publishedAt)) return;
  try {
    if (canonicalBytes(value).length > MAX_RUNTIME_QUOTA_BYTES) return;
  } catch { return; }
  let codex = Object.hasOwn(value, "codex") ? readCodex(value.codex, publishedAt) : undefined;
  let claude = Object.hasOwn(value, "claude") ? readClaude(value.claude, publishedAt) : undefined;
  if (now !== undefined) {
    if (codex && !runtimeQuotaIsCurrent(codex.observedAt, now)) codex = undefined;
    if (claude && !runtimeQuotaIsCurrent(claude.observedAt, now)) claude = undefined;
    else if (claude) claude.windows = claude.windows.filter(row => row.resetAt === null || row.resetAt > now);
  }
  if (codex || claude) return { v: 1, ...(codex && { codex }), ...(claude && { claude }) };
}

/** Both request roles and the checkpoint are checked by the identity layer before a native read. */
export function parseCodexResetCreditDetailsCommand(body: unknown, now: number): CodexResetCreditDetailsCommand {
  if (!object(body) || !exact(body, ["op", "ckpt", "account", "expiresAt"]) || body.op !== CODEX_RESET_CREDIT_DETAILS ||
      !isRuntimeQuotaAccountAlias(body.account) || !stamp(body.expiresAt) || body.expiresAt - now > CODEX_RESET_CREDIT_DETAILS_TTL_MS) {
    throw new ProtocolError("invalid", "Invalid Codex reset-credit request");
  }
  const { op, account, expiresAt } = body;
  if (expiresAt <= now) throw new ProtocolError("expired", "Codex reset-credit request expired");
  return { op, account, expiresAt };
}

/** Plain text allowed in the projected detail. Native descriptions are never included. */
export function isCodexResetCreditTitle(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 120 && value.trim() === value &&
    value.normalize("NFC") === value && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value) && encoder.encode(value).length <= 120;
}

export function compareCodexResetCredits(a: CodexResetCredit, b: CodexResetCredit): number {
  if (a.expiresAt !== b.expiresAt) {
    if (a.expiresAt === null) return 1;
    if (b.expiresAt === null) return -1;
    return a.expiresAt - b.expiresAt;
  }
  if (a.title === b.title) return 0;
  if (a.title === null) return -1;
  if (b.title === null) return 1;
  const left = encoder.encode(a.title), right = encoder.encode(b.title);
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const delta = left[index]! - right[index]!;
    if (delta !== 0) return delta;
  }
  return left.length - right.length;
}

export function readCodexResetCreditDetails(value: unknown): CodexResetCreditDetails | undefined {
  if (!object(value) || !exact(value, ["account", "observedAt", "availableCount", "earliestExpiryAt", "credits", "complete"])) return;
  const { account, observedAt, availableCount, earliestExpiryAt, credits, complete } = value;
  if (!isRuntimeQuotaAccountAlias(account) || !stamp(observedAt) || !int(availableCount, 0, MAX_CODEX_RESET_CREDIT_COUNT) ||
      !stampOrNull(earliestExpiryAt) || typeof complete !== "boolean") return;
  if (credits === null) {
    if (!complete && earliestExpiryAt === null) return { account, observedAt, availableCount, earliestExpiryAt, credits, complete };
    return;
  }
  if (!Array.isArray(credits) || credits.length > MAX_CODEX_RESET_CREDIT_ROWS ||
      (complete && credits.length !== availableCount)) return;
  const parsed: CodexResetCredit[] = [];
  for (const raw of credits) {
    if (!object(raw) || !exact(raw, ["title", "expiresAt"])) return;
    const { title, expiresAt } = raw;
    if (!(title === null || isCodexResetCreditTitle(title)) || !stampOrNull(expiresAt) ||
        (expiresAt !== null && expiresAt <= observedAt)) return;
    const row = { title, expiresAt };
    const last = parsed.at(-1);
    if (last && compareCodexResetCredits(last, row) > 0) return;
    parsed.push(row);
  }
  if (earliestExpiryAt !== (complete ? parsed[0]?.expiresAt ?? null : null)) return;
  return { account, observedAt, availableCount, earliestExpiryAt, credits: parsed, complete };
}

/** A projected success is closed. Match the request, author, active alias and replay lifetime before display. */
export function readCodexResetCreditDetailsResult(
  body: Record<string, unknown>,
  expected?: { replyTo: string; account: string; now: number },
): CodexResetCreditDetails | undefined {
  if (!exact(body, ["op", "replyTo", "outcome", "disposition", "at", "codexResetCredits", "ckpt"]) ||
      body.op !== "command_result" || body.outcome !== "accepted" || body.disposition !== "applied" ||
      !matches(body.replyTo, wireId) || !stamp(body.at)) return;
  const details = readCodexResetCreditDetails(body.codexResetCredits);
  if (!details || details.observedAt > body.at) return;
  if (expected && (body.replyTo !== expected.replyTo || details.account !== expected.account ||
      details.observedAt - expected.now > RUNTIME_QUOTA_CLOCK_SKEW_MS ||
      expected.now - details.observedAt >= CODEX_RESET_CREDIT_RESULT_FRESHNESS_MS)) return;
  return details;
}
