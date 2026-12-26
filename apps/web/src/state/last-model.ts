import { buildModelChoice, type ModelCatalog, type ModelChoice } from "@bosun/client-core";

const STORAGE_KEY = "bosun.web.last-model.v1";

/** Remembers on this device what the user last picked or started a Thread with. */
export function rememberModel({ runtimeId, model, effort, fast }: ModelChoice): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ runtimeId, model, effort, fast }));
  } catch {
    // Only the memory is lost.
  }
}

/** What the user last picked, whether or not a machine has it. */
export function lastModel(): Partial<ModelChoice> | null {
  try {
    return JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null") as Partial<ModelChoice> | null;
  } catch {
    return null;
  }
}

/** What a new Thread starts with: the model used last, or the default of the first runtime when a machine lacks it. */
export function startingModel(catalogs: readonly ModelCatalog[]): ModelChoice | null {
  const last = lastModel();
  const catalog = catalogs.find(c => c.runtimeId === last?.runtimeId);
  if (!catalog) return catalogs[0] ? buildModelChoice(catalogs[0]) : null;
  return catalog.models.some(m => m.id === last?.model)
    ? buildModelChoice(catalog, last?.model, last?.effort, last?.fast)
    : buildModelChoice(catalog);
}
