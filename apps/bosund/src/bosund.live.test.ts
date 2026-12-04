// Opt-in: bosund + in-process relay + the real Claude Code CLI and model (BOSUN_LIVE_CLAUDE=1).
// claude-haiku-5-5 in a fresh temp directory with settingSources: []. Asserts on statuses and files only;
// never prints prompts, model output, paths or account details.
import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { runtimeAdapterFactory } from "./adapters/factory.ts";
import { type Fixture, fixture } from "./testing/e2e.ts";

const LIVE = process.env.BOSUN_LIVE_CLAUDE === "1";
let f: Fixture | undefined;
afterEach(async () => {
  await f?.cleanup();
});

test.skipIf(!LIVE)(
  "live: a Claude thread runs end to end through bosund (stream, signed approval, restart + resume)",
  async () => {
    f = await fixture();
    const cwd = f.project.path; // registered as prj_test
    const factory = runtimeAdapterFactory({ claude: { tools: ["Bash"] } });
    let { bosund, store } = await f.bosund({ openAdapter: factory });
    const thr_live = await f.createThread("claude", { model: "claude-haiku-5-5" });
    const first = await f.client.call({
      op: "send", thread: thr_live, delivery: "new", text: "Use the Bash tool to run exactly: touch marker.txt  Then reply DONE.",
    });
    expect(first).toMatchObject({ outcome: "accepted", disposition: "dispatched" });
    const card = await f.client.waitFor(thr_live, (b) => b.kind === "approval_request" && b.status === "waiting", "approval", 90_000);
    const action = card.data.action as { command?: { shell?: string } };
    const exact = action.command?.shell?.trim() === "touch marker.txt";
    await f.client.call({
      op: "approve", thread: thr_live, request: card.data.request, decision: exact ? "approve_once" : "decline",
      bind: card.data.bind, scope: "once",
    });
    const run1 = await f.client.waitFor(thr_live, (b) => b.kind === "run" && b.run === card.run && b.status !== "running", "run 1 end", 120_000);
    expect(exact).toBe(true);
    expect(run1.status).toBe("completed");
    expect(existsSync(join(cwd, "marker.txt"))).toBe(true);
    expect(f.client.frames.get(thr_live)!.some((x) => x.kind === "delta")).toBe(true);

    // Restart bosund: the next run resumes the same Claude session.
    await bosund.stop();
    store.close();
    ({ bosund, store } = await f.bosund({ openAdapter: factory }));
    await f.client.call({ op: "send", thread: thr_live, delivery: "new", text: "Which file did you create? Reply with just its name." });
    const run2 = await f.client.waitFor(
      thr_live, (b) => b.kind === "run" && b.run !== card.run && b.status !== "running", "run 2 end", 120_000,
    );
    expect(run2.status).toBe("completed");
    const reply = f.client.items(thr_live).filter((b) => b.kind === "assistant_message" && b.run === run2.run).at(-1);
    expect(String(reply?.data.text ?? "")).toContain("marker");
    expect(f.client.alerts).toEqual([]);
    console.log(JSON.stringify({ records: f.client.cursors.get(thr_live)!.lastAppliedSeq, frames: f.client.frames.get(thr_live)!.length }));
  },
  300_000,
);
