// Built-in session-bound `bosun_artifacts` MCP server (§8.4, #994/#995).
// Note: Bun does not provide constant-time byte comparison natively without node:crypto.
import { timingSafeEqual } from "node:crypto";
import { ARTIFACT_KINDS, isArtifactId, type ArtifactKind } from "@bosun/protocol";
import { hasOnly, toolResult } from "../secrets/tools.ts";
import { ArtifactError } from "./pack.ts";
import type { ArtifactService } from "./service.ts";

export const ARTIFACTS_MCP_NAME = "bosun_artifacts";
export const ARTIFACT_TOOLS = ["publish_artifact", "list_artifacts", "delete_artifact"] as const;
export type ArtifactToolName = (typeof ARTIFACT_TOOLS)[number];

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const MAX_CONCURRENT_MCP_REQUESTS = 8;
const enc = new TextEncoder();

function ctEqual(a: string, b: string): boolean {
  const ba = enc.encode(a);
  const bb = enc.encode(b);
  return ba.byteLength === bb.byteLength && timingSafeEqual(ba, bb);
}

export const artifactTools = [
  {
    name: "publish_artifact",
    description:
      "Publish or update an internal E2E encrypted artifact (html, markdown, text, or multi-file site directory/.tar/image/PDF) in the current Bosun thread.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "Path to a file or directory inside the thread workspace or scratch directory." },
        content: { type: "string", description: "Inline UTF-8 content to publish (mutually exclusive with path)." },
        title: { type: "string", maxLength: 200, description: "Optional human-readable title." },
        kind: { type: "string", enum: [...ARTIFACT_KINDS], description: "Optional explicit artifact kind (html, markdown, text, site)." },
        id: { type: "string", description: "Existing artifact id (art_...) in this thread to update in place." },
      },
    },
  },
  {
    name: "list_artifacts",
    description: "List artifacts published in the current Bosun thread.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        includeDeleted: { type: "boolean", description: "Include deleted tombstones." },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "delete_artifact",
    description: "Mark an artifact in the current Bosun thread as deleted.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: { type: "string", description: "Artifact id (art_...) to delete." },
      },
    },
  },
] as const;

export interface ArtifactMcpConnection {
  name: string;
  url: string;
  headers: { Authorization: string };
  tools: typeof artifactTools;
  callTool(name: string, args: unknown, signal?: AbortSignal): Promise<ReturnType<typeof toolResult>>;
}

export interface ArtifactMcpSessionState {
  thread: string;
  readOnly: boolean;
  live(): boolean;
}

function errorReply(code: string, message?: string) {
  return toolResult(JSON.stringify({ error: code, ...(message ? { message } : {}) }), true);
}

/** Creates a session-bound tool call handler enforcing closed schemas, session liveness, and read-only mode. */
export function createArtifactMcpHandler(
  service: ArtifactService,
  session: () => ArtifactMcpSessionState | undefined,
): ArtifactMcpConnection["callTool"] {
  return async (name, args, signal) => {
    const state = session();
    if (!state || !state.live() || signal?.aborted) {
      return errorReply("stale_session", "Artifact session is no longer active.");
    }
    const obj = args ?? {};
    try {
      switch (name) {
        case "publish_artifact": {
          if (state.readOnly) return errorReply("read_only", "Read-only threads cannot publish artifacts.");
          if (!hasOnly(obj, ["path", "content", "title", "kind", "id"])) {
            return errorReply("invalid", "Unknown field in publish_artifact arguments.");
          }
          const { path, content, title, kind, id } = obj as Record<string, unknown>;
          if (path !== undefined && typeof path !== "string") return errorReply("invalid", "path must be a string.");
          if (content !== undefined && typeof content !== "string") return errorReply("invalid", "content must be a string.");
          if (title !== undefined && typeof title !== "string") return errorReply("invalid", "title must be a string.");
          if (kind !== undefined && (typeof kind !== "string" || !(ARTIFACT_KINDS as readonly string[]).includes(kind))) {
            return errorReply("invalid", "kind must be html, markdown, text, or site.");
          }
          if (id !== undefined && !isArtifactId(id)) return errorReply("invalid", "id must be an artifact id.");
          const summary = await service.publish(
            state.thread,
            {
              ...(path !== undefined && { path }),
              ...(content !== undefined && { content }),
              ...(title !== undefined && { title }),
              ...(kind !== undefined && { kind: kind as ArtifactKind }),
              ...(id !== undefined && { id }),
            },
            {
              isLive: state.live,
              ...(signal && { signal }),
              readOnly: () => session()?.readOnly ?? true,
            },
          );
          if (!state.live() || signal?.aborted) {
            return errorReply("stale_session", "Artifact session ended.");
          }
          return toolResult(JSON.stringify(summary));
        }
        case "list_artifacts": {
          if (!hasOnly(obj, ["includeDeleted"])) {
            return errorReply("invalid", "Unknown field in list_artifacts arguments.");
          }
          const includeDeleted = (obj as Record<string, unknown>).includeDeleted;
          if (includeDeleted !== undefined && typeof includeDeleted !== "boolean") {
            return errorReply("invalid", "includeDeleted must be a boolean.");
          }
          const artifacts = service.list(state.thread, includeDeleted === true);
          return toolResult(JSON.stringify({ artifacts }));
        }
        case "delete_artifact": {
          if (state.readOnly) return errorReply("read_only", "Read-only threads cannot delete artifacts.");
          if (!hasOnly(obj, ["id"]) || !isArtifactId((obj as Record<string, unknown>).id)) {
            return errorReply("invalid", "delete_artifact requires a valid artifact id.");
          }
          const summary = service.delete(state.thread, (obj as Record<string, unknown>).id as string);
          return toolResult(JSON.stringify(summary));
        }
        default:
          return errorReply("invalid", `Unknown artifact tool ${name}.`);
      }
    } catch (error) {
      if (error instanceof ArtifactError) {
        if (error.code === "denied" && (!state.live() || signal?.aborted)) {
          return errorReply("stale_session", "Artifact session is no longer active.");
        }
        return errorReply(error.code, error.message);
      }
      return errorReply("unavailable", "Artifact operation failed.");
    }
  };
}

