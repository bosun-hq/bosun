import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { ClaudeLaunchPolicy } from "./adapters/claude/launch.ts";
import { type Env, userHome } from "./config.ts";
import { type Runner, runArgv } from "./exec.ts";
import { activeDescriptors, descriptor, descriptors, type LoginContext, type LoginInfo, type RuntimeDescriptor, type RuntimeId } from "./runtimes/registry.ts";
import type { DSH_PRIVACY } from "./runtimes/dsh.ts";

export type { LoginInfo, LoginState, RuntimeId } from "./runtimes/registry.ts";
export { DSH_APP_BINARY, DSH_PRIVACY } from "./runtimes/dsh.ts";
export { CODEX_APP_BINARY } from "./runtimes/codex.ts";

export interface RuntimeStatus {
  id: RuntimeId;
  name: string;
  installed: boolean;
  path: string | null;
  version: string | null;
  login: LoginInfo;
  error: string | null;
  privacy?: typeof DSH_PRIVACY;
}

export interface DiscoveryOptions {
  /** Adapter opens probe just their runtime. Inventory and CLI status still scan all descriptors. */
  only?: RuntimeId;
  env?: Env;
  /** Claude and Codex launches and probes share the writer login shell PATH. */
  nativeEnv?: Env;
  run?: Runner;
  /**
   * Well-known directories searched after `PATH` (fish user paths, Homebrew,
   * ~/.local/bin, mise shims, …). Tests pass `[]` to stay hermetic.
   */
  extraDirs?: readonly string[];
  /** Per-runtime absolute candidates (e.g. the DSH app bundle). Tests pass `{}`. */
  extraCandidates?: Partial<Record<RuntimeId, readonly string[]>>;
  timeoutMs?: number;
  /** The Claude launch policy, so the sign-in probe reads the home a launch would use. */
  claudeLaunchPolicy?: ClaudeLaunchPolicy;
}


export { runtimeEnv } from "./runtime-launch-env.ts";

/** Decode the `\xHH` escapes fish uses in `fish_variables`. */
function decodeFishValue(raw: string): string {
  return raw.replace(/\\x([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

/** `fish_user_paths` from fish's universal variables file, if any. */
export function fishUserPaths(env: Env = process.env): string[] {
  const configHome = env.XDG_CONFIG_HOME || join(userHome(env), ".config");
  const file = join(configHome, "fish", "fish_variables");
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  for (const line of text.split("\n")) {
    const m = /^SETUVAR\s+(?:--export\s+)?fish_user_paths:(.*)$/.exec(line);
    if (m?.[1] !== undefined) {
      return decodeFishValue(m[1])
        .split("\x1e")
        .filter((p) => p.startsWith("/"));
    }
  }
  return [];
}

/** Directories searched after PATH, in order. */
export function defaultExtraDirs(env: Env = process.env): string[] {
  const home = userHome(env);
  const miseData = env.MISE_DATA_DIR || join(env.XDG_DATA_HOME || join(home, ".local", "share"), "mise");
  return [
    ...fishUserPaths(env),
    join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    join(miseData, "shims"),
    join(home, ".bun", "bin"),
    join(home, ".npm-global", "bin"),
    "/usr/bin",
    "/bin",
    "/snap/bin",
  ];
}

export function defaultExtraCandidates(env: Env = process.env): Record<RuntimeId, string[]> {
  const home = userHome(env);
  return Object.fromEntries(descriptors().map(entry => [entry.id, entry.binary.candidates(home)])) as Record<RuntimeId, string[]>;
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** First executable named `command` in PATH, then `extraDirs`, then `candidates`. */
export function findBinary(
  command: string,
  env: Env,
  extraDirs: readonly string[],
  candidates: readonly string[] = [],
): string | null {
  const pathDirs = (env.PATH ?? "").split(delimiter).filter((d) => d.length > 0);
  const seen = new Set<string>();
  for (const dir of [...pathDirs, ...extraDirs]) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    const full = join(dir, command);
    if (isExecutableFile(full)) return full;
  }
  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/** Every executable `findBinary` would consider for `command`, in its order. */
export function findAllBinaries(
  command: string,
  env: Env,
  extraDirs: readonly string[],
  candidates: readonly string[] = [],
): string[] {
  const pathDirs = (env.PATH ?? "").split(delimiter).filter((d) => d.length > 0);
  const paths = [...new Set([...pathDirs, ...extraDirs])].map(dir => join(dir, command));
  return [...paths, ...candidates].filter(isExecutableFile);
}

/** Pull a version number out of `--version` output, scanning non-empty lines before falling back to the first line. */
export function parseVersion(output: string): string | null {
  const lines = output.split("\n").map(line => line.trim()).filter(line => line.length > 0);
  if (lines.length === 0) return null;
  for (const line of lines) {
    const m = /\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?/.exec(line);
    if (m) return m[0];
  }
  return lines[0]!.slice(0, 80);
}

type ResolvedOptions = Required<Omit<DiscoveryOptions, "only" | "nativeEnv" | "claudeLaunchPolicy">> &
  Pick<DiscoveryOptions, "claudeLaunchPolicy">;

async function discoverOne(spec: RuntimeDescriptor, options: ResolvedOptions): Promise<RuntimeStatus> {
  const { env, run, extraDirs, extraCandidates, timeoutMs, claudeLaunchPolicy } = options;
  const binary = findBinary(spec.binary.command, env, extraDirs, extraCandidates[spec.id as RuntimeId] ?? []);
  const base = {
    id: spec.id as RuntimeId, name: spec.name,
    ...(spec.privacy && { privacy: spec.privacy }),
  };
  if (binary === null) {
    return {
      ...base,
      installed: false,
      path: null,
      version: null,
      login: { state: "unknown", method: null, detail: "not installed" },
      error: null,
    };
  }
  const ctx: LoginContext = { env, home: userHome(env), binary, run, timeoutMs,
    ...(claudeLaunchPolicy && { claudeLaunchPolicy }) };
  const [versionRes, login] = await Promise.all([
    run([binary, "--version"], { env: spec.versionEnv.discovery(env), timeoutMs }),
    spec.login(ctx).catch(
      (error: unknown): LoginInfo => ({ state: "unknown", method: null, detail: `login check failed: ${String(error)}` }),
    ),
  ]);
  let error: string | null = null;
  let version: string | null = null;
  if (versionRes.timedOut) error = "--version timed out";
  else if (versionRes.exitCode !== 0) error = `--version exited with ${versionRes.exitCode}`;
  else version = parseVersion(versionRes.stdout) ?? parseVersion(versionRes.stderr);
  return { ...base, installed: true, path: binary, version, login, error };
}

/** Locate the requested CLIs, read their versions and login state. */
export async function discoverRuntimes(options: DiscoveryOptions = {}): Promise<RuntimeStatus[]> {
  const env = options.env ?? process.env;
  const resolved: ResolvedOptions = {
    env,
    ...(options.claudeLaunchPolicy && { claudeLaunchPolicy: options.claudeLaunchPolicy }),
    run: options.run ?? runArgv,
    extraDirs: options.extraDirs ?? defaultExtraDirs(env),
    extraCandidates: options.extraCandidates ?? defaultExtraCandidates(env),
    timeoutMs: options.timeoutMs ?? 10_000,
  };
  const selected = options.only !== undefined
    ? [descriptor(options.only)].filter((spec): spec is RuntimeDescriptor => spec !== undefined)
    : activeDescriptors();
  return Promise.all(selected.map(spec => discoverOne(spec, spec.loginShellEnv && options.nativeEnv
    ? { ...resolved, env: options.nativeEnv } : resolved)));
}
