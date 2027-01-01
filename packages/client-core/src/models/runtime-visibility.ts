import { runtimeLimitIsCurrent, type RuntimeSummary } from "@bosun/identity";
import { isProfileRuntime } from "@bosun/protocol";
import { daemonText } from "./daemon-text.ts";
import type { Machine, ModelCatalog, ModelChoice, ModelOption, PermissionMode, RuntimeId, RuntimeLabel } from "../types.ts";

export interface RuntimeMetadata {
  id: RuntimeId;
  label: RuntimeLabel;
  shortLabel: string;
  usageTitle: string;
  visibleInV1: boolean;
  liveQuota?: boolean;
  experimental?: boolean;
  apiKeyAuth?: boolean;
  colorVar: string;
  brandDotClass: string;
  rank: number;
}

export const RUNTIME_REGISTRY: readonly RuntimeMetadata[] = [
  { id: "claude", label: "Claude Code", shortLabel: "Claude", usageTitle: "Claude", visibleInV1: true, liveQuota: true, colorVar: "var(--series-claude)", brandDotClass: "bg-series-claude", rank: 0 },
  { id: "codex", label: "Codex", shortLabel: "Codex", usageTitle: "Codex", visibleInV1: true, liveQuota: true, apiKeyAuth: true, colorVar: "var(--series-codex)", brandDotClass: "bg-series-codex", rank: 1 },
  { id: "agy", label: "Antigravity", shortLabel: "Antigravity", usageTitle: "Antigravity", visibleInV1: true, liveQuota: true, colorVar: "var(--fish-2)", brandDotClass: "bg-fish-2", rank: 2 },
  { id: "dsh", label: "DSH", shortLabel: "DSH", usageTitle: "DSH", visibleInV1: true, experimental: true, colorVar: "var(--series-dsh)", brandDotClass: "bg-series-dsh", rank: 4 },
  { id: "cursor", label: "Cursor", shortLabel: "Cursor", usageTitle: "Cursor", visibleInV1: false, experimental: true, colorVar: "var(--fish-2)", brandDotClass: "bg-fish-2", rank: 6 },
  { id: "opencode", label: "OpenCode", shortLabel: "OpenCode", usageTitle: "OpenCode", visibleInV1: false, experimental: true, colorVar: "var(--fish-5)", brandDotClass: "bg-fish-5", rank: 7 },
  { id: "grok", label: "Grok", shortLabel: "Grok", usageTitle: "Grok", visibleInV1: true, experimental: true, colorVar: "var(--fish-4)", brandDotClass: "bg-fish-4", rank: 3 },
  { id: "kiro", label: "Kiro", shortLabel: "Kiro", usageTitle: "Kiro", visibleInV1: false, experimental: true, colorVar: "var(--fish-5)", brandDotClass: "bg-fish-5", rank: 8 },
  { id: "pi", label: "Pi", shortLabel: "Pi", usageTitle: "Pi", visibleInV1: false, experimental: true, colorVar: "var(--fish-6)", brandDotClass: "bg-fish-6", rank: 9 },
  { id: "muse", label: "Muse Code", shortLabel: "Muse", usageTitle: "Muse Code", visibleInV1: false, experimental: true, colorVar: "var(--fish-7)", brandDotClass: "bg-fish-7", rank: 10 },
  { id: "fx", label: "fx", shortLabel: "fx", usageTitle: "fx", visibleInV1: false, experimental: true, colorVar: "var(--fish-8)", brandDotClass: "bg-fish-8", rank: 11 },
  { id: "devin", label: "Devin", shortLabel: "Devin", usageTitle: "Devin", visibleInV1: true, experimental: true, colorVar: "var(--fish-3)", brandDotClass: "bg-fish-3", rank: 5 },
] as const;

export const VISIBLE_RUNTIMES: readonly RuntimeMetadata[] = RUNTIME_REGISTRY.filter(r => r.visibleInV1);

const BY_ID = new Map<string, RuntimeMetadata>(RUNTIME_REGISTRY.map(r => [r.id, r]));
const BY_LABEL = new Map<string, RuntimeMetadata>(RUNTIME_REGISTRY.map(r => [r.label, r]));

