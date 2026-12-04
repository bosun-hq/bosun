import { expect, test } from "bun:test";
// Bun has no equivalent for creating and securely removing a temporary directory.
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { RuntimeAdapter } from "../types.ts";
import { openCodexAdapter } from "./index.ts";

const live = process.env.BOSUN_CODEX_LIVE_SMOKE === "1" ? test : test.skip;

live("Codex app-server streams a real turn on a small model", async () => {
  const cwd = await mkdtemp(tmpdir() + "/bosun-codex-smoke-");
  const state = await mkdtemp(tmpdir() + "/bosun-codex-state-");
  let adapter: RuntimeAdapter | undefined;
  try {
    const existingState = process.env.CODEX_HOME ?? process.env.HOME + "/.codex";
    const auth = Bun.file(existingState + "/auth.json");
    if (await auth.exists()) {
      await Bun.write(state + "/auth.json", auth);
      await chmod(state + "/auth.json", 0o600);
    }
    const marker = "bosun-smoke-ok";
    let finalContainsMarker = false;
    let deltaCount = 0;
    adapter = await openCodexAdapter({
      thread: "smoke-thread", runtimeGen: "smoke-generation", cwd, model: "gpt-6-luna", env: { ...process.env, CODEX_HOME: state },
      sink: {
        record(body) {
          if (body.kind === "assistant_message" && String(body.data.text).includes(marker)) finalContainsMarker = true;
        },
        frame() { deltaCount++; },
      },
    });
    const start = await adapter.startRun({ run: "smoke-run", trigger: "user", delivery: "new",
      message: { item: "smoke-message", text: "Reply with exactly " + marker, origin: "user", from: "smoke-fixture" },
    });
    if (!start.ok) throw new Error("Smoke start rejected: " + start.code);
    const abort = AbortSignal.timeout(30_000);
    const timeout = new Promise<never>((_, reject) => abort.addEventListener("abort", () => reject(new Error("Live Codex turn timed out")), { once: true }));
    expect((await Promise.race([start.done, timeout])).status).toBe("completed");
    expect(deltaCount).toBeGreaterThan(0);
    expect(finalContainsMarker).toBe(true);
  } finally {
    await adapter?.close();
    await Promise.all([rm(cwd, { recursive: true, force: true }), rm(state, { recursive: true, force: true })]);
  }
}, 100_000);
