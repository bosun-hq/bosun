// Shared inventories for the MCP settings tests (§5.10).
import type { McpServerSummary } from "../../apps/client/src/data/mcp-inventory";

export const MINI = { id: "dev_aaaaaaaaaaaaaaaaaaaaaaaaaa", name: "Mac mini" };
export const STUDIO = { id: "dev_bbbbbbbbbbbbbbbbbbbbbbbbbb", name: "Studio" };

export const berth: McpServerSummary = {
  id: "srv_berth", name: "berth", scope: "user", status: "connected",
  tools: [
    { id: "list_services", name: "list_services", risk: "read", setting: "always_allow" },
    { id: "deploy", name: "deploy", risk: "write", setting: "ask" },
    { id: "delete_service", name: "delete_service", risk: "destructive", setting: "deny" },
    { id: "mystery", name: "mystery", risk: "unclassified", setting: "ask" },
  ],
  rules: [
    { id: "rule_a", decision: "allow", scope: "machine", tool: "list_services" },
    { id: "rule_b", decision: "deny", scope: "machine", tool: "delete_service" },
    { id: "rule_c", decision: "ask", scope: "machine", tool: "deploy" },
  ],
};
export const playwright: McpServerSummary = {
  id: "srv_pw", name: "playwright", scope: "project", project: "prj_pay", status: "failed",
  tools: [{ id: "navigate", name: "navigate", risk: "write", setting: "ask" }],
  rules: [{ id: "rule_pd", decision: "deny", scope: "project", tool: "navigate" }],
};
export const filesystem: McpServerSummary = {
  id: "srv_fs", name: "filesystem", scope: "user", status: "disabled", tools: [{ id: "read_file", name: "read_file", risk: "read", setting: "ask" }],
};
export const servers = [berth, playwright, filesystem] as const;
export const projectName = (id: string) => id === "prj_pay" ? "pay-gateway" : undefined;
