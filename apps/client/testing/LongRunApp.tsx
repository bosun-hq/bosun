// Test app for LongRuns.test.tsx: one thread whose latest turn is a run of `n` tool calls, in the real shell (the desktop's
// AppShell, or with `phone=1` the iPhone's MobileShell), so the thread's List, the row and the run's step list are the
// production ones. Host params: `n` (calls, default 30), `fail` (indexes of failed calls, comma separated), `running`
// (the last call is still running and the thread works), `desc` (every command carries the runtime's own description),
// `multi` (every fifth command is a heredoc), `folded=1` (the run is one row that already holds its calls), `rows=1` (the
// rect probe also measures every call row). `probes=1` adds buttons outside the thread: `probe-append` (a settled command
// arrives), `probe-append-fail`, `probe-reveal` / `probe-search` (a jump to, and a search hit on, call `target`),
// `probe-scroll-run`, `probe-append-500` (500 calls arrive in the folded run), `probe-say` (a reply arrives at the end of the thread), `probe-hang-measure` (a measure of the run row that never answers), `approval=1` (a pending approval card after the run),
// `lead` / `trail` (message pairs around the run), `probe-rects` (prints where the measured views are as `rect:name=x,y,w,h`, then `rect:done`).
// Synthetic data only, on the fake source; no native `bosun/*` module, so it runs headless.
import { host, mount, signal, Text, View } from "nsh";
import type { RecordBody } from "@bosun/protocol";
import { timelineItem } from "../src/data/record-view";
import type { DataEvent, TimelineItem, ToolCall } from "../src/data/types";
import { createStore } from "../src/store";
import { AppShell } from "../src/AppShell";
import { measured, rectsOf } from "../src/ui/measure";
import { MobileShell } from "../src/ui/mobile/MobileShell";
import { FakeDataSource } from "./fixtures/fake";
import { FakeProjectSource } from "./fixtures/projects";

const record = (kind: RecordBody["kind"], item: string, data: RecordBody["data"], status: RecordBody["status"] = "completed"): RecordBody =>
  ({ item, kind, data, status, ts: 1, run: "run_1" }) as RecordBody;

const total = Math.max(0, Number(host.params.n ?? 30));
const failing = new Set(String(host.params.fail ?? "").split(",").filter(Boolean).map(Number));
const describe = host.params.desc === "1";
const multi = host.params.multi === "1";
const lastRuns = host.params.running === "1";

/** Call `i` of the run: a read for odd `i`, a command for even `i` (a failed one exits 1). */
function call(i: number): RecordBody {
  const id = `c${i}`;
  if (i % 2 === 1) return record("tool_call", id, { server: "claude", name: "Read", input: { file_path: `/work/pay/src/file${i}.ts` }, durationMs: 200 });
  const shell = multi && i % 10 === 0 ? `cat <<'EOF' > notes${i}.txt\nline one of the note ${i}\nline two\nEOF` : `echo step ${i}`;
  const failed = failing.has(i);
  const running = lastRuns && i === total - 1;
  return record("command", id, {
    command: { shell }, ...(describe && { description: `Print step ${i}` }),
    ...(running ? {} : { exitCode: failed ? 1 : 0, output: failed ? `step ${i} failed` : `step ${i}`, durationMs: 120 }),
  }, running ? "running" : "completed");
}

// `lead` / `trail`: that many message pairs before and after the run, so the thread is longer than its viewport and the run can
// be in the middle of it. `approval=1`: a pending approval card right after the run (`itm_ap1`).
const filler = (name: string, count: number): RecordBody[] => Array.from({ length: count }, (_, i) => [
  record("user_message", `${name}u${i}`, { text: `问题 ${i + 1}`, origin: "user" }),
  record("assistant_message", `${name}a${i}`, { text: `回答 ${i + 1}。这一条回答有两行文字，让线程比窗口更长。\n\n第二段说明。` }),
]).flat();
const lead = filler("lead", Number(host.params.lead ?? 0));
const trail = filler("trail", Number(host.params.trail ?? 0));
const approval = host.params.approval === "1"
  ? [record("approval_request", "itm_ap1", { request: "apr_1", bind: "bind_1", type: "command", tool: "Bash", reason: null, cwd: ".",
    command: ["bun", "test"], action: { command: ["bun", "test"], cwd: "~/work/pay-gateway" }, choices: ["approve_once", "decline"], scope: ["once"] }, "waiting")]
  : [];
