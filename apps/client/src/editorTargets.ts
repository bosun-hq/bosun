export const EDITOR_LABELS = {
  vscode: "VS Code",
  cursor: "Cursor",
  zed: "Zed",
  xcode: "Xcode",
  gateway: "JetBrains Gateway",
  custom: "自定义命令",
} as const;

export type EditorId = keyof typeof EDITOR_LABELS;
export type BuiltinEditor = Exclude<EditorId, "custom">;
export const EDITOR_IDS = Object.keys(EDITOR_LABELS) as EditorId[];

export type FileReference = { path: string; line?: number | undefined };
export type EditorLocation = { machineId: string; path: string };
export type EditorMachine = { id: string; sshHost?: string; homeDirectory?: string };
export type EditorTarget = {
  machineId: string;
  root: string;
  path: string;
  file: FileReference | undefined;
  local: boolean;
  sshHost: string | undefined;
};

function absolutePath(path: string, home?: string): string | undefined {
  if (path === "~" || path.startsWith("~/")) {
    if (!home?.startsWith("/")) return;
    path = home + path.slice(1);
  }
  if (!path.startsWith("/") || path.startsWith("//") || /[\u0000-\u001F\u007F]/.test(path)) return;
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== "." && part !== "") parts.push(part);
  }
  return "/" + parts.join("/");
}

export function editorTarget(
  location: EditorLocation,
  machine: EditorMachine,
  localMachineId: string | null,
  localHome: string | null,
  file?: FileReference,
): EditorTarget | undefined {
  if (machine.id !== location.machineId) return;
  const local = machine.id === localMachineId;
  const home = local ? localHome ?? undefined : machine.homeDirectory;
  const root = absolutePath(location.path, home);
  if (!root) return;
  let path = root;
  if (file) {
    if (!file.path || file.path.startsWith("//") ||
        (file.line !== undefined && (!Number.isSafeInteger(file.line) || file.line < 1))) return;
    const rooted = file.path.startsWith("/") || file.path.startsWith("~/")
      ? file.path : `${root === "/" ? "" : root}/${file.path}`;
    const resolved = absolutePath(rooted, home);
    if (!resolved || resolved === root || !resolved.startsWith(root === "/" ? "/" : root + "/")) return;
    path = resolved;
  }
  return { machineId: machine.id, local, root, path, file, sshHost: machine.sshHost };
}

/** Accept project paths from Markdown links. Never dispatch a message's URL to the OS. */
export function markdownFileReference(url: string): FileReference | undefined {
  if (url.startsWith("file:///")) url = url.slice("file://".length);
  if (!url || url.startsWith("//") || url.startsWith("#") || url.includes("?")) return;
  // Prefer an explicit fragment. Without it, a literal numeric colon suffix is written as %3A.
  const position = /(?:#L(\d+)(?:-L\d+)?|:(\d+))$/.exec(url);
  const encoded = position ? url.slice(0, position.index) : url;
  if (!encoded.includes("/") && !encoded.includes(".")) return;
  if (/^[a-z][a-z\d+.-]*:/i.test(encoded) && !(position?.[1] && /^[^/:]+\.\w+:\d+$/.test(encoded))) return;
  try {
    const path = decodeURIComponent(encoded);
    if (!path || path.startsWith("//") || path.includes("://")) return;
    return { path, line: position ? Number(position[1] ?? position[2]) : undefined };
  } catch {
    return;
  }
}

/** A message link's path as the project-relative path the files tab reads: no `./`, no project root prefix. */
export function projectRelativePath(path: string, root: string): string {
  const base = root.replace(/\/+$/, "");
  if (base && path.startsWith(`${base}/`)) return path.slice(base.length + 1);
  return path.replace(/^(?:\.\/)+/, "");
}

const SSH_HOST = /^(?:[a-z\d_][a-z\d_.-]*@)?[a-z\d_][a-z\d_.-]*$/i;

export function isSshHost(value: unknown): value is string {
  return typeof value === "string" && value.length <= 255 && value.trim() === value && SSH_HOST.test(value);
}

export function hasSshHost(target: EditorTarget): boolean {
  return isSshHost(target.sshHost);
}

export function hasAmbiguousCodePosition(path: string): boolean {
  return path.split(":").slice(1).some((segment) => !Number.isNaN(Number(segment)));
}

export function remoteEditorUrl(id: EditorId, target: EditorTarget): string | undefined {
  const host = target.sshHost;
  if (!host || !hasSshHost(target)) return;
  const path = target.path.split("/").map(encodeURIComponent).join("/");
  const position = target.file ? `:${target.file.line ?? 1}:1` : "";
  switch (id) {
    case "vscode":
    case "cursor":
      if (target.file && hasAmbiguousCodePosition(target.path)) return;
      // A trailing slash tells VS Code a project name ending in :digits is a directory.
      return `${id}://vscode-remote/ssh-remote+${encodeURIComponent(host)}${path}${position || (/:\d+$/.test(target.path) ? "/" : "")}`;
    case "zed":
      // hasSshHost restricts this authority to plain host and optional user@host characters.
      return `zed://ssh/${host}${path}${target.file?.line === undefined ? "" : position}`;
    case "gateway": {
      if (target.file) return;
      const separator = host.indexOf("@");
      const params = new URLSearchParams({ type: "ssh", host: host.slice(separator + 1), projectPath: target.root });
      if (separator !== -1) params.set("user", host.slice(0, separator));
      return `jetbrains-gateway://connect#${params}`;
    }
  }
}

/** The executable is an absolute local path. A JSON array keeps each literal argument intact. */
export function parseCustomCommand(value: string): string[] | undefined {
  try {
    const argv: unknown = JSON.parse(value);
    if (!Array.isArray(argv) || argv.length < 3 || argv.length > 64 ||
        !argv.every((arg) => typeof arg === "string" && !arg.includes("\0")) ||
        !argv[0].startsWith("/") || /[{}]/.test(argv[0])) return;
    const separator = argv.indexOf("--");
    if (separator <= 0 || !argv.slice(separator + 1).some((arg) => arg.includes("{path}")) ||
        argv.slice(1, separator).some((arg) => arg.includes("{path}"))) return;
    return argv;
  } catch {
    return;
  }
}

export function diffEditorLine(lines: { type: string; oldLine?: number; newLine?: number }[], index: number): number | undefined {
  const line = lines[index];
  if (!line) return;
  if (line.type !== "del") return line.newLine;
  // Removed lines have no position in the working tree. Jump to the next surviving line
  // in the hunk, or the previous surviving line at the end of a hunk.
  for (let i = index + 1; i < lines.length; i++) {
    const candidate = lines[i]?.newLine;
    if (candidate !== undefined) return candidate;
  }
  for (let i = index - 1; i >= 0; i--) {
    const candidate = lines[i]?.newLine;
    if (candidate !== undefined) return candidate;
  }
  return line.oldLine;
}
