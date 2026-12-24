// Opens Codex's adapter for one thread (the descriptor is `codex.ts`).
import { resolve } from "node:path";
import { userHome } from "../config.ts";
import { runArgv } from "../exec.ts";
import { projectGit } from "../projects/git.ts";
import { verifyTerminalDirectory } from "../terminal/cwd.ts";
import { runtimeEnv } from "../runtime-launch-env.ts";
import { openCodexAdapter } from "../adapters/codex/index.ts";
import { codexPolicy } from "./codex.ts";
import type { OpenContext } from "./registry.ts";

export async function openCodex({ thread, config, mode, modeCap, options: opts, status: statusOf }: OpenContext) {
  const status = await statusOf();
  if (!opts.codex?.argv && (!status?.installed || !status.path)) throw new Error("Codex is not installed");
  const env = opts.codex?.env ?? runtimeEnv(process.env);
  const resolvedCwd = resolve(thread.cwd);
  const rootMatches = () =>
    !config.rootIdentity || verifyTerminalDirectory({ path: resolvedCwd, ...config.rootIdentity });

  // Bracket the `core.hooksPath` lookup with `rootIdentity` verification (rechecked again before
  // the first turn in `thread.ts`). Any mismatch, timeout, deferral, or unexpected git failure
  // marks `hooksPathUnverified` so `auto_edit` fails closed to prompting rather than weakening policy.
  let hooksPath = "";
  let hooksPathUnverified = !rootMatches();
  if (!hooksPathUnverified) {
    const hookConfig = await runArgv(projectGit(thread.cwd, ["config", "--null", "--path", "--get", "core.hooksPath"]), {
      cwd: "/",
      env: { HOME: userHome(env), PATH: env.PATH, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
      timeoutMs: 2_000,
    }).catch(() => undefined);
    if (!rootMatches() || !hookConfig || hookConfig.timedOut || hookConfig.deferred) {
      hooksPathUnverified = true;
    } else if (hookConfig.exitCode === 0) {
      const candidate = hookConfig.stdout.endsWith("\0") ? hookConfig.stdout.slice(0, -1) : "";
      if (candidate && !candidate.includes("\0")) {
        hooksPath = candidate;
      } else {
        hooksPathUnverified = true;
      }
    } else if (hookConfig.exitCode !== 1) {
      hooksPathUnverified = true;
    }
  }

  return openCodexAdapter({
    ...config,
    ...(status?.path ? { executable: status.path } : {}),
    env,
    ...opts.codex,
    ...(config.authorizeBilling && { authorizeBilling: config.authorizeBilling }),
    ...(config.billingMode && { billingMode: config.billingMode }),
    protectedPaths: [...(opts.codex?.protectedPaths ?? []), ...(hooksPath ? [hooksPath] : [])],
    ...(hooksPathUnverified && { hooksPathUnverified: true }),
    ...codexPolicy(mode),
    projectReadVersion: opts.codex?.executable ? undefined : status?.version,
    mode,
    modeCap,
  });
}