export function runtimeById(id: unknown): RuntimeMetadata | undefined {
  return typeof id === "string" ? BY_ID.get(id) : undefined;
}

export function runtimeByLabel(label: unknown): RuntimeMetadata | undefined {
  return typeof label === "string" ? BY_LABEL.get(label) : undefined;
}

export function isVisibleRuntime(id: unknown): id is RuntimeId {
  return runtimeById(id)?.visibleInV1 === true;
}

export function isVisibleRuntimeLabel(label: unknown): label is RuntimeLabel {
  return runtimeByLabel(label)?.visibleInV1 === true;
}

export function runtimeShort(label: string): string {
  return runtimeByLabel(label)?.shortLabel ?? runtimeById(label)?.shortLabel ?? label;
}

export function runtimeMeta(idOrLabel: string): RuntimeMetadata {
  return BY_ID.get(idOrLabel) ?? BY_LABEL.get(idOrLabel) ?? RUNTIME_REGISTRY[0]!;
}

export const EFFORT_LABELS: Readonly<Record<string, string>> = {
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "最高",
};

export function effortLabel(id: string): string {
  return EFFORT_LABELS[id] ?? id;
}

/**
 * Permission mode ordering from strictest to widest.
 * Never silently elevate beyond a thread's ceiling.
 */
export const PERMISSION_MODE_ORDER: readonly PermissionMode[] = [
  "read_only",
  "approval_required",
  "auto_edit",
  "full_access",
] as const;

export const PERMISSION_MODE_META: Readonly<Record<PermissionMode, { label: string; shortLabel: string; description: string }>> = {
  read_only: { label: "只读", shortLabel: "只读", description: "只能查看，不能修改" },
  approval_required: { label: "需确认", shortLabel: "需确认", description: "修改文件和运行命令前先问你" },
  auto_edit: { label: "自动", shortLabel: "自动", description: "直接改文件、跑命令；推送代码、动密钥或项目外的文件先问你。脚本内部的操作不一定拦得住" },
  full_access: { label: "完全放行", shortLabel: "完全放行", description: "直接执行，不再询问" },
};

const ANTIGRAVITY: RuntimeId = "agy";

/** Whether the runtime decides itself what it asks for. It runs only under a profile, and can't be kept to reading. */
export const runsUnderProfile = (runtime: RuntimeId | RuntimeLabel | undefined): boolean =>
  isProfileRuntime((runtimeById(runtime) ?? runtimeByLabel(runtime))?.id);

export function modeMenuDescription(mode: PermissionMode, runtime?: RuntimeId | RuntimeLabel): string {
  const isCodex = runtime === "codex" || runtime === "Codex";
  if (isCodex && mode === "approval_required") return "除了只读命令，其他操作先问你";
  if (isCodex && mode === "auto_edit") return "在项目里直接改文件、跑命令；联网、推送和改项目外的文件由 Codex 自动审查，它不能决定的才问你";
  if (runsUnderProfile(runtime) && mode === "approval_required") return "它请求批准时先问你";
  return PERMISSION_MODE_META[mode].description;
}

export function modeConfirmationCopy(mode: PermissionMode, runtime?: RuntimeId | RuntimeLabel): string {
  const isCodex = runtime === "codex" || runtime === "Codex";
  if (mode === "full_access") {
    return isCodex
      ? "将关闭沙箱，允许直接运行命令和修改项目外的文件，不再逐条询问。"
      : "智能体会直接运行命令、修改文件，不再逐条询问。";
  }
  return modeMenuDescription(mode, runtime);
}

export const MODE_RANK: Readonly<Record<PermissionMode, number>> = {
  read_only: 0,
  approval_required: 1,
  auto_edit: 2,
  full_access: 3,
};

export function strictestMode(...modes: (PermissionMode | undefined)[]): PermissionMode {
  const known = modes.filter((m): m is PermissionMode => m !== undefined && m in MODE_RANK);
  return known.reduce((a, b) => (MODE_RANK[b] < MODE_RANK[a] ? b : a), "full_access" as PermissionMode);
}

