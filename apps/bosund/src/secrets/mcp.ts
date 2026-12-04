// Stateless Streamable HTTP, bound to one adapter generation on the loopback interface.
import { hasOnly, secretTools, toolResult } from "./tools.ts";
import type { recallTools } from "../recall/tools.ts";
import type { SecretEndpoint } from "./index.ts";

export const SECRET_MCP_NAME = "bosun_secrets";
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];

export interface SecretMcpConnection {
  name: string;
  url: string;
  headers: { Authorization: string };
  tools?: ReadonlyArray<(typeof secretTools)[number] | (typeof recallTools)[number]>;
  callTool(name: string, args: unknown, signal?: AbortSignal): ReturnType<SecretEndpoint["callTool"]>;
}

export function serveSecretMcp(callTool: SecretMcpConnection["callTool"], tools: NonNullable<SecretMcpConnection["tools"]> = secretTools) {
  const authorization = `Bearer ${crypto.randomUUID()}`;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: 2 * 1024 * 1024,
    async fetch(req, srv) {
      const origin = srv.url.origin;
      const requestOrigin = req.headers.get("Origin");
      if (req.headers.get("Host") !== srv.url.host || (requestOrigin !== null && requestOrigin !== origin)) {
        return new Response(null, { status: 403 });
      }
      if (new URL(req.url).pathname !== "/mcp" || req.headers.get("Authorization") !== authorization) {
        return new Response(null, { status: 404 });
      }
      if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
      const message: unknown = await req.json().catch(() => null);
      if (!hasOnly(message, ["jsonrpc", "id", "method", "params"]) || message.jsonrpc !== "2.0" ||
          typeof message.method !== "string") return new Response(null, { status: 400 });
      const { id, method, params } = message;
      if (id === undefined) return new Response(null, { status: 202 });
      if (typeof id !== "string" && typeof id !== "number") return new Response(null, { status: 400 });
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
      switch (method) {
        case "initialize": {
          const version = (params as { protocolVersion?: string } | null)?.protocolVersion;
          return reply({
            protocolVersion: version && PROTOCOL_VERSIONS.includes(version) ? version : PROTOCOL_VERSIONS[0],
            capabilities: { tools: {} },
            serverInfo: { name: SECRET_MCP_NAME, version: "0.1.0" },
          });
        }
        case "ping": return reply({});
        case "tools/list": return reply({ tools });
        case "tools/call": {
          if (!params || typeof params !== "object" || !("name" in params) || typeof params.name !== "string") {
            return reply(toolResult("Secret tool call rejected.", true));
          }
          // A credential card can sit open longer than Bun's default HTTP idle timeout.
          srv.timeout(req, 0);
          const args = "arguments" in params ? params.arguments : {};
          return reply(await callTool(params.name, args, req.signal));
        }
        default: return Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
      }
    },
  });
  const connection: SecretMcpConnection = {
    name: `${SECRET_MCP_NAME}_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
    url: new URL("/mcp", server.url).href,
    headers: { Authorization: authorization },
    tools, callTool,
  };
  return { connection, close: (force = true) => server.stop(force) };
}
