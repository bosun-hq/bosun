import { expect, test } from "bun:test";
import { join } from "node:path";
import { openCodexAdapter } from "../../apps/bosund/src/adapters/codex/index.ts";
import { fixture } from "../../apps/bosund/src/testing/e2e.ts";

test("a signed scratch parent can answer verified Codex workers without publishing child transcripts", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  try {
    const { store } = await f.bosund({ openAdapter: (_info, config) => openCodexAdapter({
      ...config, approvalPolicy: "untrusted", env: { HOME: f.dir, CODEX_HOME: join(f.dir, "codex-fixture") },
      argv: [process.execPath, join(import.meta.dir, "../../apps/bosund/src/adapters/codex/fake-app-server.ts"),
        "child-transcripts", "approve"],
    }) });
    const parent = await f.createThread("codex", { project: null });
    const scratch = store.thread(parent)!;
    expect(scratch.scratch?.pin).toBeDefined();
    expect(await f.client.call({ op: "send", thread: parent, text: "spawn workers", delivery: "new" }))
      .toMatchObject({ outcome: "accepted" });
    const waiting = (worker: string) => f.client.waitFor(parent, b =>
      b.kind === "approval_request" && b.status === "waiting" && b.data.subagent === worker, worker);
    const a = await waiting("codex:child:worker-a");
    const b = await waiting("codex:child:worker-b");
    expect(a).toMatchObject({
      native: { thread: "worker-a", turn: "child-turn", requestId: "worker-a-approval" },
      data: { scope: ["once"] },
    });
    const approve = { op: "approve", thread: parent, request: a.data.request, bind: a.data.bind,
      decision: "approve_once", scope: "once" };
    expect(await f.client.call({ ...approve, bind: "tampered" })).toMatchObject({ outcome: "rejected", reason: "bind_mismatch" });
    expect(await f.client.call(approve)).toMatchObject({ outcome: "accepted" });
    const receipt = await f.client.waitFor(parent, row => row.item === a.item && row.status === "completed");
    expect(receipt.data.resolution).toMatchObject({ decision: "approve_once", by: f.client.keys.device });
    expect(store.item(parent, b.item)?.status).toBe("waiting");
    // This scenario also emits a stale request and two requests with invalid parent or child IDs.
    expect(store.items(parent, "approval_request")).toHaveLength(2);
    expect(store.threads().map(t => t.thread)).toEqual([parent]);
    for (const worker of [a, b]) {
      const card = store.item(parent, String(worker.data.subagent));
      expect(card?.kind).toBe("subagent");
      expect(card?.data.childThread).toBeUndefined();
    }
    const published = JSON.stringify(f.client.items(parent));
    for (const privateText of [scratch.cwd, scratch.scratch!.token, "child-a-live", "child-b-live"]) {
      expect(published).not.toContain(privateText);
    }
  } finally {
    await f.cleanup();
  }
}, 15_000);
