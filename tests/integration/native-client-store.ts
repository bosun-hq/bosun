import type { ChatSettingsBridge } from "../../apps/client/src/data/chatSettings";
import type { ServerWebSocket } from "bun";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { ProjectionStore } from "../../apps/client/src/data/record-projection";
import type { ComposerFixture } from "../client-local-store/composer-fixture";

type ResponseBody = { id?: number; value?: unknown; error?: string; type?: string };
type Reply = (message: ResponseBody) => void;

async function withTimeout<T>(value: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([value, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function startHost(dir: string) {
  const path = "/" + crypto.randomUUID();
  const pending = new Map<number, Reply>();
  let socket: ServerWebSocket<unknown> | undefined;
  let resolveReady!: (reply: ResponseBody) => void;
  const ready = new Promise<ResponseBody>(resolve => { resolveReady = resolve; });
  const broker = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      if (new URL(request.url).pathname !== path) return new Response(null, { status: 404 });
      if (!socket && server.upgrade(request)) return;
      return new Response(null, { status: 409 });
    },
    websocket: {
      open(peer) { socket = peer; },
      message(peer, data) {
        if (peer !== socket) return;
        const reply = JSON.parse(String(data)) as ResponseBody;
        if (reply.type === "ready" || reply.type === "startup_error") resolveReady(reply);
        if (reply.id !== undefined) pending.get(reply.id)?.(reply);
      },
      close(peer) {
        if (peer !== socket) return;
        socket = undefined;
        for (const resolve of pending.values()) resolve({ error: "Native store bridge disconnected" });
      },
    },
  });
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    child = Bun.spawn(["nsh", "test", "NativeLiveStore.test.tsx"], {
      cwd: join(import.meta.dir, "../client-local-store"),
      env: { ...process.env, BOSUN_RELEASE_STORAGE: "0", BOSUN_LOCAL_STORE_TEST_DIR: dir,
        BOSUN_LOCAL_STORE_TEST_URL: `ws://127.0.0.1:${broker.port}${path}` },
      stdout: "inherit", stderr: "inherit",
    });
    const startup = await withTimeout(Promise.race([
      ready, child.exited.then(code => ({ error: `Native store runner exited before startup (${code})` })),
    ]), 120_000, "Timed out waiting for native store startup");
    if (startup.error) throw new Error(startup.error);
  } catch (error) {
    child?.kill();
    await child?.exited;
    await broker.stop(true);
    throw error;
  }
  const running = child;
  let id = 0;
  async function call(method: string, args: unknown[]): Promise<unknown> {
    if (!socket) throw new Error("Native store bridge is disconnected");
    const requestId = ++id;
    const response = new Promise<ResponseBody>(resolve => pending.set(requestId, resolve));
    try {
      socket.send(JSON.stringify({ type: "call", id: requestId, method, args }));
      const { value, error } = await withTimeout(response, 3_000, `Native store timed out at ${method}`);
      if (error) throw new Error(error);
      return value;
    } finally {
      pending.delete(requestId);
    }
  }
  async function close(): Promise<void> {
    try {
      socket?.send(JSON.stringify({ type: "close" }));
      const code = await withTimeout(running.exited, 8_000, "Native store runner did not exit");
      if (code !== 0) throw new Error(`Native store runner exited with status ${code}`);
    } finally {
      if (running.exitCode === null) running.kill();
      await running.exited;
      await broker.stop(true);
    }
  }
  return { call, close };
}

function removeCredential(dir: string): void {
  // The debug-only store names its unique credential from the fixture directory.
  const account = `sqlcipher-test-fixture-${basename(dir)}`;
  const command = process.platform === "darwin"
    ? ["/usr/bin/security", "delete-generic-password", "-s", "dev.bosun.dev.host-only", "-a", account]
    : ["secret-tool", "clear", "application", "dev.bosun.dev.host-only", "account", account];
  const result = Bun.spawnSync(command, { stdout: "ignore", stderr: "ignore", timeout: 5_000 });
  const missing = process.platform === "darwin" ? 44 : 1;
  if (result.exitCode !== 0 && result.exitCode !== missing) throw new Error("Could not remove the SQLCipher test credential");
}

/** Drives the same NSH localStore module as LiveApp, against an isolated fixture database. */
export async function openNativeClientStore() {
  if (process.platform !== "darwin" && (process.platform !== "linux" || !Bun.which("secret-tool"))) {
    throw new Error("Native store smoke needs macOS Keychain or Linux Secret Service with secret-tool");
  }
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "bosun-live-store-"));
  let host: Awaited<ReturnType<typeof startHost>> | undefined;
  const removeFixture = async () => {
    try {
      // A new credential can only have been created once the native store acquired this lock.
      if (await Bun.file(join(dir, "initialize.lock")).exists()) removeCredential(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  try {
    host = await startHost(dir);
  } catch (error) {
    await removeFixture();
    throw error;
  }
  const call = (method: string, args: unknown[]) => {
    if (!host) throw new Error("Native store is closed");
    return host.call(method, args);
  };
  const store: ProjectionStore & ChatSettingsBridge = {
    async applyProjection(batch) { await call("applyProjection", [batch]); },
    listThreads: () => call("listThreads", []),
    threadState: (...args) => call("threadState", args),
    timeline: (...args) => call("timeline", args),
    timelineAfter: (...args) => call("timelineAfter", args),
    timelineAround: (...args) => call("timelineAround", args),
    search: (...args) => call("search", args),
    searchThread: (...args) => call("searchThread", args),
    getSetting: (...args) => call("getSetting", args),
    async setSetting(...args) { await call("setSetting", args); },
  };
  return {
    store,
    composer: {
      open: (input: ComposerFixture) => call("openComposer", [input]),
      state: () => call("composerState", []) as Promise<{ draft: string; recoveries: number; synced: boolean; ready: boolean; messages: string[] }>,
      type: (text: string) => call("typeDraft", [text]),
      send: (newer?: string) => call("sendDraft", newer === undefined ? [] : [newer]),
    },
    async reopen() {
      const previous = host;
      host = undefined;
      await previous?.close();
      host = await startHost(dir);
    },
    async verifyCiphertext(marker: string) {
      const database = Bun.file(join(dir, "client.sqlite"));
      if (!await database.exists() || database.size === 0) throw new Error("Native SQLCipher database is missing");
      for (const suffix of ["", "-wal", "-shm", "-journal"]) {
        const file = Bun.file(join(dir, "client.sqlite" + suffix));
        if (!await file.exists()) continue;
        const bytes = Buffer.from(await file.arrayBuffer());
        if (bytes.subarray(0, 16).toString() === "SQLite format 3\0" || bytes.includes(marker)) {
          throw new Error("Plaintext in native SQLCipher fixture files");
        }
      }
    },
    async close() {
      try { await host?.close(); } finally { await removeFixture(); }
    },
  };
}
