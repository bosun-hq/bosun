// A temporary machine for the update-check tests: a home, a Node prefix with a global npm install and a Homebrew prefix
// with a cask, all real files. Directories above the fixture are reported as root's, since a temporary directory sits
// under world-writable ones on some systems. No test reaches the network.
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"; // no Bun equivalents
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Env } from "../config.ts";
import { descriptors, type RuntimeId } from "../runtimes/registry.ts";
import type { DetectHost } from "./detect.ts";
import { type FsStat, hostFs, type UpdateFs } from "./host-fs.ts";
import type { RuntimeUpdateFields } from "./sources.ts";

export const CLAUDE_PACKAGE = "@anthropic-ai/claude-code";

/** Every runtime's update rows, as its descriptor states them. */
export const RUNTIME_UPDATE_FIELDS = Object.fromEntries(descriptors().map(entry => [entry.id, entry.update])) as
  Record<RuntimeId, RuntimeUpdateFields>;

export function file(path: string, content: string | Uint8Array = "", mode = 0o644): string {
  directory(dirname(path));
  writeFileSync(path, content);
  chmodSync(path, mode);
  return path;
}

export const executable = (path: string) => file(path, "#!/bin/sh\n", 0o755);

export function directory(path: string): string {
  const created = mkdirSync(path, { recursive: true, mode: 0o755 });
  // A permissive umask would otherwise leave group-writable directories behind.
  if (created) for (let next = path; next.length >= created.length; next = dirname(next)) chmodSync(next, 0o755);
  return path;
}

export function link(path: string, target: string): string {
  directory(dirname(path));
  symlinkSync(target, path);
  return path;
}

/** `real` as the host reports it, with `change` replacing parts of one path's metadata. */
export function statAs(stat: FsStat, change: Partial<Pick<FsStat, "uid" | "gid" | "mode" | "dev" | "ino">>): FsStat {
  return {
    uid: change.uid ?? stat.uid, gid: change.gid ?? stat.gid, mode: change.mode ?? stat.mode, dev: change.dev ?? stat.dev, ino: change.ino ?? stat.ino,
    isFile: () => stat.isFile(), isDirectory: () => stat.isDirectory(), isSymbolicLink: () => stat.isSymbolicLink(),
  };
}

export interface Machine {
  root: string;
  home: string;
  /** The Node prefix holding npm, node and the global installs. */
  prefix: string;
  brew: string;
  env: Env;
  /** Every path opened through the seam, in order. */
  opened: string[];
  /** Metadata replaced per path, for another owner, group or mode. */
  overrides: Map<string, Partial<Pick<FsStat, "uid" | "gid" | "mode">>>;
  fs: UpdateFs;
  host(patch?: Partial<DetectHost>): DetectHost;
  /** A global npm install of `name` at `version`, linked as `<prefix>/bin/<command>`. */
  npmInstall(name: string, command: string, version: string, prefix?: string): string;
  /** npm and node under `prefix`. */
  nodeInstall(prefix: string): void;
  caskInstall(token: string, command: string, version: string, options?: { brew?: string; tap?: string }): string;
  cleanup(): void;
}

export function machine(): Machine {
  const root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), "bosun-updates-")));
  const home = directory(join(root, "home"));
  const prefix = join(root, "node");
  const brew = join(root, "brew");
  const opened: string[] = [];
  const overrides: Machine["overrides"] = new Map();
  const above = (path: string) => root.startsWith(path.endsWith("/") ? path : `${path}/`);
  // Everything reads as group `staff` unless a test says otherwise, whatever group the temporary directory hands down.
  const seen = (path: string, stat: FsStat) =>
    above(path) ? statAs(stat, { uid: 0, gid: 0, mode: 0o40755 }) : statAs(stat, { gid: 20, ...overrides.get(path) });
  const fs: UpdateFs = {
    ...hostFs,
    lstat: path => seen(path, hostFs.lstat(path)),
    stat: path => seen(path, hostFs.stat(path)),
    open: path => {
      opened.push(path);
      return hostFs.open(path);
    },
  };
  const env: Env = { HOME: home, PATH: `${join(prefix, "bin")}:${join(brew, "bin")}` };

  const nodeInstall = (at: string) => {
    executable(join(at, "bin", "node"));
    executable(join(at, "lib", "node_modules", "npm", "bin", "npm-cli.js"));
    link(join(at, "bin", "npm"), "../lib/node_modules/npm/bin/npm-cli.js");
  };

  return {
    root, home, prefix, brew, env, opened, overrides, fs,
    host: patch => ({
      env, fs, brewPrefixes: [brew], brewSystemEnv: join(root, "etc", "homebrew", "brew.env"),
      systemRoots: { include: [`${join(root, "usr")}/`], exclude: [] }, appCandidates: [], extraDirs: [], candidates: [],
      projectRoots: [], ...patch,
    }),
    nodeInstall,
    npmInstall(name, command, version, at = prefix) {
      const packageRoot = join(at, "lib", "node_modules", name);
      file(join(packageRoot, "package.json"), JSON.stringify({ name, version }));
      executable(join(packageRoot, "cli.js"));
      return link(join(at, "bin", command), `../lib/node_modules/${name}/cli.js`);
    },
    caskInstall(token, command, version, options = {}) {
      const at = options.brew ?? brew;
      executable(join(at, "bin", "brew"));
      const target = executable(join(at, "Caskroom", token, version, "bin", command));
      file(join(at, "Caskroom", token, ".metadata", "INSTALL_RECEIPT.json"),
        JSON.stringify({ source: { tap: options.tap ?? "homebrew/cask", version } }));
      return link(join(at, "bin", command), target);
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
