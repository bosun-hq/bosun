// Test app for NullItemRows.test.tsx: one thread with a waiting approval, on the desktop shell (the card in the timeline) or, with
// host param `phone=1`, the iPhone shell. `probe-fill` pushes messages under the card until the thread is taller than the viewport,
// which makes the list take rows away; `probe-errors` is the count of errors the app logged meanwhile.
import { host, mount, signal, Text, View } from "nsh";
import { AppShell } from "../src/AppShell";
import { timelineItem } from "../src/data/record-view";
import type { TimelineItem } from "../src/data/types";
import { createStore } from "../src/store";
import { MobileShell } from "../src/ui/mobile/MobileShell";
import { FakeDataSource } from "./fixtures/fake";
import { FakeProjectSource } from "./fixtures/projects";

const params = host.params as Record<string, string | undefined>;
const record = (item: string, command: string[]) => timelineItem({
  item, kind: "approval_request", status: "waiting", ts: 1,
  data: { request: `apr_${item}`, bind: `bind_${item}`, type: "command", tool: "Bash", reason: null, cwd: ".", command, action: { command, cwd: "~/work/pay-gateway" },
    choices: ["approve_once", "decline"], scope: ["once"] },
} as never)!;

const calls = signal<string[]>([]);
const errors = signal<string[]>([]);
const original = console.error;
console.error = (...args: unknown[]) => { errors.update((list) => [...list, args.map(String).join(" ").slice(0, 200)]); original(...args); };

class Source extends FakeDataSource {
  override async approve(thread: string, item: string, decision: Parameters<FakeDataSource["approve"]>[2], options?: Parameters<FakeDataSource["approve"]>[3]) {
    calls.update((list) => [...list, `${item}:${decision}`]);
    return super.approve(thread, item, decision, options);
  }
  fill(count: number) {
    const inner = this as unknown as { writable(id: string): unknown; push(t: unknown, item: TimelineItem): void };
    for (let i = 0; i < count; i++) setTimeout(() => inner.push(inner.writable("t-pay"), { kind: "assistant", id: `fill${i}`, md: `第 ${i + 1} 段：继续输出内容，让这个对话比窗口更高。`.repeat(2), streaming: false }), i * 150);
  }
}
const source = new Source({
  timelineFixture: (thread, items) => thread === "t-pay" ? [...items.filter((item) => item.kind !== "approval"), record("p1", ["bun", "test", "one"])] : items,
});

mount(() => {
  const store = createStore(source);
  void store.load();
  return (
    <View class="flex-1">
      {params.phone === "1" ? <MobileShell store={store} projectSource={new FakeProjectSource()} /> : <AppShell store={store} />}
      <View class="absolute left-1 top-1 flex-row gap-2">
        <View role="button" testID="probe-fill" onPress={() => source.fill(Number(params.rows ?? 14))} class="bg-surface px-1"><Text class="text-[10px]">fill</Text></View>
        <Text testID="probe-errors" class="text-[10px]">{`errors:${errors().length}:${errors().join(" | ")}`}</Text>
        <Text testID="probe-calls" class="text-[10px]">{calls().join(" | ")}</Text>
      </View>
    </View>
  );
});
