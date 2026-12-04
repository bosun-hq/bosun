import { sameBind } from "../adapters/bind.ts";

const maxBodyBytes = 1024 * 1024;
const requestTimeout = 120_000;
const approvalTimeout = 15 * 60_000;
const allowedMethods = new Set(["initialize", "notifications/initialized", "ping", "tools/list", "tools/call"]);
const transportHeaders = ["mcp-protocol-version", "mcp-session-id"] as const;

type Options = {
  endpoint: string;
  authorization: () => Promise<string | undefined>;
  allowTool: (tool: string, args: unknown, signal: AbortSignal) => boolean | Promise<boolean>;
  fetch?: (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => Promise<Response>;
};

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function bodyLimit(stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  let remaining = maxBodyBytes;
  return new ReadableStream({
    async pull(controller) {
      const result = await reader.read();
      if (result.done) {
        controller.close();
        return;
      }
      remaining -= result.value.byteLength;
      if (remaining < 0) {
        controller.error(new Error("MCP payload exceeds limit"));
        await reader.cancel();
        return;
      }
      controller.enqueue(result.value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

function rpcResponse(value: unknown, id: unknown): Record<string, unknown> | undefined {
  const message = object(value);
  if (message?.jsonrpc !== "2.0" || message.id !== id || "method" in message) return;
  if (("result" in message) === ("error" in message)) return;
  return message;
}

async function readRpcResponse(body: ReadableStream<Uint8Array>, contentType: string,
  id: unknown): Promise<Record<string, unknown> | undefined> {
  if (contentType === "application/json") {
    return rpcResponse(await new Response(bodyLimit(body)).json(), id);
  }
  const reader = bodyLimit(body).getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return;
      pending += decoder.decode(chunk.value, { stream: true });
      let boundary: RegExpExecArray | null;
      while ((boundary = /\r?\n\r?\n/.exec(pending)) !== null) {
        const event = pending.slice(0, boundary.index);
        pending = pending.slice(boundary.index + boundary[0].length);
        const data = event.split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).replace(/^ /, ""))
          .join("\n");
        if (!data) continue;
        const message = rpcResponse(JSON.parse(data), id);
        if (message) return message;
      }
    }
  } finally {
    await reader.cancel();
  }
}

function transportError(id: unknown, code: number, message: string, status = 200): Response {
  return Response.json({
    jsonrpc: "2.0",
    id: typeof id === "string" || typeof id === "number" ? id : null,
    error: { code, message },
  }, { status, headers: { "Cache-Control": "no-store" } });
}

/** Session-local Streamable HTTP endpoint. The URL is a capability and stays local to the adapter. */
export function startMcpProxy(options: Options): { url: string; close: () => void } {
  const endpoint = new URL(options.endpoint);
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.hash) {
    throw new Error("Invalid MCP endpoint");
  }

  const path = "/" + Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  const stop = new AbortController();
  let inFlight = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    development: false,
    maxRequestBodySize: maxBodyBytes,
    async fetch(request, listener) {
      const local = new URL(request.url);
      if (request.headers.has("origin") ||
          request.headers.get("host") !== `127.0.0.1:${listener.port}` ||
          local.search || !sameBind(path, local.pathname)) return new Response(null, { status: 404 });
      if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
      if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json" ||
          !request.body) return transportError(null, -32600, "Invalid MCP request", 400);
      if (inFlight >= 16) return transportError(null, -32000, "MCP proxy busy", 429);
      listener.timeout(request, 0);
      inFlight++;
      let id: unknown;
      try {
        const text = await new Response(bodyLimit(request.body)).text();
        const message = object(JSON.parse(text));
        id = message?.id;
        if (message?.jsonrpc !== "2.0" || typeof message.method !== "string" ||
            !allowedMethods.has(message.method)) return transportError(id, -32601, "MCP method unavailable");
        const notification = message.method === "notifications/initialized";
        if (notification ? id !== undefined : typeof id !== "number" && typeof id !== "string") {
          return transportError(id, -32600, "Invalid MCP request", 400);
        }

        const headers = new Headers({
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        });
        for (const key of transportHeaders) {
          const value = request.headers.get(key);
          if (value !== null) headers.set(key, value);
        }
        const authorization = await options.authorization();
        if (authorization) headers.set("Authorization", authorization);
        let params = message.params;
        if (message.method === "tools/call") {
          const tool = object(params);
          const args = tool?.arguments === undefined ? {} : object(tool.arguments);
          if (typeof tool?.name !== "string" || !tool.name || !args) {
            return transportError(id, -32602, "Invalid MCP arguments");
          }
          const approvalSignal = AbortSignal.any([stop.signal, request.signal, AbortSignal.timeout(approvalTimeout)]);
          if (!await options.allowTool(tool.name, args, approvalSignal)) return transportError(id, -32000, "MCP tool denied");
          params = { name: tool.name, arguments: args };
        }
        const signal = AbortSignal.any([stop.signal, request.signal, AbortSignal.timeout(requestTimeout)]);
        signal.throwIfAborted();
        const upstream = await (options.fetch ?? fetch)(endpoint, {
          method: "POST", redirect: "error", headers, body: JSON.stringify({ jsonrpc: "2.0", id, method: message.method, params }), signal,
        });
        if (!upstream.ok) {
          await upstream.body?.cancel();
          return transportError(id, -32000, "MCP upstream unavailable", upstream.status === 401 ? 401 : 502);
        }
        const downstreamHeaders = new Headers({ "Cache-Control": "no-store" });
        for (const key of transportHeaders) {
          const value = upstream.headers.get(key);
          if (value !== null) downstreamHeaders.set(key, value);
        }
        if (upstream.status === 202 || upstream.status === 204) {
          await upstream.body?.cancel();
          return new Response(null, { status: upstream.status, headers: downstreamHeaders });
        }
        const contentType = upstream.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
        if (!upstream.body || (contentType !== "application/json" && contentType !== "text/event-stream")) {
          await upstream.body?.cancel();
          return transportError(id, -32000, "Invalid MCP upstream response", 502);
        }
        const reply = await readRpcResponse(upstream.body, contentType, id);
        if (!reply) return transportError(id, -32000, "Invalid MCP upstream response", 502);
        return Response.json(reply, { headers: downstreamHeaders });
      } catch {
        return transportError(id, -32000, "MCP request failed", 502);
      } finally {
        inFlight--;
      }
    },
    error: () => transportError(null, -32000, "MCP request failed", 502),
  });

  return {
    url: `http://127.0.0.1:${server.port}${path}`,
    close() {
      stop.abort();
      void server.stop(true);
    },
  };
}
