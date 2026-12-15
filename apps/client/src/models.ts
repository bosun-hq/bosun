// UI view models only. The pending discovery/switch contract must be adapted here;
// these types are never serialized as commands or treated as a server capability.
import type { RuntimeSummary } from "@bosun/identity";
import { runtimeProfile } from "@bosun/protocol";
import type { Machine, Runtime } from "./data/types";
import { ANTIGRAVITY, isVisibleRuntime, LOGIN_PROBE_RUNTIME, runtimeById, runtimeNames } from "./data/runtime-registry";
import { profileOffer, runtimeRowBlock } from "./data/native-profiles";

export type ModelChoice = { runtime: Runtime; model?: string; effort?: string; fast?: boolean };
export type ModelOption = {
  id: string; name: string; description?: string;
  efforts?: { id: string; label: string }[];
  defaultEffort?: string; fastOutput?: boolean;
};
export type ModelCatalog = {
  runtime: Runtime; version?: string; models: ModelOption[]; defaultModel?: string;
  unavailable?: string;
  loading?: boolean;
  /** A current healthy writer inventory verified the target runtime. */
  defaultSwitchVerified?: boolean;
  /** Visible runtime that this project or thread cannot currently switch to. */
  disabled?: boolean;
};

type Inventory = Pick<Machine, "runtimes" | "machineSettings" | "taskProfileChildren"> & Partial<Pick<Machine, "name">>;

/** Only a verified inventory can make a runtime visible. Settings and onboarding
 * deliberately read the full installed inventory so people can fix these states. */
export function runtimeAuthenticated(row: RuntimeSummary) {
  return row.login === "logged_in" || (runtimeById(row.id)?.apiKeyAuth === true && row.login === "unknown" &&
    row.healthy === true && row.apiKeyAuth === true);
}

export function runnableRuntimes(machine: Inventory | null | undefined) {
  if (!machine?.runtimes) return [];
  const host = { ...machine, name: machine.name ?? "" };
  const disabled = machine.machineSettings?.runtimePreferences?.disabled;
  // Signed summaries omit uninstalled entries. A richer local probe can also carry an explicit flag.
  return machine.runtimes.filter(row => Object.hasOwn(runtimeNames, row.id) && isVisibleRuntime(row.id) &&
    (!("installed" in row) || row.installed === true) && runtimeAuthenticated(row) && row.healthy !== false &&
    !disabled?.includes(row.id) && !runtimeRowBlock(row.id, row, host.name) &&
    profileOffer(host, row.id)?.offered !== false);
}

/** A failed probe has a retry surface, but cannot grant access to prior models or quota. */
export function codexProbeFailed(machine: Machine | null | undefined): boolean {
  if (!machine || machine.machineSettings?.runtimePreferences?.disabled.includes(LOGIN_PROBE_RUNTIME.id)) return false;
  return !!machine.runtimes?.some(row => row.id === LOGIN_PROBE_RUNTIME.id && !row.apiKeyAuth &&
    (!("installed" in row) || row.installed === true) &&
    (row.login === "unknown" && row.loginProbeFailed === true || row.login === "logged_in" && row.healthy === false));
}

/** Account usage and quota need a verified subscription login. An API key alone is insufficient. */
export function visibleRuntimes(machine: Inventory | null | undefined) {
  return runnableRuntimes(machine).filter(row => row.login === "logged_in");
}

/**
 * Tracks which live-quota runtimes have been verified logged in per machine across discovery
 * updates, preserving that knowledge while offline/presenceUnknown or across transient unknown
 * probes, and clearing it on explicit sign-out, API-key auth, disablement, or removal.
 */
export function updateVerifiedLogins(
  prev: ReadonlyMap<string, ReadonlySet<string>>,
  machines: readonly Machine[],
): Map<string, Set<string>> {
  const next = new Map<string, Set<string>>();
  for (const m of machines) {
    if (!m.online || m.presenceUnknown || m.runtimes == null) {
      const kept = prev.get(m.id);
      if (kept?.size) next.set(m.id, new Set(kept));
      continue;
    }
    const disabled = m.machineSettings?.runtimePreferences?.disabled;
    const prevSet = prev.get(m.id);
    const known = new Set<string>();
    for (const row of m.runtimes) {
      if (!isVisibleRuntime(row.id) || !runtimeById(row.id)?.usage.liveQuota) continue;
      if (row.apiKeyAuth || row.login === "logged_out" || row.buildState !== undefined) continue;
      if (("installed" in row && row.installed !== true) || disabled?.includes(row.id)) continue;
      const neededProfile = runtimeProfile(row.id);
      if (neededProfile && !row.profiles?.includes(neededProfile)) continue;
      if (row.login === "logged_in" || prevSet?.has(row.id)) known.add(row.id);
    }
    if (known.size) next.set(m.id, known);
  }
  return next;
}

