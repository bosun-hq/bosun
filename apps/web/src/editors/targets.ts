import type { EditorHost, EditorProgram, LocalOpen } from "@bosun/client-core";

export const EDITOR_LABELS = {
  vscode: "VS Code",
  cursor: "Cursor",
  zed: "Zed",
  xcode: "Xcode",
  gateway: "JetBrains Gateway",
  custom: "自定义命令",
} as const satisfies Record<EditorProgram | "custom", string>;

export type EditorId = keyof typeof EDITOR_LABELS;
export const EDITOR_IDS = Object.keys(EDITOR_LABELS) as EditorId[];

/** What to open: the project of a thread, or a file in it. */
export interface EditorPlace {
  machine: { id: string; sshHost?: string; homeDirectory?: string };
  /** The project's folder on that machine. */
  root: string;
  file?: { path: string; line?: number };
}

export interface EditorTarget {
  machineId: string;
  /** It is on this computer. */
  local: boolean;
  root: string;
  path: string;
  file?: { line?: number };
  sshHost?: string;
}

function absolutePath(path: string, home?: string | null): string | undefined {
  if (path === "~" || path.startsWith("~/")) {
    if (!home?.startsWith("/")) return;
    path = home + path.slice(1);
  }
  if (!path.startsWith("/") || path.startsWith("//") || /[\u0000-\u001F\u007F]/.test(path)) return;
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return `/${parts.join("/")}`;
}

/** Only the daemon of this computer says which machine it is. While it says nothing, no machine is this computer. */
export const knowsItself = ({ machineId, legacyMachineId }: EditorHost): boolean => Boolean(machineId) && machineId !== legacyMachineId;

export function targetOf({ machine, root: folder, file }: EditorPlace, host: EditorHost): EditorTarget | undefined {
  const local = knowsItself(host) && (machine.id === host.machineId || machine.id === host.legacyMachineId);
  const home = local ? host.home : machine.homeDirectory;
  const root = absolutePath(folder, home);
  if (!root) return;
  const target = { machineId: machine.id, local, root, path: root, ...(machine.sshHost ? { sshHost: machine.sshHost } : {}) };
  if (!file) return target;
  const { line } = file;
  if (!file.path || file.path.startsWith("//") || (line !== undefined && (!Number.isSafeInteger(line) || line < 1))) return;
  const base = root === "/" ? "/" : `${root}/`;
  const path = absolutePath(/^(?:~?\/)/.test(file.path) ? file.path : base + file.path, home);
  if (!path || path === root || !path.startsWith(base)) return;
  return { ...target, path, file: line === undefined ? {} : { line } };
}

/** VS Code reads digits after a colon in a remote file's name as a line. */
const looksLikePosition = (path: string) => path.split(":").slice(1).some(part => !Number.isNaN(Number(part)));

/** The address that makes an editor on this computer open a project of another machine over SSH. */
export function remoteAddress(id: EditorId, { sshHost: host, root, path: whole, file }: EditorTarget): string | undefined {
  if (!host) return;
  const path = whole.split("/").map(encodeURIComponent).join("/");
  const position = file ? `:${file.line ?? 1}:1` : "";
  switch (id) {
    case "vscode":
    case "cursor":
      if (file && looksLikePosition(whole)) return;
      // The slash at the end says that a name such as "app:12" is a folder.
      return `${id}://vscode-remote/ssh-remote+${encodeURIComponent(host)}${path}${position || (/:\d+$/.test(whole) ? "/" : "")}`;
    case "zed":
      return `zed://ssh/${host}${path}${file?.line === undefined ? "" : position}`;
    case "gateway": {
      if (file) return;
      const at = host.indexOf("@");
      const params = new URLSearchParams({ type: "ssh", host: host.slice(at + 1), projectPath: root });
      if (at !== -1) params.set("user", host.slice(0, at));
      return `jetbrains-gateway://connect#${params}`;
    }
  }
}

/** The user's own command: a JSON array with the program's absolute path first and `{path}` after `--`. */
export function parseCommand(value: string | null | undefined): string[] | undefined {
  let command: unknown;
  try {
    command = JSON.parse(value ?? "");
  } catch {
    return;
  }
  if (!Array.isArray(command) || command.length < 3 || command.length > 64) return;
  if (!command.every((part): part is string => typeof part === "string" && !part.includes("\0"))) return;
  const [program] = command as [string];
  const separator = command.indexOf("--");
  const takesPath = (part: string) => part.includes("{path}");
  if (!program.startsWith("/") || /[{}]/.test(program) || separator <= 0) return;
  return command.slice(separator + 1).some(takesPath) && !command.slice(1, separator).some(takesPath) ? command : undefined;
}

/** Why an editor cannot open it. */
export function whyNot(id: EditorId, target: EditorTarget | undefined, host: EditorHost): string | undefined {
  if (!target) return "无法确定项目或文件位置";
  if (target.local) {
    if (id === "gateway") return "仅支持远程项目";
  } else {
    if (id === "xcode") return "Xcode 无法通过 SSH 打开项目";
    if (id === "custom") return "自定义命令仅支持本机文件";
    if (id === "gateway" && target.file) return "JetBrains Gateway 仅支持打开项目";
    if (!target.sshHost) return "机器清单中没有可用的 SSH 主机名";
    if (id !== "gateway" && id !== "zed" && target.file && looksLikePosition(target.path)) return "此编辑器无法区分远程文件名中的冒号数字和行号";
  }
  if (id === "custom") return parseCommand(host.customCommand) ? undefined : "请先配置自定义命令";
  return host.programs[id] ? undefined : "未在本机找到";
}

export const localOpen = ({ machineId, root, path, file }: EditorTarget, editor: LocalOpen["editor"]): LocalOpen =>
  ({ machineId, editor, root, path, ...(file?.line === undefined ? {} : { line: file.line }) });
