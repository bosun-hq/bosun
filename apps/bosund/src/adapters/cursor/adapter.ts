// Cursor Agent CLI adapter and shared state helper.
import { resolve } from "node:path";
import type { Env } from "../../config.ts";
import type { RuntimeAdapter } from "../types.ts";
import { openManagedAcpAdapter, type ManagedAcpAdapterConfig } from "../managed-acp/adapter.ts";
import { ManagedAcpState, type ManagedAcpStateOptions } from "../managed-acp/state.ts";
import { CURSOR_DIALECT } from "./dialect.ts";

export function openCursorState(options: ManagedAcpStateOptions): ManagedAcpState {
  return new ManagedAcpState(CURSOR_DIALECT, options);
}

export async function openCursorAdapter(config: ManagedAcpAdapterConfig): Promise<RuntimeAdapter> {
  return openManagedAcpAdapter(CURSOR_DIALECT, config);
}

/** Opaque native state namespace for Cursor's own session store (never read by Bosun). */
export function cursorStateKey(env: Env): string {
  return "cursor:" + resolve(env.CURSOR_CONFIG_DIR || resolve(env.HOME ?? "", ".cursor"));
}
