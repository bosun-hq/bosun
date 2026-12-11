// The launch of a managed ACP runtime: its binary with the dialect's exact arguments and environment, one process per
// thread adapter (or per sign-in check).
import type { Env } from "../../config.ts";
import { openAcpPeer, type AcpLaunch } from "../acp/peer.ts";
import type { ManagedAcpDialect } from "./dialect.ts";

type PeerOptions = Parameters<typeof openAcpPeer>[1];

export type LaunchDialect = Pick<ManagedAcpDialect, "displayName" | "launch">;

/** Starts `<binary> <argv…>` with the dialect's environment, and nothing else on its command line. */
export function openManagedAcpPeer(dialect: LaunchDialect, options: PeerOptions & {
  binary: string;
  env: Env;
  close?: AcpLaunch["graceful"];
}) {
  const launch: AcpLaunch = {
    runtime: dialect.displayName,
    logPrefix: dialect.launch.logPrefix,
    tempPrefix: dialect.launch.tempPrefix,
    graceful: options.close ?? dialect.launch.close,
    async command() {
      return { cmd: [options.binary, ...dialect.launch.argv], env: dialect.launch.env(options.env) };
    },
  };
  return openAcpPeer(launch, options);
}
