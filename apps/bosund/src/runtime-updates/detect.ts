// How one installed runtime CLI got there, whether a public source describes that copy, and whether a command would
// update it (protocol §5.16). Metadata only, except through `read-beneath.ts`: no process is started, no connection is
// opened and no configuration file is opened. Nothing here is cached, so every status computation sees the disk as it is.
import { basename, dirname, join, resolve, sep } from "node:path";
import type { RuntimeUpdateKind } from "@bosun/identity";
import { type Env, userHome } from "../config.ts";
import { findAllBinaries, findBinary } from "../runtimes.ts";
import { trusted, type UpdateFs } from "./host-fs.ts";
import { readManifest, readReceiptTap } from "./read-beneath.ts";
import type { RuntimeUpdateFields, UpdateSource } from "./sources.ts";

const MAX_LINK_HOPS = 8;

export interface SystemRoots {
  include: readonly string[];
  exclude: readonly string[];
}

export interface DetectHost {
  /** The environment discovery found this runtime with. */
  env: Env;
  fs: UpdateFs;
  brewPrefixes: readonly string[];
  /** The system-wide Homebrew environment file. */
  brewSystemEnv: string;
  systemRoots: SystemRoots;
  appCandidates: readonly string[];
  /** The directories discovery searches after `PATH`, and its per-runtime candidates. */
  extraDirs: readonly string[];
  candidates: readonly string[];
  /** Registered project and worktree roots, canonical already. */
  projectRoots: readonly string[];
}

export interface InstalledCli {
  command: string;
  /** The binary Bosun runs. */
  path: string;
  /** The version discovery read, as it read it. */
  version: string | null;
}

export type DetectionReason = "version_managed" | "ambiguous_copy" | "unknown_source";

/** Local only: no path here leaves the machine. */
export interface Detection {
  kind: RuntimeUpdateKind;
  /** Why an unknown installation is unknown. */
  reason?: DetectionReason;
  row?: UpdateSource;
  real: string;
  /** The binary and every symbolic-link target after it. */
  chain: readonly string[];
  /** The Node prefix of an npm install, or the Homebrew prefix. */
  prefix?: string;
  /** The installation directory (§2.3). */
  root?: string;
}

export type CommandBlock = "ambiguous_copy" | "needs_elevation" | "manager_unverified";

