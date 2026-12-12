// Muse Code CLI adapter and shared state helper.
import { resolve } from "node:path";
import type { Env } from "../../config.ts";
import type { RuntimeAdapter } from "../types.ts";
import { openManagedAcpAdapter, type ManagedAcpAdapterConfig } from "../managed-acp/adapter.ts";
import { ManagedAcpState, type ManagedAcpStateOptions } from "../managed-acp/state.ts";
import { MUSE_DIALECT } from "./dialect.ts";

export function openMuseState(options: ManagedAcpStateOptions): ManagedAcpState {
  return new ManagedAcpState(MUSE_DIALECT, options);
}

export async function openMuseAdapter(config: ManagedAcpAdapterConfig): Promise<RuntimeAdapter> {
  return openManagedAcpAdapter(MUSE_DIALECT, config);
}

/** Opaque native state namespace for Muse Code's session store (never read by Bosun). */
export function museStateKey(env: Env): string {
  const configHome = env.XDG_CONFIG_HOME || resolve(env.HOME ?? "", ".config");
  return "muse:" + resolve(configHome, "muse");
}
