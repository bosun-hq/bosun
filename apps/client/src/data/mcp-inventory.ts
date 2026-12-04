import { isProjectId } from "@bosun/identity";

export type McpRisk = "read" | "write" | "destructive" | "unclassified";
type ClassifiedMcpRisk = Exclude<McpRisk, "unclassified">;
export type McpToolSetting =
  | { setting: "ask" | "deny" }
  | { setting: "always_allow"; expectedRisk: ClassifiedMcpRisk };

export type McpToolSummary = {
  id: string;
  name: string;
  risk: McpRisk;
  setting: McpToolSetting["setting"];
};
export type McpRuleSummary = {
  id: string;
  decision: "allow" | "deny" | "ask";
  scope: "session" | "project" | "machine" | "server_readonly";
  tool?: string;
};
export type McpServerSummary = {
  id: string;
  name: string;
  status: "connected" | "needs_auth" | "failed" | "disabled";
  tools: readonly McpToolSummary[];
  rules?: readonly McpRuleSummary[];
} & ({ scope: "user" } | { scope: "project"; project: string });

function object(raw: unknown): Record<string, unknown> | undefined {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined;
}

export function isMcpRisk(value: unknown): value is McpRisk {
  return value === "read" || value === "write" || value === "destructive" || value === "unclassified";
}

export function isMcpId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
}

function isName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value);
}

function readEntries<T extends { id: string }>(raw: unknown, limit: number, read: (entry: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(raw) || raw.length > limit) return;
  const entries = new Map<string, T>();
  for (const row of raw) {
    const entry = read(row);
    if (!entry || entries.has(entry.id)) return;
    entries.set(entry.id, entry);
  }
  return [...entries.values()];
}

function readTool(raw: unknown): McpToolSummary | undefined {
  const entry = object(raw);
  if (!entry) return;
  const { id, name, risk, setting } = entry;
  if (!isMcpId(id) || !isName(name) || !isMcpRisk(risk) ||
      (setting !== "ask" && setting !== "deny" && setting !== "always_allow") ||
      (risk === "unclassified" && setting === "always_allow")) return;
  return { id, name, risk, setting };
}

function readRule(raw: unknown): McpRuleSummary | undefined {
  const entry = object(raw);
  if (!entry) return;
  const { id, decision, scope, tool } = entry;
  if (!isMcpId(id) || (decision !== "allow" && decision !== "deny" && decision !== "ask") ||
      (scope !== "session" && scope !== "project" && scope !== "machine" && scope !== "server_readonly") ||
      (tool !== undefined && !isMcpId(tool))) return;
  return { id, decision, scope, ...(tool === undefined ? {} : { tool }) };
}

function readServer(raw: unknown): McpServerSummary | undefined {
  const entry = object(raw);
  if (!entry) return;
  const { id, name, scope, project, status } = entry;
  if (!isMcpId(id) || !isName(name) ||
      (status !== "connected" && status !== "needs_auth" && status !== "failed" && status !== "disabled")) return;
  const tools = readEntries(entry.tools, 256, readTool);
  const rules = readEntries(entry.rules, 256, readRule);
  if (!tools || (entry.rules !== undefined && !rules)) return;
  const summary = { id, name, status, tools, ...(rules && { rules }) } as const;
  if (scope === "user" && project === undefined) return { ...summary, scope };
  if (scope === "project" && isProjectId(project)) return { ...summary, scope, project };
}

/** Omitted or malformed inventories confer no permissions. Project only fields intended for discovery. */
export function readMcpServerSummaries(raw: unknown): readonly McpServerSummary[] | undefined {
  return readEntries(raw, 64, readServer);
}
