import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { type Env, userHome } from "../../config.ts";
import { runArgv, type Runner } from "../../exec.ts";
import { scrubRuntimeLaunchEnv } from "../../runtime-launch-env.ts";
import { runtimeEnv } from "../../runtimes.ts";

export interface ClaudeLaunchPolicy {
  /** Opt in only through a trusted per-machine configuration. */
  allowApiKey?: boolean;
  /** Optional separate account. The SDK always keeps the inherited home. */
  configDir?: string;
}

export function claudeLaunchEnv(inherited: Env, policy: ClaudeLaunchPolicy = {}): Record<string, string> {
  if (policy.configDir !== undefined && !isAbsolute(policy.configDir)) throw new RangeError("Claude config directory must be absolute");
  const env = scrubRuntimeLaunchEnv(
    runtimeEnv(inherited),
    policy.allowApiKey === true ? "ANTHROPIC_API_KEY" : undefined,
  );
  if (policy.configDir) env.CLAUDE_CONFIG_DIR = policy.configDir;
  else delete env.CLAUDE_CODE_PROJECT_DIR_NAME;
  env.CLAUDE_CODE_ENTRYPOINT = "bosun";
  env.DISABLE_TELEMETRY = "1";
  env.DISABLE_ERROR_REPORTING = "1";
  return env;
}

/** Transcript location for a Claude process with this effective environment. */
export function claudeStateHome(env: Env): string {
  return resolve(env.CLAUDE_CONFIG_DIR || join(userHome(env), ".claude"));
}

/** The global config file (`.claude.json`) such a process reads: in the config directory the launch sets, else in the home. */
export function claudeConfigFile(env: Env): string {
  return env.CLAUDE_CONFIG_DIR ? join(claudeStateHome(env), ".claude.json") : join(userHome(env), ".claude.json");
}

/** A live TUI updates this hint on resume. The CLI status command can write settings at startup. */
function registeredSession(directory: string, pid: string, uid: number, started: number): string | undefined {
  let fd: number | undefined;
  try {
    if (!Number.isFinite(started)) return;
    const registry = lstatSync(directory);
    if (!registry.isDirectory() || registry.uid !== uid || (registry.mode & 0o022) !== 0) return;
    const path = join(directory, `${pid}.json`);
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o022) !== 0 || stat.size <= 0 || stat.size > 16_384) return;
    const bytes = Buffer.alloc(stat.size);
    if (readSync(fd, bytes, 0, bytes.length, 0) !== stat.size) return;
    const current = lstatSync(path);
    if (current.ino !== stat.ino || current.dev !== stat.dev || current.ctimeMs !== stat.ctimeMs) return;
    const row = JSON.parse(bytes.toString("utf8"));
    if (row?.kind === "interactive" && row.entrypoint === "cli" && row.pid === Number(pid) &&
        typeof row.sessionId === "string" && row.sessionId &&
        Number.isSafeInteger(row.startedAt) && row.startedAt >= started && row.startedAt <= Date.now()) return row.sessionId;
  } catch {
    // An unsupported or transient registry entry is never ownership evidence.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Detect an exact CLI resume or corroborate a session switch with the live same-user TUI process. */
export async function hasTerminalResume(session: string, executable: string, state: string, run: Runner = runArgv): Promise<boolean> {
  const uid = process.getuid?.();
  if (uid === undefined) return false;
  const result = await run(["/bin/ps", "-axo", "uid=,pid=,lstart=,args="], {
    env: { PATH: "/bin:/usr/bin", LC_ALL: "C", TZ: "UTC" },
    timeoutMs: 1_000,
  });
  if (result.exitCode !== 0) return false;
  const registry = join(state, "sessions");
  const command = basename(executable);
  return result.stdout.split("\n").some((line) => {
    const row = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.+)$/u.exec(line);
    if (!row || Number(row[1]) !== uid) return false;
    const [, , pid, start, argv] = row;
    if (!pid || !start || !argv) return false;
    // ps joins argv with spaces without quoting paths. Match the known path
    // first so a login-shell installation under a directory with spaces is visible.
    const [file, ...args] = argv === executable || argv.startsWith(executable + " ")
      ? [executable, ...argv.slice(executable.length).trimStart().split(/\s+/u)]
      : argv.split(/\s+/u);
    if (!file || basename(file) !== command) return false;
    const current = registeredSession(registry, pid, uid, Date.parse(`${start} UTC`));
    if (current !== undefined) return current === session;
    const flags = args.includes("--") ? args.slice(0, args.indexOf("--")) : args;
    if (flags.includes("-p") || flags.includes("--print") || flags.some((flag) => flag.startsWith("--output-format"))) return false;
    return flags.some((flag, index) =>
      ((flag === "--resume" || flag === "-r") && flags[index + 1] === session) || flag === `--resume=${session}`);
  });
}