/** The modes a runtime offers up to `ceiling`. */
export function permissionModesUpTo(ceiling: PermissionMode, runtime?: RuntimeId | RuntimeLabel): PermissionMode[] {
  const maxIndex = PERMISSION_MODE_ORDER.indexOf(ceiling);
  const modes: PermissionMode[] = maxIndex < 0 ? ["read_only", "approval_required"] : PERMISSION_MODE_ORDER.slice(0, maxIndex + 1);
  return runsUnderProfile(runtime) ? modes.filter(mode => mode !== "read_only") : modes;
}

/** The widest mode `machine` runs `runtime` in. One that says nothing about a runtime with a profile is older and runs it only with approval. */
export function modeCeiling(
  machine: Pick<Machine, "permissionCap" | "permissionCaps"> | null | undefined,
  runtime: RuntimeId,
): PermissionMode {
  const own = machine?.permissionCaps?.[runtime];
  if (own) return own;
  return runsUnderProfile(runtime) ? "approval_required" : machine?.permissionCap ?? "full_access";
}

/** The mode a new thread of `runtime` gets on `machine` when `wanted` is asked for. */
export function startingMode(
  machine: Parameters<typeof modeCeiling>[0],
  runtime: RuntimeId,
  wanted: PermissionMode = "auto_edit",
): PermissionMode {
  const mode = strictestMode(wanted, modeCeiling(machine, runtime));
  return runsUnderProfile(runtime) && mode === "read_only" ? "approval_required" : mode;
}

export interface ExtendedRuntimeSummary extends RuntimeSummary {
  installed?: boolean;
  enabled?: boolean;
}

/** An API key says nothing about a subscription, so that login stays `unknown` (docs/protocol.md, `runtimes[].apiKeyAuth`). */
export function isRuntimeSignedIn(row: Pick<RuntimeSummary, "login" | "apiKeyAuth">): boolean {
  return row.login === "logged_in" || (row.login === "unknown" && row.apiKeyAuth === true);
}

/**
 * IRON RULE (`bosun-uxui/02-home-composer-statusbar.md` & `06-mobile.md`):
 * ONLY show runtimes that are:
 *   1. Known & visible in V1 UI (`visibleInV1`)
 *   2. Installed (`installed !== false`)
 *   3. Enabled (not in `machine.disabledRuntimes` and `enabled !== false`)
 *   4. Signed in, with a subscription or an API key (`isRuntimeSignedIn`)
 *   5. Healthy (`healthy !== false`)
 *   6. Not blocked (`!machine.blockedRuntimes?.includes(row.id)` and `!row.buildState`)
 */
export function isRuntimeVisibleOnMachine(
  row: ExtendedRuntimeSummary,
  machine: Pick<Machine, "disabledRuntimes" | "blockedRuntimes">,
): boolean {
  const meta = BY_ID.get(row.id);
  if (!meta || !meta.visibleInV1) return false;
  if (row.installed === false) return false;
  if (row.enabled === false) return false;
  if (machine.disabledRuntimes?.includes(row.id)) return false;
  if (machine.blockedRuntimes?.includes(row.id)) return false;
  if (row.buildState !== undefined) return false;
  if (!isRuntimeSignedIn(row)) return false;
  if (row.healthy === false) return false;
  return true;
}

/** An agent that would run on `machine` once the person has signed in to it there. */
export function signedOutRuntime(
  machine: Pick<Machine, "runtimes" | "disabledRuntimes" | "blockedRuntimes"> | null | undefined,
  id: RuntimeId | undefined,
): RuntimeSummary | undefined {
  return machine?.runtimes?.find(row =>
    row.id === id && row.login === "logged_out" && isRuntimeVisibleOnMachine({ ...row, login: "logged_in", healthy: true }, machine));
}

/** Why `machine` cannot start `choice` now. */
export type ChoiceProblem = "unread" | "signed_out" | "disabled" | "missing" | "unavailable" | "model_gone";

/**
 * What keeps `choice` from running on `machine`, or null. The model list of a machine is the last one that its agent
 * gave, and the machine refuses models outside of it, so a model that left the list is gone. An empty list says nothing.
 */
