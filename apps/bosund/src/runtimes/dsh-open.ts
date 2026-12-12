// Opens DSH's adapter for one thread (the descriptor is `dsh.ts`).
import { resolve } from "node:path";
import { dshCatalog } from "../adapters/dsh/catalog.ts";
import { openDshAdapter } from "../adapters/dsh/adapter.ts";
import { NativeSessionMissing } from "../adapters/types.ts";
import { dshAccount } from "./dsh.ts";
import type { OpenContext } from "./registry.ts";

export async function openDsh({ thread, config, mode, options: opts, status: statusOf }: OpenContext) {
  const status = await statusOf();
  const binary = opts.dsh?.binary ?? status?.path;
  if (!binary || mode === "read_only") throw new Error("DSH is unavailable for this permission mode");
  const env = { ...process.env, ...opts.dsh?.env };
  const nativeStateKey = resolve(thread.cwd, env.DSH_HOME || (env.HOME ?? "") + "/.dsh");
  const activeAccount = () => dshAccount(env);
  if (config.resume && config.expectedSession &&
      (config.expectedSession.state !== nativeStateKey || config.expectedSession.account !== await activeAccount())) {
    throw new NativeSessionMissing();
  }
  return openDshAdapter({ ...config, ...opts.dsh, binary, env, nativeStateKey, activeAccount,
    observeCatalog(source, options) { if (status?.version) dshCatalog(env).observe(status.version, source, options); },
  });
}
