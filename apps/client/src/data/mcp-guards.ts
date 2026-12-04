// The decisions that stand between a press on Settings → 机器 → MCP and a signed command, with no UI imports so `bun test` covers each one
// from tests/client-mcp. The editor (ui/settings/mcp-editor.ts) asks here at the moment it would sign, with the state read at that
// moment, never the state the control was drawn with. A refusal names its kind; the editor decides what to show.
import {
  findRule, findServer, findTool, revokeWidens, settingOffered, toolSetting, toolWritable,
  type AllowRequest, type McpFailureKind, type McpSettingValue, type RevokeRequest,
} from "./mcp-settings";
import type { McpServerSummary, McpToolSetting } from "./mcp-inventory";

/** What is true right now: the machine the page shows, its verified inventory, and whether each command can be signed. */
export type GuardState = {
  machineId: string;
  servers: readonly McpServerSummary[] | undefined;
  toolEnabled: boolean;
  revokeEnabled: boolean;
};

export type Refused = { ok: false; kind: McpFailureKind };
export type Cleared<T = object> = { ok: true } & T;

const refuse = (kind: McpFailureKind): Refused => ({ ok: false, kind });

/** Whether a refusal says something about what the machine holds (so the row keeps it until the next inventory), not about this press. */
export const refusalSticks = (kind: McpFailureKind): boolean =>
  kind === "stale_registration" || kind === "not_found" || kind === "unknown_rule" || kind === "risk_changed" ||
  kind === "unclassified_tool" || kind === "rule_changed";

/** ask or deny, never an allow: those narrow or keep what runs without asking. 始终允许 goes through `decideAllow`. */
export function decideSet(state: GuardState, busy: boolean, server: string, tool: string, value: Exclude<McpSettingValue, "always_allow">):
  Refused | Cleared<{ body: McpToolSetting }> {
  if (!state.toolEnabled) return refuse("not_available");
  if (busy) return refuse("in_progress");
  const entry = findServer(state.servers, server);
  if (!entry || !toolWritable(entry)) return refuse("stale_registration");
  const found = findTool(state.servers, server, tool);
  if (!found) return refuse("not_found");
  if (found.setting === value) return refuse("already_set");
  if (!settingOffered(found, value)) return refuse("unclassified_tool");
  const body = toolSetting(found, value);
  return body ? { ok: true, body } : refuse("unclassified_tool");
}

/**
 * 始终允许, after the person confirmed the request they were shown. The command carries the risk they saw: if the confirmation was
 * opened for another machine, the registration or tool is gone or replaced, or the risk is not what they saw, nothing is signed.
 */
export function decideAllow(state: GuardState, busy: boolean, request: AllowRequest): Refused | Cleared<{ body: McpToolSetting }> {
  if (request.machineId !== state.machineId) return refuse("stale_registration");
  if (!state.toolEnabled) return refuse("not_available");
  if (busy) return refuse("in_progress");
  const entry = findServer(state.servers, request.server);
  if (!entry || !toolWritable(entry)) return refuse("stale_registration");
  const found = findTool(state.servers, request.server, request.tool);
  if (!found) return refuse("not_found");
  if (found.risk !== request.risk) return refuse("risk_changed");
  if (!settingOffered(found, "always_allow")) return refuse("unclassified_tool");
  if (found.setting === "always_allow") return refuse("already_set");
  return { ok: true, body: { setting: "always_allow", expectedRisk: request.risk } };
}

/**
 * 撤销. A rule that only narrows (an allow) is one press. A deny or ask rule can widen what runs once it is gone, so it needs the
 * confirmation the person was shown, and that confirmation must still describe the rule that is in the inventory now.
 */
export function decideRevoke(state: GuardState, busy: boolean, rule: string, confirmed?: RevokeRequest): Refused | Cleared {
  if (confirmed && confirmed.machineId !== state.machineId) return refuse("stale_registration");
  if (!state.revokeEnabled) return refuse("not_available");
  if (busy) return refuse("in_progress");
  const found = findRule(state.servers, rule);
  if (!found) return refuse("unknown_rule");
  if (!revokeWidens(found.rule.decision)) return { ok: true };
  if (!confirmed) return refuse("needs_confirmation");
  if (confirmed.rule !== rule || confirmed.decision !== found.rule.decision || confirmed.server !== found.server.id ||
      confirmed.scope !== found.rule.scope || confirmed.tool?.id !== found.rule.tool) return refuse("rule_changed");
  return { ok: true };
}

/** The state of an open allow confirmation against the inventory now: what it shows is still true, or it is not. */
export function allowStillHolds(state: GuardState, request: AllowRequest): McpFailureKind | undefined {
  if (request.machineId !== state.machineId) return "stale_registration";
  const entry = findServer(state.servers, request.server);
  if (!entry) return "stale_registration";
  const found = findTool(state.servers, request.server, request.tool);
  if (!found) return "not_found";
  return found.risk !== request.risk ? "risk_changed" : undefined;
}

/** The same for an open revoke confirmation. */
export function revokeStillHolds(state: GuardState, request: RevokeRequest): McpFailureKind | undefined {
  if (request.machineId !== state.machineId) return "stale_registration";
  const decided = decideRevoke({ ...state, revokeEnabled: true }, false, request.rule, request);
  return decided.ok ? undefined : decided.kind;
}
