export const MCP_PERMISSION_OPS = new Set(["permission_rule_list", "permission_rule_edit", "permission_rule_revoke"]);
export type McpRuleEffect = "allow" | "ask" | "deny";
export type McpRuleTarget = { scope: "machine" } | { scope: "project"; project: string } | { scope: "session"; thread: string };
export interface McpRuleIdentity {
  id: string;
  revision: number;
  machine: string;
  source: { device: string; at: number };
}
export type McpPermissionRule = McpRuleIdentity & McpRuleTarget & {
  effect: McpRuleEffect;
  tool: string;
  pattern: { kind: "mcp_tool"; server: string; name: string };
};
export type ManagedMcpPermissionRule = McpPermissionRule | (McpRuleIdentity & {
  scope: "machine"; kind: "server_readonly"; server: string; effect: "allow";
});
export type McpPermissionResult =
  | { rules: ManagedMcpPermissionRule[]; next: string | null }
  | { rule: McpPermissionRule }
  | { revoked: string };

const id = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

function rule(value: unknown): ManagedMcpPermissionRule | undefined {
  const entry = object(value);
  if (!entry) return;
  const { id: ruleId, machine, revision, effect, scope, kind, server, tool } = entry;
  const source = object(entry.source);
  if (!id(ruleId) || !id(machine) || typeof revision !== "number" ||
      !Number.isSafeInteger(revision) || revision < 1 || !source ||
      !id(source.device) || typeof source.at !== "number" || !Number.isSafeInteger(source.at) || source.at < 0) return;
  const common = { id: ruleId, machine, revision, source: { device: source.device, at: source.at } };
  if (kind === "server_readonly" && scope === "machine" && id(server) && effect === "allow") {
    return { ...common, scope, kind, server, effect };
  }
  const pattern = object(entry.pattern);
  if (kind !== undefined || !pattern || pattern.kind !== "mcp_tool" || !id(pattern.server) ||
      !id(tool) || pattern.name !== tool || (effect !== "allow" && effect !== "ask" && effect !== "deny")) return;
  const target: McpRuleTarget | undefined = scope === "machine" ? { scope } :
    scope === "session" && id(entry.thread) ? { scope, thread: entry.thread } :
    scope === "project" && id(entry.project) ? { scope, project: entry.project } : undefined;
  if (!target) return;
  return { ...common, ...target, effect, tool, pattern: { kind: "mcp_tool", server: pattern.server, name: tool } };
}

export function parseMcpPermissionResult(value: unknown): McpPermissionResult | undefined {
  const result = object(value);
  if (!result) return;
  if (Object.keys(result).length === 1) {
    if (id(result.revoked)) return { revoked: result.revoked };
    const parsed = rule(result.rule);
    if (parsed && !("kind" in parsed)) return { rule: parsed };
  }
  if (Object.keys(result).length === 2 && Array.isArray(result.rules) && result.rules.length <= 32 &&
      (result.next === null || id(result.next))) {
    const rules: ManagedMcpPermissionRule[] = [];
    for (const value of result.rules) {
      const parsed = rule(value);
      if (!parsed) return;
      rules.push(parsed);
    }
    return { rules, next: result.next };
  }
}
