import { constants, closeSync, fstatSync, mkdtempSync, openSync, readFileSync, realpathSync,
  rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnProject } from "../../project-spawn.ts";

import { object, type JsonObject } from "./rpc.ts";
import { LIST_ROOT, MAX_READ_RESULT, projectEntryIdentity, projectRead, READ_ERROR, READ_TEXT, readArguments,
  type ProjectReadDeny } from "./project-read-worker.ts";
import type { ProjectReadRoot } from "../types.ts";

export const PROJECT_READ_BRIDGE = "__codex-project-read-mcp";
export const PROJECT_READ_WORKER = "__codex-project-read-worker";
export const PROJECT_READ_INSTRUCTIONS = "Prefer read_project_text and list_project_root for project reads. Use them only when listed among your tools.";
const MAX_MESSAGE = 64 * 1024;
const TIMEOUT = 4_000;
const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const tools = [
  { name: READ_TEXT, description: "Read bounded UTF-8 text from one relative path in this project.",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false },
    annotations },
  { name: LIST_ROOT, description: "List the project root's readable regular files and directories.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }, annotations },
];

export interface ProjectReadCall {
  thread: string;
  turn: string;
  call: string;
  tool: string;
  args: JsonObject;
}

type Permit = { root: ProjectReadRoot; active(): boolean };

function binary(path: unknown) {
  if (typeof path !== "string" || !isAbsolute(path)) return;
  try {
    const canonical = realpathSync(path);
    const stat = statSync(canonical, { bigint: true });
    if (!stat.isFile() || !(stat.mode & 0o111n) || (stat.mode & 0o6022n) ||
        (stat.uid !== 0n && stat.uid !== BigInt(process.getuid!()))) return;
    return { path: canonical, identity: [stat.dev, stat.ino, stat.ctimeNs].join(":") };
  } catch {
    return;
  }
}

function entry(executable: string, command: string): [string, ...string[]] {
  return import.meta.path.startsWith("/$bunfs/")
    ? [executable, command]
    : [executable, "--no-env-file", "--config=/dev/null", join(import.meta.dir, "../../cli.ts"), command];
}

export function nativeReadState(metadata: unknown, launcher: string, root: string) {
  const meta = object(metadata);
  const state = object(meta?.["codex/sandbox-state"]);
  const locator = object(meta?.["codex/sandbox-launcher"]);
  // The profile and its paths are Codex-owned opaque launch inputs. Never
  // reconstruct the state from the profile name or reload it from disk.
  const profile = object(state?.permissionProfile);
  const filesystem = object(profile?.file_system);
  if (!state || profile?.type !== "managed" || filesystem?.type !== "restricted" ||
      !Array.isArray(filesystem.entries) ||
      binary(locator?.codexExecutable)?.path !== launcher ||
      typeof state.sandboxCwd !== "string" || state.useMxc !== false) return;
  try {
    if (fileURLToPath(state.sandboxCwd) !== root) return;
    const denies: ProjectReadDeny[] = [];
    for (const entry of filesystem.entries) {
      const rule = object(entry);
      if (!rule || !["read", "write", "deny"].includes(String(rule.access))) return;
      if (rule.access !== "deny") continue;
      const target = object(rule.path);
      if (target?.type !== "path" || typeof target.path !== "string") return;
      const path = target.path.startsWith("file:") ? fileURLToPath(target.path) : target.path;
      // Seatbelt has independent platform read allowances. Only admit deny
      // entries we can enforce independently on the descriptor path.
      if (!isAbsolute(path) || resolve(path) !== path || realpathSync(path) !== path) return;
      denies.push({ path, identity: projectEntryIdentity(statSync(path, { bigint: true })) });
    }
    return { state, denies };
  } catch {
    return;
  }
}

