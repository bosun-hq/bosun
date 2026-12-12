// A managed ACP runtime's model catalog (protocol §11.5.2): built only from what one reported version said while Bosun
// used it — the configuration options of `session/new`, `session/resume` and `session/set_config_option` results.
// The default model comes only from `session/new`. A model's efforts are recorded only from a result in which that
// model was current, and only levels named like a Bosun effort. `fast` is never offered. Nothing else is a source.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { MODEL_EFFORTS, type ModelEffort, type RuntimeModel } from "../../inventory/types.ts";
import type { ConfigOptionIds } from "./dialect.ts";

type Json = Record<string, unknown>;

export interface CatalogData {
  version: string;
  models: { id: string; label: string }[];
  default?: string;
  efforts: Record<string, ModelEffort[]>;
  defaultEffort: Record<string, ModelEffort>;
  at: number;
}

export type CatalogSource = "new" | "resume" | "config";

const isObject = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);
// DSH uses a serialized [provider, model] pair as its opaque ACP select value.
const ID = /^(?:[A-Za-z0-9_.:/-]{1,96}|\["[A-Za-z0-9_.@:/-]+","[A-Za-z0-9_.@:/-]+"\])$/;
const validId = (id: string) => id.length <= 128 && ID.test(id);

/** A select option's values, flat or grouped, with their labels. */
function selectValues(option: Json): { value: string; name: string }[] | undefined {
  if (!Array.isArray(option.options)) return;
  const flat = option.options.flatMap(entry => isObject(entry) && Array.isArray(entry.options) ? entry.options : [entry]);
  const values: { value: string; name: string }[] = [];
  for (const entry of flat) {
    if (!isObject(entry) || typeof entry.value !== "string" || !validId(entry.value)) return;
    const name = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim().slice(0, 40) : entry.value.slice(0, 40);
    values.push({ value: entry.value, name });
  }
  return values;
}

/** The configuration option with `id` from a result's `configOptions`. */
export function configOption(configOptions: unknown, id: string): Json | undefined {
  if (!Array.isArray(configOptions)) return;
  return configOptions.find((option): option is Json => isObject(option) && option.id === id)
    ?? (id === "model" ? configOptions.find((option): option is Json =>
      isObject(option) && option.category === "model" && option.type === "select") : undefined);
}

/** Prefer the model select; older peers expose the equivalent ACP model state. */
export function catalogOptions(result: Json): unknown[] {
  const options = Array.isArray(result.configOptions) ? result.configOptions : [];
  const model = options.find(option => isObject(option) && (option.id === "model" || option.category === "model") && Array.isArray(option.options));
  if (model) return [...options.filter(option => option !== model), { ...model, id: "model" }];
  const state = result.models;
  if (!isObject(state) || !Array.isArray(state.availableModels)) return options;
  return [...options, { id: "model", currentValue: state.currentModelId,
    options: state.availableModels.map(entry => isObject(entry) && ({ value: entry.modelId, name: entry.name })) }];
}

/** The current value of a select option, when it is one of its listed values. */
export function currentValue(configOptions: unknown, id: string): string | undefined {
  const option = configOption(configOptions, id);
  const values = option && selectValues(option);
  return option && typeof option.currentValue === "string" && values?.some(entry => entry.value === option.currentValue)
    ? option.currentValue : undefined;
}

/** The levels the effort option lists, kept only where the name equals a Bosun effort, in Bosun's order. */
export function listedEfforts(configOptions: unknown, effortOption: string): ModelEffort[] | undefined {
  const option = configOption(configOptions, effortOption);
  const values = option && selectValues(option);
  if (!values) return;
  return MODEL_EFFORTS.filter(effort => values.some(entry => entry.value === effort));
}

function readData(value: unknown): CatalogData | undefined {
  if (!isObject(value) || typeof value.version !== "string" || !Array.isArray(value.models) || !isObject(value.efforts) ||
      !isObject(value.defaultEffort) || !Number.isSafeInteger(value.at)) return;
  const models = value.models.filter((model): model is { id: string; label: string } =>
    isObject(model) && typeof model.id === "string" && validId(model.id) && typeof model.label === "string");
  const efforts: Record<string, ModelEffort[]> = {};
  for (const [model, levels] of Object.entries(value.efforts)) {
    if (Array.isArray(levels)) efforts[model] = MODEL_EFFORTS.filter(effort => levels.includes(effort));
  }
  const defaultEffort: Record<string, ModelEffort> = {};
  for (const [model, level] of Object.entries(value.defaultEffort)) {
    if (efforts[model]?.includes(level as ModelEffort)) defaultEffort[model] = level as ModelEffort;
  }
  return {
    version: value.version, models, efforts, defaultEffort, at: value.at as number,
    ...(typeof value.default === "string" && models.some(model => model.id === value.default) && { default: value.default }),
  };
}

