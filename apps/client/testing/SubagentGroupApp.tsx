// Test app for SubagentGroups.test.tsx and SubagentScreenshots.test.tsx (#578): one thread of the fake source whose
// timeline is one parallel-subagent scenario, drawn by the thread's own rows (no Desktop, no native modules).
// Fixtures only: synthetic subagents, never a real conversation. `host.params.scenario` picks the scenario,
// `host.params.dark` switches the appearance.
import { host, mount, Text, View } from "nsh";
import { SUBAGENT_THREAD_ID } from "../src/data/subagentFixtures";
import type { SubagentItem, TimelineItem } from "../src/data/types";
import { createStore } from "../src/store";
import { TimelineRow } from "../src/ui/Timeline";
import { FakeDataSource } from "./fixtures/fake";
import { subagentItems } from "./fixtures/subagentRecords";

const SEC = 1_000;
const RUN = "run-demo";
const at = Date.now();

const prompt = "只读 src/pay_core 下与签名相关的文件，说明为什么带中文商品名的回调签名不一致，不要改文件。";

const kid = (id: string, state: SubagentItem["state"], over: Partial<SubagentItem> = {}): SubagentItem =>
  ({ kind: "subagent", id, state, title: id, body: "", prompt, run: RUN, runtime: "Claude Code", ...over });

const approval = (id: string, agent: string): TimelineItem => ({
  kind: "approval", id, who: "Claude Code · Mac mini", cwd: "~/work/pay-gateway", command: "grep -rn SignatureMismatch logs/ > /tmp/mismatch.txt",
  reason: "把匹配的日志行写到临时文件", state: "pending", subagent: agent,
});

const intro: TimelineItem[] = [
  { kind: "user", id: "u1", md: "回调偶发 500，分头查签名、重试队列和日志采样。" },
  { kind: "assistant", id: "a1", md: "我开几个子智能体并行排查，结果回来后一起汇总。", streaming: false },
];

const sign = (over: Partial<SubagentItem> = {}) => kid("sa-sign", "running", {
  title: "查签名校验", body: "运行 `pytest tests/test_sign.py -x`", startedAt: at - 134 * SEC, ...over });
const retry = (over: Partial<SubagentItem> = {}) => kid("sa-retry", "running", {
  title: "查重试队列", body: "读取 src/pay_core/retry.py", startedAt: at - 126 * SEC, ...over });
const logs = (over: Partial<SubagentItem> = {}) => kid("sa-logs", "running", {
  title: "查日志采样", body: "grep -rn SignatureMismatch logs/", startedAt: at - 98 * SEC, ...over });

const result = "根因在 `verify_signature()`：它用 `json.dumps(body)` 重新序列化后算 HMAC，中文被转义，和对方签名时的原始字节不一致。\n\n建议：\n\n- 改为对 `request.get_data()` 的原始字节签名\n- 补一个带中文商品名的回调测试\n- 日志级别保持原样";

const scenarios: Record<string, TimelineItem[]> = {
  // One subagent: its own card, as before.
  single: [...intro, sign()],
  // Three running at once.
  running: [...intro, sign(), retry(), logs()],
  // Two running and one failed already: the early alert.
  mixed: [...intro, sign(), retry(), logs({ state: "failed", body: "测试环境没有启动，pytest 超时。", endedAt: at - 30 * SEC })],
  // All settled, every record carries its times and tokens.
  done: [...intro,
    sign({ state: "done", body: result, endedAt: at - 20 * SEC, tokens: 18_400, role: "Explore" }),
    retry({ state: "done", body: "重试队列没有积压，最近 24 小时深度为 0。", endedAt: at - 40 * SEC, tokens: 9_100 }),
    logs({ state: "done", body: "采样里有 14 条 SignatureMismatch，全部带中文商品名。", endedAt: at - 12 * SEC, tokens: 6_300 })],
  // The last one waits for the user's approval inside its own card: the group lists it first.
  waiting: [...intro,
    retry({ state: "done", body: "重试队列没有积压。", endedAt: at - 40 * SEC }), sign(),
    logs({ prompt }), approval("ap-logs", "sa-logs")],
  // A record whose state this build cannot read, beside a finished one.
  unknown: [...intro, sign({ state: "unknown", body: "运行 `pytest tests/test_sign.py -x`" }),
    retry({ state: "done", body: "重试队列没有积压。", endedAt: at - 40 * SEC })],
  "single-unknown": [...intro, sign({ state: "unknown" })],
  // An unknown child that also waits on an approval of its own: it still gets its pill and its group opens.
  "unknown-waiting": [...intro, sign({ state: "unknown" }), approval("ap-sign", "sa-sign"), retry({ state: "done", body: "重试队列没有积压。", endedAt: at - 40 * SEC })],
  // A synthetic Claude Code turn: two cards with the approval of each spawn call between them.
  "claude-spawns": subagentItems(),
  // A settled subagent with a long result: a few lines and 显示更多.
  clamp: [...intro, sign({ state: "done", body: result, endedAt: at - 20 * SEC, tokens: 18_400, role: "Explore" })],
};

const scenario = String(host.params.scenario ?? "running");

// Records that arrive after the first render, as a live source delivers them (`host.params.controls`).
const later: Record<string, TimelineItem[]> = {
  // A fourth sibling joins the run.
  sibling: [kid("sa-extra", "running", { title: "查幂等键", body: "读取 src/pay_core/idempotency.py", startedAt: at - 20 * SEC })],
  // A sibling that was running starts waiting on an approval.
  wait: [approval("ap-late", "sa-retry")],
  // A stale progress tick arrives for the child that already finished.
  stale: [kid("sa-logs", "running", { title: "查日志采样", body: "grep -rn x logs/", startedAt: at - 98 * SEC })],
};

mount(() => {
  const source = new FakeDataSource({
    connectDelayMs: 0, subagents: true, subtaskRunMs: 300,
    timelineFixture: (thread, items) => thread === SUBAGENT_THREAD_ID ? scenarios[scenario] ?? items : items,
  });
  const store = createStore(source);
  void store.load().then(() => store.select(SUBAGENT_THREAD_ID));
  return (
    <View testID="rows" class="flex-1 bg-background p-4">
      <If when={host.params.controls}>
        <View class="flex-row gap-2">
          <Each of={Object.keys(later)} key={(name) => name}>
            {(name) => (
              <View role="button" testID={`deliver:${name()}`} onPress={() => later[name()]!.forEach((item) => source.deliver(SUBAGENT_THREAD_ID, item))}
                class="h-7 justify-center rounded-full bg-fill px-3">
                <Text class="text-xs text-title">{name()}</Text>
              </View>
            )}
          </Each>
        </View>
      </If>
      <Each of={store.displayItems()} key={(row) => row.id}>
        {(item) => <TimelineRow item={item} store={store} />}
      </Each>
    </View>
  );
});
