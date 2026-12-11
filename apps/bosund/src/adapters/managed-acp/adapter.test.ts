import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGY_DIALECT } from "../agy/dialect.ts";
import { openManagedAcpAdapter } from "./adapter.ts";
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
