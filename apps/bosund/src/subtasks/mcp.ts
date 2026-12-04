import { commandDigest } from "@bosun/protocol";
import { hasOnly, toolResult } from "../secrets/tools.ts";
import { TASK_MCP_NAME, TASK_RESULT_TOOL, taskToolCatalog, type TaskResultSchema, type TaskToolError } from "./tools.ts";

export interface TaskMcpHttp {
  url: string;
  headers: { Authorization: string };
  catalogId?: string;
  isOpen?(): boolean;
  checkCatalog?(): Promise<boolean>;
}

export interface TaskMcp {
  call(name: string, args: unknown, id: string | number, signal: AbortSignal): Promise<ReturnType<typeof toolResult>>;
  /** Verified schema of this native session's own child attempt. */
  resultSchema?: TaskResultSchema;
  receipt?(run: string, receipt: string): void;
  /** End task authority as soon as the adapter sees native turn completion. */
  turnEnded?(run: string): void;
  http?: TaskMcpHttp;
}

/** Extract an exact opaque block emitted by this broker, never a substring of result text. */
export function taskResultReceipt(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const match = value.length === 2 && value[1]?.type === "text" && typeof value[1].text === "string"
    ? /^bosun-result-receipt:([a-f0-9-]{36})$/.exec(value[1].text) : null;
  return match?.[1];
}

const TASK_UUID = /^tsk_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CLIENT_KEY = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_SPAWN_PEERS = 32;
const SPAWN_STATES = new Set(["requested", "blocked", "blocked_failed", "queued", "not_started"]);

function spawnReplyBody(value: unknown, isError: boolean, maxLength = 256): unknown {
  const reply = value as { isError?: unknown; content?: unknown } | null;
  // Codex projects the outcome onto the terminal item status and omits this
  // MCP field. An explicit flag must still agree with that status.
  if (!reply || (reply.isError !== undefined && reply.isError !== isError) ||
      !Array.isArray(reply.content) || reply.content.length !== 1) return;
  const block = reply.content[0];
  if (block?.type !== "text" || typeof block.text !== "string" || block.text.length > maxLength) return;
  try { return JSON.parse(block.text); } catch { return; }
}

function parseSpawnSummary(summary: unknown, allowClientKey = false) {
  const allowed = allowClientKey
    ? ["task", "attempt", "state", "peers", "clientKey"]
    : ["task", "attempt", "state", "peers"];
  if (!hasOnly(summary, allowed)) return null;
  const { task, attempt, state, peers, clientKey } = summary;
  if (typeof task !== "string" || !TASK_UUID.test(task) || attempt !== task + ".a1" ||
      typeof state !== "string" || !SPAWN_STATES.has(state)) return null;
  let cleanPeers: string[] | undefined;
  if (peers !== undefined) {
    if (!Array.isArray(peers) || peers.length === 0 || peers.length > MAX_SPAWN_PEERS) return null;
    const seen = new Set<string>();
    cleanPeers = [];
    for (const peer of peers) {
      if (typeof peer !== "string" || !TASK_UUID.test(peer) || peer === task || seen.has(peer)) return null;
      seen.add(peer);
      cleanPeers.push(peer);
    }
  }
  if (clientKey !== undefined && (!allowClientKey || typeof clientKey !== "string" || !CLIENT_KEY.test(clientKey))) {
    return null;
  }
  return {
    task, attempt, state,
    ...(cleanPeers && { peers: cleanPeers }),
    ...(typeof clientKey === "string" && { clientKey }),
  };
}

/** Rebuild the spawn response from the broker's bounded first-attempt summary. */
export function taskSpawnResult(value: unknown): ReturnType<typeof toolResult> | null {
  const summary = parseSpawnSummary(spawnReplyBody(value, false, 4096), false);
  return summary ? toolResult(JSON.stringify(summary)) : null;
}

/** Rebuild the batch spawn response from the broker's bounded first-attempt summaries. */
export function taskSpawnBatchResult(value: unknown): ReturnType<typeof toolResult> | null {
  const body = spawnReplyBody(value, false, 65_536);
  if (!hasOnly(body, ["tasks"]) || !Array.isArray(body.tasks) || body.tasks.length === 0 || body.tasks.length > 32) {
    return null;
  }
  const tasks = [];
  for (const entry of body.tasks) {
    const parsed = parseSpawnSummary(entry, true);
    if (!parsed) return null;
    tasks.push(parsed);
  }
  return toolResult(JSON.stringify({ tasks }));
}

const spawnFailureMessages = {
  invalid: "The task request is invalid. Check the spawn_task arguments.",
  read_only: "Read-only threads cannot delegate tasks.",
  unknown_target: "The selected target machine is unavailable. Refresh the target list.",
  unknown_project: "The selected project is unavailable on the target machine.",
  unknown_task: "A referenced task is unavailable in this thread.",
  runtime_unavailable: "The selected runtime or model is unavailable on the target machine.",
  unsupported_target: "The target does not support the requested task options.",
  child_spawn_denied: "Child tasks cannot delegate further tasks.",
  breaker_open: "Task dispatch is temporarily paused after repeated failures.",
  queue_full: "The task queue is full.",
  busy: "The task broker is busy. Try again when the current operation finishes.",
  not_a_repo: "A worktree task requires a Git checkout with a commit.",
  invalid_base: "The requested Git base could not be used for the worktree.",
  invalid_schema: "Child result schema is invalid. Use a JSON Schema object or boolean in returns.",
  closed: "The task session has ended.",
  policy_rejected: "The target machine's policy rejected delegation.",
  dependency_invalid: "The task dependencies are invalid or unavailable in this thread.",
  dependency_cycle: "The task dependency graph contains a cycle.",
  peer_denied: "Peer messaging is not authorized for this recipient.",
  stale_attempt: "This task attempt has been superseded and cannot perform this action.",
  too_large: "The task request exceeds the size limit.",
  declined: "Task delegation was declined or cancelled.",
} satisfies Partial<Record<TaskToolError["code"], string>>;

