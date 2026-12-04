// Test app for ThoughtRows.test.tsx: the thread's 思考 rows on the fake source. Recorded reasoning items (with text and a
// duration, with a duration only, and the shapes real runtimes write with no text at all) sit between replies and a tool
// call; probes stream live reasoning frames (a thought that streams, one that ends with text, one that ends empty).
// Consecutive thoughts with nothing visible between them are one row (data/work-groups.ts): four textless parts, a group with
// a part that has no duration, a group of mixed text and textless parts; `probe-part2` streams a second live part that joins
// the first one's row. `?phone=1` draws the rows as the iPhone does.
// `probe-frames` writes the frame of every row as "frame:<id>=<x>,<y>,<w>,<h>".
import { host, mount, signal, Text, View } from "nsh";
import { frameOf, measured, rectsOf } from "../src/ui/measure";
import { FakeDataSource } from "./fixtures/fake";
import { timelineItem } from "../src/data/record-view";
import type { DataEvent } from "../src/data/types";
import { createStore } from "../src/store";
import { TimelineRow } from "../src/ui/Timeline";
import { TimelineViewport } from "../src/ui/ThreadView";

const record = (item: string, kind: string, status: string, data: Record<string, unknown>) =>
  timelineItem({ item, kind, status, ts: 1, data } as never)!;
const rows = ([
  { kind: "assistant" as const, id: "th-a1", md: "我先看一下。", streaming: false },
  record("th_text", "reasoning", "completed", { summary: [], text: "先看日志，再看签名。", durationMs: 12_000 }),
  { kind: "assistant" as const, id: "th-a2", md: "日志里有 500。", streaming: false },
  record("th_plain", "reasoning", "completed", { summary: [], text: null, durationMs: 5_000 }),
  // What the real runtimes write: the record view makes no item of them, so they are not in the window at all.
  record("th_null", "reasoning", "completed", { summary: [], text: null }),
  record("th_array", "reasoning", "completed", { summary: [], text: [] }),
  record("th_redacted", "reasoning", "completed", { summary: [], text: null, redacted: true }),
  { kind: "assistant" as const, id: "th-a3", md: "再跑一条命令。", streaming: false },
  record("th_cmd", "command", "completed", { command: { shell: "ls" }, exitCode: 0, output: "a.py" }),
  // A tool call between two thoughts keeps them apart: each is its own step of the run.
  record("th_run_text", "reasoning", "completed", { summary: [], text: "命令正常，继续。", durationMs: 3_000 }),
  record("th_cmd2", "command", "completed", { command: { shell: "pwd" }, exitCode: 0, output: "/w" }),
  record("th_run_plain", "reasoning", "completed", { summary: [], text: null, durationMs: 2_000 }),
  record("th_cmd3", "command", "completed", { command: { shell: "date" }, exitCode: 0, output: "now" }),
  record("th_run_long", "reasoning", "completed", { summary: [], text: "再核对一遍。", durationMs: 65_000 }),
  record("th_cmd4", "command", "completed", { command: { shell: "id" }, exitCode: 0, output: "me" }),
  record("th_run_exact", "reasoning", "completed", { summary: [], text: null, durationMs: 60_000 }),
  { kind: "assistant" as const, id: "th-a4", md: "完成。", streaming: false },
  record("th_long", "reasoning", "completed", { summary: [], text: "逐条对账。", durationMs: 3_725_000 }),
  { kind: "assistant" as const, id: "th-a4b", md: "继续。", streaming: false },
  // Not durations: the record has no time to show, so the line is just 思考过程.
  record("th_bad", "reasoning", "completed", { summary: [], text: "没有计时。", durationMs: -1 }),
  { kind: "assistant" as const, id: "th-a4c", md: "再继续。", streaming: false },
  record("th_huge", "reasoning", "completed", { summary: [], text: "过大的计时。", durationMs: 604_800_001 }),
  { kind: "assistant" as const, id: "th-a5", md: "结束。", streaming: false },
  // Four textless parts of one turn (a Codex turn): ONE plain line over the summed seconds, under the first part's id.
  record("th_m1", "reasoning", "completed", { summary: [], text: null, durationMs: 8_000 }),
  record("th_m2", "reasoning", "completed", { summary: [], text: null, durationMs: 9_000 }),
  record("th_m3", "reasoning", "completed", { summary: [], text: null, durationMs: 7_000 }),
  record("th_m4", "reasoning", "completed", { summary: [], text: null, durationMs: 8_000 }),
  { kind: "assistant" as const, id: "th-a6", md: "第一组结束。", streaming: false },
  // One part has a measured zero (no duration to trust): the textless group draws nothing at all.
  record("th_z1", "reasoning", "completed", { summary: [], text: null, durationMs: 5_000 }),
  record("th_z2", "reasoning", "completed", { summary: [], text: null, durationMs: 0 }),
  record("th_z3", "reasoning", "completed", { summary: [], text: null, durationMs: 5_000 }),
  { kind: "assistant" as const, id: "th-a7", md: "第二组结束。", streaming: false },
  // Mixed: the texts join in order, the textless part only adds its seconds.
  record("th_x1", "reasoning", "completed", { summary: [], text: "第一段想法。", durationMs: 3_000 }),
  record("th_x2", "reasoning", "completed", { summary: [], text: null, durationMs: 2_000 }),
  record("th_x3", "reasoning", "completed", { summary: [], text: "第三段想法。", durationMs: 5_000 }),
  { kind: "assistant" as const, id: "th-a8", md: "第三组结束。", streaming: false },
]).filter(row => row !== undefined);

