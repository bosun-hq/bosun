import { expect, test } from "bun:test";
import type { FramePayload } from "@bosun/protocol";
import { EphemeralFrames } from "./ephemeral-frames.ts";

test("account backpressure coalesces consecutive deltas and progress before sealing", () => {
  const frames = new EphemeralFrames();
  const scope = { thread: "thread", epoch: 0, key: "k1" };
  const sent: FramePayload[] = [];
  let canSend = true;
  const send = (frame: { body: FramePayload }) => {
    if (!canSend) return false;
    sent.push(frame.body);
    return true;
  };
  const delta = (idx: number, text: string) => frames.offer(scope, { kind: "delta", item: "item", part: "text", idx, text }, send);
  delta(0, "first ");
  canSend = false;
  delta(1, "second ");
  delta(2, "third");
  frames.offer(scope, { kind: "heartbeat", run: "run", state: "running" }, send);
  frames.offer(scope, { kind: "heartbeat", run: "run", state: "paused" }, send);
  expect(frames.pending).toBe(true);
  canSend = true;
  frames.flush(send);
  expect(sent).toEqual([
    { kind: "delta", item: "item", part: "text", idx: 0, text: "first " },
    { kind: "heartbeat", run: "run", state: "paused" },
    { kind: "delta_snapshot", item: "item", part: "text", through: 2, text: "first second third" },
  ]);
  expect(frames.pending).toBe(false);
});

test("gaps and oversized UTF-8 prefixes never produce partial snapshots", () => {
  const frames = new EphemeralFrames();
  const scope = { thread: "thread", epoch: 0, key: "k1" };
  const delta = (item: string, idx: number, text: string) =>
    frames.offer(scope, { kind: "delta", item, part: "text", idx, text }, () => false);
  delta("large", 0, "界".repeat(22_000));
  delta("gap", 0, "first");
  delta("gap", 2, "third");
  expect(frames.pending).toBe(false);
  frames.flush(() => { throw new Error("snapshot must retain the complete prefix"); });
});
