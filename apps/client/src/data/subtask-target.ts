// A subtask's target line ("dev-vm · Codex · prj_pay") read as its parts, and the project part as a name. A card and a
// notification both show the place, and neither may show a `prj_…` id or an absolute path. Pure, no UI imports.
import type { Project } from "./projects";
import { projectLabel, shortPath } from "../projects/label";
import { isOpaqueId } from "./threadTitle";

/** `machine · runtime · place` of `SubtaskItem.target`. */
export function targetParts(target: string): { machine: string; runtime: string; path: string } {
  const [machine = "", runtime = "", ...path] = target.split(" · ");
  return { machine, runtime, path: path.join(" · ") };
}

/** Who a subtask runs on, by name: the machine's name (its id when the item has one, else the first part of the target line, which a
 * source may have written as an id) and the runtime. A target line is `machineId · runtime · project` in a live record, so it is never
 * printed as it stands. */
export function targetWho(item: { target: string; machineId?: string }, machineLabel: (machineId: string) => string): { machine: string; runtime: string; line: string } {
  const { machine, runtime } = targetParts(item.target);
  const shown = item.machineId ? machineLabel(item.machineId) : isOpaqueId(machine) ? machineLabel(machine) : machine;
  return { machine: shown, runtime, line: [shown, runtime].filter(Boolean).join(" · ") };
}

/** The place of a subtask's target by name: a registered project's name for an id, `~/…` under the machine's home for a path,
 * the last directory otherwise; text that is already a name stays. */
export function targetPlace(
  item: { target: string; machineId?: string },
  registered: readonly Pick<Project, "id" | "machineId" | "name">[],
  homeOf: (machineId: string) => string | undefined,
): string {
  const { machine, path: place } = targetParts(item.target);
  const machineId = item.machineId ?? machine;
  if (/^prj_/.test(place)) return projectLabel({ machineId, project: place, path: "" }, registered);
  return place.startsWith("/") ? shortPath(place, homeOf(machineId)) : place;
}
