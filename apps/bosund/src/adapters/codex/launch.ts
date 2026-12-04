// Bun does not expose canonical paths, private temp directories or atomic symlink replacement.
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { type Env, userHome } from "../../config.ts";
import type { CodexOptions } from "./index.ts";
import { hasSafeWriteAcl } from "./path-acl.ts";

// Apply to every app-server process, including read-only inventory probes.
export const CODEX_NO_TELEMETRY_ARGS = [
  "-c", "analytics.enabled=false", "-c", "feedback.enabled=false",
  "-c", 'otel.exporter="none"', "-c", 'otel.trace_exporter="none"', "-c", 'otel.metrics_exporter="none"',
  "-c", "otel.log_user_prompt=false",
] as const;

const CODEX_ARGS = [
  "app-server", "-c", "thread_unload_delay_secs=0", "--listen", "stdio://",
  ...CODEX_NO_TELEMETRY_ARGS,
  "-c", "features.hooks=false", "-c", "web_search=disabled",
  "-c", "allow_login_shell=false", "-c", "shell_environment_policy.inherit=none",
  "-c", "sandbox_workspace_write.network_access=false", "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true",
  "-c", "sandbox_workspace_write.exclude_slash_tmp=true",
];

const parentSessionVariables = [
  "CLAUDECODE", "CLAUDE_AGENT_SDK_VERSION", "CLAUDE_PID",
  "CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS", "CODEX_CI", "CODEX_SANDBOX", "CODEX_SANDBOX_NETWORK_DISABLED",
  "CODEX_SESSION_ID", "CODEX_THREAD_ID", "CODEX_TOOL_CALL_ID", "CODEX_TURN_ID", "CODEX_VERSION",
  "CODEX_MANAGED_BY_T3CODE", "T3CODE_THREAD_ID", "BOSUN_THREAD_ID", "BOSUN_ARTIFACT_URL", "BOSUN_ARTIFACT_TOKEN",
  "ELECTRON_RUN_AS_NODE", "NODE_OPTIONS",
];

function bypassLocalBroker(proxyExclusions: string | undefined): string {
  const hosts = proxyExclusions?.split(",").map(host => host.trim()).filter(Boolean) ?? [];
  if (!hosts.includes("*") && !hosts.includes("127.0.0.1")) hosts.push("127.0.0.1");
  return hosts.join(",");
}

export function codexLaunch(options: Pick<CodexOptions, "argv" | "cwd" | "env" | "executable" | "allowApiKey"> & {
  developmentThread?: string;
}) {
  const env: Env = { ...(options.env ?? process.env), CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "Bosun" };
  for (const key of Object.keys(env)) {
    if (env[key] === undefined || key.startsWith("CLAUDE_CODE_") || parentSessionVariables.includes(key)) delete env[key];
  }
  delete env.CODEX_ACCESS_TOKEN;
  if (options.allowApiKey !== true) {
    delete env.OPENAI_API_KEY;
    delete env.CODEX_API_KEY;
  }
  // The native HTTP client can use the system proxy for the private loopback MCP listeners.
  const { NO_PROXY, no_proxy } = env;
  env.NO_PROXY = bypassLocalBroker(NO_PROXY || no_proxy);
  env.no_proxy = bypassLocalBroker(no_proxy || NO_PROXY);

  const cwd = resolve(options.cwd);
  const home = codexStateHome(env);
  if (env.CODEX_HOME) env.CODEX_HOME = home;
  const { developmentThread } = options;
  if (developmentThread !== undefined && !/^thr_[a-z2-7]{26}$/.test(developmentThread)) {
    throw new Error("invalid Bosun development thread");
  }
  const key = canonicalPath(home) + (developmentThread ? "\0" + developmentThread : "");
  const shellEnv = developmentThread ? ["-c", `shell_environment_policy.set.BOSUN_THREAD_ID="${developmentThread}"`] : [];
  if (developmentThread) env.BOSUN_THREAD_ID = developmentThread;
  return { key, cwd, env, argv: options.argv ?? [options.executable ?? "codex", ...CODEX_ARGS, ...shellEnv] };
}

export function codexStateHome(env: Env): string {
  // Resolve once from the daemon's working directory, before choosing a child cwd.
  return env.CODEX_HOME ? resolve(env.CODEX_HOME) : join(canonicalPath(userHome(env)), ".codex");
}

// Non-login zsh's search paths on macOS and the standard Linux system paths.
const systemShellPath = process.platform === "darwin" ? "/bin:/usr/bin:/usr/ucb:/usr/local/bin"
  : "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
// A non-directory entry prevents shell defaults and never searches the project directory.
export const CODEX_CLOSED_TOOL_PATH = "/dev/null";

