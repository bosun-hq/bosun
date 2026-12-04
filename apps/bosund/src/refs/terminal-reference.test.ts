import { expect, test } from "bun:test";
import { sha256 } from "@bosun/crypto";
import { buildCommand } from "@bosun/identity";
import { b64u, commandDigest, resultCommandId, type RecordBody, type RecordEnvelope } from "@bosun/protocol";
import { fixture, TestClient, until } from "../testing/e2e.ts";
import { MAX_SNAPSHOT_BYTES } from "./index.ts";

function command(output: string, extra: Record<string, unknown> = {}): RecordBody {
  return { item: "itm_command", kind: "command", status: "completed", ts: 1, data: { output, ...extra } };
}

function position(record: RecordEnvelope) {
  return { item: "itm_command", epoch: record.epoch, seq: record.seq };
}

async function readRef(client: TestClient, request: Record<string, unknown>) {
  const { id } = await client.call({ op: "read_ref", ...request });
  const [reply] = client.replies.get(id)!;
  return { id, body: reply!.body };
}

test("captures the selected signed version and serves its immutable snapshot over the private read path", async () => {
  const f = await fixture();
  try {
    const { bosund, store } = await f.bosund();
    const thread = await f.createThread();
    const writer = bosund.threads.get(thread)!.writer;
    const text = "unselected first\r\nfixture output α\r\n\r\nunselected last\n";
    const original = writer.write(command(text, { command: ["fixture-command"], cwd: "/fixture", exitCode: 0 }));
    writer.write(command("newer output"));
    const selection = position(original);
    const { ref } = bosund.captureTerminalReference(thread, { ...selection, range: [2, 3] });
    const { ref: full } = bosund.captureTerminalReference(thread, selection);
    await until(() => f.client.records.get(thread)?.some(({ body }) => body.item === full) === true);

    const snapshot = "fixture output α\r\n";
    const captured = f.client.records.get(thread)!.find(({ body }) => body.item === ref)!;
    expect(captured.body).toMatchObject({ kind: "ref", status: "completed" });
    expect(captured.body.data).toEqual({
      type: "terminal", machine: f.machine.device, uri: `bosun://thread/${thread}/ref/${ref.slice(4)}`,
      contentHash: b64u(sha256(new TextEncoder().encode(snapshot))), snapshot, lines: [2, 3],
      source: { item: selection.item, sourceEpoch: selection.epoch, sourceSeq: selection.seq },
    });
    const [relayRecord] = [...f.relay.store.page(thread, original.epoch, captured.seq - 1, 1)];
    expect(relayRecord?.seq).toBe(captured.seq);
    expect(relayRecord?.envelope).not.toContain("fixture output");
    expect(relayRecord?.envelope).not.toContain(ref);

    const request = { ref };
    const { id, body: result } = await readRef(f.client, request);
    expect(result).toMatchObject({ outcome: "accepted", reference: {
      ref, type: "terminal", source: "snapshot", text: snapshot, lines: [2, 3], capturedAt: captured.body.ts,
    } });
    const sealedReply = store.ledger(f.client.keys.device, id)?.result;
    expect(sealedReply).toBeTruthy();
    expect(sealedReply).not.toContain("fixture output");
    expect((await readRef(f.client, { ref: full })).body).toMatchObject({ reference: { text, source: "snapshot" } });
    expect(await f.client.call({ op: "read_ref", ref: full, range: [5, 5] })).toMatchObject({ outcome: "rejected", reason: "invalid_range" });
    expect((await readRef(f.client, { ref, range: [3, 3] })).body).toMatchObject({ reference: { text: "", lines: [3, 3] } });
    expect(await f.client.call({ op: "read_ref", ref, range: [1, 2] })).toMatchObject({ outcome: "rejected", reason: "invalid_range" });

    const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list);
    await peer.connect();
    try {
      expect(await peer.call({ op: "read_ref", ref })).toMatchObject({ outcome: "rejected", reason: "not_found" });
      const task = "tsk_terminal";
      const attempt = task + ".a1";
      bosund.sendTaskCommand(thread, f.peer.device, { op: "task_spawn", task, attempt, notAfter: Date.now() + 60_000, refs: [ref] });
      await peer.call({ op: "task_ack", task, attempt, state: "accepted" });
      expect((await readRef(peer, request)).body).toMatchObject({ outcome: "accepted", reference: { text: snapshot } });
      expect(await peer.call({ op: "read_ref", ref: full })).toMatchObject({ outcome: "rejected", reason: "not_found" });
    } finally {
      peer.disconnect();
    }
    expect(f.client.alerts).toEqual([]);
    expect(f.logs.join("\n")).not.toContain("fixture output");
  } finally {
    await f.cleanup();
  }
});

