// Test app for ToolRuns.test.tsx and ToolCardsScreenshots.test.tsx (#578): the thread's rows for tool-call runs,
// single calls, file-change cards and the end-of-turn rollup, from records as a live thread has them. The scenario is the
// host param `scenario`; `live` also starts a run on the thread, so its trailing tool run is the live one. Synthetic
// data only, on the fake source; no native `bosun/*` module, so it runs headless.
import { host, mount, signal, Scroll, Text, View } from "nsh";
import type { RecordBody } from "@bosun/protocol";
import { timelineItem } from "../src/data/record-view";
import type { DataEvent, TimelineItem } from "../src/data/types";
import { createStore } from "../src/store";
import { rectsOf } from "../src/ui/measure";
import { TimelineRow } from "../src/ui/Timeline";
import { FakeDataSource } from "./fixtures/fake";

const record = (kind: RecordBody["kind"], item: string, data: RecordBody["data"], status: RecordBody["status"] = "completed"): RecordBody =>
  ({ item, kind, data, status, ts: 1, run: "run_1" }) as RecordBody;
const say = (item: string, text: string) => record("assistant_message", item, { text });
const ask = (text: string) => record("user_message", "u_1", { text, origin: "user" });
const read = (item: string, path: string, status: RecordBody["status"] = "completed", durationMs?: number) =>
  record("tool_call", item, { server: "claude", name: "Read", input: { file_path: path }, ...(durationMs && { durationMs }) }, status);
const grep = (item: string, pattern: string) =>
  record("tool_call", item, { server: "claude", name: "Grep", input: { pattern }, output: { matches: "7 处" }, durationMs: 200 });
const run = (item: string, command: string, extra: RecordBody["data"] = {}, status: RecordBody["status"] = "completed") =>
  record("command", item, { command: { shell: command }, ...extra }, status);
const ask2 = (text: string) => record("user_message", "u_2", { text, origin: "user" });
const change = (item: string, changes: Record<string, unknown>[]) => record("file_change", item, { changes });

// Browser and computer-use steps, in the shapes of real records (names and fields from Codex's `cua_repl` `js` tool, with the
// `title` the model gives each step, and from Claude's browser MCP servers; every value here is invented).
const surface = (kind: "browserUse" | "computerUse") => ({ _meta: { "codex/toolSurface": { kind } } });
const cua = (item: string, title: string, status: RecordBody["status"] = "completed", kind: "browserUse" | "computerUse" = "browserUse", extra: RecordBody["data"] = {}) =>
  record("tool_call", item, {
    server: "cua_repl", name: "js", input: { code: "await app.click(12)", title },
    ...(status !== "running" && { output: { content: [{ type: "text", text: `${title}: done` }], isError: false, ...surface(kind) } }),
    durationMs: 900, ...extra,
  }, status);
const browser = (item: string, name: string, input: Record<string, unknown>, status: RecordBody["status"] = "completed", output?: string) =>
  record("tool_call", item, { server: "Claude_Browser", name, input, ...(output && { output }), durationMs: 600 }, status);
const stepTitles = [
  "Opening the project settings", "Enabling push notifications", "Reviewing the app registration", "Registering the host identifier",
  "Verifying the saved identifier", "Starting the extension registration", "Selecting the identifier type", "Opening the extension form",
  "Entering the extension identifier", "Registering the extension", "Verifying both identifiers in the portal", "Opening the store console",
  "Reading the agreement notice", "Checking the build list",
];

const unified = (path: string, hunk: string) => `--- a/${path}\n+++ b/${path}\n${hunk}`;
const signDiff = unified("src/pay_core/sign.py",
  "@@ -88,5 +88,6 @@\n def verify(body):\n-    raw = json.dumps(body)\n+    raw = request.get_data()\n+    if raw is None: raise BadRequest()\n     sig = hmac_sha256(secret, raw)\n     log.debug(\"verified\")\n     return sig\n");