/** Keep the PATH directory stable for the native thread while replacing only its Bun link. */
export function createCodexBunPath(cwd: string, env: Env = process.env, shellPath = systemShellPath) {
  let root: string | undefined;
  try {
    const project = realpathSync(cwd);
    const temp = realpathSync(tmpdir());
    if (within(project, temp) || /[:\x00-\x1f\x7f]/u.test(temp) ||
        !trustedDirectories(temp) || inGitCheckout(temp)) return;
    const owned = root = mkdtempSync(join(temp, "bosun-codex-bin-"));
    const bin = join(owned, "bin");
    mkdirSync(bin, { mode: 0o700 });
    // Keep this behind the link even while a validated installation is being removed.
    const fallback = join(owned, "unavailable");
    mkdirSync(fallback, { mode: 0o700 });
    const stub = join(fallback, "bun");
    writeFileSync(stub, "#!/bin/sh\nprintf '%s\\n' 'bun: no validated installation available' >&2\nexit 127\n",
      { flag: "wx", mode: 0o700 });
    const bun = join(bin, "bun");
    // Stage the next link outside the search directory on the same filesystem.
    const next = join(owned, "bun-next");
    const refresh = () => {
      if (!lstatSync(stub).isFile() || !Bun.which(stub)) throw new Error("Bun fallback is unavailable");
      const target = findInstalledBun(cwd, env, shellPath);
      if (target) {
        rmSync(next, { force: true });
        symlinkSync(target, next);
        renameSync(next, bun);
      } else {
        rmSync(bun, { force: true });
      }
    };
    refresh();
    return { path: `${bin}:${fallback}:${shellPath}`, refresh, close: () => removeBinRoot(owned) };
  } catch {
    if (root) removeBinRoot(root);
  }
}

function removeBinRoot(owned: string) {
  try {
    rmSync(owned, { recursive: true, force: true });
  } catch {
    // Teardown must still release the native thread if the OS cannot remove its temporary files.
  }
}

export function findInstalledBun(cwd: string, env: Env, shellPath = systemShellPath): string | undefined {
  const user = userHome(env);
  if (!isAbsolute(user)) return;
  let project: string;
  try {
    project = realpathSync(cwd);
  } catch {
    return;
  }
  const home = canonicalPath(user);
  const mise = join(home, ".local", "share", "mise", "installs", "bun");
  const installations = [
    { bin: join(home, ".bun", "bin") },
    { bin: join(mise, "global", "bin"), versions: mise },
    { bin: "/opt/homebrew/bin", versions: "/opt/homebrew/Cellar/bun" },
    { bin: "/usr/local/bin", versions: "/usr/local/Cellar/bun" },
  ];
  const candidates = new Set([...shellPath.split(delimiter), ...installations.map(({ bin }) => bin)]);
  for (const bin of candidates) {
    try {
      if (!isAbsolute(bin)) continue;
      const directory = realpathSync(bin);
      // Version-manager shims can reselect an executable using the project's settings.
      if (basename(directory) === "shims") continue;
      const file = realpathSync(join(directory, "bun"));
      const dir = dirname(file);
      const versions = installations.find(entry => entry.bin === bin)?.versions;
      const versionedBin = versions && basename(dir) === "bin" && dirname(dirname(dir)) === versions;
      if (basename(file) !== "bun" || (dir !== directory && !versionedBin) || /[:\x00-\x1f\x7f]/u.test(dir)) continue;
      if (within(project, dir) || !trustedDirectories(dir) || inGitCheckout(dir)) continue;
      const executable = lstatSync(file);
      if (!executable.isFile() || !trustedOwner(executable.uid) ||
          (executable.mode & 0o022) !== 0 || !hasSafeWriteAcl(file) || !Bun.which(file)) continue;
      return file;
    } catch {
      // Missing or unreadable installation: keep looking.
    }
  }
}

function trustedOwner(uid: number): boolean {
  const daemonUid = process.geteuid?.() ?? process.getuid?.();
  return daemonUid !== undefined && (uid === 0 || uid === daemonUid);
}

function trustedDirectories(path: string): boolean {
  for (let dir = path; ; dir = dirname(dir)) {
    const stat = lstatSync(dir);
    // Trusted sticky ancestors such as /tmp protect owned entries from replacement.
    const writable = (stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0;
    if (!stat.isDirectory() || !trustedOwner(stat.uid) || writable || !hasSafeWriteAcl(dir)) return false;
    if (dir === dirname(dir)) return true;
  }
}

function within(parent: string, path: string): boolean {
  const fromParent = relative(parent, path);
  return !isAbsolute(fromParent) && fromParent.split(sep)[0] !== "..";
}

function inGitCheckout(dir: string): boolean {
  // Covers nested project directories and .git files in linked worktrees.
  while (dir !== dirname(dir)) {
    if (lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) return true;
    dir = dirname(dir);
  }
  return false;
}

function canonicalPath(path: string) {
  try {
    return realpathSync(path);
  } catch {
    // The default Codex state directory might not exist yet.
    return resolve(path);
  }
}
