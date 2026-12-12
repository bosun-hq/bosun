// Kiro CLI adapter and shared state helper.
import { resolve } from "node:path";
import type { Env } from "../../config.ts";
import type { RuntimeAdapter } from "../types.ts";
import { openManagedAcpAdapter, type ManagedAcpAdapterConfig } from "../managed-acp/adapter.ts";
import { ManagedAcpState, type ManagedAcpStateOptions } from "../managed-acp/state.ts";
import { KIRO_DIALECT } from "./dialect.ts";

export function openKiroState(options: ManagedAcpStateOptions): ManagedAcpState {
  return new ManagedAcpState(KIRO_DIALECT, options);
}

export async function openKiroAdapter(config: ManagedAcpAdapterConfig): Promise<RuntimeAdapter> {
  return openManagedAcpAdapter(KIRO_DIALECT, config);
}

/** Opaque native state namespace for Kiro's session store (never read by Bosun). */
export function kiroStateKey(env: Env): string {
  return "kiro:" + resolve(env.HOME ?? "", ".kiro");
}
