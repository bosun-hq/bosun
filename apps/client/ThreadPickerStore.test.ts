// The store's side of the phone composer's model sheet: what `storePicker` reads from it (the writer's settings and next-turn settings, the
// machine, whether a run is active), when a runtime switch is offered (`canSwitchRuntime`) and what `switchRuntime` sends (the epoch of the
// thread's verified header). The rules over those facts are tests/client-mobile-composer/thread-picker.test.ts at the root.
//   nsh test ThreadPickerStore.test.ts
import { expect, test } from "nsh/test";
import type { ThreadId } from "./src/data/types";
import { createStore } from "./src/store";
import { pickerLabel, SWITCH_PENDING_REASON } from "./src/threadPicker";
import { storePicker } from "./src/ui/mobile/threadPickerOf";
import { ProjectModelSource } from "./testing/fixtures/projectModels";

type Writer = { record: string; current: { runtime: "Codex"; model: string; effort?: string }; nextTurn?: { runtime: "Codex"; model: string; effort?: string } };

class Source extends ProjectModelSource {
  readonly switches: unknown[][] = [];
  switchThreadRuntime?: (thread: ThreadId, epoch: number, runtime: string, settings?: unknown) => Promise<void> = async (...args) => { this.switches.push(args); };
  /** The Codex thread's header as its writer reports it: the runtime epoch and the settings (what runs, what waits for the next turn). */
  constructor(options: ConstructorParameters<typeof ProjectModelSource>[0], header: { epoch?: number; writer?: Writer } = { epoch: 3 }) {
    super(options, false);
    this.reportSummary("t-sync", { ...(header.epoch !== undefined && { runtimeEpoch: header.epoch }), ...(header.writer && { writerSettings: header.writer }) });
  }
}