function boundCall(value: unknown) {
  const body = object(value);
  const meta = object(body?.meta);
  const turnMeta = object(meta?.["x-codex-turn-metadata"]);
  const args = object(body?.args);
  if (!body || !meta || !args || typeof body.tool !== "string" || !readArguments(body.tool, args) ||
      typeof meta.threadId !== "string" || typeof meta.callId !== "string" ||
      typeof turnMeta?.turn_id !== "string" || meta.callId.length > 256) return;
  return { call: { thread: meta.threadId, turn: turnMeta.turn_id, call: meta.callId, tool: body.tool, args }, meta };
}

async function limitedText(stream: ReadableStream<Uint8Array>, max: number, signal?: AbortSignal): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let total = 0;
  let text = "";
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    for (;;) {
      if (signal?.aborted) throw new Error(READ_ERROR);
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      total += value.byteLength;
      if (total > max) throw new Error(READ_ERROR);
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    abort();
  }
}

async function runWorker(launcher: string, worker: readonly string[], dir: string,
  authority: NonNullable<ReturnType<typeof nativeReadState>>, permit: Permit, call: ProjectReadCall, signal: AbortSignal) {
  const child = spawnProject({ cmd: [launcher, "sandbox", "-c", "shell_environment_policy.inherit=none",
    "-c", 'shell_environment_policy.include_only=["PATH"]', "--sandbox-state-json", JSON.stringify(authority.state),
    "--sandbox-state-disable-network", "--", ...worker],
    cwd: permit.root.path,
    env: { HOME: dir, CODEX_HOME: dir, PATH: "/usr/bin:/bin" },
    stdin: new Blob([JSON.stringify({ root: permit.root, tool: call.tool, args: call.args, denies: authority.denies })]),
    stdout: "pipe", stderr: "ignore", detached: true,
  });
  let exited = false;
  void child.exited.then(() => { exited = true; }, () => { exited = true; });
  const abort = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT)]);
  const stop = () => {
    // The CLI launches the sandboxed worker as a child. Kill the owned group.
    if (!exited) {
      try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
    }
  };
  const cancelled = new Promise<undefined>(resolve => {
    abort.addEventListener("abort", () => resolve(undefined), { once: true });
    if (abort.aborted) resolve(undefined);
  });
  const result = async () => {
    const textPromise = limitedText(child.stdout, MAX_READ_RESULT, abort);
    void textPromise.catch(() => {});
    await child.launched;
    const text = await textPromise;
    if (await child.exited === 0 && permit.active() && !abort.aborted &&
        authority.denies.every(({ path, identity }) => realpathSync(path) === path &&
          projectEntryIdentity(statSync(path, { bigint: true })) === identity)) return text;
  };
  try {
    return await Promise.race([result(), cancelled]);
  } finally {
    stop();
  }
}

export function serveProjectRead(executable: string, cwd: string, admit: (call: ProjectReadCall) => Promise<Permit | undefined>) {
  const launcher = binary(executable);
  const worker = binary(process.execPath);
  if (!launcher || !worker) return;
  const name = "bosun_project_read_" + crypto.randomUUID().replaceAll("-", "");
  let bridge = startBridge(launcher, worker, cwd, admit);
  let closed = false;
  return {
    name,
    get config() { return bridge.config; },
    // A fresh stdio child cannot consume the previous child's one-use credential.
    // Retire the old socket and keep the original executable identities and authority.
    renew() {
      if (closed) throw new Error(READ_ERROR);
      bridge.close();
      if (binary(launcher.path)?.identity !== launcher.identity || binary(worker.path)?.identity !== worker.identity) {
        throw new Error(READ_ERROR);
      }
      bridge = startBridge(launcher, worker, cwd, admit);
      return bridge.config;
    },
    close() { closed = true; bridge.close(); },
  };
}

type ProjectBinary = NonNullable<ReturnType<typeof binary>>;

