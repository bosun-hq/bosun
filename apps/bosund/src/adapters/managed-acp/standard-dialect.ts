// Shared ACP table defaults and error predicates for managed-ACP dialects.
import { SESSION_UPDATES, TOOL_CONTENT, withTiers } from "../acp/acp.ts";
import { AcpRpcError } from "../acp/peer.ts";
import type { ManagedAcpDialect } from "./dialect.ts";

export const STANDARD_CLOSE = { termAfterMs: 2_000, killAfterMs: 2_000 } as const;
export const STANDARD_IDLE_RELEASE_MS = 10 * 60_000;
export const STANDARD_LOGIN_TTL_MS = 10 * 60_000;

export const STANDARD_SESSION_UPDATES = withTiers<"rendered" | "consumed" | "unhandled", typeof SESSION_UPDATES>(SESSION_UPDATES, {
  "tool_call": ["rendered", "Checked against grants and refusals, bound to approval cards and shown as a command, file change or tool row."],
  "tool_call_update": ["rendered", "Checked against grants and refusals, rebinds a changed card and updates the call's row."],
  "current_mode_update": ["consumed", "Tracks active session mode; a mode change Bosun did not request stops the turn when pinned."],
  "config_option_update": ["consumed", "Tracks model, effort and mode configuration options."],
});

export const STANDARD_TOOL_CONTENT = withTiers<"rendered" | "unhandled", typeof TOOL_CONTENT>(TOOL_CONTENT, {
  "content": ["rendered", "Text output of a tool call becomes its row's output."],
  "diff": ["rendered", "An edit's diff becomes its file change row."],
});

export function standardNotices(id: string): ManagedAcpDialect["notices"] {
  return {
    permissionUnavailable: { notice: `${id}_permission_unavailable` },
    configChanged: { notice: `${id}_config_changed` },
    modeChanged: { notice: `${id}_mode_changed` },
    rulesChanged: { notice: `${id}_rules_changed` },
    unmediatedAction: { notice: `${id}_unmediated_action` },
    quarantined: { notice: `${id}_quarantined` },
  };
}

export function standardAuthenticationRequired(error: unknown): boolean {
  return error instanceof AcpRpcError && error.code === -32000;
}

const MISSING_SESSION = /session\s+not\s+found|unknown\s+session|no\s+such\s+session|not\s+found/i;

export function standardMissingSession(error: unknown): boolean {
  return error instanceof AcpRpcError
    && (error.code === -32602 || error.code === -32002 || error.code === -32603)
    && typeof error.detail === "string"
    && MISSING_SESSION.test(error.detail);
}