const records: RecordBody[] = [
  ...lead,
  record("user_message", "u_1", { text: "全部检查", origin: "user" }),
  ...Array.from({ length: total }, (_, i) => call(i)),
  ...approval,
  ...(lastRuns ? [] : [record("assistant_message", "a1", { text: "检查完了。" })]),
  ...trail,
];
const converted = records.flatMap(body => timelineItem(body) ?? []);

// `folded=1`: the run is ONE row that already holds its calls, as the thread's grouper (data/work-groups.ts) makes it. The
// thread loads its latest 80 records and holds at most 320 (store TIMELINE_CAP), so a record fixture cannot hold a run of 200
// or 1,000 calls; a folded row can, and tests the step list at sizes the loaded window would not reach.
const callsOf = (list: TimelineItem[]) => list.flatMap(item => item.kind === "worklog" && item.call ? [item.call] : []);
const foldedRun = (calls: ToolCall[]): TimelineItem =>
  ({ kind: "worklog", id: "c0", toolCall: true, steps: [], calls, members: calls.map(c => c.id), summary: `工作记录 · ${calls.length} 步` });
const folded = host.params.folded === "1";
const firstCall = converted.findIndex(item => item.kind === "worklog" && item.call);
const lastCall = converted.findLastIndex(item => item.kind === "worklog" && item.call);
const items = folded && firstCall >= 0
  ? [...converted.slice(0, firstCall), foldedRun(callsOf(converted)), ...converted.slice(lastCall + 1)]
  : converted;

class Source extends FakeDataSource {
  private heard = new Set<(event: DataEvent) => void>();
  notify = (event: DataEvent) => { for (const listener of this.heard) listener(event); };
  override subscribe(listener: (event: DataEvent) => void) {
    this.heard.add(listener);
    const stop = super.subscribe(listener);
    return () => { this.heard.delete(listener); stop(); };
  }
}

const source = new Source({ connectDelayMs: 0, timelineFixture: (thread, fallback) => thread === "t-sync" ? items : fallback });
let seq = 9_100;
let appended = 0;

