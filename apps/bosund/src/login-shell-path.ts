import { delimiter, isAbsolute, resolve } from "node:path";
import { type Env, userHome } from "./config.ts";
import { terminalAccount, type TerminalAccount } from "./terminal/account.ts";
import { spawnProject } from "./project-spawn.ts";

export const LOGIN_SHELL_SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
// Fixed source, with no data interpolated into the login shell command. The frame
// distinguishes the PATH from prompt or startup messages written to stdout.
const printPath = String.raw`printf '\000BOSUN_LOGIN_PATH\000%s\000' "$PATH"`;
const probeTimeoutMs = 2_000;
const maxProbeOutput = 64 * 1024;

export function absoluteSearchPath(dirs: readonly string[]): string {
  // Empty and relative entries would search the project cwd for approved commands.
  return [...new Set(dirs.filter(dir => isAbsolute(dir) && !dir.includes("\0")))].join(delimiter);
}

async function readPath(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string | undefined> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let output = "";
  while (output.length < maxProbeOutput) {
    const { value, done } = await reader.read();
    if (done) return undefined;
    output += decoder.decode(value, { stream: true });
    if (output.length > maxProbeOutput) return undefined;
    const path = /\0BOSUN_LOGIN_PATH\0([^\0]*)\0/.exec(output)?.[1];
    if (path !== undefined) return absoluteSearchPath(path.split(delimiter)) || undefined;
  }
}

async function probeLoginPath({ shell, homedir, username }: TerminalAccount): Promise<string | undefined> {
  if (!shell || !isAbsolute(shell) || !isAbsolute(homedir)) return undefined;
  // Use the login environment from the account entry, at home so a project
  // cannot affect profile evaluation. Pass no daemon variables to the probe.
  const child = spawnProject({ cmd: [shell, "-i", "-l", "-c", printPath],
    cwd: homedir,
    env: { HOME: homedir, USER: username, SHELL: shell, TERM: "xterm-256color", LANG: "C", PATH: LOGIN_SHELL_SYSTEM_PATH, PWD: homedir },
    stdin: "ignore", stdout: "pipe", stderr: "ignore",
  });
  void child.exited.catch(() => {});
  const reader = child.stdout.getReader();
  const timeout = Promise.withResolvers<undefined>();
  const timer = setTimeout(() => timeout.resolve(undefined), probeTimeoutMs);
  try {
    return await Promise.race([child.launched.then(() => readPath(reader)), timeout.promise]);
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
    if (child.exitCode === null) child.kill("SIGKILL");
  }
}

export async function loginShellPath(env: Env, getUser: () => TerminalAccount = terminalAccount): Promise<string | undefined> {
  try {
    const user = getUser();
    // An explicit alternate home must not read the operator's shell startup files.
    if (resolve(userHome(env)) === resolve(user.homedir)) {
      const path = await probeLoginPath(user);
      if (path) return path;
    }
  } catch {
    // Discovery can use its inherited PATH when the account shell is unavailable.
  }
}

/** Match desktop launchers by putting login-shell directories first, and inherit only PATH. */
export async function withLoginShellPath(env: Env, getUser?: () => TerminalAccount): Promise<Env> {
  const path = await loginShellPath(env, getUser);
  if (!path) return env;
  return { ...env, PATH: absoluteSearchPath([...path.split(delimiter), ...(env.PATH ?? "").split(delimiter)]) };
}
