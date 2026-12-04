import type { ModelEffort, RuntimeModel } from "./inventory/types.ts";
import { CommandError } from "./commands.ts";

export type SettingSelection = {
  model?: string;
  effort?: ModelEffort;
  fast?: boolean;
};

export type SettingsPatch = {
  [Field in keyof SettingSelection]?: SettingSelection[Field] | null;
};

export interface RunSettings {
  model: string | null;
  effort: ModelEffort | null;
  fast: boolean;
}

export function resolveSettings(
  catalog: readonly RuntimeModel[] | undefined, patch: SettingsPatch, previous?: RunSettings,
): RunSettings {
  const defaultModel = catalog?.find(entry => entry.default);
  const model = patch.model === null || (patch.model === undefined && !previous)
    ? defaultModel?.id ?? null
    : patch.model ?? previous?.model ?? null;
  const modelChanged = previous?.model !== model;
  const entry = catalog?.find(candidate => candidate.id === model);
  if ((typeof patch.model === "string" && !entry) || (patch.model === null && modelChanged && !defaultModel)) {
    throw new CommandError("unsupported_setting");
  }
  const oldEffort = previous?.effort ?? null;
  const effort = patch.effort === null || (patch.effort === undefined &&
      (!previous || (modelChanged && (oldEffort === null || !entry?.efforts?.includes(oldEffort)))))
    ? entry?.defaultEffort ?? null
    : patch.effort ?? oldEffort;
  const fast = patch.fast === null ? false
    : patch.fast ?? (previous?.fast === true && (!modelChanged || entry?.fast === true));
  if ((typeof patch.effort === "string" && !entry?.efforts?.includes(patch.effort)) ||
      (patch.fast === true && entry?.fast !== true)) throw new CommandError("unsupported_setting");
  return { model, effort, fast };
}
