import { delimiter } from "node:path";
import type { Env } from "../../config.ts";
import { defaultExtraDirs } from "../../runtimes.ts";
import { absoluteSearchPath, LOGIN_SHELL_SYSTEM_PATH, loginShellPath } from "../../login-shell-path.ts";
import type { TerminalAccount } from "../../terminal/account.ts";

export async function codexShellPath(env: Env, getUser?: () => TerminalAccount): Promise<string> {
  return await loginShellPath(env, getUser) ??
    absoluteSearchPath([...(env.PATH ?? "").split(delimiter), ...defaultExtraDirs(env), ...LOGIN_SHELL_SYSTEM_PATH.split(delimiter)]);
}

/** Quote a single value for Codex's TOML CLI override. */
export function codexShellPathArgs(path: string): string[] {
  const literal = JSON.stringify(path).replaceAll("\x7f", "\\u007f");
  return ["-c", `shell_environment_policy.set.PATH=${literal}`];
}
