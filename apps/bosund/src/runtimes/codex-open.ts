// Opens Codex's adapter for one thread (the descriptor is `codex.ts`).
import { runtimeEnv } from "../runtime-launch-env.ts";
import { openCodexAdapter } from "../adapters/codex/index.ts";
import { codexPolicy } from "./codex.ts";
import type { OpenContext } from "./registry.ts";

export async function openCodex({ config, mode, options: opts, status: statusOf }: OpenContext) {
  const status = await statusOf();
  if (!opts.codex?.argv && (!status?.installed || !status.path)) throw new Error("Codex is not installed");
  return openCodexAdapter({
    ...config,
    ...(status?.path ? { executable: status.path } : {}),
    env: runtimeEnv(process.env),
    ...opts.codex,
    ...(config.authorizeBilling && { authorizeBilling: config.authorizeBilling }),
    ...(config.billingMode && { billingMode: config.billingMode }),
    ...codexPolicy(mode),
    projectReadVersion: opts.codex?.executable ? undefined : status?.version,
    mode,
  });
}
