import { host, mount, Scroll, signal, Text, View } from "nsh";
import { AppShell } from "../src/AppShell";
import { createStore } from "../src/store";
import { timelineItem } from "../src/data/record-view";
import type { TimelineItem } from "../src/data/types";
import { commandRenderTest } from "../src/ui/cards/commandRender";
import { mobileCard } from "../src/ui/mobile/cards/registry";
import { FakeDataSource } from "./fixtures/fake";
import { FakeProjectSource } from "./fixtures/projects";

commandRenderTest.transformLines = undefined;
commandRenderTest.measure = undefined;
commandRenderTest.watchdogMs = host.params.watchdog ? Number(host.params.watchdog) : undefined;
if (host.params.fault === "single-blank" || host.params.fault === "single-blank-then-zero-on-resize") {
  commandRenderTest.transformLines = ({ mode, lines }) => (mode === "single" ? [] : lines);
}
if (host.params.fault === "single-blank-then-zero-on-resize") {
  let initialWidth: number | null = null;
  let resized = false;
  commandRenderTest.measure = async ({ testID, mode, role, view }) => {
    const rect = await (view as { measure: () => Promise<{ bounds: { origin: { x: number; y: number }; size: { width: number; height: number } }; pagePosition: { x: number; y: number } }> }).measure();
    if (testID === "full-command:itm_long" && mode === "lines" && role === "container" && rect.bounds.size.width > 0) {
      if (initialWidth === null) initialWidth = rect.bounds.size.width;
      else if (Math.abs(rect.bounds.size.width - initialWidth) > 10) resized = true;
    }
    if (resized && testID === "full-command:itm_long" && mode === "lines" && role === "text") {
      return { ...rect, bounds: { ...rect.bounds, size: { ...rect.bounds.size, height: 0 } } };
    }
    return rect;
  };
}


const lineCount = host.params.lines === "60" ? 60 : host.params.lines === "1" ? 1 : 31;
const length = lineCount === 1 ? 5000 : lineCount === 31 ? 1672 : 3240;
const makeLine = (index: number) => "echo line-" + String(index).padStart(2, "0") + "-" + "abcdefghij".repeat(4).slice(0, 38);
const rows = Array.from({ length: lineCount }, (_, i) => makeLine(i));
const ending = "-fixture-end";
rows[rows.length - 1] += ending;
const joined = rows.join("\n");
rows[rows.length - 1] = rows.at(-1)!.slice(0, -ending.length) + "q".repeat(length - joined.length) + ending;
const shell = rows.join("\n");
if (shell.length !== length) throw new Error("Unexpected synthetic command size");
const rememberable = host.params.argv === "1";
const mainCommand = rememberable ? ["sh", "-c", shell] : { shell };
const item = timelineItem({
  item: "itm_long", kind: "approval_request", status: "waiting", ts: 1,
  data: {
    type: "command", request: "apr_long", bind: "fixture_bind", command: mainCommand, tool: "Bash",
    scope: ["once", "session"], choices: ["approve_once", "approve_session", "decline"],
    action: { command: mainCommand, cwd: "/fixture" },
  },
})!;

// A command preview only: the fake source records approvals and never starts a runtime.
const useWrappedChild = host.params.wrappedChild === "1";
const wrappedChildShell = [
  "/bin/zsh -c '/usr/local/bin/docker run --rm --pull=never --network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges --user 65534:65534 --pids-limit=16 --memory=32m --mount type=bind,src=/private/tmp/bosun-retest.sample/o07,dst=/qa,readonly busybox:1.37 cat /qa/marker.txt'",
  // The comment pushes the preview over its explicit fold threshold even with headless font metrics.
  "# " + "read-only approval fixture ".repeat(8) + "fixture-tail",
].join("\n");
const childCommand = { shell: useWrappedChild ? wrappedChildShell : "echo right-child-ok" };

const rightChildApproval = timelineItem({
  item: "itm_right_child", kind: "approval_request", status: "waiting", ts: 2,
  data: {
    type: "command", request: "apr_right_child", bind: "right_child_bind", command: childCommand, tool: "Bash",
    scope: ["once"], choices: ["approve_once", "decline"],
    action: { command: childCommand, cwd: "/fixture" },
  },
})!;

const rightSubagentCard: TimelineItem = {
  kind: "subagent",
  id: "sa-right",
  title: "子智能体检查",
  state: "running",
  runtime: "Claude Code",
  body: "等待执行检查命令",
  prompt: "检查子智能体命令",
  startedAt: Date.now() - 10_000,
};

const rightSubagentApproval: TimelineItem = {
  ...timelineItem({
    item: "sa-ap-right", kind: "approval_request", status: "waiting", ts: 3,
    data: {
      type: "command", request: "apr_sa_right", bind: "sa_right_bind", command: { shell: "echo right-subagent-ok" }, tool: "Bash",
      scope: ["once"], choices: ["approve_once", "decline"],
      action: { command: { shell: "echo right-subagent-ok" }, cwd: "/fixture" },
    },
  })!,
  subagent: "sa-right",
};

mount(() => {
  const phone = host.params.phone === "1";
  const right = host.params.right;
  const calls = signal<string[]>([]);
  class TrackedSource extends FakeDataSource {
    override async approve(threadId: Parameters<FakeDataSource["approve"]>[0], itemId: Parameters<FakeDataSource["approve"]>[1], decision: Parameters<FakeDataSource["approve"]>[2], options?: Parameters<FakeDataSource["approve"]>[3]) {
      calls.update((list) => [...list, `${itemId}:${decision}`]);
      return super.approve(threadId, itemId, decision, options);
    }
  }
  const store = createStore(new TrackedSource({
    connectDelayMs: 0,
    timelineFixture: (id, items) => {
      if (id === "t-pay") {
        if (host.params.cards === "1") {
          return [...items.filter((row) => row.kind !== "approval"), item];
        }
        return right === "subagent" ? [item, rightSubagentCard, rightSubagentApproval] : [item];
      }
      if (right === "child" && id === "t-berth") {
        return [rightChildApproval];
      }
      return items;
    },
  }));
  void store.load().then(() => store.select("t-pay"));
  return <View class="min-h-0 flex-1 bg-background">
    <If when={phone} else={<AppShell store={store} projectSource={new FakeProjectSource()} />}>
      <View style={{ width: 320 }} class="min-h-0 flex-1">
        <Scroll testID="phone-approval-list" class="min-h-0 flex-1" contentClass="px-4 py-3">
          <Each of={store.displayItems().filter(row => row.id === item.id)} key="index">{row => mobileCard(store, row())}</Each>
        </Scroll>
      </View>
    </If>
    <Text testID="approve-log" class="absolute opacity-0">{`approve-log:${calls().join("|")}`}</Text>
  </View>;
});
