// OpenCode CLI adapter and shared state helper.
import { resolve } from "node:path";
import type { Env } from "../../config.ts";
import type { RuntimeAdapter } from "../types.ts";
import { openManagedAcpAdapter, type ManagedAcpAdapterConfig } from "../managed-acp/adapter.ts";
import { ManagedAcpState, type ManagedAcpStateOptions } from "../managed-acp/state.ts";
import { OPENCODE_DIALECT } from "./dialect.ts";

export function openOpencodeState(options: ManagedAcpStateOptions): ManagedAcpState {
  return new ManagedAcpState(OPENCODE_DIALECT, options);
}

export async function openOpencodeAdapter(config: ManagedAcpAdapterConfig): Promise<RuntimeAdapter> {
  return openManagedAcpAdapter(OPENCODE_DIALECT, config);
}

/** Opaque native state namespace for OpenCode's session store (never read by Bosun). */
export function opencodeStateKey(env: Env): string {
  const data = env.XDG_DATA_HOME || resolve(env.HOME ?? "", ".local", "share");
  return "opencode:" + resolve(data, "opencode");
}
