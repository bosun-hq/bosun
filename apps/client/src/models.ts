// UI view models only. The pending discovery/switch contract must be adapted here;
// these types are never serialized as commands or treated as a server capability.
import type { Machine, Runtime } from "./data/types";
import { runtimeNames } from "./data/runtime-labels";
import { profileOffer, runtimeWireId } from "./data/native-profiles";
import { runtimeById, runtimeByLabel } from "./data/runtime-registry";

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
  /** Runtime cannot accept a turn (not installed, unhealthy, or not allowed here). Login state never disables it. */
  disabled?: boolean;
};

/** The runtimes a machine's inventory reports as installed and not failing their probe: what a thread
 * can start with there. Login state is shown, never used to hide a runtime (T3 Code / Orca, #126): the
 * CLI owns its own sign-in, and a real auth failure surfaces from the run. `healthy: false` is not offered. */
export function installedRuntimes(machine: Machine | null | undefined): Runtime[] {
  return (machine?.runtimes ?? []).filter(r => r.healthy !== false).map(r => runtimeNames[r.id]);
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
  return usable.find(m => m.online) ?? usable[0] ?? null;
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
  const names = [...new Set([...available, ...(machine?.runtimes ?? []).map(r => runtimeNames[r.id])])];
  return names.filter(runtime => !machine?.machineSettings?.runtimePreferences?.disabled.includes(runtimeByLabel(runtime)?.id ?? "")).map(runtime => {
    const inventory = machine?.runtimes?.find(r => runtimeNames[r.id] === runtime);
    const reported = inventory?.models;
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
      runtime, ...(inventory?.version && { version: inventory.version }),
      models: catalog.models, ...(catalog.defaultModel && { defaultModel: catalog.defaultModel }),
      disabled: !available.includes(runtime) || inventory?.healthy === false,
      ...(catalog.models.length === 0 && inventory?.healthy === true && inventory.login !== "logged_out" &&
        { defaultSwitchVerified: true }),
      ...(loading && { loading: true }),
      ...(inventory?.healthy === false ? { unavailable: `${runtime} 暂不可用，请在目标机器检查运行时` } : {}),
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

/**
 * The catalogs with every runtime that runs only under an execution profile checked against the writer's verified inventory (§5.3):
 * one whose profile the writer does not advertise stays listed, disabled, with the one line that says why. `keep` is the thread's own
 * runtime, which stays as it is (its marker says what its profile state is).
 */
export function withProfileOffers(catalogs: ModelCatalog[], machine: Machine | null | undefined, keep?: Runtime): ModelCatalog[] {
  if (!machine) return catalogs;
  return catalogs.map(catalog => {
    // The thread's own runtime keeps its state; a runtime that is already unusable keeps its own reason, except one whose row
    // says more exactly why its CLI cannot run (too old, stopped by Bosun, signed out).
    const wire = runtimeWireId(catalog.runtime);
    if (catalog.runtime === keep || (catalog.disabled && !runtimeById(wire)?.cli)) return catalog;
    const offer = profileOffer(machine, wire);
    return offer && !offer.offered ? { ...catalog, disabled: true, unavailable: offer.reason } : catalog;
  });
}