export class ManagedAcpCatalog {
  private data: CatalogData | undefined;

  constructor(private readonly options: {
    file: string | null;
    now: () => number;
    /** Which configuration options carry the model and the effort. */
    ids: ConfigOptionIds;
    /** Prefix of the daemon log line of a failed write. */
    logPrefix: string;
    log?: (line: string) => void;
  }) {
    if (!options.file) return;
    try {
      this.data = readData(JSON.parse(readFileSync(options.file, "utf8")));
    } catch { /* No cache yet, or an unreadable one: start empty. */ }
  }

  /**
   * Records what one result reported for `version`. A different version discards every earlier observation. Returns
   * whether the catalog changed.
   */
  observe(version: string, source: CatalogSource, configOptions: unknown): boolean {
    const { ids } = this.options;
    const model = configOption(configOptions, ids.model);
    const values = model && selectValues(model);
    const current = currentValue(configOptions, ids.model);
    if (!values?.length || !current) return false;
    const data: CatalogData = this.data?.version === version ? structuredClone(this.data)
      : { version, models: [], efforts: {}, defaultEffort: {}, at: 0 };
    data.models = values.map(entry => ({ id: entry.value, label: entry.name }));
    if (source === "new") data.default = current;
    if (data.default && !data.models.some(entry => entry.id === data.default)) delete data.default;
    const levels = listedEfforts(configOptions, ids.effort);
    if (levels === undefined) {
      // A model reported without an effort option has no efforts.
      if (!configOption(configOptions, ids.effort)) {
        delete data.efforts[current];
        delete data.defaultEffort[current];
      }
    } else {
      if (levels.length) data.efforts[current] = levels;
      else delete data.efforts[current];
      const level = currentValue(configOptions, ids.effort);
      if (level && levels.includes(level as ModelEffort)) data.defaultEffort[current] = level as ModelEffort;
      else delete data.defaultEffort[current];
    }
    for (const id of Object.keys(data.efforts)) if (!data.models.some(entry => entry.id === id)) delete data.efforts[id];
    for (const id of Object.keys(data.defaultEffort)) if (!data.efforts[id]) delete data.defaultEffort[id];
    const { at: _before, ...previous } = this.data ?? { at: 0 };
    const { at: _after, ...next } = data;
    if (this.data && JSON.stringify(previous) === JSON.stringify(next)) return false;
    data.at = this.options.now();
    this.data = data;
    this.save();
    return true;
  }

  /**
   * The catalog to publish for `version`: undefined until a `session/new` result named the default, and for any other
   * version than the one observed.
   */
  models(version: string | null): RuntimeModel[] | undefined {
    const data = this.data;
    if (!version || data?.version !== version || !data.default) return;
    const visible = data.models.slice(0, 32);
    if (!visible.some(model => model.id === data.default)) visible[visible.length - 1] = data.models.find(model => model.id === data.default)!;
    return visible.map(model => {
      const efforts = Object.hasOwn(data.efforts, model.id) ? data.efforts[model.id] : undefined;
      const defaultEffort = data.defaultEffort[model.id];
      return {
        id: model.id, label: model.label,
        ...(model.id === data.default && { default: true }),
        ...(efforts?.length && { efforts: [...efforts] }),
        ...(efforts?.length && defaultEffort && { defaultEffort }),
      };
    });
  }

  private save(): void {
    const file = this.options.file;
    if (!file || !this.data) return;
    const staging = `${file}.${crypto.randomUUID()}.tmp`;
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(staging, `${JSON.stringify(this.data)}\n`, { flag: "wx", mode: 0o600 });
      renameSync(staging, file);
    } catch {
      try { rmSync(staging, { force: true }); } catch { /* Retried with the next observation. */ }
      this.options.log?.(`${this.options.logPrefix} catalog cache write failed`);
    }
  }
}