/**
 * True when an installed, enabled, profile-eligible live-quota runtime is currently in an
 * inconclusive/failed login probe state and must remain visible on Usage Limits & the runtime
 * picker with an explicit unavailable/recheck affordance (never carrying stale balances).
 */
export function runtimeNeedsLoginRecheck(
  machine: (Inventory & { id?: string }) | null | undefined,
  row: RuntimeSummary,
  verifiedLogins?: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  if (!machine) return false;
  if (!isVisibleRuntime(row.id) || !runtimeById(row.id)?.usage.liveQuota) return false;
  if (("installed" in row && row.installed !== true) || row.apiKeyAuth) return false;
  if (machine.machineSettings?.runtimePreferences?.disabled.includes(row.id)) return false;
  if (row.login === "logged_out" || row.buildState !== undefined) return false;
  const neededProfile = runtimeProfile(row.id);
  if (neededProfile && !row.profiles?.includes(neededProfile)) return false;
  if (row.login === "logged_in" && row.healthy !== false) return false;
  if (row.login === "unknown" && row.loginProbeFailed === true) return true;
  if (row.login === "logged_in" && row.healthy === false) return true;
  if (row.login === "unknown" && machine.id && verifiedLogins?.get(machine.id)?.has(row.id)) return true;
  // Antigravity verifies login via official CLI probes rather than credential files on disk;
  // when installed and profile-enabled with an inconclusive `unknown` probe, surface an explicit
  // unavailable/recheck state rather than disappearing from Usage Limits and the runtime picker.
  if (row.id === ANTIGRAVITY.id && row.login === "unknown") return true;
  return false;
}

/**
 * Runtimes eligible for the Usage Limits board and runtime picker: verified logged-in runtimes
 * plus any installed live-quota runtime in a recoverable unknown-login state. Recheck rows are
 * stripped of all limits, quotaGroups, nativeUsage and account counts so stale balances never
 * pretend to be live.
 */
export function usageQuotaRuntimes(
  machine: (Inventory & { id?: string }) | null | undefined,
  verifiedLogins?: ReadonlyMap<string, ReadonlySet<string>>,
): RuntimeSummary[] {
  if (!machine?.runtimes) return [];
  const visible = visibleRuntimes(machine);
  const seen = new Set(visible.map(row => row.id));
  const out: RuntimeSummary[] = [...visible];
  for (const row of machine.runtimes) {
    if (seen.has(row.id)) continue;
    if (!runtimeNeedsLoginRecheck(machine, row, verifiedLogins)) continue;
    seen.add(row.id);
    const { quotaGroups: _quotaGroups, nativeUsage: _nativeUsage, ...rest } = row;
    out.push({
      ...rest,
      login: "unknown",
      accountCount: null,
      limits: [],
    });
  }
  return out;
}

export function installedRuntimes(machine: Inventory | null | undefined): Runtime[] {
  return runnableRuntimes(machine).map(row => runtimeNames[row.id]);
}

/**
 * The machine New Thread shows runtimes for before a project is chosen: the palette's machine filter
 * (even when that machine is offline, its inventory stays), else this Mac when online, else `kept` while it still has a runtime
 * to start, else the first online machine that has one, else the first offline one (its projects stay
 * selectable and its task waits in the mailbox; presence may also just not be known yet). Never a
 * remote machine without a usable runtime.
 */
export function previewMachine(machines: Machine[], filter: string | null, kept: string | null, local?: string): Machine | null {
  if (filter) return machines.find(m => m.id === filter) ?? null;
  const thisMac = machines.find(m => m.id === local && m.online);
  if (thisMac) return thisMac;
  const keptMachine = machines.find(m => m.id === kept);
  if (keptMachine && installedRuntimes(keptMachine).length > 0) return keptMachine;
  const usable = machines.filter(m => installedRuntimes(m).length > 0);
  return usable.find(m => m.online) ?? usable[0] ?? machines.find(m => m.online && m.runtimes?.some(row => row.loginProbeFailed) && codexProbeFailed(m)) ?? null;
}

