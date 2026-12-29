import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { recognize, releaseRecognizer } from "./recognizer.ts";
import type { VoiceAnswer, VoiceRequest } from "./worker.ts";

class FakeWorker {
  static all: FakeWorker[] = [];
  onmessage?: (event: { data: VoiceAnswer }) => void;
  onerror?: () => void;
  got: VoiceRequest[] = [];
  ended = false;
  constructor() { FakeWorker.all.push(this); }
  postMessage(request: VoiceRequest) { this.got.push(request); }
  terminate() { this.ended = true; }
  say(answer: VoiceAnswer) { this.onmessage?.({ data: answer }); }
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeWorker.all = [];
  vi.stubGlobal("Worker", FakeWorker);
});
afterEach(() => {
  releaseRecognizer();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("hands over the text, and frees the memory some time later", async () => {
  const heard = vi.fn();
  const recognition = recognize("auto", heard, () => {});
  const [worker] = FakeWorker.all as [FakeWorker];
  const { id } = worker.got[0]!;
  worker.say({ type: "heard", id: id - 1, heard: { settled: "旧", pending: "" } });
  worker.say({ type: "heard", id, heard: { settled: "你", pending: "好" } });
  expect(heard.mock.calls).toEqual([[{ settled: "你", pending: "好" }]]);
  const text = recognition.finish();
  worker.say({ type: "done", id, text: "你好" });
  expect(await text).toBe("你好");
  recognize("zh", () => {}, () => {}).cancel();
  expect(FakeWorker.all).toHaveLength(1);
  expect(worker.ended).toBe(false);
  vi.runAllTimers();
  expect(worker.ended).toBe(true);
});

it("ends a recording when another one starts, or when the worker breaks", async () => {
  const [first, second] = [vi.fn(), vi.fn()];
  recognize("auto", () => {}, first);
  const later = recognize("auto", () => {}, second);
  expect(first).toHaveBeenCalledOnce();
  FakeWorker.all[0]!.onerror?.();
  expect(second).toHaveBeenCalledOnce();
  await expect(later.finish()).rejects.toThrow();
});
