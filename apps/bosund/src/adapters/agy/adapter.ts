// The Antigravity CLI (`agy acp`, ACP v1) as a Bosun runtime under the `agy_native_default` execution profile
// (protocol §10.5), on the generic managed-ACP adapter with the agy dialect (`dialect.ts`). agy decides which actions ask
// for permission, and Bosun does not check the actions it runs without asking. No Bosun MCP server is attached.
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { Env } from "../../config.ts";
import type { ApprovalChoice, RuntimeAdapter } from "../types.ts";
import {
  answerableChoices, openManagedAcpAdapter, type ManagedAcpAdapterConfig, type ManagedAcpTiming,
} from "../managed-acp/adapter.ts";
import type { AgyState } from "./state.ts";
import { AGY_DIALECT } from "./dialect.ts";

export { answerableTool, restrictiveRules } from "../managed-acp/adapter.ts";
export { AGY_IDLE_RELEASE_MS, AgyUnavailable } from "./dialect.ts";
export type { RpcId } from "../acp/peer.ts";

export interface AgyAdapterConfig extends ManagedAcpAdapterConfig {
  state: AgyState;
}

export type AgyTiming = ManagedAcpTiming;

/**
 * The one-time choices of a request's options, or an empty map when they do not make it answerable: every option has a
 * non-empty `optionId`, the IDs are distinct, and exactly one option is `allow_once` and exactly one `reject_once`.
 * Other kinds may be present; Bosun never selects or shows them.
 */
export function agyChoices(options: unknown): Map<ApprovalChoice, string> {
  return answerableChoices(options);
}

export async function openAgyAdapter(config: AgyAdapterConfig): Promise<RuntimeAdapter> {
  return openManagedAcpAdapter(AGY_DIALECT, config);
}

/** The native state namespace of the CLI's own conversation store, never read by Bosun. */
export function agyStateKey(env: Env): string {
  return "agy:" + resolve(env.HOME || homedir(), ".gemini", "antigravity-cli");
}