/** A choice made elsewhere (another machine or before a project) that this catalog can honour as it
 * is: the same runtime is enabled and lists the same model. Anything else is not carried over. */
export function carriedChoice(catalogs: ModelCatalog[], previous: ModelChoice | undefined): ModelChoice | undefined {
  if (!previous?.model) return undefined;
  const catalog = catalogs.find(c => !c.disabled && c.runtime === previous.runtime);
  return catalog?.models.some(m => m.id === previous.model) ? previous : undefined;
}

export function modelCatalogLoading(machine: Machine | null | undefined, discoveryPending: boolean): boolean {
  return discoveryPending && machine?.inventorySeq === undefined && !machine?.runtimes;
}

const effortLabels = { low: "低", medium: "中", high: "高", xhigh: "极高", max: "最高" } as const;
const effortLabel = (id: string) => Object.hasOwn(effortLabels, id) ? effortLabels[id as keyof typeof effortLabels] : id;

/** Live machines offer their verified catalog, or the runtime default when it is absent. */
export function runtimeCatalogs(machine: Machine | null | undefined, available: Runtime[], discoveryPending = false): ModelCatalog[] {
  const loading = modelCatalogLoading(machine, discoveryPending);
  return runnableRuntimes(machine).map(inventory => {
    const runtime = runtimeNames[inventory.id];
    const reported = inventory.models;
    const catalog = {
      defaultModel: reported?.find(model => model.default)?.id,
      models: (reported ?? []).map(model => ({
        id: model.id, name: model.label, ...(model.description && { description: model.description }),
        ...(model.efforts && { efforts: model.efforts.map(id => ({ id, label: effortLabel(id) })) }),
        ...(model.defaultEffort && { defaultEffort: model.defaultEffort }),
        ...(model.fast && { fastOutput: true }),
      })),
    };
    return {
      runtime, ...(inventory.version && { version: inventory.version }),
      models: catalog.models, ...(catalog.defaultModel && { defaultModel: catalog.defaultModel }),
      disabled: !available.includes(runtime),
      ...(catalog.models.length === 0 && inventory.healthy === true &&
        { defaultSwitchVerified: true }),
      ...(loading && { loading: true }),
    };
  });
}

export const MISSING_MODEL_CATALOG = "这台机器尚未提供模型目录";

/** An existing thread can omit model on a runtime switch, while a same-runtime settings change is a patch. */
export function canChooseRuntimeDefault(
  catalog: ModelCatalog | undefined, current: Runtime, newThread: boolean, runtimeSwitch: boolean,
): boolean {
  return !!catalog && !catalog.disabled && !catalog.loading && catalog.models.length === 0 &&
    (newThread || (runtimeSwitch && catalog.runtime !== current && catalog.defaultSwitchVerified === true));
}

/** New threads prefer Medium. Existing threads fall back to the runtime's default. */
export function defaultEffort(model: ModelOption, inThread = false): string | undefined {
  const levels = model.efforts;
  const medium = levels?.find(e => e.id === "medium")?.id;
  const advertised = levels?.find(e => e.id === model.defaultEffort)?.id;
  return (inThread ? advertised ?? medium : medium ?? advertised) ?? levels?.[0]?.id;
}

/** A choice whose model lists efforts but carries none (or a stale one) gets that model's default. */
export function withDefaultEffort(catalogs: ModelCatalog[], choice: ModelChoice, inThread = false): ModelChoice {
  const model = catalogs.find(c => c.runtime === choice.runtime)?.models.find(m => m.id === choice.model);
  if (!model?.efforts?.length || model.efforts.some(e => e.id === choice.effort)) return choice;
  const effort = defaultEffort(model, inThread);
  return effort ? { ...choice, effort } : choice;
}

const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"];

/** The effort a thread takes when its runtime is switched: 中 where the target lists it, else the listed stop nearest to it (the lower one
 * at equal distance), never the target's advertised default when that is higher. Undefined for a model that lists no efforts. */
