// Opens and closes the shared ManagedAcpState instances for all managed-ACP runtimes beyond Antigravity.
import type { ManagedAcpState, ManagedAcpStateOptions } from "../adapters/managed-acp/state.ts";
import { openCursorState } from "../adapters/cursor/adapter.ts";
import { openFxState } from "../adapters/fx/adapter.ts";
import { openGrokState } from "../adapters/grok/adapter.ts";
import { openKiroState } from "../adapters/kiro/adapter.ts";
import { openMuseState } from "../adapters/muse/adapter.ts";
import { openOpencodeState } from "../adapters/opencode/adapter.ts";
import type { RuntimeId } from "./registry.ts";

export type ManagedAcpStates = Partial<Record<RuntimeId, ManagedAcpState>>;

export function openManagedAcpStates(options: ManagedAcpStateOptions): ManagedAcpStates {
  return {
    cursor: openCursorState(options),
    opencode: openOpencodeState(options),
    grok: openGrokState(options),
    kiro: openKiroState(options),
    muse: openMuseState(options),
    fx: openFxState(options),
  };
}

export function closeManagedAcpStates(states: ManagedAcpStates | undefined): void {
  if (!states) return;
  for (const state of Object.values(states)) state?.close();
}
