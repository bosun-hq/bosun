import { buildModelChoice, runtimeMeta, unreadRuntimes, type Machine, type ModelCatalog, type ModelChoice } from "@bosun/client-core";

const STORAGE_KEY = "bosun.web.last-model.v1";

/** The last choice of each runtime, so that going to another one and back keeps the model and level of both. */
const PER_RUNTIME_KEY = "bosun.web.last-models.v1";

function store(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Only the memory is lost.
  }
}

/** Remembers on this device what the user last picked or started a Thread with. */
export function rememberModel(choice: ModelChoice): void {
  const { runtimeId, model, effort, fast } = choice;
  store(STORAGE_KEY, { runtimeId, model, effort, fast });
  rememberChoice(choice);
}

function perRuntime(): Partial<Record<string, Partial<ModelChoice>>> {
  try {
    const kept: unknown = JSON.parse(window.localStorage.getItem(PER_RUNTIME_KEY) ?? "null");
    return kept && typeof kept === "object" ? kept as ReturnType<typeof perRuntime> : {};
  } catch {
    return {};
  }
}

/** Remembers what a runtime ran with, without making it the choice of the next Thread. */
export function rememberChoice({ runtimeId, model, effort, fast }: ModelChoice): void {
  store(PER_RUNTIME_KEY, { ...perRuntime(), [runtimeId]: { model, effort, fast } });
}

/** What was last used with the runtime of `catalog`, as far as it still offers that, or its default model. */
export function rememberedChoice(catalog: ModelCatalog): ModelChoice {
  const all = lastModel();
  const last = perRuntime()[catalog.runtimeId] ?? (all?.runtimeId === catalog.runtimeId ? all : undefined);
  return catalog.models.some(m => m.id === last?.model)
    ? buildModelChoice(catalog, last?.model, last?.effort, last?.fast)
    : buildModelChoice(catalog);
}

/** What the user last picked, whether or not a machine has it. */
export function lastModel(): Partial<ModelChoice> | null {
  try {
    return JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null") as Partial<ModelChoice> | null;
  } catch {
    return null;
  }
}

/**
 * What a new Thread starts with: the model used last, or the default of the first runtime when a machine lacks it. The
 * agent used last stays while `machine` cannot tell whether it is signed in: another one would get what is written for it.
 */
export function startingModel(catalogs: readonly ModelCatalog[], machine?: Machine | null): ModelChoice | null {
  const last = lastModel();
  if (last && unreadRuntimes(machine).some(row => row.id === last.runtimeId)) {
    const { runtimeId, model, effort, fast } = last;
    return { runtimeId: runtimeId!, runtime: runtimeMeta(runtimeId!).label, ...(model && { model }), ...(effort && { effort }), ...(fast && { fast }) };
  }
  const catalog = catalogs.find(c => c.runtimeId === last?.runtimeId);
  if (!catalog) return catalogs[0] ? buildModelChoice(catalogs[0]) : null;
  return catalog.models.some(m => m.id === last?.model)
    ? buildModelChoice(catalog, last?.model, last?.effort, last?.fast)
    : buildModelChoice(catalog);
}