export function mediumEffort(model: ModelOption): string | undefined {
  const levels = model.efforts?.map(e => e.id);
  if (!levels?.length) return undefined;
  if (levels.includes("medium")) return "medium";
  const rank = (id: string) => EFFORT_ORDER.indexOf(id);
  const known = levels.filter(id => rank(id) >= 0);
  if (!known.length) return levels[0];
  return known.sort((a, b) => Math.abs(rank(a) - 1) - Math.abs(rank(b) - 1) || rank(a) - rank(b))[0];
}

export function chooseModel(catalog: ModelCatalog, model: ModelOption, previous?: ModelChoice, inThread = false): ModelChoice {
  // A runtime switch inside a thread: the other runtime's effort means nothing here; the default is 中 (never a silently higher one).
  const switching = inThread && !!previous && previous.runtime !== catalog.runtime;
  if (previous?.runtime !== catalog.runtime) previous = undefined;
  // Keep a choice for the same model, or carry compatible settings forward in an existing thread.
  const previousEffort = inThread || previous?.model === model.id ? previous?.effort : undefined;
  const effort = switching ? mediumEffort(model) : model.efforts?.find(e => e.id === previousEffort)?.id ?? defaultEffort(model, inThread);
  return { runtime: catalog.runtime, model: model.id, ...(effort && { effort }),
    ...(model.fastOutput && { fast: previous?.fast ?? false }) };
}

/** Save the model selection and only keep effort as a preference when the user chose it. */
export function newThreadPreference(next: ModelChoice, previous?: ModelChoice, explicitEffort = false): ModelChoice {
  const { effort, ...choice } = next;
  if (effort !== undefined && (explicitEffort ||
      previous?.runtime === choice.runtime && previous.model === choice.model && previous.effort === effort)) return next;
  return choice;
}

/** Reconcile remembered settings against this project's current machine inventory. */
export function validChoice(catalogs: ModelCatalog[], previous?: ModelChoice): ModelChoice | null {
  const catalog = catalogs.find(c => !c.disabled && !c.loading && c.runtime === previous?.runtime)
    ?? catalogs.find(c => !c.disabled && !c.loading);
  if (!catalog) return null;
  const remembered = previous?.runtime === catalog.runtime ? previous : undefined;
  const model = catalog.models.find(m => m.id === remembered?.model)
    ?? catalog.models.find(m => m.id === catalog.defaultModel) ?? catalog.models[0];
  return model ? chooseModel(catalog, model, remembered) : { runtime: catalog.runtime };
}

/** Do not silently change a queued confirmation when its catalog disappears. */
export function isValidChoice(catalogs: ModelCatalog[], choice: ModelChoice): boolean {
  const catalog = catalogs.find(c => c.runtime === choice.runtime && !c.disabled && !c.loading);
  if (!catalog) return false;
  if (!choice.model) return !catalog.models.length && choice.effort === undefined && choice.fast === undefined;
  const model = catalog.models.find(m => m.id === choice.model);
  return !!model && (choice.effort === undefined || !!model.efforts?.some(e => e.id === choice.effort))
    && (choice.fast === undefined || !!model.fastOutput);
}

/** `Opus 5.5 中` on the model button; `Opus 5.5 · 中` (separator " · ") where the board prints it in a sentence or a row. */
export function choiceLabel(choice: ModelChoice, catalogs: ModelCatalog[], separator = " ", preserveEffort = false): string {
  const { name, effort } = choiceParts(choice, catalogs, preserveEffort);
  return [name, effort].filter(Boolean).join(separator);
}

/** The two halves of `choiceLabel`: the model's name and the effort's label (absent when the model lists none unless preserving signed thread effort). */
export function choiceParts(choice: ModelChoice, catalogs: ModelCatalog[], preserveEffort = false): { name: string; effort?: string } {
  const model = catalogs.find(c => c.runtime === choice.runtime)?.models.find(m => m.id === choice.model);
  const effort = model?.efforts?.find(e => e.id === choice.effort)?.label ??
    (preserveEffort && choice.effort ? effortLabel(choice.effort) : undefined);
  return { name: model?.name ?? choice.model ?? `${choice.runtime} 默认模型`, ...(effort ? { effort } : {}) };
}

/** Apply the same gate to externally supplied catalogs. Even an open thread
 * must not re-introduce a runtime that disappeared from the writer inventory. */
export function withProfileOffers(catalogs: ModelCatalog[], machine: Machine | null | undefined): ModelCatalog[] {
  const visible = installedRuntimes(machine);
  return catalogs.filter(catalog => visible.includes(catalog.runtime));
}
