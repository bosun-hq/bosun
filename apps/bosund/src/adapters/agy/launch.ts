// The launch of `agy acp`: the agy dialect's argv and environment (`dialect.ts`, `runtimes/agy.ts`).
import type { Env } from "../../config.ts";
import type { AcpLaunch, openAcpPeer } from "../acp/peer.ts";
import { openManagedAcpPeer } from "../managed-acp/launch.ts";
import { AGY_DIALECT } from "./dialect.ts";

export { agyLaunchEnv } from "../../runtimes/agy.ts";
export { AGY_CLOSE } from "./dialect.ts";

type PeerOptions = Parameters<typeof openAcpPeer>[1];

/**
 * Launches `agy acp` with no other argument: one process serves one thread adapter, never with
 * `--dangerously-skip-permissions`, `--process-per-session`, `--sandbox` or `--add-dir`.
 */
export function openAgyPeer(options: PeerOptions & {
  binary: string;
  env: Env;
  close?: AcpLaunch["graceful"];
}) {
  return openManagedAcpPeer(AGY_DIALECT, options);
}