class Source extends FakeDataSource {
  private heard = new Set<(event: DataEvent) => void>();
  notify = (event: DataEvent) => { for (const listener of this.heard) listener(event); };
  override subscribe(listener: (event: DataEvent) => void) {
    this.heard.add(listener);
    const stop = super.subscribe(listener);
    return () => { this.heard.delete(listener); stop(); };
  }
}
const source = new Source({
  connectDelayMs: 0,
  timelineFixture: (thread, items) => thread === "t-pay" ? [...items, ...rows] : items,
});

mount(() => {
  const store = createStore(source);
  void store.load();
  let seq = 8000;
  const emit = async (build: object) => {
    const thread = store.selectedId()!;
    const [latest] = await source.timeline(thread, 1);
    const position = { epoch: latest!.position.epoch, seq: latest!.position.seq + 1 + seq - 8000 };
    seq++;
    source.notify({ ...build, threadId: thread, position, seq } as never);
  };
  const think = (itemId: string, text: string, streaming: boolean, ms?: number) =>
    emit({ type: "reasoning", itemId, text, summary: [], streaming, ...(ms !== undefined && { ms }) });
  const report = signal<string[]>([]);
  const ids = () => store.displayItems().filter(row => row.kind === "worklog").map(row => row.id);
  const probe = (name: string, run: () => void | Promise<void>) => (
    <View role="button" testID={name} style={{ width: 1, height: 1 }} onPress={() => void run()} />
  );
  return (
    <View class="flex-1 p-4">
      <View class="absolute left-2 top-0 flex-row" style={{ width: 8, height: 1 }}>
        {probe("probe-live", async () => { await think("th_live", "", true); })}
        {probe("probe-live-text", async () => { await think("th_live", "先对一下签名规则。", true); })}
        {probe("probe-live-done", async () => { await think("th_live", "先对一下签名规则。", false, 9_000); })}
        {probe("probe-live-done-unmeasured", async () => { await think("th_nomeasure", "没有计时的想法。", false); })}
        {probe("probe-part2", async () => { await think("th_part2", "再核对一次。", true); })}
        {probe("probe-part2-done", async () => { await think("th_part2", "再核对一次。", false, 6_000); })}
        {probe("probe-part2-done-unmeasured", async () => { await think("th_part2", "再核对一次。", false); })}
        {probe("probe-part3", async () => { await think("th_part3", "最后一步。", true); })}
        {probe("probe-record", async () => {
          await emit({ type: "item", item: record("th_live", "reasoning", "completed", { summary: [], text: "先对一下签名规则。", durationMs: 4_000 }) });
        })}
        {probe("probe-command", async () => {
          await emit({ type: "item", item: record("th_live_cmd", "command", "completed", { command: { shell: "ls" }, exitCode: 0, output: "a.py" }) });
        })}
        {probe("probe-rects", async () => {
          const all = await rectsOf("timeline-row:");
          report.set(Object.entries(all).map(([id, r]) => `frame:${id}=${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.width)},${Math.round(r.height)}`));
        })}
        {probe("probe-empty-start", async () => { await think("th_empty", "", true); })}
        {probe("probe-empty-done", async () => { await think("th_empty", "", false, 6_000); })}
        {probe("probe-frames", async () => {
          const lines: string[] = [];
          for (const row of store.displayItems()) {
            const f = await frameOf(`thought-row:${row.id}`);
            if (f) lines.push(`frame:${row.id}=${Math.round(f.x)},${Math.round(f.y)},${Math.round(f.width)},${Math.round(f.height)}`);
          }
          report.set(lines);
        })}
        <Each of={report()} key={line => line}>{line => <Text class="pointer-events-none absolute opacity-0">{line()}</Text>}</Each>
      </View>
      <If when={host.params.list === "1"} else={
        <Each of={store.displayItems().filter(row => ids().includes(row.id) || row.kind === "assistant" && row.id.startsWith("th-"))} key={row => row.id}>
          {(item) => (
            <View ref={measured(`thought-row:${item().id}`)}>
              <TimelineRow item={item} store={store} phone={host.params.phone === "1"} />
            </View>
          )}
        </Each>
      }>
        {/* The thread's own virtualized List (estimated row size, bottom alignment, recycled rows). */}
        <View testID="list-host" class="flex-1"><TimelineViewport store={store} setRef={() => {}} onLayout={() => {}} /></View>
      </If>
    </View>
  );
});