const open = async (source: Source, thread = "t-sync") => {
  const store = createStore(source);
  await store.load();
  await store.select(thread);
  for (let i = 0; i < 100 && !(store.settled() && store.loadedId() === thread); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  return store;
};

test("the picker reads the writer's settings: what runs now, and an acknowledged next-turn change that shows as 下一轮 while a run is active", async () => {
  const source = new Source({ connectDelayMs: 0, tokensPerSecond: 5 }, { epoch: 3, writer: { record: "header:3", current: { runtime: "Codex", model: "GPT-5", effort: "high" }, nextTurn: { runtime: "Codex", model: "GPT-5", effort: "low" } } });
  const store = await open(source);
  const idle = storePicker(store)!;
  expect(idle.current).toMatchObject({ runtime: "Codex", model: "GPT-5", effort: "high" });
  expect(idle.nextTurn).toMatchObject({ effort: "low" });
  expect(idle.running).toBe(false);
  expect(pickerLabel(idle)).not.toContain("下一轮");
  await store.submit("再跑一遍");
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(store.generating()).toBe(true);
  const running = storePicker(store)!;
  expect(running.running).toBe(true);
  // Even when the fake machine lists no catalog for this model, the writer's signed effort label is preserved.
  expect(pickerLabel(running)).toBe("下一轮 GPT-5 低");
  expect(running.shown).toMatchObject({ model: "GPT-5", effort: "low" });
  expect(running.current).toMatchObject({ effort: "high" });
});

test("a runtime switch is offered on an idle thread of a source that has the port, and not otherwise", async () => {
  const source = new Source({ connectDelayMs: 0, tokensPerSecond: 5 });
  const store = await open(source);
  expect(store.canSwitchRuntime()).toBe(true);
  // While a run is active the writer would refuse it as busy.
  await store.submit("再跑一遍");
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(store.canSwitchRuntime()).toBe(false);
  // No port: nothing to offer.
  const bare = new Source({ connectDelayMs: 0 });
  bare.switchThreadRuntime = undefined;
  expect((await open(bare)).canSwitchRuntime()).toBe(false);
  // A thread that waits for the person's approval is not idle either.
  expect((await open(new Source({ connectDelayMs: 0 }), "t-pay")).canSwitchRuntime()).toBe(false);
});

test("switchRuntime sends the runtime's id and the epoch of the thread's header, with the choice's settings", async () => {
  const source = new Source({ connectDelayMs: 0 });
  const store = await open(source);
  await store.switchRuntime({ runtime: "Claude Code", model: "opus", effort: "high" });
  expect(source.switches).toEqual([["t-sync", 3, "claude", { model: "opus", effort: "high" }]]);
  // A header from before the first switch has no epoch: zero.
  const first = new Source({ connectDelayMs: 0 }, {});
  await (await open(first)).switchRuntime({ runtime: "Codex", model: "GPT-5", fast: true });
  expect(first.switches).toEqual([["t-sync", 0, "codex", { model: "GPT-5", fast: true }]]);
});

test("a thread that is sending is not idle: no switch is offered from the moment Send is pressed", async () => {
  const source = new Source({ connectDelayMs: 0, tokensPerSecond: 5 });
  const store = await open(source);
  expect(store.canSwitchRuntime()).toBe(true);
  const sending = store.submit("再跑一遍");
  // The dispatch is in progress (no run id yet): still not idle, and the picker says so rather than hiding the option unexplained.
  expect(store.canSwitchRuntime()).toBe(false);
  expect(store.runtimeSwitchBusy()).toBe(true);
  await sending;
});

test("after an accepted switch the store shows the new runtime and offers no second switch until the signed header shows it", async () => {
  const source = new Source({ connectDelayMs: 0 });
  const store = await open(source);
  await store.switchRuntime({ runtime: "Claude Code", model: "opus", effort: "medium" });
  expect(source.switches).toHaveLength(1);
  // The picker's runtime is the target now (the header is behind), and a second switch would carry the old epoch.
  expect(store.threadSettings().value).toMatchObject({ runtime: "Claude Code", model: "opus", effort: "medium" });
  expect(store.runtimeSwitchPending()).toBe(true);
  expect(store.canSwitchRuntime()).toBe(false);
  expect(storePicker(store)!.current.runtime).toBe("Claude Code");
  await expect(store.switchRuntime({ runtime: "Codex", model: "GPT-5" })).rejects.toThrow("runtime switch unavailable");
  // A settings change meanwhile does not clear it.
  await store.changeSettings({ runtime: "Claude Code", model: "opus", effort: "high" });
  expect(store.runtimeSwitchPending()).toBe(true);
  // The header with the next epoch arrives: switching is offered again.
  source.reportSummary("t-sync", { runtimeEpoch: 4, writerSettings: { record: "header:4", current: { runtime: "Codex", model: "GPT-5", effort: "high" } } });
  for (let i = 0; i < 100 && store.runtimeSwitchPending(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  expect(store.runtimeSwitchPending()).toBe(false);
  expect(store.canSwitchRuntime()).toBe(true);
  expect(SWITCH_PENDING_REASON).toBe("换 agent 还在生效，稍后再换。");
});

test("a switch the store does not offer is refused before anything is sent, and a refusal from the writer reaches the caller", async () => {
  const source = new Source({ connectDelayMs: 0 });
  const waiting = await open(source, "t-pay");
  await expect(waiting.switchRuntime({ runtime: "Claude Code", model: "opus" })).rejects.toThrow("runtime switch unavailable");
  expect(source.switches).toEqual([]);
  const refusing = new Source({ connectDelayMs: 0 });
  refusing.switchThreadRuntime = async () => { throw new Error("stale_runtime"); };
  await expect((await open(refusing)).switchRuntime({ runtime: "Claude Code", model: "opus" })).rejects.toThrow("stale_runtime");
});

test("on a signed thread, changeSettings follows writerSettings while switchRuntime stays pending until the header advances", async () => {
  const source = new Source({ connectDelayMs: 0 }, {
    epoch: 3,
    writer: { record: "header:3", current: { runtime: "Codex", model: "GPT-5", effort: "high" } },
  });
  const store = await open(source);
  await store.changeSettings({ runtime: "Codex", model: "GPT-5", effort: "low" });
  // Signed thread: ack alone does not invent a local override before the signed notice arrives.
  expect(store.threadSettings().value).toEqual({ runtime: "Codex", model: "GPT-5", effort: "high" });
  await store.switchRuntime({ runtime: "Claude Code", model: "opus", effort: "medium" });
  expect(store.runtimeSwitchPending()).toBe(true);
  expect(store.threadSettings().value).toEqual({ runtime: "Claude Code", model: "opus", effort: "medium" });
  // A follow-up settings ack does not clear the pending switch before the new header lands.
  await store.changeSettings({ runtime: "Claude Code", model: "opus", effort: "high" });
  expect(store.runtimeSwitchPending()).toBe(true);
  source.reportSummary("t-sync", {
    runtimeEpoch: 4,
    writerSettings: { record: "header:4", current: { runtime: "Claude Code", model: "opus", effort: "medium" } },
  });
  for (let i = 0; i < 100 && store.runtimeSwitchPending(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  expect(store.runtimeSwitchPending()).toBe(false);
  expect(store.threadSettings().value).toEqual({ runtime: "Claude Code", model: "opus", effort: "medium" });
});
