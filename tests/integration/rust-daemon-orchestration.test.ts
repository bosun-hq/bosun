// The orchestration and cross-device scenarios, run against real Rust daemons. Build one first with
// `cargo build` in crates/bosund, or name it in BOSUND_RUST_BIN.
import { afterEach, describe, expect, test } from "bun:test";
import type { RecordBody } from "@bosun/protocol";
import { run } from "./rust-daemon/scripted-codex.ts";
import { hasRustDaemon, twoMachines, until } from "./rust-daemon/harness.ts";

let t: Awaited<ReturnType<typeof twoMachines>>;
afterEach(async () => { await t?.cleanup(); });

describe.skipIf(!hasRustDaemon)("Rust daemon", () => {
  test("a stop during a turn is quick, answers nothing and leaves no agent behind", async () => {
    t = await twoMachines();
    const { source } = t;
    source.start();
    const busy = await source.createThread();
    const asking = await source.createThread("approval_required");
    const claude = [];
    for (const text of ["ASK touch file", "HOLD"]) {
      const thread = await source.createThread("approval_required", { runtime: "claude" });
      await source.send(thread, text);
      claude.push(thread);
    }
    await source.send(busy, run({ background: true }, { hold: "go" }, { say: "finished" }));
    await source.send(asking, run({ approve: "touch file" }, { say: "decided ${decision}" }));
    const waiting = (r: RecordBody) => r.kind === "approval_request" && r.status === "waiting";
    const before = await source.waitFor(asking, waiting, "Codex approval");
    await source.waitFor(claude[0]!, waiting, "Claude approval");
    await until(() => source.events().some(e => e.event === "background") && source.prompts().includes("HOLD"), 5000, "running turns");

    const took = await source.stop();
    console.log(`stopped in ${Math.round(took)} ms`);
    expect(source.decisions()).toEqual([]);
    expect(source.liveAgents()).toEqual([]);
    expect(took).toBeLessThan(3000);

    // The same work is asked again, and an answer given now is the one the agent gets.
    source.release("go");
    source.start();
    const again = await source.waitFor(asking, r => waiting(r) && r.item !== before.item, "approval after the restart");
    expect(await source.decide(asking, again)).toMatchObject({ outcome: "accepted" });
    await source.waitFor(asking, r => r.kind === "assistant_message" && r.data.text === "decided accept", "answer reaches Codex");
    await source.waitFor(busy, r => r.kind === "assistant_message" && r.data.text === "finished", "the running turn is taken up again");
    expect(source.decisions()).toEqual(["accept"]);
    const opened = source.events().filter(e => e.event.startsWith("thread/"));
    expect(opened.map(e => e.event).sort()).toEqual(["thread/resume", "thread/resume", "thread/start", "thread/start"]);
    expect(new Set(opened.map(e => e.thread)).size).toBe(2);
    expect(source.client.latest(asking, r => r.item === before.item)?.status).toBe("cancelled");
    for (const thread of [busy, asking]) {
      await until(() => source.client.items(thread).filter(r => r.kind === "run").every(r => r.status !== "running"), 5000, "runs settled");
      expect(source.client.items(thread).filter(r => r.kind === "error")).toEqual([]);
    }
  }, 90_000);
});