mount(() => {
  const store = createStore(source);
  const rects = signal<string[]>([]);
  const phone = host.params.phone === "1";
  void store.load().then(() => {
    if (!phone) store.select("t-sync");
    if (lastRuns) source.notify({ type: "turn", threadId: "t-sync", run: "run_live", seq: 9_000 } as DataEvent);
  });
  let run = callsOf(converted);
  const arrive = async (body: RecordBody) => {
    const thread = store.selectedId()!;
    const [latest] = await source.timeline(thread, 1);
    const own = (await source.timeline(thread, 200)).find(entry => entry.item.id === "c0");
    const made = timelineItem(body)!;
    // A folded run takes the new call into its own row (the same id, so the row is replaced in place).
    if (folded) run = [...run, ...callsOf([made])];
    source.notify({ type: "item", item: folded ? foldedRun(run) : made as TimelineItem, threadId: thread,
      position: folded ? (own ?? latest!)!.position : { epoch: latest!.position.epoch, seq: latest!.position.seq + 1 }, seq: ++seq } as DataEvent);
  };
  let said = 0;
  // A reply arrives at the end of the thread, below the run and the approval card.
  const say = async () => {
    const thread = store.selectedId()!;
    const [latest] = await source.timeline(thread, 1);
    source.notify({ type: "item", item: timelineItem(record("assistant_message", `say${++said}`, { text: `新消息 ${said}` }))! as TimelineItem, threadId: thread,
      position: { epoch: latest!.position.epoch, seq: latest!.position.seq + 1 }, seq: ++seq } as DataEvent);
  };
  const probe = (name: string, run: () => void | Promise<void>) => (
    <View role="button" testID={name} onPress={() => void run()} class="bg-surface px-1"><Text class="text-[10px]">{name}</Text></View>
  );
  return (
    <View class="flex-1">
      {phone ? <MobileShell store={store} projectSource={new FakeProjectSource()} /> : <AppShell store={store} projectSource={new FakeProjectSource()} />}
      <If when={host.params.probes === "1"}>
        <View class="absolute bottom-0 right-0 max-w-full flex-row flex-wrap justify-end gap-x-2">
          {probe("probe-rects", async () => {
            rects.set([]);
            // Only the views a test compares: measuring every step row of a run of 1,000 takes minutes headless.
            const named = async (prefix: string) => Object.fromEntries(Object.entries(await rectsOf(prefix)).map(([name, r]) => [prefix + name, r]));
            const all = { ...await named("timeline-row:"), ...await named("tools-area:"), ...await named("composer-dock"), ...(host.params.rows === "1" ? await named("call-row:") : {}) };
            // Where the thread's list itself is: its viewport, to tell whether the last row is at its end.
            const list = await store.timeline.ref?.measure();
            if (list) all.list = { x: list.pagePosition.x, y: list.pagePosition.y, width: list.bounds.size.width, height: list.bounds.size.height };
            rects.set([...Object.entries(all).map(([name, r]) => `rect:${name}=${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.width)},${Math.round(r.height)}`), "rect:done"]);
          })}
          <Each of={rects()} key={line => line}>{line => <Text class="pointer-events-none absolute opacity-0">{line()}</Text>}</Each>
          {/* A jump to one call (the prompt navigator's) and a search hit on it: `target` (default c50). */}
          {probe("probe-reveal", () => store.reveal(String(host.params.target ?? "c50")))}
          {probe("probe-search", () => store.revealMatch({ threadId: "t-sync", itemId: String(host.params.target ?? "c50"), snippet: "" } as Parameters<typeof store.revealMatch>[0]))}
          {/* Scrolls the thread so the run's row is about a third down the viewport (the thread is long: `lead`, `trail`). */}
          {probe("probe-scroll-run", () => {
            const index = store.displayItems().findIndex(item => item.id === "c0");
            store.timeline.ref?.scrollToIndex({ index, animated: false, viewPosition: 0.3 });
          })}
          {/* 500 settled calls arrive in the folded run at once. */}
          {probe("probe-append-500", async () => {
            const thread = store.selectedId()!;
            const own = (await source.timeline(thread, 200)).find(entry => entry.item.id === "c0")!;
            const more = Array.from({ length: 500 }, () => callsOf([timelineItem(record("command", `n${++appended}`, { command: { shell: `echo new ${appended}` }, exitCode: 0, output: "ok", durationMs: 90 }))!])).flat();
            run = [...run, ...more];
            source.notify({ type: "item", item: foldedRun(run), threadId: thread, position: own.position, seq: ++seq } as DataEvent);
          })}
          {probe("probe-say", say)}
          {/* The newest view registered as the run's row never answers a measure (a torn-down view, a hidden window). */}
          {probe("probe-hang-measure", () => measured("timeline-row:c0")({ measure: () => new Promise(() => {}) } as never))}
          {probe("probe-append", () => arrive(record("command", `n${++appended}`, { command: { shell: `echo new ${appended}` }, exitCode: 0, output: "ok", durationMs: 90 })))}
          {probe("probe-append-fail", () => arrive(record("command", `n${++appended}`, { command: { shell: `false # ${appended}` }, exitCode: 1, output: "no", durationMs: 90 })))}
        </View>
      </If>
    </View>
  );
});
