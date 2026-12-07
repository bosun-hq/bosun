import type { Env } from "../../config.ts";
import { runtimeEnv } from "../../runtimes.ts";
import { scrubRuntimeLaunchEnv } from "../../runtime-launch-env.ts";
import { openAcpPeer, type AcpLaunch } from "../acp/peer.ts";

type PeerOptions = Parameters<typeof openAcpPeer>[1];

/** Closing ends stdin first; the CLI was observed to exit within about 1.2 s, even with a permission request open. */
export const AGY_CLOSE = { termAfterMs: 2_000, killAfterMs: 2_000 } as const;

/**
 * The environment of every `agy` process, discovery's included: the writer's login environment without inherited
 * credentials of other runtimes or wrapper variables, with the CLI's self-update turned off so the version checked at
 * open is the one that keeps running.
 */
export function agyLaunchEnv(env: Env): Record<string, string> {
  return { ...runtimeEnv(scrubRuntimeLaunchEnv(env)) as Record<string, string>, AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
}

/**
 * Launches `agy acp` with no other argument: one process serves one thread adapter, never with
 * `--dangerously-skip-permissions`, `--process-per-session`, `--sandbox` or `--add-dir`.
 */
export function openAgyPeer(options: PeerOptions & {
  binary: string;
  env: Env;
  close?: AcpLaunch["graceful"];
}) {
  const launch: AcpLaunch = {
    runtime: "Antigravity",
    logPrefix: "agy acp",
    tempPrefix: "bosun-agy-",
    graceful: options.close ?? AGY_CLOSE,
    async command() {
      return { cmd: [options.binary, "acp"], env: agyLaunchEnv(options.env) };
    },
  };
  return openAcpPeer(launch, options);
}
