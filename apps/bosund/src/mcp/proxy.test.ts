import { afterEach, expect, test } from "bun:test";
import { startMcpProxy } from "./proxy.ts";

let proxy: ReturnType<typeof startMcpProxy>;
afterEach(() => proxy?.close());

const endpoint = "https://registered.example/mcp";

function call(method: string, params?: unknown) {
  return fetch(proxy.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer wrong" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

test("proxy applies policy to each invocation and injects credentials only at the fixed HTTPS endpoint", async () => {
  const requests: unknown[] = [];
  let allowed = true;
  proxy = startMcpProxy({
    endpoint,
    authorization: async () => "Bearer fixture",
    allowTool(name, args) {
      expect(name).toBe("read");
      expect(args).toEqual({ file: "fixture" });
      return allowed;
    },
    fetch: async (url, options) => {
      expect(String(url)).toBe(endpoint);
      expect(options?.redirect).toBe("error");
      expect(new Headers(options?.headers).get("Authorization")).toBe("Bearer fixture");
      const body = JSON.parse(String(options?.body));
      requests.push(body);
      return Response.json({ jsonrpc: "2.0", id: 1, result: {} }, {
        headers: { "Set-Cookie": "fixture=discarded" },
      });
    },
  });
  const response = await call("tools/call", { name: "read", arguments: { file: "fixture" }, _meta: { secret: "ignored" } });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ result: {} });
  expect(response.headers.has("set-cookie")).toBe(false);
  expect(requests).toEqual([{
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read", arguments: { file: "fixture" } },
  }]);

  allowed = false;
  expect(await (await call("tools/call", { name: "read", arguments: { file: "fixture" } })).json())
    .toMatchObject({ error: { message: "MCP tool denied" } });
  expect(await (await call("resources/read")).json()).toMatchObject({ error: { code: -32601 } });
  expect(requests).toHaveLength(1);
});

test("proxy rejects cross-origin callers and strips server-initiated SSE messages", async () => {
  proxy = startMcpProxy({
    endpoint,
    authorization: async () => undefined,
    allowTool: () => false,
    fetch: async () => new Response(
      'data: {"jsonrpc":"2.0","id":1,"method":"sampling/createMessage"}\n\n' +
      'data: {"jsonrpc":"2.0","id":1,"result":{"tools":[]}}\n\n',
      { headers: { "Content-Type": "text/event-stream" } },
    ),
  });
  expect((await fetch(proxy.url, { headers: { Origin: "https://other.example" } })).status).toBe(404);
  expect(await (await call("tools/list")).json()).toEqual({ jsonrpc: "2.0", id: 1, result: { tools: [] } });
});
