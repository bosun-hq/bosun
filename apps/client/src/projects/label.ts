// What a project is called on screen. A live thread summary may carry the daemon's project id
// (`prj_…`) instead of a name, and its working directory is an absolute path; neither is a label.
import type { Project } from "../data/projects";

const ID_PREFIX = /^prj_/;

/** The last segment of a directory, "" for the root or an empty path. */
export function lastSegment(path: string): string {
  return path.split("/").filter(Boolean).at(-1) ?? "";
}

/** A project id without its `prj_` prefix: the last resort when nothing names the project. */
export function trimmedId(id: string): string {
  return id.trim().replace(ID_PREFIX, "");
}

/** The project name for a thread: the registered project's name (matched by the machine and id,
 * or by id alone when exactly one machine has it), else the last segment of the working directory,
 * else the trimmed id. A value that is not an id is already a name and stays. Never a `prj_…` id. */
export function projectLabel(
  location: { machineId: string; project: string; path: string },
  registered: readonly Pick<Project, "id" | "machineId" | "name">[],
): string {
  const raw = location.project.trim();
  if (raw && !ID_PREFIX.test(raw)) return raw;
  if (raw) {
    const same = registered.find((p) => p.machineId === location.machineId && p.id === raw);
    const sole = registered.filter((p) => p.id === raw);
    const found = same ?? (sole.length === 1 ? sole[0] : undefined);
    if (found?.name.trim()) return found.name.trim();
  }
  return lastSegment(location.path) || trimmedId(raw);
}

/** A working directory for display: under the machine's home it reads `~/…`, anywhere else only its
 * last segment, so an absolute path never reaches the screen. */
export function shortPath(path: string, home?: string): string {
  const clean = path.replace(/\/+$/, "");
  if (!clean) return "";
  const root = home?.replace(/\/+$/, "");
  if (clean.startsWith("~")) return clean;
  if (root && clean === root) return "~";
  if (root && clean.startsWith(`${root}/`)) return `~${clean.slice(root.length)}`;
  return lastSegment(clean);
}

/** Two projects of one machine with the same name: the name and what tells them apart (the last
 * segment of the checkout when known, else the id without its prefix). */
export function disambiguatedName(project: Pick<Project, "id" | "name" | "path">): string {
  const folder = lastSegment(project.path ?? "");
  const detail = folder && folder !== project.name ? folder : trimmedId(project.id);
  return `${project.name} (${detail})`;
}