test("rejects invalid sources and ranges, captures complete retained lines, and enforces both size budgets before append", async () => {
  const f = await fixture();
  try {
    const { bosund } = await f.bosund();
    const thread = await f.createThread();
    const other = await f.createThread();
    const writer = bosund.threads.get(thread)!.writer;
    const partial = position(writer.write(command("visible\r\npartial", { outputTruncated: true })));
    const checkRejected = (selection: Parameters<typeof bosund.captureTerminalReference>[1], code: string, scope = thread) => {
      const target = bosund.threads.get(scope)!.writer;
      const before = target.headSeq;
      expect(() => bosund.captureTerminalReference(scope, selection)).toThrow(code);
      expect(target.headSeq).toBe(before);
    };
    checkRejected(partial, "unavailable");
    checkRejected({ ...partial, range: [1, 2] }, "invalid_range");
    checkRejected({ ...partial, range: [0, 1] }, "invalid_range");
    checkRejected({ ...partial, epoch: -1 }, "invalid_ref");
    checkRejected({ ...partial, item: "other" }, "not_found");
    checkRejected({ ...partial, seq: 1 }, "not_found");
    checkRejected(partial, "not_found", other);
    const { ref } = bosund.captureTerminalReference(thread, { ...partial, range: [1, 1] });
    expect((await readRef(f.client, { ref })).body).toMatchObject({ reference: { text: "visible", lines: [1, 1] } });

    const running = position(writer.write({ ...command("still running"), status: "running" }));
    checkRejected(running, "unavailable");
    const degraded = position(writer.write(command("writer preview…", { truncated: { originalBytes: 1000, fields: ["output"] } })));
    checkRejected({ ...degraded, range: [1, 1] }, "unavailable");
    const controlText = "a\0b";
    const control = bosund.captureTerminalReference(thread, position(writer.write(command(controlText))));
    expect((await readRef(f.client, control)).body).toMatchObject({ reference: { text: controlText } });
    const boundary = "é".repeat(MAX_SNAPSHOT_BYTES / 2);
    expect(bosund.captureTerminalReference(thread, position(writer.write(command(boundary)))).ref).toMatch(/^ref_/);
    checkRejected(position(writer.write(command(boundary + "a"))), "too_large");
    checkRejected(position(writer.write(command("\u001b".repeat(MAX_SNAPSHOT_BYTES)))), "too_large");
  } finally {
    await f.cleanup();
  }
});

test("signed timeline capture refuses superseded sources, invalid scope and machine callers", async () => {
  const f = await fixture();
  try {
    const { bosund, store } = await f.bosund();
    const thread = await f.createThread();
    const other = await f.createThread();
    const writer = bosund.threads.get(thread)!.writer;
    const first = writer.write(command("wrong version"));
    const latest = writer.write(command("kept\r\npartial", { outputTruncated: true }));
    const request = {
      op: "capture_ref", thread, epoch: latest.epoch, sourceEpoch: latest.epoch, sourceSeq: latest.seq,
      item: "itm_command", type: "terminal", range: [1, 1],
    };
    const before = writer.headSeq;
    for (const [override, reason] of [
      [{ sourceSeq: first.seq }, "not_found"],
      [{ item: "different_item" }, "not_found"],
      [{ thread: other }, "not_found"],
      [{ epoch: latest.epoch + 1 }, "not_found"],
      [{ range: [1, 2] }, "invalid_range"],
      [{ path: "/fixture/secret.txt" }, "invalid_ref"],
      [{ text: "injected text" }, "invalid_ref"],
    ] as const) {
      expect(await f.client.call({ ...request, ...override })).toMatchObject({ outcome: "rejected", reason });
    }
    const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list);
    await peer.connect();
    try {
      expect(await peer.call(request)).toMatchObject({ outcome: "rejected", reason: "not_client" });
      // Simulate a crash after persisting the original rejection and before the relay
      // confirms its queue entry. The redelivery must use the saved sealed result.
      const id = "cmd_capture_rejected_replay";
      const from = f.peer.device;
      const to = f.machine.device;
      const resultId = resultCommandId({ from, to, id });
      const saved = buildCommand({
        list: f.client.list, from: f.machine, to: from, id: resultId,
        body: { op: "command_result", replyTo: id, at: 1, outcome: "rejected", reason: "not_client" },
      });
      store.recordCommand({
        sender: from, id, digest: commandDigest(request), outcome: "rejected:not_client",
        resultId, result: JSON.stringify(saved),
      }, 1);
      expect(store.ledger(from, id)?.resultQueued).toBe(false);
      expect(await peer.call(request, { id })).toMatchObject({ outcome: "rejected", reason: "not_client", at: 1 });
    } finally {
      peer.disconnect();
    }
    expect(writer.headSeq).toBe(before);

    const receipt = await f.client.call(request);
    expect(receipt).toMatchObject({ outcome: "accepted", disposition: "applied", thread });
    expect(receipt.item).toMatch(/^ref_/);
    expect(writer.headSeq).toBe(before + 1);
    const committed = store.ledger(f.client.keys.device, receipt.id)!;
    await bosund.handleCommand({ ...buildCommand({
      list: f.client.list, from: f.client.keys, to: f.machine.device, id: receipt.id, body: request,
    }) });
    expect(writer.headSeq).toBe(before + 1);
    expect(store.ledger(f.client.keys.device, receipt.id)?.resultId).toBe(committed.resultId);
    expect((await readRef(f.client, { ref: receipt.item })).body).toMatchObject({
      reference: { text: "kept", lines: [1, 1] },
    });
  } finally {
    await f.cleanup();
  }
});
