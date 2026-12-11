import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { claudeConfigFile, type ClaudeLaunchPolicy, claudeLaunchEnv, claudeStateHome } from "./adapters/claude/launch.ts";
import { type Env, userHome } from "./config.ts";
import { type Runner, runArgv } from "./exec.ts";
import { dshRuntimeLaunchEnv, scrubRuntimeLaunchEnv } from "./runtime-launch-env.ts";

export type RuntimeId = "claude" | "codex" | "dsh" | "agy";
export type LoginState = "logged_in" | "logged_out" | "unknown";

/** Bosun's ACP launch policy, enforced by the final DSH patch and launch environment. */
export const DSH_PRIVACY = { sessionLogUpload: false, telemetry: false } as const;

export interface LoginInfo {
  state: LoginState;
  /** Short, non-secret method label (e.g. "claude.ai", "auth.json"). */
  method: string | null;
  /** Human-readable explanation. Never contains credential contents. */
  detail: string;
}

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

export const DSH_APP_BINARY = "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh";
/** Codex CLI bundled with the ChatGPT desktop app (macOS), used when no `codex` is on PATH. */
export const CODEX_APP_BINARY = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex";

export interface DiscoveryOptions {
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

interface LoginContext {
  env: Env;
  home: string;
  binary: string;
  run: Runner;
  timeoutMs: number;
  claudeLaunchPolicy?: ClaudeLaunchPolicy;
}

interface RuntimeSpec {
  id: RuntimeId;
  name: string;
  command: string;
  login(ctx: LoginContext): Promise<LoginInfo>;
}

/** Environment for every runtime we spawn. DSH must never phone home (AGENTS.md rule 2). */
export function runtimeEnv(env: Env): Env {
  return { ...env, DSH_TELEMETRY_DISABLED: "1" };
}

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
  return {
    claude: [join(home, ".claude", "local", "claude")],
    codex: [CODEX_APP_BINARY, join(home, CODEX_APP_BINARY)],
    dsh: [DSH_APP_BINARY, join(home, DSH_APP_BINARY)],
    agy: [],
  };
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

/** Pull a version number out of `--version` output, falling back to the first line. */
export function parseVersion(output: string): string | null {
  const firstLine = output.split("\n").find((l) => l.trim().length > 0)?.trim() ?? "";
  if (firstLine.length === 0) return null;
  const m = /\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?/.exec(firstLine);
  return m ? m[0] : firstLine.slice(0, 80);
}

const SAFE_LABEL = /^[A-Za-z0-9_.-]{1,40}$/;

const claude: RuntimeSpec = {
  id: "claude",
  name: "Claude Code",
  command: "claude",
  async login(ctx) {
    // Read-only: Bosun never runs `claude auth status` or any other login command (T3 Code / Orca, #126).
    // Claude Code records its claude.ai sign-in as `oauthAccount` in its global config; only presence is read.
    // Exactly one home is read, the one the launch uses: another home's account says nothing about this launch.
    const launch = claudeLaunchEnv(ctx.env, ctx.claudeLaunchPolicy);
    try {
      const config = JSON.parse(readFileSync(claudeConfigFile(launch), "utf8")) as { oauthAccount?: unknown };
      if (config.oauthAccount && typeof config.oauthAccount === "object") {
        return { state: "logged_in", method: "claude.ai", detail: "Claude Code global config" };
      }
    } catch {
      // No readable global config: fall through to the credentials file.
    }
    if (existsSync(join(claudeStateHome(launch), ".credentials.json"))) {
      return { state: "logged_in", method: "credentials file", detail: "credentials file present" };
    }
    return {
      state: "unknown",
      method: null,
      detail: "no credentials file; keychain not inspected",
    };
  },
};

const codex: RuntimeSpec = {
  id: "codex",
  name: "Codex",
  command: "codex",
  async login(ctx) {
    const codexHome = ctx.env.CODEX_HOME || join(ctx.home, ".codex");
    if (existsSync(join(codexHome, "auth.json"))) {
      return { state: "logged_in", method: "auth.json", detail: "auth.json present" };
    }
    return { state: "logged_out", method: null, detail: "no auth.json (keyring storage not inspected)" };
  },
};

const dsh: RuntimeSpec = {
  id: "dsh",
  name: "DeepSeek Harness",
  command: "dsh",
  async login(ctx) {
    const dshHome = ctx.env.DSH_HOME || join(ctx.home, ".dsh");
    const hasCredentials = existsSync(join(dshHome, ".credentials.yaml"));
    const hasSettings = existsSync(join(dshHome, "settings.yaml"));
    if (hasCredentials) return { state: "logged_in", method: "credentials file", detail: "credentials file present" };
    if (hasSettings) return { state: "logged_out", method: null, detail: "configured, no credentials file" };
    return { state: "logged_out", method: null, detail: "not configured" };
  },
};

const agy: RuntimeSpec = {
  id: "agy",
  name: "Antigravity",
  command: "agy",
  async login() {
    // Bosun never reads the Antigravity CLI's credential files. The inventory asks the CLI itself over ACP, and only
    // when its reported version is one this writer supports and has not quarantined.
    return { state: "unknown", method: null, detail: "checked over ACP by the runtime inventory" };
  },
};

export const RUNTIMES: readonly RuntimeSpec[] = [claude, codex, dsh, agy];

type ResolvedOptions = Required<Omit<DiscoveryOptions, "nativeEnv" | "claudeLaunchPolicy">> &
  Pick<DiscoveryOptions, "claudeLaunchPolicy">;

async function discoverOne(spec: RuntimeSpec, options: ResolvedOptions): Promise<RuntimeStatus> {
  const { env, run, extraDirs, extraCandidates, timeoutMs, claudeLaunchPolicy } = options;
  const binary = findBinary(spec.command, env, extraDirs, extraCandidates[spec.id] ?? []);
  const base = {
    id: spec.id, name: spec.name,
    ...(spec.id === "dsh" && { privacy: DSH_PRIVACY }),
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
    run([binary, "--version"], {
      env: spec.id === "codex" ? env
        : spec.id === "dsh" ? dshRuntimeLaunchEnv(env)
        : runtimeEnv(scrubRuntimeLaunchEnv(env)), timeoutMs,
    }),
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

/** Locate Claude Code, Codex, DSH and the Antigravity CLI, read their versions and login state. */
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
  return Promise.all(RUNTIMES.map(spec => discoverOne(spec, spec.id !== "dsh" && options.nativeEnv
    ? { ...resolved, env: options.nativeEnv } : resolved)));
}
