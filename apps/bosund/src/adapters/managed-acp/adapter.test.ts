import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGY_DIALECT } from "../agy/dialect.ts";
import { MANAGED_ACP_IDLE_RELEASE_MS, openManagedAcpAdapter } from "./adapter.ts";
import { ManagedAcpState } from "./state.ts";
import { versionSupport } from "./versions.ts";

test("versionSupport rejects an invalid dialect minimum version explicitly", () => {
  expect(() => versionSupport("1.5.25", "not-a-version")).toThrow("invalid minimum version");
});

test("ManagedAcpAdapter honours dialect.launch.close when config.timing omits close overrides", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bosun-managed-acp-close-"));
  const binary = join(dir, "mock-acp");
  // Answer initialize + session/new, ignore stdin EOF (keep timer alive), and exit immediately on SIGTERM.
  writeFileSync(binary, `#!${process.execPath}
const keepAlive = setInterval(() => {}, 60_000);
process.on("SIGTERM", () => { clearInterval(keepAlive); process.exit(0); });
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  buffer += chunk;
  for (;;) {
    const nl = buffer.indexOf("\\n");
    if (nl < 0) break;
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id,
        result: { protocolVersion: 1, agentInfo: { name: "mock", version: "1.5.25" }, agentCapabilities: { sessionCapabilities: { resume: {} } } },
      }) + "\\n");
    } else if (msg.method === "session/new") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id,
        result: { sessionId: "sess_1", modes: { currentModeId: "default" }, configOptions: [] },
      }) + "\\n");
    }
  }
});
`);
  chmodSync(binary, 0o700);
  const dialect = {
    ...AGY_DIALECT,
    launch: { ...AGY_DIALECT.launch, close: { termAfterMs: 60, killAfterMs: 500 } },
  };
  const state = new ManagedAcpState(dialect, { cacheDirectory: null });
  try {
    const adapter = await openManagedAcpAdapter(dialect, {
      thread: "thr_close",
      cwd: dir,
      runtimeGen: "gen_1",
      binary,
      env: { PATH: "/usr/bin:/bin", HOME: dir },
      state,
      timing: { openMs: 10_000 },
      sink: { record() {}, frame() {} },
    });
    const started = performance.now();
    await adapter.close();
    const elapsed = performance.now() - started;
    // Before the fix, TIMING.termAfterMs (2000ms) overrode dialect.launch.close.termAfterMs (60ms).
    expect(elapsed).toBeLessThan(1_000);
  } finally {
    state.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);

test("unexpected child exit reports exit status and unsubscribes quarantine listener", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bosun-managed-acp-exit-"));
  const binary = join(dir, "exit-acp");
  writeFileSync(binary, `#!${process.execPath}
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  buffer += chunk;
  for (;;) {
    const nl = buffer.indexOf("\\n");
    if (nl < 0) break;
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id,
        result: { protocolVersion: 1, agentInfo: { name: "mock", version: "1.5.25" }, agentCapabilities: { sessionCapabilities: { resume: {} } } },
      }) + "\\n");
    } else if (msg.method === "session/new") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id,
        result: { sessionId: "sess_exit", modes: { currentModeId: "default" }, configOptions: [] },
      }) + "\\n");
      setTimeout(() => process.exit(17), 30);
    }
  }
});
`);
  chmodSync(binary, 0o700);
  const state = new ManagedAcpState(AGY_DIALECT, { cacheDirectory: null });
  const notices: string[] = [];
  let exitInfo: { exitCode: number | null; signalCode: string | null } | undefined;
  try {
    const adapter = await openManagedAcpAdapter(AGY_DIALECT, {
      thread: "thr_exit",
      cwd: dir,
      runtimeGen: "gen_exit",
      binary,
      env: { PATH: "/usr/bin:/bin", HOME: dir },
      state,
      timing: { openMs: 10_000 },
      onProcessExit: info => { exitInfo = info; },
      sink: { record(r) { if (r.kind === "notice") notices.push(String(r.data.code)); }, frame() {} },
    });
    const deadline = Date.now() + 3_000;
    while (!exitInfo && Date.now() < deadline) await Bun.sleep(10);
    expect(adapter.isClosed).toBe(true);
    expect(exitInfo).toEqual({ exitCode: 17, signalCode: null });
    // After an unexpected exit, the adapter must already be unsubscribed from quarantine broadcasts.
    state.quarantine.quarantine("1.5.25", { name: "run_command", kind: "execute" });
    expect(notices).toEqual([]);
  } finally {
    state.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);

test("ManagedAcpAdapter tightens idleReleaseMs to 5 minutes and supports override", async () => {
  expect(MANAGED_ACP_IDLE_RELEASE_MS).toBe(5 * 60_000);
  const dir = mkdtempSync(join(tmpdir(), "bosun-managed-acp-idle-"));
  const binary = join(dir, "idle-acp");
  writeFileSync(binary, `#!${process.execPath}
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  buffer += chunk;
  for (;;) {
    const nl = buffer.indexOf("\\n");
    if (nl < 0) break;
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id,
        result: { protocolVersion: 1, agentInfo: { name: "mock", version: "1.5.25" }, agentCapabilities: { sessionCapabilities: { resume: {} } } },
      }) + "\\n");
    } else if (msg.method === "session/new") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id,
        result: { sessionId: "sess_idle", modes: { currentModeId: "default" }, configOptions: [] },
      }) + "\\n");
    }
  }
});
`);
  chmodSync(binary, 0o700);
  const state = new ManagedAcpState(AGY_DIALECT, { cacheDirectory: null });
  try {
    const adapter = await openManagedAcpAdapter(AGY_DIALECT, {
      thread: "thr_idle",
      cwd: dir,
      runtimeGen: "gen_idle",
      binary,
      env: { PATH: "/usr/bin:/bin", HOME: dir },
      state,
      timing: { openMs: 10_000 },
      sink: { record() {}, frame() {} },
    });
    try {
      expect(adapter.idleReleaseMs).toBe(5 * 60_000);
    } finally {
      await adapter.close();
    }

    const custom = await openManagedAcpAdapter(AGY_DIALECT, {
      thread: "thr_idle_custom",
      cwd: dir,
      runtimeGen: "gen_idle_custom",
      binary,
      env: { PATH: "/usr/bin:/bin", HOME: dir },
      state,
      timing: { openMs: 10_000 },
      idleReleaseMs: 12_345,
      sink: { record() {}, frame() {} },
    });
    try {
      expect(custom.idleReleaseMs).toBe(12_345);
    } finally {
      await custom.close();
    }
  } finally {
    state.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);
