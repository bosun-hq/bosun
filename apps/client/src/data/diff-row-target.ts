import { projectRelativePath } from "../editorTargets";

/** Validate a recorded POSIX path without changing its literal file components. */
export function isRecordedFilePath(path: string): boolean {
  const relative = path.startsWith("/") ? path.slice(1) : path;
  return !/[\\\0]/.test(relative) && !/[\uD800-\uDFFF]/u.test(relative) &&
    relative.split("/").every(part => part !== "" && part !== "." && part !== "..");
}

/** The project-relative path the file panel can request for this recorded change. */
export function diffRowFilePath(path: string, root: string): string | undefined {
  const absolute = path.startsWith("/");
  const base = root.replace(/\/+$/, "");
  if (absolute && root !== "/" && (!base.startsWith("/") || !isRecordedFilePath(base))) return;
  const relative = absolute
    ? (root === "/" ? path.slice(1) : projectRelativePath(path, root))
    : projectRelativePath(path, "");
  if (!absolute && /^[a-z]:\//i.test(relative)) return;
  if (!relative.startsWith("/") && isRecordedFilePath(relative) &&
      new TextEncoder().encode(relative).length <= 4096) {
    return relative;
  }
}