export function choiceProblem(
  machine: Pick<Machine, "runtimes" | "disabledRuntimes" | "blockedRuntimes">,
  choice: Pick<ModelChoice, "runtimeId" | "model">,
): ChoiceProblem | null {
  if (machine.runtimes.length === 0) return "unread";
  const row: ExtendedRuntimeSummary | undefined = machine.runtimes.find(rt => rt.id === choice.runtimeId);
  if (machine.disabledRuntimes?.includes(choice.runtimeId) || row?.enabled === false) return "disabled";
  if (!row || row.installed === false) return "missing";
  if (signedOutRuntime(machine, choice.runtimeId)) return "signed_out";
  if (unreadRuntimes(machine).some(rt => rt.id === choice.runtimeId)) return null;
  if (!isRuntimeVisibleOnMachine(row, machine)) return "unavailable";
  const { model } = choice;
  return model && row.models?.length && !row.models.some(entry => entry.id === model) ? "model_gone" : null;
}

/** What to tell about it. A sign-in that ended has its own hint, `signInHint`. */
export function choiceProblemText(problem: Exclude<ChoiceProblem, "signed_out">, choice: Pick<ModelChoice, "runtimeId" | "model">, machineName: string): string {
  const { label } = runtimeMeta(choice.runtimeId);
  switch (problem) {
    case "unread": return `还没有读到 ${machineName} 上的智能体，读到后才能开始。`;
    case "disabled": return `${label} 已在 ${machineName} 上停用。请重新选择，或者等它重新启用。`;
    case "missing": return `${machineName} 上没有 ${label}。请重新选择。`;
    case "unavailable": return `${label} 在 ${machineName} 上暂时不能用。请重新选择，或者等它恢复。`;
    case "model_gone": return `${machineName} 上的 ${label} 已经没有模型 ${choice.model}。请重新选择模型。`;
  }
}

/** Agents that are there, but whose sign-in the machine could not read. They stay out of the lists until it can. */
export function unreadRuntimes(
  machine: Pick<Machine, "runtimes" | "disabledRuntimes" | "blockedRuntimes"> | null | undefined,
): RuntimeSummary[] {
  return (machine?.runtimes ?? []).filter(row =>
    !row.apiKeyAuth
    && (row.login === "unknown" ? row.loginProbeFailed === true : row.login === "logged_in" && row.healthy === false)
    && isRuntimeVisibleOnMachine({ ...row, login: "logged_in", healthy: true }, machine!));
}

export function visibleMachineRuntimes(
  machine: Pick<Machine, "runtimes" | "disabledRuntimes" | "blockedRuntimes"> | null | undefined,
): RuntimeSummary[] {
  if (!machine?.runtimes?.length) return [];
  return machine.runtimes
    .filter(row => isRuntimeVisibleOnMachine(row as ExtendedRuntimeSummary, machine))
    .sort((a, b) => runtimeMeta(a.id).rank - runtimeMeta(b.id).rank);
}

/** The window with the least left that still runs. An agent can count some models on their own, so it is at its limit only when every group is. */
export function tightestWindow(
  row: Pick<RuntimeSummary, "limits" | "quotaGroups">,
  now = Date.now(),
): { remaining: number; limited: boolean } | null {
  const groups = [row.limits, ...(row.quotaGroups ?? []).map(group => group.windows)]
    .map(windows => windows.filter(w => runtimeLimitIsCurrent(w, now) && (w.limited || w.remaining !== null)))
    .filter(windows => windows.length > 0);
  if (!groups.length) return null;
  const open = groups.filter(windows => !windows.some(w => w.limited));
  if (!open.length) return { remaining: 0, limited: true };
  return { remaining: Math.min(...open.flat().map(w => w.remaining ?? 0)), limited: false };
}

/** Some runtimes list "whatever is the default" as a model, with an English label. */
function modelName(label: string): string {
  return /^default(\s*\(recommended\))?$/i.test(label.trim()) ? "默认模型" : label;
}

export function runtimeCatalogs(
  machine: Pick<Machine, "runtimes" | "disabledRuntimes" | "blockedRuntimes"> | null | undefined,
  now = Date.now(),
): ModelCatalog[] {
  return catalogsOf(visibleMachineRuntimes(machine), now);
}

/** The models of `unreadRuntimes`, to name what is picked already. */
export function unreadCatalogs(machine: Parameters<typeof runtimeCatalogs>[0]): ModelCatalog[] {
  return catalogsOf(unreadRuntimes(machine), Date.now());
}