function startBridge(launcher: ProjectBinary, worker: ProjectBinary, cwd: string,
  admit: (call: ProjectReadCall) => Promise<Permit | undefined>) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "bosun-project-read-"));
  const credential = join(dir, "bridge");
  const socket = join(dir, "s");
  const token = crypto.randomUUID();
  let live = true;
  let server: Bun.Server<undefined> | undefined;
  const close = () => {
    if (!live) return;
    live = false;
    void server?.stop(true);
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Closed bridge has no authority. */ }
  };
  try {
    server = Bun.serve({
      unix: socket, maxRequestBodySize: MAX_MESSAGE,
      async fetch(req) {
        if (!live || req.method !== "POST" || req.headers.has("Origin") || req.headers.get("Authorization") !== "Bearer " + token) {
          return new Response(null, { status: 404 });
        }
        try {
          const input = boundCall(await req.json());
          if (!input || !live || req.signal.aborted) return new Response(null, { status: 403 });
          const permit = await admit(input.call);
          const state = permit && nativeReadState(input.meta, launcher.path, permit.root.path);
          if (!permit || !state || !live || req.signal.aborted || !permit.active() || binary(launcher.path)?.identity !== launcher.identity ||
              binary(worker.path)?.identity !== worker.identity) return new Response(null, { status: 403 });
          const text = await runWorker(launcher.path, entry(worker.path, PROJECT_READ_WORKER), dir, state, permit, input.call, req.signal);
          return text === undefined || !live || !permit.active()
            ? new Response(null, { status: 403 }) : new Response(text);
        } catch {
          return new Response(null, { status: 403 });
        }
      },
    });
    // Only the registered stdio child reads and consumes this owner-only file.
    writeFileSync(credential, JSON.stringify({ socket, token }), { flag: "wx", mode: 0o600 });
    const [command, ...args] = entry(worker.path, PROJECT_READ_BRIDGE);
    return { config: { command, args: [...args, credential], cwd, tool_timeout_sec: 10 }, close };
  } catch (error) {
    close();
    throw error;
  }
}

function takeCredential(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid!() || stat.nlink !== 1 || (stat.mode & 0o077) ||
        stat.size > 512) throw new Error(READ_ERROR);
    const credential = object(JSON.parse(readFileSync(fd, "utf8")));
    unlinkSync(path);
    if (credential?.socket !== join(dirname(path), "s") ||
        typeof credential.token !== "string" || credential.token.length !== 36) throw new Error(READ_ERROR);
    return { socket: credential.socket, token: credential.token };
  } finally {
    closeSync(fd);
  }
}

export async function runProjectReadBridge(path: string) {
  try {
    const { socket, token } = takeCredential(path);
    const { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
    const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
    const { ListToolsRequestSchema, CallToolRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
    const server = new Server({ name: "bosun-project-read", version: "1" }, {
      capabilities: { tools: {}, experimental: { "codex/sandbox-state": {} } },
    });
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      try {
        const args = params.arguments ?? {};
        if (!readArguments(params.name, args)) throw new Error(READ_ERROR);
        const response = await fetch("http://localhost/", {
          unix: socket, method: "POST", redirect: "error", signal: AbortSignal.timeout(TIMEOUT + 1000),
          headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
          body: JSON.stringify({ tool: params.name, args, meta: params._meta }),
        });
        if (!response.ok || !response.body) throw new Error(READ_ERROR);
        return { content: [{ type: "text", text: await limitedText(response.body, MAX_READ_RESULT) }] };
      } catch {
        return { content: [{ type: "text", text: READ_ERROR }], isError: true };
      }
    });
    await server.connect(new StdioServerTransport());
  } catch {
    return 1;
  }
  return 0;
}

export async function runProjectReadWorker() {
  try {
    const input = object(JSON.parse(await limitedText(Bun.stdin.stream(), MAX_MESSAGE)));
    const root = object(input?.root);
    if (typeof root?.path !== "string" || typeof root.dev !== "string" || typeof root.ino !== "string") return 1;
    const denies = input?.denies;
    if (!Array.isArray(denies) || !denies.every((entry: unknown): entry is ProjectReadDeny => {
      const deny = object(entry);
      return typeof deny?.path === "string" && isAbsolute(deny.path) && typeof deny.identity === "string";
    })) return 1;
    await Bun.write(Bun.stdout, projectRead({ path: root.path, dev: root.dev, ino: root.ino }, input?.tool, input?.args, denies));
    return 0;
  } catch {
    return 1;
  }
}
