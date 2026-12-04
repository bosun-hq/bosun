// Test app for ThreadRows.test.tsx: the thread page's rows on the fake source, from the records a
// live thread has. A reply in every Markdown form the board shows, a recorded reasoning item, the
// user's own bubble, a run of calls folded into one 工作记录 line, and the status and question cards.
import { host, mount, signal, Text, View } from "nsh";
import { framesOf } from "../src/ui/measure";
import { TouchProbe } from "./touchProbe";
import { FakeDataSource } from "./fixtures/fake";
import { timelineItem } from "../src/data/record-view";
import { createStore } from "../src/store";
import { TimelineRow } from "../src/ui/Timeline";
import { WARNING_ITEMS } from "./warnings";

export const REPLY = [
  "## 根因",
  "**签名校验** 用 `json.dumps(body)` 重新序列化，中文被转义。见 [修复说明](https://example.com/fix)。",
  "- 读取原始请求体",
  "- 校验 HMAC",
  "```py\nraw = request.get_data()\nsig = hmac_sha256(secret, raw)\n```",
  "> 只改这里，L94 的日志级别保持原样。",
  "![截图](https://example.com/shot.png)",
].join("\n\n");

/** A fixture path-like text longer than the 808pt timeline column. */
export const LONG_WARNING = "Fixture config warning: cannot read /Users/fixture/workspace/projects/a-very-long-directory-name/" +
  "another-long-directory-name/yet-another-path-segment/nested-config-directory/settings.toml because it is deliberately long";

const record = (item: string, kind: string, status: string, data: Record<string, unknown>) =>
  timelineItem({ item, kind, status, ts: 1, data } as never)!;
const rows = [
  { kind: "user" as const, id: "rows-u1", md: "**线上** 偶发 500，看下 `pay-callback.log`", meta: "来自 iPhone · 10:02" },
  { kind: "assistant" as const, id: "rows-a1", md: REPLY, streaming: false, meta: "Mac mini · Claude Code · 10:12" },
  record("itm_think", "reasoning", "completed", { summary: [], text: "先看日志，再看签名。" }),
  { kind: "assistant" as const, id: "rows-a2", md: "我跑几条命令。", streaming: false },
  // One run: a failed command, a tool call and more thinking.
  record("itm_cmd", "command", "completed", { command: { shell: "curl -sf https://pay.example/health" }, exitCode: 7, output: "curl: (7) Failed to connect" }),
  record("itm_tool", "tool_call", "completed", { server: "berth", name: "list_services", input: { project: "pay", region: "hk" }, output: { count: 4 } }),
  record("itm_think2", "reasoning", "completed", { summary: ["健康检查不通，换个办法"], text: null }),
  { kind: "assistant" as const, id: "rows-a3", md: "还有两件事。", streaming: false },
  // What every adapter writes on a stop: shown by its code as one quiet line, never its English text.
  record("itm_i", "notice", "completed", { level: "info", code: "interrupt_requested", text: "Interrupt requested" }),
  record("itm_n", "notice", "completed", { level: "info", code: "server_restarted", text: "bosund restarted; the run was cancelled." }),
  // Runtime configuration warnings (fixture text): two of them twice, as a runtime that repeats them at startup, then an error.
  record("itm_w1", "notice", "completed", { level: "warning", code: "configWarning", text: "Fixture config warning: unknown key `fixture_key`" }),
  record("itm_w2", "notice", "completed", { level: "warning", code: "configWarning", text: "Fixture config warning: unknown key `fixture_key`" }),
  record("itm_w3", "notice", "completed", { level: "warning", code: "configWarning", text: "Fixture config warning: invalid value for `fixture_mode`" }),
  // A warning the person may need to act on keeps its card, and so splits the run; then one long path-like config warning.
  record("itm_wa", "notice", "completed", { level: "warning", code: "plan_changed", text: "Fixture plan changed after it was shown; review it again." }),
  record("itm_w5", "notice", "completed", { level: "warning", code: "configWarning", text: LONG_WARNING }),
  record("itm_e", "error", "failed", { class: "transport_error", message: "codex app-server exited", retryable: true }),
  record("itm_k", "compaction", "completed", { beforeTokens: 182000, afterTokens: 24000 }),
  // A Codex writer's own configuration warnings (testing/warnings.ts): one group, a block each, opened by a tap.
  ...WARNING_ITEMS,
  record("itm_q", "question", "waiting", { request: "qst_1", questions: [{ id: "q1", header: "安装方式", prompt: "怎么装到测试环境？", multiSelect: false, allowOther: true,
    options: [{ label: "发预发布", recommended: true }, { label: "给我 SSH 手动装" }] }] }),
  record("itm_qt", "question", "waiting", { request: "qst_2", questions: [{ id: "q1", header: "", prompt: "L94 的日志级别要保留吗？" }] }),
];
const source = new FakeDataSource({
  connectDelayMs: 0,
  timelineFixture: (thread, items) => thread === "t-pay" ? [...items, ...rows] : items,
});

mount(() => {
  const store = createStore(source);
  void store.load();
  // Pressing `probe-frames` writes the size of each warning row as "frame:<id>=<w>x<h>" (a headless layout check).
  const report = signal<string[]>([]);
  return (
    <View class="flex-1 p-4">
      <View class="absolute left-2 top-0" style={{ width: 1, height: 1 }}>
        <View testID="probe-frames" style={{ width: 1, height: 1 }} onPress={() => void framesOf("warning-row:").then(frames =>
          report.set(Object.entries(frames).map(([id, f]) => `frame:${id}=${Math.round(f.width)}x${Math.round(f.height)}`)))} />
        <Each of={report()} key={line => line}>{line => <Text class="pointer-events-none absolute opacity-0">{line()}</Text>}</Each>
      </View>
      <TouchProbe />
      <Each of={store.displayItems().filter(row => rows.some(r => r.id === row.id) ||
        row.kind === "warning_group" && row.members.some(member => rows.some(r => r.id === member)))} key={row => row.id}>
        {(item) => <TimelineRow item={item} store={store} phone={host.params.phone === "1"} />}
      </Each>
    </View>
  );
});
