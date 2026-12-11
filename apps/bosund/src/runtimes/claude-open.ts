// Opens Claude Code's adapter for one thread (the descriptor is `claude.ts`).
import { userHome } from "../config.ts";
import { runArgv } from "../exec.ts";
import { projectGit } from "../projects/git.ts";
import { openClaudeAdapter } from "../adapters/claude/adapter.ts";
import { claudeLaunchEnv, claudeStateHome } from "../adapters/claude/launch.ts";
import { probeClaude } from "../inventory/runtimes-probe.ts";
import type { OpenContext } from "./registry.ts";

export async function openClaude({ thread, config, mode, modeCap, options, status: statusOf }: OpenContext) {
  const opts = options;
  const status = await statusOf();
  if (!opts.claude?.query && (!status?.installed || !status.path)) throw new Error("Claude Code is not installed");
  const binary = status?.path;
  const env = opts.claude?.env ?? process.env;
  const launchPolicy = opts.claude?.launchPolicy;
  const state = claudeStateHome(claudeLaunchEnv(env, launchPolicy));
  const activeAccount = config.activeAccount ?? (async () => binary
    ? (await probeClaude(binary, env, runArgv, 5_000, launchPolicy)).accounts[0]?.id ?? null : null);
  const account = config.authorizeBilling && config.billingMode === "api_key" ? null : await activeAccount();
  const hookConfig = await runArgv(projectGit(thread.cwd, ["config", "--null", "--path", "--get", "core.hooksPath"]), {
    cwd: "/", env: { HOME: userHome(env), PATH: env.PATH }, timeoutMs: 2_000,
  });
  const hooksPath = hookConfig.exitCode === 0 && hookConfig.stdout.endsWith("\0")
    ? hookConfig.stdout.slice(0, -1) : "";
  return openClaudeAdapter({
    ...config,
    executable: status?.path ?? null,
    ...opts.claude,
    ...(config.authorizeBilling && { authorizeBilling: config.authorizeBilling }),
    ...(config.billingMode && { billingMode: config.billingMode }),
    protectedPaths: [...(opts.claude?.protectedPaths ?? []), ...(hooksPath ? [hooksPath] : [])],
    nativeStateKey: state,
    mode, modeCap, activeAccount, account: account ?? undefined,
  });
}
