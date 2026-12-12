// fx CLI adapter and shared state helper.
import { resolve } from "node:path";
import type { Env } from "../../config.ts";
import type { RuntimeAdapter } from "../types.ts";
import { openManagedAcpAdapter, type ManagedAcpAdapterConfig } from "../managed-acp/adapter.ts";
import { ManagedAcpState, type ManagedAcpStateOptions } from "../managed-acp/state.ts";
import { FX_DIALECT } from "./dialect.ts";

export function openFxState(options: ManagedAcpStateOptions): ManagedAcpState {
  return new ManagedAcpState(FX_DIALECT, options);
}

export async function openFxAdapter(config: ManagedAcpAdapterConfig): Promise<RuntimeAdapter> {
  return openManagedAcpAdapter(FX_DIALECT, config);
}

/** Opaque native state namespace for fx's session store (never read by Bosun). */
export function fxStateKey(env: Env): string {
  return "fx:" + resolve(env.FX_HOME || resolve(env.HOME ?? "", ".fx"));
}