const testDiff = "--- /dev/null\n+++ b/tests/test_sign.py\n@@ -0,0 +1,3 @@\n+def test_signature():\n+    body = \"中文商品\".encode()\n+    assert verify(body)\n";

const longOutput = Array.from({ length: 400 }, (_, i) => `line ${String(i + 1).padStart(3, "0")}: tests/test_sign.py::test_case_${i} PASSED`).join("\n");

const scenarios: Record<string, RecordBody[]> = {
  grouped: [
    ask("检查文件"), read("a", "/work/a.ts"), read("b", "/work/b.ts"), read("c", "/work/c.ts"),
    run("check", "bun test", { exitCode: 0, output: "3 passed" }), read("d", "/work/d.ts"), read("e", "/work/e.ts"),
    grep("g1", "one"), grep("g2", "two"), grep("g3", "three"), say("done", "完成"),
  ],
  approved: [
    ask("检查工作树"),
    record("reasoning", "thought", { summary: ["先核对工作区状态。"] }),
    ...["git status", "rg 'a|b' file", "git diff"].flatMap((command, i) => {
      const native = { provider: "codex", thread: "thread", turn: "turn", item: "call-" + i };
      const feedback = i === 1 ? { exitCode: 1, outputBytes: 0,
        commandActions: [{ type: "search", query: "a|b", command }] } : { exitCode: 0 };
      return [
        { ...run("cmd" + i, command, feedback, i === 1 ? "failed" : "completed"), native },
        { ...record("approval_request", "receipt" + i, { type: "command", request: "req" + i, command: { shell: command },
          choices: ["approve_once", "decline"], scope: ["once"], resolution: { decision: "approve_once", by: "dev_test", at: 1 } }), native },
      ];
    }),
    say("done", "检查完成。"),
  ],
  // Two or more calls: one line with the sentence; everything settled well, so a quiet check.
  settled: [
    ask("看下签名校验"), read("c1", "/work/pay/src/sign.py", "completed", 400), read("c2", "/work/pay/src/callback.py"), grep("c3", "SignatureMismatch"),
    run("c4", "pytest tests/test_sign.py", { exitCode: 0, output: "12 passed in 1.84s", durationMs: 12_000 }), say("a1", "签名校验已经看完。"),
  ],
  // The trailing run of a working thread: present tense, the newest call by name, a pulse.
  live: [
    ask("跑一下测试"), read("c1", "/work/pay/src/sign.py"), read("c2", "/work/pay/src/callback.py"),
    run("c3", "pytest tests/test_sign.py", {}, "running"),
  ],
  // A failed call opens the run by itself, and the row opens with the error in danger ink.
  failed: [
    ask("检查健康接口"), read("c1", "/work/pay/src/health.py", "completed", 300),
    run("c2", "curl -sf https://pay.example/health", { exitCode: 7, output: "curl: (7) Failed to connect to pay.example port 443", durationMs: 2_100 }),
    run("c3", "sleep 60", {}, "interrupted"),
  ],
  // A call the record never settled, in a thread that is not working: no spinner, no check.
  orphan: [ask("继续"), read("c1", "/work/pay/src/sign.py"), run("c2", "pytest", {}, "running"), say("a1", "上次的运行没有结束。")],
  // One call is its own row, not a run.
  single: [ask("看一眼"), read("c1", "/work/pay/src/sign.py", "completed", 400), say("a1", "好的。")],
  // Output: 400 lines, cut at the head until asked for; and a record that kept only part of its output.
  output: [
    ask("跑全部测试"),
    run("c1", "pytest -v", { exitCode: 1, output: longOutput, durationMs: 31_000 }),
    run("c2", "pytest -v --maxfail=1", { exitCode: 1, output: `${"x".repeat(4_500)}\nlast line`, outputTruncated: true }),
  ],
  "output-reopen": [
    ask("读取图片技能说明"),
    run("skill", "cat imagegen/SKILL.md", { exitCode: 0, output: longOutput, durationMs: 110 }),
    grep("next-tool", "notes"),
    ...Array.from({ length: 22 }, (_, i) => say(`after-output-${i}`, `After output ${i + 1}`)),
  ],
  // A run of 75 calls (the thread loads its latest 80 records).
  longrun: [ask("全部检查"), ...Array.from({ length: 75 }, (_, i) => run(`c${i}`, `echo ${i}`, { exitCode: 0, output: `${i}` }))],
  // A single file change, with its diff.
  file: [ask("修一下"), change("f1", [{ path: "src/pay_core/sign.py", kind: "update", diff: signDiff }]), say("a1", "改好了。")],
  // Claude's marker-only hunk: the lines count the excerpt, so the card shows none.
  snippet: [ask("改一行"), change("f1", [{ path: "src/pay_core/sign.py", kind: "update", diff: unified("src/pay_core/sign.py", "@@\n-    raw = json.dumps(body)\n+    raw = request.get_data()\n     sig = hmac_sha256(secret, raw)\n") }]), say("a1", "改好了。")],
  // Several files, a rename, a deleted file, a cut-off diff and a snippet: the rollup closes the turn.
  rollup: [
    ask("改签名和测试"),
    change("f1", [{ path: "src/pay_core/sign.py", kind: "update", diff: signDiff }]),
    say("a1", "再补测试。"),
    change("f2", [{ path: "tests/test_sign.py", kind: "add", diff: testDiff }]),
    change("f3", [{ path: "docs/callbacks.md", kind: "update", diff: "@@ -1 +1 @@\n-old", diffTruncated: true }]),
    change("f4", [{ path: "src/old_sign.py", kind: "update", movePath: "src/legacy_sign.py", diff: "--- a/src/old_sign.py\n+++ b/src/legacy_sign.py\n@@ -1,2 +1,2 @@\n-a\n+b\n same\n" }]),
    change("f5", [{ path: "src/tmp.py", kind: "delete", diff: "--- a/src/tmp.py\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-one\n-two\n" }]),
    say("a2", "改完了。"),
  ],
  // A command still running when the user steers the agent: the turn goes on.
  steer: [
    ask("跑一下"), read("c1", "/work/pay/src/sign.py"), run("c2", "npm run dev", {}, "running"),
    record("user_message", "u_2", { text: "顺便看下日志", origin: "user", delivery: "steer" }),
  ],
  // A record that never settled, then a message that started another turn: only an orphan.
  stale: [ask("先跑"), read("c1", "/work/pay/src/sign.py"), run("c2", "pytest", {}, "running"), ask2("接着做别的"), say("a1", "好的。")],
  // Seven commands: one line, "已运行 7 条命令".
  shells: [ask("看下发布流程"), ...Array.from({ length: 7 }, (_, i) =>
    run(`c${i}`, ["git status --short", "ls .github/workflows", "cat release.yml", "gh run list --limit 5", "rg -n bundle apps", "git log --oneline -5", "bun test"][i]!,
      { exitCode: 0, output: "ok", durationMs: 300 + i * 40 })), say("a1", "找到了发布工作流。")],
  // Browser steps settled well: the title each step carries, the browser glyph (the result says it drove a browser).
  steps: [ask("注册标识符"), cua("s1", stepTitles[0]!), cua("s2", stepTitles[1]!), cua("s3", stepTitles[2]!), cua("s4", stepTitles[3]!), cua("s5", stepTitles[4]!), say("a1", "已注册。")],
  // Fourteen steps: more than eight, so the list scrolls in an area of its own.
  stepslong: [ask("全部走一遍"), ...stepTitles.map((title, i) => cua(`s${i}`, title)), say("a1", "全部完成。")],
  // Fourteen rows of a real Claude run: a thought (with its text and a duration) before every command, so a long list has thoughts
  // among its rows, the way the list scrolls under its edge fades.
  thoughtslong: [ask("全部走一遍"), ...Array.from({ length: 7 }, (_, i) => [
    record("reasoning", `t${i}`, { summary: [], text: `先想第 ${i + 1} 步。`, durationMs: 2_000 + i * 1_000 }),
    run(`k${i}`, `step-${i}`, { exitCode: 0, output: "ok", durationMs: 300 }),
  ]).flat(), say("a1", "全部完成。")],
  // The trailing run of a working thread: three done, the fourth running (the ticker shows it, fading).
  stepslive: [ask("注册标识符"), cua("s1", stepTitles[0]!), cua("s2", stepTitles[1]!), cua("s3", stepTitles[2]!), cua("s4", stepTitles[3]!, "running")],
  // Thirteen steps, the last still running: a long list that is live.
  stepslivelong: [ask("全部走一遍"), ...stepTitles.slice(0, 12).map((title, i) => cua(`s${i}`, title)), cua("s12", stepTitles[12]!, "running")],
  // Thirteen steps, two old ones failed (a window always shows them) and the last still running: a live list that scrolls
  // without anyone having asked for more; the run opens by itself on the failures, and the reader's own press shows the window.
  stepslivefail: [ask("全部走一遍"), ...stepTitles.slice(0, 12).map((title, i) => i === 1 || i === 2
    ? record("tool_call", `s${i}`, { server: "cua_repl", name: "js", input: { code: "await app.click(99)", title }, error: { message: "Element not found" } }, "failed")
    : cua(`s${i}`, title)), cua("s12", stepTitles[12]!, "running")],
  // A failed step opens the run: the error is the result's text.
  stepsfailed: [
    ask("注册标识符"), cua("s1", stepTitles[0]!), cua("s2", stepTitles[1]!),
    record("tool_call", "s3", { server: "cua_repl", name: "js", input: { code: "await app.click(99)", title: "Registering the extension" }, error: { message: "Element not found: Register" } }, "failed"),
    say("a1", "注册失败了。"),
  ],
  // Claude's browser tools: no title in the record for most, so each line is derived from the tool and its target; a typed
  // password is hidden in the detail; a step the record never settled is an orphan when the thread is idle.
  claudesteps: [
    ask("登录并截图"),
    browser("b1", "navigate", { url: "https://console.example.com/login", tabId: "3" }, "completed", "Navigated"),
    browser("b2", "preview_fill", { serverId: "s1", selector: "input[name=password]", value: "hunter2-not-real" }),
    browser("b3", "preview_click", { serverId: "s1", selector: "button[type=submit]" }),
    record("tool_call", "b4", { server: "Claude_Browser", name: "computer", input: { action: "left_click", coordinate: [120, 340], action_summary: "Click the Register button" } }),
    browser("b5", "preview_screenshot", { serverId: "s1" }),
    browser("b6", "find", { tabId: "3", query: "Create button" }, "running"),
  ],
  // A diff of 2100 lines: the box shows 2000.
  bigdiff: [ask("生成数据"), change("f1", [{ path: "data/big.txt", kind: "add",
    diff: `--- /dev/null\n+++ b/data/big.txt\n@@ -0,0 +1,2100 @@\n${Array.from({ length: 2100 }, (_, i) => `+line ${i + 1}`).join("\n")}\n` }]), say("a1", "好了。")],
  // Two reads; a failed command arrives later (the probe), after the reader may have shut the run.
  grow: [ask("开始"), read("c1", "/work/pay/src/sign.py"), read("c2", "/work/pay/src/callback.py")],
  // A file change that says "running": restored, never settled (not working), or really in progress (working).
  filerun: [ask("改一下"), record("file_change", "f1", { changes: [{ path: "src/pay_core/sign.py", kind: "update" }] }, "running")],
  // Twenty-five files: the rollup shows twenty and 显示更多.
  many: [ask("批量改"), ...Array.from({ length: 25 }, (_, i) =>
    change(`f${i}`, [{ path: `src/mod${String(i).padStart(2, "0")}.ts`, kind: "update", diff: unified(`src/mod${String(i).padStart(2, "0")}.ts`, "@@ -1 +1 @@\n-a\n+b\n") }])), say("a1", "完成。")],
};

