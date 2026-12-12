// Grok Build CLI adapter and shared state helper.
import { resolve } from "node:path";
import type { Env } from "../../config.ts";
import type { RuntimeAdapter } from "../types.ts";
import { openManagedAcpAdapter, type ManagedAcpAdapterConfig } from "../managed-acp/adapter.ts";
import { ManagedAcpState, type ManagedAcpStateOptions } from "../managed-acp/state.ts";
import { GROK_DIALECT } from "./dialect.ts";

export function openGrokState(options: ManagedAcpStateOptions): ManagedAcpState {
  return new ManagedAcpState(GROK_DIALECT, options);
}

export async function openGrokAdapter(config: ManagedAcpAdapterConfig): Promise<RuntimeAdapter> {
  return openManagedAcpAdapter(GROK_DIALECT, config);
}

/** Opaque native state namespace for Grok's session store (never read by Bosun). */
export function grokStateKey(env: Env): string {
  return "grok:" + resolve(env.HOME ?? "", ".grok");
}
