import { expect, test } from "bun:test";
import { ed25519Verify } from "@bosun/crypto";
import { activityRowContext, activityRowSigningBytes, addEntry, createAccount, createDevice,
  deviceSigner, DeviceList, genesisEntry, joinRequest, signActivityKey } from "@bosun/identity";
import { b64u, buildRecord, fromB64u, genesisHash, type RecordBody } from "@bosun/protocol";
import { SqliteEventLog } from "./eventlog.ts";
import { MachinePush } from "./push.ts";
import { DaemonStore } from "./store.ts";
import type { RelayMessage } from "./relay-client.ts";

test("ActivityKit publication retains confirmed runs until catch-up and ends after reconnect", () => {
  const { keys } = createAccount();
  const phone = createDevice("client");
  const machine = createDevice("machine");
  const identity = new DeviceList(keys.account);
  identity.append(genesisEntry(keys, joinRequest(phone, keys.account), 1));
  identity.append(addEntry(identity, deviceSigner(phone), joinRequest(machine, keys.account), 2));
  const log = new SqliteEventLog(":memory:");
  const store = new DaemonStore(log);
  const messages: RelayMessage[] = [];
  let now = 100_000;
  let prev = genesisHash();
  let seq = 0;
  const thread = "thr_fixture";
  const key = new Uint8Array(32).fill(7);
  const push = new MachinePush({ account: keys.account, machine, list: identity,
    canWriteThread: () => true, keyForRecord: () => key }, store, () => now,
  message => { messages.push(message); return true; });
  const target = { device: phone.device, ...signActivityKey(keys.account, phone, b64u(phone.box.publicKey), now) };
  const targets = { v: 0, t: "push_targets_result", targets: [target] };

  function append(body: RecordBody) {
    const record = buildRecord({ thread, epoch: 0, seq: ++seq, prev, body, threadKey: { key, id: "k1" },
      writer: { deviceId: machine.device, signingSeed: machine.sign.seed } });
    prev = record.hash;
    store.append(record.envelope, body);
    return record.envelope;
  }

  function activity() {
    const frame = messages.findLast(message => message.t === "push_activity")!;
    const wire = fromB64u(String(frame.sealed));
    const context = activityRowContext(keys.account, phone.device, target.key);
    expect(ed25519Verify(machine.sign.publicKey, activityRowSigningBytes(context, wire.subarray(0, -64)),
      wire.subarray(-64))).toBe(true);
    expect(wire.length).toBeLessThanOrEqual(1050);
    expect(Buffer.from(wire).includes(Buffer.from(thread))).toBe(false);
    return frame;
  }

  try {
    store.createThread({ thread, runtime: "codex", project: "sample", cwd: "/", model: null, mode: "read_only" }, now);
    append({ kind: "run", item: "run_a", ts: now, status: "running", data: { startedAt: now } });
    append({ kind: "run_progress", item: "progress", run: "run_a", ts: now, status: "running", data: { type: "turn", startedAt: now } });
    store.setUplink(thread, 0, seq);
    push.connect();
    push.receive(targets);
    const running = activity();
    expect(running.active).toBe(true);

    now++;
    append({ kind: "run_progress", item: "progress", run: "run_a", ts: now, status: "completed",
      data: { type: "turn", startedAt: now - 1, endedAt: now } });
    append({ kind: "run", item: "run_a", ts: now, status: "completed", data: { startedAt: now - 1, endedAt: now } });
    push.receive(targets);
    expect(activity()).toEqual(running);

    store.setUplinkBlocked(thread, "record_too_large");
    now += 120_001;
    push.receive(targets);
    expect(activity()).toEqual(running);
    store.setUplinkBlocked(thread, null);
    push.disconnect();
    store.setUplink(thread, 0, seq);
    now++;
    push.connect();
    push.receive(targets);
    const ended = activity();
    expect(ended.active).toBe(false);
    expect(ended.at).toBeGreaterThan(Number(running.at));
    push.disconnect();
    now++;
    push.connect();
    push.receive(targets);
    expect(activity().active).toBe(false);
    expect(activity().at).toBeGreaterThan(Number(ended.at));
  } finally {
    push.disconnect();
    log.close();
  }
});
