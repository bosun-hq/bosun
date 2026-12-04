// Test app for PressGuard.test.tsx: the app shell with three waiting approvals of one thread (the card in the timeline, the others
// as rows; deciding one opens the next in its place). Probes: `probe-gap-*` set the height of a spacer above the shell (the card
// moves with it: 32 is one button's height, 0.5 is noise), `probe-grow-above` makes a row above the card longer, `probe-decided-elsewhere` decides p1 from another device, and
// `probe-arrive` adds a request that arrives below the open card. `probe-calls` lists every signed decision: "item:decision".
import { keymap, mount, signal, Text, View } from "nsh";
import { AppShell } from "../src/AppShell";
import { FakeDataSource } from "./fixtures/fake";
import { timelineItem } from "../src/data/record-view";
import type { ApprovalItem, TimelineItem } from "../src/data/types";
import { createStore } from "../src/store";
import { guardTest, guardTrace } from "../src/ui/decisionGuard";

const record = (item: string, command: string[]) => timelineItem({
  item, kind: "approval_request", status: "waiting", ts: 1,
  data: { request: `apr_${item}`, bind: `bind_${item}`, type: "command", tool: "Bash", reason: null, cwd: ".", command, action: { command, cwd: "~/work/pay-gateway" },
    choices: ["approve_once", "decline"], scope: ["once"] },
} as never)!;
const rows = [record("p1", ["bun", "test", "one"]), record("p2", ["bun", "test", "two"]), record("p3", ["bun", "test", "three"])];

const calls = signal<string[]>([]);
const gap = signal(0);
// What re-armed which guard and when (app clock): "guard|reason|via|ms", only the guards of p1, newest last. `clock` is the app clock.
const events = signal<string[]>([]);
guardTrace.on = (e) => { if (e.key.includes("p1")) events.update((list) => [...list.slice(-60), `${e.guard}|${e.reason}|${e.via}|${Math.round(e.at)}`]); };
// One line per press that reached a decision button: "kind|outcome|clickCount|touchStart|press|touchEnd" (guardTrace.press).
const presses = signal<string[]>([]);
guardTrace.press = (e) => {
  presses.update((list) => [...list.slice(-20), `${e.kind}|${e.outcome}|${e.clickCount}|${Math.round(e.touchStartAt ?? -1)}|${Math.round(e.pressAt)}|${Math.round(e.touchEndAt ?? -1)}`]);
};
const clock = signal(0);
setInterval(() => clock.set(Math.round(performance.now())), 16);

class Source extends FakeDataSource {
  override async approve(thread: string, item: string, decision: Parameters<FakeDataSource["approve"]>[2], options?: Parameters<FakeDataSource["approve"]>[3]) {
    calls.update((list) => [...list, `${item}:${decision}`]);
    return super.approve(thread, item, decision, options);
  }
  decidedElsewhere(item: string) {
    const inner = this as unknown as { writable(id: string): unknown; items(t: unknown): TimelineItem[]; replace(t: unknown, item: TimelineItem): void };
    const current = inner.items(inner.writable("t-pay")).find((i): i is ApprovalItem => i.kind === "approval" && i.id === item);
    if (current) inner.replace(inner.writable("t-pay"), { ...current, state: "approved" });
  }
  /** A row above the card grows by three paragraphs (a streamed reply, a work log that opens). */
  growAbove() {
    const inner = this as unknown as { writable(id: string): unknown; items(t: unknown): TimelineItem[]; replace(t: unknown, item: TimelineItem): void };
    const first = inner.items(inner.writable("t-pay")).find((i) => i.kind === "assistant");
    if (first && first.kind === "assistant") inner.replace(inner.writable("t-pay"), { ...first, md: `${first.md}\n\none\n\ntwo\n\nthree` });
  }
  /** The writer re-writes p1 (a new bind) while the same card stays on screen. */
  rewriteP1() {
    const inner = this as unknown as { writable(id: string): unknown; items(t: unknown): TimelineItem[]; replace(t: unknown, item: TimelineItem): void };
    const current = inner.items(inner.writable("t-pay")).find((i): i is ApprovalItem => i.kind === "approval" && i.id === "p1");
    if (current) inner.replace(inner.writable("t-pay"), { ...current, approvalBind: "bind_p1_new" });
  }
  arrive(item: TimelineItem) {
    const inner = this as unknown as { writable(id: string): unknown; push(t: unknown, item: TimelineItem): void };
    inner.push(inner.writable("t-pay"), item);
  }
}

const source = new Source({
  timelineFixture: (thread, items) => thread === "t-pay" ? [...items.filter((item) => item.kind !== "approval"), ...rows] : items,
});

const Probe = (props: { id: string; run: () => void }) => (
  <View role="button" focusable={false} testID={props.id} onPress={props.run} class="bg-surface px-1"><Text class="text-[10px]">{props.id}</Text></View>
);

mount(() => {
  // ⌘⌥2 moves the shell down by 32 pt without a pointer (a keyboard user's focus stays where it is).
  keymap.bind("mod+alt+2", () => gap.set(32), { when: "always" });
  const store = createStore(source);
  void store.load();
  return (
    <View class="flex-1">
      <View testID="gap" style={{ height: gap() }} />
      <AppShell store={store} />
      <View class="absolute bottom-8 left-1 flex-row gap-2">
        <Probe id="probe-measure-reject" run={() => { guardTest.measure = () => Promise.reject(new Error("measure failed")); }} />
        <Probe id="probe-measure-never" run={() => { guardTest.measure = () => new Promise(() => {}); }} />
        <Probe id="probe-measure-slow" run={() => { guardTest.measure = (view) => new Promise((resolve) => setTimeout(() => resolve(view.measure()), 450)); }} />
        <Probe id="probe-measure-null" run={() => { guardTest.measure = () => Promise.resolve(null); }} />
        <Probe id="probe-measure-ok" run={() => { guardTest.measure = undefined; }} />
      </View>
      <View class="absolute right-1 top-1 gap-0.5">
        <Text testID="probe-clock" class="text-[10px]">{`clock:${clock()}`}</Text>
        <Text testID="probe-presses" class="text-[10px]">{`presses:${presses().join(" ")}`}</Text>
        <Text testID="probe-events" class="text-[10px]">{`events:${events().join(" ")}`}</Text>
      </View>
      <View class="absolute bottom-1 left-1 flex-row gap-2">
        <Probe id="probe-gap-32" run={() => gap.set(32)} />
        <Probe id="probe-gap-noise" run={() => gap.set(0.5)} />
        <Probe id="probe-gap-0" run={() => gap.set(0)} />
        <Probe id="probe-grow-above" run={() => source.growAbove()} />
        <Probe id="probe-decided-elsewhere" run={() => source.decidedElsewhere("p1")} />
        <Probe id="probe-rewrite-p1" run={() => source.rewriteP1()} />
        <Probe id="probe-fill" run={() => { for (let i = 0; i < 14; i++) setTimeout(() => source.arrive({ kind: "assistant", id: `fill${i}`, md: `第 ${i + 1} 段：继续输出内容，让这个对话比窗口更高。`.repeat(2), streaming: false }), i * 150); }} />
        <Probe id="probe-arrive" run={() => source.arrive(record("p9", ["echo", "late"]))} />
        <Text testID="probe-calls" class="text-[10px]">{calls().join(" | ")}</Text>
      </View>
    </View>
  );
});
