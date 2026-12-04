import { ed25519Sign, recordSigningHash } from "@bosun/crypto";
import { expect, test } from "bun:test";
import { b64u, fromB64u, genesisHash, headerOf, type RecordBody } from "@bosun/protocol";
import { createHarness } from "./harness.ts";

function message(text: string): RecordBody {
  return { item: "itm_test", kind: "assistant_message", status: "completed", ts: 100, data: { text } };
}

test("streams concurrent adapter runs from two online bosunds", () => {
  const { first, second, client, drain, relay, wire } = createHarness();
  client.connect();
  drain();

  while (first.next()) {
    expect(second.next()).toBe(true);
    drain();
  }
  expect(second.next()).toBe(false);

  for (const { thread } of [first, second]) {
    const records = client.records(thread);
    expect(records.map(record => record.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(records.map(({ body }) => [body.kind, body.status])).toEqual([
      ["user_message", "completed"], ["run", "running"], ["assistant_message", "completed"],
      ["approval_request", "waiting"], ["approval_request", "completed"],
      ["command", "completed"], ["run", "completed"],
    ]);
    expect(records[1]?.body.data.thread).toBe(thread);
    expect(records[2]?.body.data.text).toBe("Let me check.");
    for (const stored of relay.records(thread)) {
      expect(Object.keys(stored).sort()).toEqual(
        ["author", "ct", "epoch", "key", "nonce", "prev", "seq", "sig", "t", "thread", "v"],
      );
    }
  }
  const text = wire.traffic.map(frame => frame.text).join("\n");
  for (const marker of ['"text":"hello"', "Let me check.", '"assistant_message"', '"approve_once"']) {
    expect(text.includes(marker)).toBe(false);
    for (const { thread } of [first, second]) {
      const decoder = new TextDecoder();
      expect(relay.records(thread).some(record => decoder.decode(fromB64u(record.ct)).includes(marker))).toBe(false);
    }
  }
  expect(client.alerts).toEqual([]);
});

test("reconnects from each thread's last applied sequence and resumes live delivery", () => {
  const { first, second, client, drain, relay } = createHarness();
  client.connect();
  first.next();
  drain();
  client.disconnect();
  expect(relay.subscriberCount(first.thread)).toBe(0);
  expect(relay.subscriberCount(second.thread)).toBe(0);

  first.next();
  second.next();
  drain();
  expect(client.records(first.thread).map(record => record.seq)).toEqual([1]);
  expect(client.records(second.thread)).toEqual([]);

  client.connect();
  drain();
  expect(relay.subscriptions.slice(-2).map(({ thread, after }) => [thread, after])).toEqual([
    [first.thread, 1], [second.thread, 0],
  ]);
  expect(client.records(first.thread).map(record => record.seq)).toEqual([1, 2]);
  expect(client.records(second.thread).map(record => record.seq)).toEqual([1]);
  first.next();
  drain();
  expect(client.records(first.thread).map(record => record.seq)).toEqual([1, 2, 3]);
  expect(client.alerts).toEqual([]);
});

test("recovers a dropped live record and applies later records only once", () => {
  const { first, client, drain, relay } = createHarness();
  client.connect();
  first.next();
  drain();

  first.next();
  drain(frame => frame.to === "client" ? null : frame.text);
  first.next();
  drain();

  expect(relay.subscriptions.at(-1)).toMatchObject({ thread: first.thread, after: 1 });
  expect(client.records(first.thread).map(record => record.seq)).toEqual([1, 2, 3]);
  expect(client.alerts).toEqual([]);
});

test("rejects a competing append at the same sequence and preserves the winning head", () => {
  const { first, client, drain, relay } = createHarness();
  client.connect();
  drain();
  const winner = first.prepare(message("winner"));
  const conflict = first.prepare(message("conflict"));
  first.publish(winner.envelope);
  first.publish(conflict.envelope);
  drain();

  expect(first.results).toMatchObject([
    { t: "appended", seq: 1 },
    { t: "rejected", code: "seq_conflict" },
  ]);
  expect(relay.records(first.thread)).toEqual([winner.envelope]);
  first.next();
  drain();
  expect(client.records(first.thread).map(record => record.seq)).toEqual([1, 2]);
  expect(client.records(first.thread)[0]?.body.data.text).toBe("winner");
  expect(client.alerts).toEqual([]);
});

test("alerts on a signed record from the wrong chain and recovers by replay", () => {
  const { first, client, drain, relay } = createHarness();
  client.connect();
  first.next();
  drain();

  const divergent = first.prepare(message("divergent"), genesisHash());
  first.publish(divergent.envelope);
  drain();
  expect(first.results.at(-1)).toMatchObject({ t: "rejected", code: "prev_mismatch" });
  expect(relay.records(first.thread)).toHaveLength(1);

  first.next();
  let altered = false;
  drain(frame => {
    if (!altered && frame.to === "client") {
      altered = true;
      return JSON.stringify(divergent.envelope);
    }
    return frame.text;
  });
  expect(altered).toBe(true);
  expect(client.alerts).toEqual([{ thread: first.thread, seq: 2, kind: "chain_break" }]);
  expect(relay.subscriptions.at(-1)).toMatchObject({ thread: first.thread, after: 0 });
  const records = client.records(first.thread);
  expect(records.map(record => record.seq)).toEqual([1, 2]);
  expect(records[1]?.body.kind).toBe("run");
});

test("the relay drives successive pages before handing off to live delivery", () => {
  const { first, client, drain, relay, wire } = createHarness({ pageSize: 1 });
  for (let i = 0; i < 3; i++) {
    first.next();
    drain();
  }
  client.connect();
  let appendedDuringCatchup = false;
  drain(frame => {
    const raw = JSON.parse(frame.text);
    if (!appendedDuringCatchup && frame.to === "client" && raw.t === "page_end" && raw.more) {
      appendedDuringCatchup = true;
      first.next();
    }
    return frame.text;
  });
  expect(appendedDuringCatchup).toBe(true);
  expect(client.records(first.thread).map(record => record.seq)).toEqual([1, 2, 3, 4]);
  expect(relay.subscriptions.filter(sub => sub.thread === first.thread)).toHaveLength(1);
  const finalPage = client.pages.filter(page => page.thread === first.thread).at(-1);
  expect(finalPage).toMatchObject({ after: 3, more: false, head: { epoch: 0, seq: 4, hash: expect.any(String) } });
  expect(wire.traffic.map(frame => JSON.parse(frame.text)).filter(raw => raw.t === "mailbox_end")).toHaveLength(3);
  first.next();
  drain();
  expect(client.records(first.thread).map(record => record.seq)).toEqual([1, 2, 3, 4, 5]);
  expect(client.alerts).toEqual([]);
});

test("a reconnect traverses a closed epoch and verifies the next snapshot", () => {
  const { first, client, relay, drain } = createHarness({ pageSize: 1 });
  client.connect();
  first.next();
  drain();
  client.disconnect();
  first.next();
  drain();
  first.publish(first.snapshot());
  drain();
  first.next();
  drain();

  client.connect();
  drain();
  expect(relay.subscriptions.filter(sub => sub.thread === first.thread).at(-1)).toMatchObject({ epoch: 0, after: 1 });
  expect(client.records(first.thread).map(({ seq, body }) => [seq, body.kind])).toEqual([[1, "snapshot"], [2, "assistant_message"]]);
  expect(client.alerts).toEqual([]);
});

for (const field of ["ct", "sig"] as const) {
  test(`a tampered ${field} raises an alert and the client recovers without applying it`, () => {
    const { first, client, drain } = createHarness();
    client.connect();
    drain();
    first.next();
    let altered = false;
    drain(frame => {
      const raw = JSON.parse(frame.text);
      if (!altered && frame.to === "client" && raw.t === "rec") {
        altered = true;
        if (field === "sig") {
          const otherSeed = new Uint8Array(32).fill(17);
          raw.sig = b64u(ed25519Sign(otherSeed, recordSigningHash(headerOf(raw), fromB64u(raw.ct))));
        }
        else raw.ct = (raw.ct[0] === "A" ? "B" : "A") + raw.ct.slice(1);
        return JSON.stringify(raw);
      }
      return frame.text;
    });
    expect(altered).toBe(true);
    expect(client.alerts).toEqual([{ thread: first.thread, seq: 1, kind: "invalid_record", code: "bad_signature" }]);
    expect(client.records(first.thread).map(({ seq, body }) => [seq, body.data.text])).toEqual([[1, "hello"]]);
  });
}

test("an early snapshot requests the missing old-epoch tail without a chain alert", () => {
  const { first, client, relay, drain } = createHarness();
  client.connect();
  first.next();
  drain();

  first.next();
  drain(frame => frame.to === "client" ? null : frame.text);
  first.publish(first.snapshot());
  drain();

  expect(relay.subscriptions.filter(sub => sub.thread === first.thread).at(-1)).toMatchObject({ epoch: 0, after: 1 });
  expect(client.records(first.thread).map(({ seq, body }) => [seq, body.kind])).toEqual([[1, "snapshot"]]);
  expect(client.alerts).toEqual([]);
});