/** Serves the per-session `bosun_artifacts` MCP server over loopback Streamable HTTP (for Codex and DSH). */
export function serveArtifactMcp(callTool: ArtifactMcpConnection["callTool"]) {
  const authorization = `Bearer ${crypto.randomUUID()}${crypto.randomUUID()}`;
  const inFlight = new Map<string, AbortController>();
  let activeRequests = 0;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // Allow inline content up to 16 MiB plus JSON-RPC envelope overhead.
    maxRequestBodySize: 20 * 1024 * 1024,
    async fetch(req, srv) {
      const origin = srv.url.origin;
      const requestOrigin = req.headers.get("Origin");
      if (req.headers.get("Host") !== srv.url.host || (requestOrigin !== null && requestOrigin !== origin)) {
        return new Response(null, { status: 403 });
      }
      const auth = req.headers.get("Authorization") ?? "";
      if (new URL(req.url).pathname !== "/mcp" || !ctEqual(auth, authorization)) {
        return new Response(null, { status: 404 });
      }
      if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
      if (activeRequests >= MAX_CONCURRENT_MCP_REQUESTS) {
        return new Response(null, { status: 503 });
      }
      activeRequests += 1;
      try {
        const message: unknown = await req.json().catch(() => null);
        if (
          !hasOnly(message, ["jsonrpc", "id", "method", "params"]) ||
          message.jsonrpc !== "2.0" ||
          typeof message.method !== "string"
        ) {
          return new Response(null, { status: 400 });
        }
        const { id, method, params } = message;
        if (id === undefined) {
          if (method === "notifications/cancelled" && params && typeof params === "object") {
            const reqId = (params as Record<string, unknown>).requestId;
            if (typeof reqId === "string" || typeof reqId === "number") {
              inFlight.get(JSON.stringify(reqId))?.abort();
            }
          }
          return new Response(null, { status: 202 });
        }
        if (typeof id !== "string" && typeof id !== "number") return new Response(null, { status: 400 });
        const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
        switch (method) {
          case "initialize": {
            const version = (params as { protocolVersion?: string } | null)?.protocolVersion;
            return reply({
              protocolVersion: version && PROTOCOL_VERSIONS.includes(version) ? version : PROTOCOL_VERSIONS[0],
              capabilities: { tools: {} },
              serverInfo: { name: ARTIFACTS_MCP_NAME, version: "0.1.0" },
            });
          }
          case "ping":
            return reply({});
          case "tools/list":
            return reply({ tools: artifactTools });
          case "tools/call": {
            if (!params || typeof params !== "object" || !("name" in params) || typeof params.name !== "string") {
              return reply(errorReply("invalid", "Malformed tool call."));
            }
            srv.timeout(req, 0);
            const args = "arguments" in params ? params.arguments : {};
            const key = JSON.stringify(id);
            const abort = new AbortController();
            inFlight.set(key, abort);
            try {
              const signal = AbortSignal.any([req.signal, abort.signal]);
              return reply(await callTool(params.name, args, signal));
            } finally {
              inFlight.delete(key);
            }
          }
          default:
            return Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
        }
      } finally {
        activeRequests -= 1;
      }
    },
  });

  const connection: ArtifactMcpConnection = {
    name: ARTIFACTS_MCP_NAME,
    url: new URL("/mcp", server.url).href,
    headers: { Authorization: authorization },
    tools: artifactTools,
    callTool,
  };
  return {
    connection,
    close: (force = true) => {
      for (const ac of inFlight.values()) ac.abort();
      inFlight.clear();
      server.stop(force);
    },
  };
}