const within = (path: string, root: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

function resolved(fs: UpdateFs, path: string): string {
  try {
    return fs.realpath(path);
  } catch {
    return path;
  }
}

/** The path with its directory resolved and its own name kept, so two spellings of one link compare equal. */
function canonical(fs: UpdateFs, path: string): string {
  return join(resolved(fs, dirname(path)), basename(path));
}

/** False only when nothing is there. Any other failure throws. */
function present(fs: UpdateFs, path: string): boolean {
  try {
    fs.lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** The link chain of `binary`, or undefined when it is too long or an element could be swapped by another user. */
function linkChain(fs: UpdateFs, binary: string): string[] | undefined {
  const chain = [canonical(fs, binary)];
  for (let current = binary, hops = 0; ; ) {
    const stat = fs.lstat(current);
    if (!stat.isSymbolicLink()) return trusted(fs, stat) ? chain : undefined;
    // Linux gives every link mode 0777, so only its owner says anything there.
    const safe = fs.platform === "darwin" ? trusted(fs, stat) : stat.uid === 0 || stat.uid === fs.uid;
    if (!safe || ++hops > MAX_LINK_HOPS) return;
    current = resolve(resolved(fs, dirname(current)), fs.readlink(current));
    chain.push(canonical(fs, current));
  }
}

function projectCopy(host: DetectHost, real: string): boolean {
  // Compared as registered: a project folder is never touched from here, where it could stall or prompt for access.
  if (host.projectRoots.some(root => within(real, root))) return true;
  // An application's own modules are part of the application, not a project's.
  if (real.includes(".app/Contents/")) return false;
  const parts = real.split(sep);
  const modules = parts.indexOf("node_modules");
  return modules >= 0 && parts[modules - 1] !== "lib";
}

function appBundle(host: DetectHost, real: string): boolean {
  return real.includes(".app/Contents/") ||
    host.appCandidates.some(candidate => real === candidate || real === resolved(host.fs, candidate));
}

function systemPackage(host: DetectHost, real: string): boolean {
  const { include, exclude } = host.systemRoots;
  return include.some(root => real.startsWith(root)) && !exclude.some(root => real.startsWith(root)) &&
    host.fs.stat(real).uid === 0;
}

/** `<H>/Caskroom/<token>` or `<H>/Cellar/<formula>` holding `real`, for a token the runtime's rows name. */
function homebrew(host: DetectHost, fields: RuntimeUpdateFields, real: string):
  { row: UpdateSource; prefix: string; root: string; version: string } | undefined {
  for (const configured of host.brewPrefixes) {
    const prefix = resolved(host.fs, configured);
    for (const [directory, kind] of [["Caskroom", "cask"], ["Cellar", "formula"]] as const) {
      const base = join(prefix, directory);
      if (!within(real, base)) continue;
      const [token, version, ...rest] = real.slice(base.length + 1).split(sep);
      const row = fields.updates.find(row => row.kind === "homebrew" &&
        (row.artifact as Partial<Record<"cask" | "formula", string>>)[kind] === token);
      if (row && token && version && rest.length) return { row, prefix, root: join(base, token), version };
    }
  }
}

function versionManaged(host: DetectHost, prefix: string): boolean {
  if (/\/(installs\/node|versions\/node|node-versions)\/[^/]+(\/|$)/.test(prefix)) return true;
  // A version manager's shim directory is one of those discovery already searches.
  return host.extraDirs.filter(directory => basename(directory) === "shims")
    .some(directory => within(prefix, resolved(host.fs, directory)));
}

function npmGlobal(host: DetectHost, fields: RuntimeUpdateFields, cli: InstalledCli, real: string):
  { row: UpdateSource; prefix: string; root: string } | "version_managed" | undefined {
  const at = real.indexOf("/lib/node_modules/");
  if (at <= 0) return;
  const prefix = real.slice(0, at);
  for (const row of fields.updates) {
    if (row.kind !== "npm_global" || !("npm" in row.artifact)) continue;
    const root = join(prefix, "lib", "node_modules", row.artifact.npm);
    if (!real.startsWith(root + sep)) continue;
    const manifest = readManifest(host.fs, root);
    if (!manifest || manifest.name !== row.artifact.npm || manifest.version !== cli.version) return;
    return versionManaged(host, prefix) ? "version_managed" : { row, prefix, root };
  }
}

function native(host: DetectHost, fields: RuntimeUpdateFields, real: string): { row: UpdateSource; root: string } | undefined {
  const home = userHome(host.env);
  for (const row of fields.updates) {
    if (row.kind !== "native" || !("native" in row.artifact) || !row.artifact.verified) continue;
    const { launcher, versions } = row.artifact.native;
    const directory = resolved(host.fs, join(home, versions ?? launcher));
    if (within(real, directory)) return { row, root: directory };
  }
}

/** Classify the copy Bosun runs (§2.2). */
export function classify(fields: RuntimeUpdateFields, cli: InstalledCli, host: DetectHost): Detection {
  const { fs } = host;
  let real: string = cli.path;
  let chain: readonly string[] = [cli.path];
  const unknown = (reason?: DetectionReason): Detection => ({ kind: "unknown", ...(reason && { reason }), real, chain });
  try {
    real = fs.realpath(cli.path);
    if (projectCopy(host, real)) return unknown("ambiguous_copy");
    const links = linkChain(fs, cli.path);
    if (!links) return unknown();
    chain = links;
    const at = { real, chain };
    if (appBundle(host, real)) {
      const row = fields.updates.find(row => row.kind === "app_bundle");
      return { kind: "app_bundle", ...(row && { row }), ...at };
    }
    if (systemPackage(host, real)) return { kind: "system_package", ...at };
    const brew = homebrew(host, fields, real);
    if (brew) return { kind: "homebrew", row: brew.row, prefix: brew.prefix, root: brew.root, ...at };
    const npm = npmGlobal(host, fields, cli, real);
    if (npm === "version_managed") return unknown("version_managed");
    if (npm) return { kind: "npm_global", ...npm, ...at };
    const standalone = native(host, fields, real);
    if (standalone) return { kind: "native", ...standalone, ...at };
    return unknown();
  } catch {
    return unknown();
  }
}

// ---- The effective source (§3.2) -----------------------------------------------------------------------------------

const firstOnPath = (host: DetectHost, command: string) => findBinary(command, host.env, []);

/** npm's own prefix, when the first `npm` and `node` on the search path are one verified install of both. */
function npmPrefix(host: DetectHost): string | undefined {
  const { fs } = host;
  const npm = firstOnPath(host, "npm");
  const node = firstOnPath(host, "node");
  if (!npm || !node) return;
  const cli = fs.realpath(npm);
  const suffix = "/lib/node_modules/npm/bin/npm-cli.js";
  if (!cli.endsWith(suffix) || !fs.lstat(cli).isFile()) return;
  const prefix = cli.slice(0, -suffix.length);
  const binary = canonical(fs, node);
  return binary === join(prefix, "bin", "node") && fs.lstat(binary).isFile() && fs.realpath(binary) === binary
    ? prefix : undefined;
}

function npmEligible(host: DetectHost): boolean {
  const prefix = npmPrefix(host);
  const { env, fs } = host;
  if (!prefix || !env.HOME) return false;
  if (Object.keys(env).some(key => env[key] !== undefined &&
      (/^npm_config_/i.test(key) || key === "PREFIX" || key === "NODE_OPTIONS"))) return false;
  const home = fs.realpath(env.HOME);
  // Existence only: these files can hold tokens, so none is ever opened.
  return ![
    join(home, ".npmrc"), join(prefix, "etc", "npmrc"), join(prefix, "lib", "node_modules", "npm", "npmrc"),
  ].some(file => present(fs, file));
}

function brewEligible(host: DetectHost, detection: Detection): boolean {
  const { env, fs } = host;
  const { row, prefix, root, real } = detection;
  // No formula row exists, so only the cask lookup is defined.
  if (!row || !prefix || !root || !("cask" in row.artifact) || !env.HOME) return false;
  if (!present(fs, join(prefix, "bin", "brew"))) return false;
  if (readReceiptTap(fs, root, [".metadata", "INSTALL_RECEIPT.json"]) !== "homebrew/cask") return false;
  if (env.HOMEBREW_NO_INSTALL_FROM_API !== undefined || env.HOMEBREW_API_DOMAIN !== undefined) return false;
  const home = fs.realpath(env.HOME);
  return real.startsWith(root + sep) && ![
    join(home, ".homebrew", "brew.env"), join(prefix, "etc", "homebrew", "brew.env"), host.brewSystemEnv,
    // Homebrew reads the user file from here instead when the variable is set.
    ...(env.XDG_CONFIG_HOME ? [join(env.XDG_CONFIG_HOME, "homebrew", "brew.env")] : []),
  ].some(file => present(fs, file));
}

/** Whether the public source of the detected route is the one that would update this copy, as of now. */
export function sourceEligible(detection: Detection, host: DetectHost): boolean {
  try {
    if (detection.kind === "npm_global") return npmEligible(host);
    if (detection.kind === "homebrew") return brewEligible(host, detection);
    return false;
  } catch {
    return false;
  }
}

// ---- Command evidence (§2.5) ---------------------------------------------------------------------------------------

function singleCopy(cli: InstalledCli, host: DetectHost): boolean {
  const copies = findAllBinaries(cli.command, host.env, host.extraDirs, host.candidates).map(path => resolved(host.fs, path));
  return new Set(copies).size === 1;
}

function ownedAndWritable(fs: UpdateFs, directory: string): boolean {
  return fs.stat(directory).uid === fs.uid && fs.writable(directory);
}

/** `<prefix>/bin/<command>` is the copy Bosun runs, or what it links to. */
function runsFrom(host: DetectHost, detection: Detection, command: string): boolean {
  const launcher = canonical(host.fs, join(detection.prefix!, "bin", command));
  return detection.chain.includes(launcher) && host.fs.realpath(launcher) === detection.real;
}

function managerMatches(cli: InstalledCli, detection: Detection, host: DetectHost): boolean {
  const { fs } = host;
  const { kind, prefix, root, real, row } = detection;
  if (kind === "npm_global") {
    return npmPrefix(host) === prefix && runsFrom(host, detection, cli.command) && real.startsWith(root + sep) &&
      npmEligible(host);
  }
  if (kind === "homebrew") {
    const brew = firstOnPath(host, "brew");
    const expected = join(prefix!, "bin", "brew");
    if (!brew || !present(fs, expected) || fs.realpath(brew) !== fs.realpath(expected)) return false;
    if (!runsFrom(host, detection, cli.command) || !brewEligible(host, detection)) return false;
    // A second Homebrew holding the same artifact makes `brew upgrade` ambiguous.
    const artifact = root!.slice(prefix!.length + 1);
    return !host.brewPrefixes.map(other => resolved(fs, other))
      .some(other => other !== prefix && present(fs, join(other, "bin", "brew")) && present(fs, join(other, artifact)));
  }
  if (kind === "native" && row && "native" in row.artifact) {
    const launcher = canonical(fs, join(userHome(host.env), row.artifact.native.launcher));
    return row.artifact.verified && detection.chain.includes(launcher) && fs.realpath(launcher) === real;
  }
  return false;
}

/** The directories an update writes to, which the daemon must own. */
function installDirectories(detection: Detection, host: DetectHost): string[] {
  const { kind, root, prefix, row } = detection;
  const bin = kind === "native" && row && "native" in row.artifact
    ? dirname(join(userHome(host.env), row.artifact.native.launcher)) : join(prefix!, "bin");
  return [root!, dirname(root!), bin];
}

/** The first reason a command could update something other than the copy Bosun runs, or need elevation. */
export function commandBlock(cli: InstalledCli, detection: Detection, host: DetectHost): CommandBlock | undefined {
  try {
    if (!singleCopy(cli, host)) return "ambiguous_copy";
    if (!installDirectories(detection, host).every(directory => ownedAndWritable(host.fs, directory))) return "needs_elevation";
    return managerMatches(cli, detection, host) ? undefined : "manager_unverified";
  } catch {
    return "manager_unverified";
  }
}

export function updatesDisabled(fields: RuntimeUpdateFields, env: Env): boolean {
  return fields.updatesDisabledEnv?.some(name => {
    const value = env[name];
    return value !== undefined && value !== "" && value !== "0" && value !== "false";
  }) ?? false;
}