function catalogsOf(rows: readonly RuntimeSummary[], now: number): ModelCatalog[] {
  return rows.map(row => {
    const meta = runtimeMeta(row.id);
    const models: ModelOption[] = (row.models ?? []).map(m => ({
      id: m.id,
      name: modelName(m.label),
      ...(m.description !== undefined ? { description: daemonText(m.description) } : {}),
      ...(m.efforts ? { efforts: m.efforts.map(id => ({ id, label: effortLabel(id) })) } : {}),
      ...(m.defaultEffort !== undefined ? { defaultEffort: m.defaultEffort } : {}),
      // It tells the levels of one model at a time. The others name all of them at once.
      ...(runsUnderProfile(row.id) && !m.efforts?.length && !m.noEfforts ? { effortsUnread: true } : {}),
      ...(m.fast ? { fastOutput: true } : {}),
    }));
    const defaultModel = row.models?.find(m => m.default)?.id ?? models[0]?.id;
    const quota = tightestWindow(row, now);

    return {
      runtimeId: row.id,
      runtime: meta.label,
      shortLabel: meta.shortLabel,
      ...(row.version ? { version: row.version } : {}),
      ...(meta.experimental ? { experimental: true } : {}),
      models,
      ...(defaultModel !== undefined ? { defaultModel } : {}),
      remainingPct: quota ? Math.round(quota.remaining * 100) : null,
      ...(quota?.limited ? { limited: true } : {}),
    };
  });
}

/**
 * Whether the model hands its work to two others. Antigravity keeps which ones, and their levels, in its own settings for the
 * whole machine. It neither tells them over ACP nor takes them for one session.
 */
export const isOrchestrator = (runtime: RuntimeId, model: Pick<ModelOption, "id"> | undefined): boolean =>
  runtime === ANTIGRAVITY && !!model && /(^|-)orchestrator(-|$)/.test(model.id);

/** The level a model runs with that nobody picked one for: its own default, if the agent names it. */
export function defaultEffortForModel(model: ModelOption | undefined): string | undefined {
  return model?.efforts?.find(e => e.id === model.defaultEffort)?.id;
}

/** A new Codex session starts at medium, whatever its model says. */
function startingEffort(runtime: RuntimeId, model: ModelOption | undefined): string | undefined {
  const medium = runtime === "codex" && model?.efforts?.some(e => e.id === "medium");
  return medium ? "medium" : runtime === "codex" ? defaultEffortForModel(model) : undefined;
}

export function buildModelChoice(
  catalog: ModelCatalog,
  modelId?: string,
  effort?: string,
  fast?: boolean,
): ModelChoice {
  const model = catalog.models.find(m => m.id === modelId)
    ?? catalog.models.find(m => m.id === catalog.defaultModel)
    ?? catalog.models[0];
  const resolvedEffort = effort && model?.efforts?.some(e => e.id === effort)
    ? effort
    : startingEffort(catalog.runtimeId, model);
  const resolvedFast = model?.fastOutput ? Boolean(fast) : undefined;
  return {
    runtimeId: catalog.runtimeId,
    runtime: catalog.runtime,
    ...(model ? { model: model.id } : {}),
    ...(resolvedEffort ? { effort: resolvedEffort } : {}),
    ...(resolvedFast !== undefined ? { fast: resolvedFast } : {}),
  };
}

/** The name of a thread's model. Some agents say "default" when nobody picked one. */
export const modelText = (model: string | undefined): string => (!model || model === "default" ? "默认模型" : model);

export function modelChoiceParts(
  choice: ModelChoice,
  catalogs: readonly ModelCatalog[],
): { name: string; effort?: string } {
  const catalog = catalogs.find(c => c.runtimeId === choice.runtimeId);
  const model = catalog?.models.find(m => m.id === choice.model);
  const name = model?.name ?? choice.model ?? `${choice.runtime} 默认模型`;
  const eff = choice.effort && (!model || model.efforts?.some(e => e.id === choice.effort))
    ? effortLabel(choice.effort)
    : undefined;
  return eff ? { name, effort: eff } : { name };
}

export function formatModelChoiceLabel(choice: ModelChoice, catalogs: readonly ModelCatalog[]): string {
  const { name, effort } = modelChoiceParts(choice, catalogs);
  return effort ? `${name} · ${effort}` : name;
}
