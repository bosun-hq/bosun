export const MCP_CLIENT_OPS = new Set([
  "mcp_auth_start", "mcp_auth_callback", "mcp_tool_setting", "mcp_tool_classify", "mcp_rule_revoke",
]);

export interface McpAuthResult {
  request: string;
  authorizeUrl: string;
  expiresAt: number;
  redirectMode: "local" | "client";
}

export function parseMcpAuthResult(value: unknown): McpAuthResult | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { request, authorizeUrl, expiresAt, redirectMode } = value as Record<string, unknown>;
  if (Object.keys(value).length !== 4 ||
      typeof request !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(request) ||
      typeof authorizeUrl !== "string" || authorizeUrl.length > 8192 ||
      typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt <= 0 ||
      (redirectMode !== "local" && redirectMode !== "client")) return;
  try {
    const url = new URL(authorizeUrl);
    if (url.protocol !== "https:" || url.username || url.password || url.hash) return;
  } catch {
    return;
  }
  return { request, authorizeUrl, expiresAt, redirectMode };
}
