import { expect, test } from "bun:test";
import { createDevice } from "./account.ts";
import { DirectQueueBudget, DirectSendQueue } from "./direct-send-queue.ts";

const direct = (to: string, id: string) => JSON.stringify({ v: 0, t: "device_direct", cmd: { to, id } });
const forwarded = (id: string) => ({ v: 0, t: "forwarded", id });

test("retries the identical rejected head and preserves peer order", async () => {
  const target = createDevice("machine").device;
  const attempted: string[] = [];
  const failed: string[] = [];
  const admitted: string[] = [];
  const queue = new DirectSendQueue({ ready: () => true, write: text => { attempted.push(text); return true; }, onFailure: id => failed.push(id) });
  const first = direct(target, "first");
  const second = direct(target, "second");
  try {
    expect(queue.send(first, undefined, () => admitted.push("first"))).toBe(true);
    expect(queue.send(second, undefined, () => admitted.push("second"))).toBe(true);
    expect(attempted).toEqual([first]);
    expect(queue.receive(forwarded("second"))).toBe(false);
    expect(queue.receive({ v: 0, t: "error", code: "busy", id: "first", retryAfterMs: 100 })).toBe(true);
    expect(admitted).toEqual([]);
    await Bun.sleep(225);
    expect(attempted).toEqual([first, first]);
    expect(queue.receive(forwarded("first"))).toBe(true);
    expect(admitted).toEqual(["first"]);
    expect(attempted).toEqual([first, first, second]);
    expect(queue.receive(forwarded("second"))).toBe(true);
    expect(admitted).toEqual(["first", "second"]);
    expect(failed).toEqual([]);
  } finally { queue.clear(); }
});

test("uncertain sends fence pending peer traffic and release capacity", async () => {
  const target = createDevice("machine").device;
  const attempted: string[] = [];
  const failed: string[] = [];
  const capacity = new DirectQueueBudget();
  const queue = new DirectSendQueue({ budget: capacity, ready: () => true, write: text => { attempted.push(text); return true; },
    onFailure: id => failed.push(id) });
  const first = direct(target, "first");
  try {
    expect(queue.send(first, Date.now() + 50)).toBe(true);
    expect(queue.send(direct(target, "second"))).toBe(true);
    expect(capacity.reserve(1024 * 1024)).toBe(false);
    await Bun.sleep(80);
    expect(attempted).toEqual([first]);
    expect(failed).toEqual(["first", "second"]);
    expect(queue.receive(forwarded("first"))).toBe(false);
    expect(capacity.reserve(1024 * 1024)).toBe(true);
  } finally { queue.clear(); }
});

test("cancelling terminal frames drops queued and retryable writes without dropping other streams", () => {
  const target = createDevice("machine").device;
  const attempted: string[] = [];
  const failed: string[] = [];
  const admitted: string[] = [];
  const queue = new DirectSendQueue({
    ready: () => true, write: text => { attempted.push(text); return true; }, onFailure: id => failed.push(id),
  });
  const inflight = direct(target, "inflight");
  const terminalQueued = direct(target, "terminal-queued");
  const unrelated = direct(target, "unrelated");
  const retry = direct(target, "retry");
  const last = direct(target, "last");
  try {
    expect(queue.send(inflight, undefined, () => admitted.push("inflight"))).toBe(true);
    expect(queue.send(terminalQueued, undefined, () => admitted.push("terminal-queued"))).toBe(true);
    expect(queue.send(unrelated)).toBe(true);
    queue.cancel(new Set(["inflight", "terminal-queued"]));
    expect(attempted).toEqual([inflight]);
    expect(queue.receive({ v: 0, t: "error", code: "busy", id: "inflight", retryAfterMs: 100 })).toBe(true);
    expect(attempted).toEqual([inflight, unrelated]);
    expect(admitted).toEqual([]);
    expect(queue.receive(forwarded("unrelated"))).toBe(true);

    expect(queue.send(retry)).toBe(true);
    expect(queue.send(last)).toBe(true);
    expect(queue.receive({ v: 0, t: "error", code: "busy", id: "retry", retryAfterMs: 100 })).toBe(true);
    queue.cancel(new Set(["retry"]));
    expect(attempted).toEqual([inflight, unrelated, retry, last]);
    expect(queue.receive(forwarded("last"))).toBe(true);
    expect(failed).toEqual([]);
  } finally { queue.clear(); }
});
