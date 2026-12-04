import { lstatSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { basename, delimiter, isAbsolute, join, relative } from "node:path";

import { type Env, userHome } from "./config.ts";
import { defaultExtraDirs, findBinary } from "./runtimes.ts";
import { spawnProject, type ProjectSubprocess } from "./project-spawn.ts";

const EDITOR_BINARIES = {
  vscode: { commands: ["code"], bundle: "Visual Studio Code.app/Contents/Resources/app/bin/code" },
  cursor: { commands: ["cursor"], bundle: "Cursor.app/Contents/Resources/app/bin/cursor" },
  zed: { commands: ["zed", "zeditor"], bundle: "Zed.app/Contents/MacOS/cli" },
  xcode: { commands: [], bundle: "Xcode.app/Contents/Developer/usr/bin/xed" },
} as const;

function discoverEditor(editor: unknown, env: Env, platform: NodeJS.Platform): string | null {
  if (typeof editor !== "string" || !Object.hasOwn(EDITOR_BINARIES, editor)) return null;
  const { commands, bundle } = EDITOR_BINARIES[editor as keyof typeof EDITOR_BINARIES];
  if (platform === "darwin") {
    const installed = findBinary("", {}, [], [join("/Applications", bundle), join(userHome(env), "Applications", bundle)]);
    if (installed) return installed;
  }
  const path = (env.PATH ?? "").split(delimiter).filter(isAbsolute).join(delimiter);
  const extraDirs = defaultExtraDirs(env).filter(isAbsolute);
  for (const name of commands) {
    const program = findBinary(name, { PATH: path }, extraDirs);
    if (program) return program;
  }
  return null;
}

/** The file manager's launcher for `reveal` (#605). macOS: Finder's own `open`, which is part of the system. Linux:
 * `xdg-open`, found like an editor binary. Anything else has none. */
function discoverFileManager(env: Env, platform: NodeJS.Platform): string | null {
  if (platform === "darwin") return findBinary("", {}, [], ["/usr/bin/open"]);
  if (platform !== "linux") return null;
  const path = (env.PATH ?? "").split(delimiter).filter(isAbsolute).join(delimiter);
  return findBinary("xdg-open", { PATH: path }, defaultExtraDirs(env).filter(isAbsolute));
}

/** Shows a folder in the file manager. `path` is an absolute, symlink-resolved directory. macOS uses `open -R`, which
 * selects the folder in Finder and never launches anything (a plain `open` would start an `.app` folder);
 * `--` ends its options before the path. `xdg-open` takes no `--` (it rejects it as an unknown option), but the path
 * is absolute, so it can never read as one. Linux's opens a directory in the file manager and runs nothing. */
export function revealArgv(platform: NodeJS.Platform, path: string, program: unknown): string[] | undefined {
  if (!isArg(program) || !isAbsolute(program) || !isArg(path) || !isAbsolute(path)) return;
  if (platform === "darwin") return [program, "-R", "--", path];
  if (platform === "linux") return [program, path];
}

async function configuredCommand(directory: string): Promise<unknown> {
  const path = join(directory, "editor-command.json");
  const file = await lstat(path).catch(() => null);
  if (!file?.isFile() || file.size > 16 * 1024) return;
  return Bun.file(path).json().catch(() => undefined);
}

function isArg(value: unknown): value is string {
  return typeof value === "string" && !value.includes("\0");
}

export function localEditorArgv(editor: unknown, path: string, line?: number, program?: unknown, custom?: unknown): string[] | undefined {
  if (editor === "custom") {
    if (!Array.isArray(custom) || custom.length > 64 || !custom.every(isArg) || !custom[0] ||
        !isAbsolute(custom[0]) || /[{}]/.test(custom[0])) return;
    const [executable, ...args] = custom;
    const separator = args.indexOf("--");
    if (separator < 0 || args.slice(0, separator).some((arg) => arg.includes("{path}")) ||
        !args.slice(separator + 1).some((arg) => arg.includes("{path}"))) return;
    return [executable, ...args.map((arg) => arg.replace(/\{(path|line)\}/g,
      (_, key: string) => key === "path" ? path : String(line ?? 1)))];
  }
  if (!isArg(program) || !isAbsolute(program)) return;
  switch (editor) {
    case "vscode":
    case "cursor":
      // Code's goto parser consumes any numeric colon segment, including literal ones in the path.
      return line && !path.split(":").slice(1).some((segment) => !Number.isNaN(Number(segment)))
        ? [program, "--goto", "--", `${path}:${line}:1`] : [program, "--", path];
    case "zed":
      return [program, "--", line ? `${path}:${line}:1` : path];
    case "xcode":
      return line ? [program, "--line", String(line), "--", path] : [program, "--", path];
  }
}

async function xcodeProject(root: string): Promise<string> {
  const entries = await readdir(root, { withFileTypes: true });
  for (const suffix of [".xcworkspace", ".xcodeproj"]) {
    const expected = basename(root) + suffix;
    const matches = entries.filter((entry) => entry.isDirectory() && entry.name.endsWith(suffix));
    if (matches.some((entry) => entry.name === expected)) return join(root, expected);
    const [only] = matches;
    if (only && matches.length === 1) return join(root, only.name);
  }
  return entries.some((entry) => entry.isFile() && entry.name === "Package.swift") ? join(root, "Package.swift") : root;
}

/** This endpoint exists only inside the local user's private bosund directory. */
export function serveEditor(
  directory: string, machineId: string, env: Env = process.env, platform: NodeJS.Platform = process.platform,
  legacyMachineId?: string,
  openWorkspace?: (cwd: string, launch: (isolated: boolean) => ProjectSubprocess<"ignore", "ignore", "ignore">) =>
    ProjectSubprocess<"ignore", "ignore", "ignore"> | Promise<ProjectSubprocess<"ignore", "ignore", "ignore">>,
  findFileManager = discoverFileManager,
) {
  const dir = lstatSync(directory);
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077) !== 0) {
    throw new Error("bosund state directory must be private");
  }
  // Keep the public writer ID separate from the PID file, which older CLIs parse strictly.
  const identity = join(directory, "editor-machine-id");
  const temporary = `${identity}.${crypto.randomUUID()}`;
  try {
    writeFileSync(temporary, machineId, { flag: "wx", mode: 0o600 });
    renameSync(temporary, identity);
  } finally {
    rmSync(temporary, { force: true });
  }
  const socket = join(directory, `editor-${process.pid}.sock`);
  try {
    if (!lstatSync(socket).isSocket()) throw new Error("editor socket path is occupied");
    unlinkSync(socket);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  let revealing = false;
  return Bun.serve({
    unix: socket,
    maxRequestBodySize: 16 * 1024,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/identity") {
        // The desktop bridge compares the public IDs on disk with this live socket before classifying a machine as local.
        const legacy = url.searchParams.get("legacyMachineId");
        const matches = url.searchParams.get("machineId") === machineId &&
          (legacy === null || legacy === legacyMachineId);
        return new Response(null, { status: matches ? 204 : 403 });
      }
      if (req.method !== "POST" || url.pathname !== "/open") return new Response(null, { status: 405 });
      const body = await req.json().catch(() => null) as Record<string, unknown> | null;
      if (!body || (body.machineId !== machineId && (legacyMachineId === undefined || body.machineId !== legacyMachineId))) {
        return new Response(null, { status: 403 });
      }
      const { root, path, line, editor } = body;
      if (!isArg(root) || !isAbsolute(root) || !isArg(path) || !isAbsolute(path) ||
          (line !== undefined && (typeof line !== "number" || !Number.isSafeInteger(line) || line < 1))) {
        return new Response(null, { status: 400 });
      }
      const [realRoot, realPath] = await Promise.all([realpath(root), realpath(path)]).catch(() => []);
      if (!realRoot || !realPath || !(await stat(realRoot).catch(() => null))?.isDirectory()) {
        return new Response(null, { status: 404 });
      }
      const child = relative(realRoot, realPath);
      if (child === ".." || child.startsWith("../") || isAbsolute(child)) return new Response(null, { status: 404 });
      if (editor === "reveal") {
        // Only a directory under the caller's `root` is shown; a file's path is never handed to the system opener.
        // bosund has no project registry: `root` and `path` both come from the caller, which is a same-user process
        // (the socket lives in the 0o077-clear state directory), so this limits what the request can name, not who may ask.
        if (!(await stat(realPath).catch(() => null))?.isDirectory()) return new Response(null, { status: 404 });
        const cmd = revealArgv(platform, realPath, findFileManager(env, platform));
        if (!cmd) return new Response(null, { status: 422 });
        // One launcher at a time: a same-user caller cannot stack file-manager windows. A launcher that hangs is killed.
        if (revealing) return new Response(null, { status: 429 });
        revealing = true;
        try {
          const proc = spawnProject({
            cmd, cwd: realRoot, stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 30_000,
          });
          void proc.exited.then(() => { revealing = false; });
          // A launcher that rejects the request exits at once with a non-zero status. One still running after 200 ms
          // (a file manager that stays in the foreground) counts as opened.
          const code = await Promise.race([
            proc.launched.then(() => proc.exited, () => 1),
            Bun.sleep(200).then(() => 0),
          ]);
          if (proc.exitCode !== null || code !== 0) revealing = false;
          proc.unref();
          return new Response(null, { status: code === 0 ? 204 : 422 });
        } catch {
          revealing = false;
          return new Response(null, { status: 422 });
        }
      }
      try {
        const destination = editor === "xcode" && path === root ? await xcodeProject(realRoot) : realPath;
        const custom = editor === "custom" ? await configuredCommand(directory) : undefined;
        const cmd = localEditorArgv(editor, destination, line, discoverEditor(editor, env, platform), custom);
        if (!cmd) return new Response(null, { status: 422 });
        const launch = (isolated: boolean) => {
          // Workspace opens need a foreground lifetime; these launchers otherwise delegate and exit.
          const argv = isolated && editor !== "custom" ? [cmd[0]!, "--wait", ...cmd.slice(1)] : cmd;
          return spawnProject({ cmd: argv, cwd: realRoot, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
        };
        const proc = openWorkspace ? await openWorkspace(realRoot, launch) : launch(false);
        // Catch launchers that reject the request immediately without tying up bosund for foreground editors.
        const code = await Promise.race([
          proc.launched.then(() => proc.exited, () => 1),
          Bun.sleep(200).then(() => 0),
        ]);
        proc.unref();
        return new Response(null, { status: code === 0 ? 204 : 422 });
      } catch {
        return new Response(null, { status: 422 });
      }
    },
  });
}