export function taskSpawnFailureMessage(code: keyof typeof spawnFailureMessages): string {
  return spawnFailureMessages[code];
}

/** Call only for a failed spawn completion. Rebuild the diagnostic from an allowlisted broker error code. */
export function taskSpawnFailure(value: unknown): string | undefined {
  const body = spawnReplyBody(value, true);
  if (!hasOnly(body, ["error"]) || typeof body.error !== "string" || !Object.hasOwn(spawnFailureMessages, body.error)) return;
  return taskSpawnFailureMessage(body.error as keyof typeof spawnFailureMessages);
}

const unavailable = () => toolResult(JSON.stringify({ error: "declined" }), true);
const versions = ["2025-11-25", "2025-06-18", "2025-03-26"];

/** One capability per native session. Claude uses its in-process SDK transport instead. */
export function serveTaskMcp(call: TaskMcp["call"], resultSchema?: TaskResultSchema) {
  const tools = taskToolCatalog(resultSchema);
  const catalogId = crypto.randomUUID();
  const authorization = "Bearer " + crypto.randomUUID() + crypto.randomUUID();
  const closed = new AbortController();
  const live = new Map<string, {
    abort: AbortController;
    digest: string;
    result: ReturnType<TaskMcp["call"]>;
  }>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: 1024 * 1024,
    async fetch(req, srv) {
      const origin = req.headers.get("Origin");
      if (req.headers.get("Host") !== srv.url.host || (origin !== null && origin !== srv.url.origin)) {
        return new Response(null, { status: 403 });
      }
      if (new URL(req.url).pathname !== "/mcp" || req.headers.get("Authorization") !== authorization) {
        return new Response(null, { status: 404 });
      }
      if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
      const wire = await req.text().catch(() => "");
      let message: unknown;
      try { message = JSON.parse(wire); } catch { return new Response(null, { status: 400 }); }
      if (!hasOnly(message, ["jsonrpc", "id", "method", "params"]) || message.jsonrpc !== "2.0") {
        return new Response(null, { status: 400 });
      }
      const { id, method, params } = message;
      if (id === undefined) {
        if (method === "notifications/cancelled" && hasOnly(params, ["requestId", "reason"])) {
          live.get(JSON.stringify(params.requestId))?.abort.abort();
        }
        return new Response(null, { status: 202 });
      }
      if (typeof id !== "string" && typeof id !== "number") return new Response(null, { status: 400 });
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
      switch (method) {
        case "initialize": {
          const version = (params as { protocolVersion?: string } | null)?.protocolVersion;
          return reply({
            protocolVersion: version && versions.includes(version) ? version : versions[0],
            capabilities: { tools: {} }, serverInfo: { name: TASK_MCP_NAME, version: "0.1.0" },
          });
        }
        case "ping": return reply({});
        case "tools/list": return reply({ tools, _meta: { bosunEndpoint: catalogId } });
        case "tools/call": {
          if (!hasOnly(params, ["name", "arguments", "_meta"]) || typeof params.name !== "string") return reply(unavailable());
          if (params.name === TASK_RESULT_TOOL && resultSchema === undefined) {
            return reply(toolResult(JSON.stringify({ error: "invalid" }), true));
          }
          const key = JSON.stringify(id);
          srv.timeout(req, 0);
          // Body size is bounded before this handler. These inputs may
          // contain arbitrarily deep JSON until the broker validates them.
          const digest = params.name === "spawn_task" || params.name === "spawn_tasks" || params.name === TASK_RESULT_TOOL
            ? new Bun.CryptoHasher("sha256").update(wire).digest("base64url")
            : commandDigest({ name: params.name, args: params.arguments ?? {} });
          const existing = live.get(key);
          if (existing) return reply(existing.digest === digest ? await existing.result : unavailable());
          if (live.size >= 32) return reply(unavailable());
          const abort = new AbortController();
          const result = Promise.resolve().then(() =>
            call(params.name as string, params.arguments ?? {}, id, AbortSignal.any([req.signal, abort.signal])),
          ).catch(unavailable);
          live.set(key, { abort, digest, result });
          try {
            return reply(await result);
          } catch {
            return reply(unavailable());
          } finally {
            live.delete(key);
          }
        }
        default: return Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
      }
    },
  });
  const url = new URL("/mcp", server.url).href;
  return {
    http: {
      url, headers: { Authorization: authorization }, catalogId,
      isOpen: () => !closed.signal.aborted,
      // Ask the owned listener for its catalog without invoking any tool.
      async checkCatalog() {
        if (closed.signal.aborted) return false;
        try {
          const id = crypto.randomUUID();
          const response = await fetch(url, {
            method: "POST", redirect: "error", proxy: false,
            headers: { Authorization: authorization, "Content-Type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/list" }),
            signal: AbortSignal.any([closed.signal, AbortSignal.timeout(1500)]),
          });
          if (!response.ok) return false;
          const frame = await response.json() as { jsonrpc?: unknown; id?: unknown;
            result?: { _meta?: { bosunEndpoint?: unknown } } } | null;
          return !closed.signal.aborted && frame?.jsonrpc === "2.0" && frame.id === id &&
            frame.result?._meta?.bosunEndpoint === catalogId;
        } catch {
          return false;
        }
      },
    },
    close: () => {
      closed.abort();
      for (const { abort } of live.values()) abort.abort();
      return server.stop(true);
    },
  };
}