class Source extends FakeDataSource {
  private heard = new Set<(event: DataEvent) => void>();
  notify = (event: DataEvent) => { for (const listener of this.heard) listener(event); };
  override subscribe(listener: (event: DataEvent) => void) {
    this.heard.add(listener);
    const stop = super.subscribe(listener);
    return () => { this.heard.delete(listener); stop(); };
  }
}

const scenario = String(host.params.scenario ?? "settled");
const records = scenario === "commands" ? scenarios.approved!.filter(row => row.kind !== "reasoning") : scenarios[scenario] ?? scenarios.settled!;
const items = records.flatMap(body => timelineItem(body) ?? []);
const source = new Source({ connectDelayMs: 0, timelineFixture: (thread, fallback) => thread === "t-sync" ? items : fallback });

let seq = 9_100;
let stepsSent = 0;

mount(() => {
  const store = createStore(source);
  const shown = signal(true);
  const rects = signal<string[]>([]);
  const outputScroll = signal({ offset: 0, height: 0 });
  void store.load().then(() => {
    store.select("t-sync");
    if (scenario === "live" || scenario.startsWith("stepslive") || host.params.working === "1") source.notify({ type: "turn", threadId: "t-sync", run: "run_live", seq: 9_000 } as DataEvent);
  });
  // Probes, outside the thread's column: unmount and mount the rows again (rows are recycled in the real list), and a record
  // that arrives while the thread works.
  const arrive = async (item: TimelineItem) => {
    const thread = store.selectedId()!;
    const [latest] = await source.timeline(thread, 1);
    source.notify({ type: "item", item, threadId: thread, position: { epoch: latest!.position.epoch, seq: latest!.position.seq + 1 }, seq: ++seq } as DataEvent);
  };
  const probe = (name: string, run: () => void | Promise<void>) => (
    <View role="button" testID={name} onPress={() => void run()} class="bg-surface px-1"><Text class="text-[10px]">{name}</Text></View>
  );
  return (
    <View class="flex-1">
      <Scroll testID="tool-cards" class="flex-1 bg-background"
        {...(scenario === "output-reopen" && { onScroll: e => outputScroll.set({
          offset: Math.round(e.offset.y), height: Math.round(e.contentSize.height),
        }) })}>
        <View class="gap-1 py-4">
          <If when={shown()}>
            <Each of={store.displayItems()} key={(item: TimelineItem) => item.id}>
              {(item) => <TimelineRow item={item} store={store} phone={host.params.phone === "1"} />}
            </Each>
          </If>
        </View>
      </Scroll>
      <If when={scenario === "output-reopen"}>
        <Text>{`Output scroll: ${outputScroll().offset}/${outputScroll().height}`}</Text>
      </If>
      <If when={host.params.probes === "1"}>
      <View class="absolute bottom-1 right-1 flex-row gap-2">
        {probe("probe-rects", async () => {
          const all = await rectsOf("");
          rects.set(Object.entries(all).map(([name, r]) => `rect:${name}=${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.width)},${Math.round(r.height)}`));
        })}
        <Each of={rects()} key={line => line}>{line => <Text class="pointer-events-none absolute opacity-0">{line()}</Text>}</Each>
        {probe("probe-hide", () => shown.set(false))}
        {probe("probe-show", () => shown.set(true))}
        {probe("probe-fail", () => arrive(timelineItem(run("c3", "pytest -x", { exitCode: 1, output: "1 failed" }))!))}
        {probe("probe-step", () => arrive(timelineItem(cua(`n${++stepsSent}`, `Next step ${stepsSent}`))!))}
        {probe("probe-end", () => { source.notify({ type: "turn", threadId: "t-sync", run: null, seq: ++seq } as DataEvent); })}
      </View>
      </If>
    </View>
  );
});
