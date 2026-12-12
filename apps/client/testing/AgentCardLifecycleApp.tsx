// Mount the production cards on a single store. The trace reports starts, so a
// completed or interrupted native animation cannot hide a spurious transition.
import { cleanup, host, keymap, List, mount, signal, Text, View } from "nsh";
import { NavPage, NavStack } from "nsh/base";
import type { QuestionItem, TimelineItem, ToolCall } from "../src/data/types";
import { createStore, type Store } from "../src/store";
import { cardMotionTrace, DecisionFold, disclosure } from "../src/ui/cards/CardMotion";
import { picks, WaitingQuestion } from "../src/ui/cards/QuestionCard";
import { QuestionDock } from "../src/ui/cards/QuestionDock";
import { questionInDock, registerQuestionFocus } from "../src/ui/cards/questionFocus";
import { ToolCalls } from "../src/ui/cards/ToolCalls";
import { readGroups } from "../src/ui/cards/ToolCallGroup";
import { frameOf } from "../src/ui/measure";
import { createMobileNav, restoreThreadOnPop } from "../src/ui/mobile/nav";
import { ThreadScreen } from "../src/ui/mobile/ThreadScreen";
import { TimelineRow } from "../src/ui/Timeline";
import { FakeDataSource } from "./fixtures/fake";

const scenario = host.params.scenario;
const question = (id: string): QuestionItem => ({
  id, kind: "question", machine: "Mac mini", runtime: "Claude Code", state: "waiting",
  declinable: scenario === "decline",
  questions: [{
    id: "selection", multiSelect: true, header: "环境", prompt: "选择运行环境", allowOther: true,
    options: ["开发", "预览", "测试", "生产"].map(label => ({ label, description: "保留这个环境现有的配置和运行参数。" })),
  }],
});
const subagent: TimelineItem[] = [
  { kind: "subagent", id: "worker", title: "检查文档", state: "running", body: "" },
  { kind: "approval", id: "read", state: "pending", who: "Claude Code", command: "ls", cwd: ".", reason: "检查文件", subagent: "worker" },
];

function RowReuse() {
  type Row = { id: string; pending: boolean; open: boolean };
  const row = signal<Row>({ id: "old", pending: true, open: true });
  let mounts = 0;
  return (
    <View class="flex-1">
      <View role="button" testID="recycle" onPress={() => row.set({ id: "next", pending: false, open: false })}><Text>改用另一行</Text></View>
      <View role="button" testID="toggle" onPress={() => row.set({ ...row(), open: !row().open })}><Text>切换展开</Text></View>
      <List each={[row()]} keyExtractor={() => "cell"} estimatedItemSize={100} style={{ flex: 1 }}>
        {entry => {
          const mount = ++mounts;
          const details = disclosure(() => entry().open, () => entry().id);
          return (
            <View ref={details.ref} testID={`mount:${mount}`}>
              <DecisionFold identity={() => entry().id} pending={entry().pending} resolved={!entry().pending}>
                <If when={entry().pending} else={<Text testID={`receipt:${entry().id}`}>已决</Text>}>
                  <View role="button" testID="old-action" onPress={() => row.set({ ...row(), pending: false })}><Text>待决</Text></View>
                </If>
              </DecisionFold>
              <If when={entry().open}><View style={{ opacity: details.opacity }}><Text>详情</Text></View></If>
            </View>
          );
        }}
      </List>
    </View>
  );
}

const read = (id: string): ToolCall => ({ id, kind: "read", duration: "", status: "ok", summary: id });
function Groups(props: { store: Store }) {
  const cases: Record<string, Partial<ToolCall>> = {
    failed: { status: "failed" }, running: { status: "running" }, write: { kind: "edit" },
    mixed: { kind: "list" }, exit: { exitCode: 1 }, attachment: { attachments: [{ name: "图.png", size: "1 KB" }] },
  };
  const counts = Object.entries(cases).map(([key, item]) => {
    const rows = [read("one"), read("two"), { ...read("middle"), ...item }, read("four"), read("five")];
    return `${key}=${readGroups(rows, () => false, false).size}`;
  });
  const calls = Array.from({ length: 14 }, (_, index) => read(`step${index}`));
  return (
    <View>
      <Text>{counts.join(" ")}</Text>
      <ToolCalls item={() => ({ kind: "tools", id: "run", calls })} store={props.store} />
    </View>
  );
}

function Stack(props: { store: Store }) {
  const nav = createMobileNav();
  const store = props.store;
  restoreThreadOnPop(nav, store);
  const env = { nav, store, bottomInset: () => 0, now: Date.now };
  const docked = questionInDock(store);
  const report = signal("");
  let revision = 0;
  keymap.bind("f9", async () => {
    const option = await frameOf("touch:option:t-pay:1");
    const footer = await frameOf("touch:submit:t-pay");
    const composer = await frameOf("row:composer-bar");
    report.set(`frames:${++revision}:${JSON.stringify({ option, footer, composer })}`);
  });
  nav.push({ kind: "thread", id: "t-pay" });
  return (
    <View class="flex-1">
      <Text class="pointer-events-none absolute opacity-0">{report()}</Text>
      <View testID="owner"><Text>{docked() ?? "none"}</Text></View>
      <View role="button" testID="push" onPress={() => nav.push({ kind: "thread", id: "t-release" })}><Text>打开子线程</Text></View>
      <View role="button" testID="pop" onPress={nav.pop}><Text>返回原线程</Text></View>
      <NavStack state={nav.stack} class="flex-1">
        {route => (
          <NavPage headerVisible={false} class="flex-1">
            {route.kind === "thread" ? <ThreadScreen env={env} id={route.id} /> : <View />}
          </NavPage>
        )}
      </NavStack>
    </View>
  );
}

function Dock(props: { store: Store }) {
  const s = props.store;
  const focused = signal(0);
  registerQuestionFocus(s, () => focused.update(n => n + 1));
  return (
    <View>
      <QuestionDock store={s} />
      <Text>{`focus-${focused()}`}</Text>
      <Each of={["search", "find", "approval"]} key="index">
        {name => (
          <View testID={name()} role="button" onPress={() => {
            if (name() === "search") s.searchOpen.set(true);
            if (name() === "find") s.findOpen.set(true);
            if (name() === "approval") s.approvalReviewOpen.set(true);
          }}><Text>{name()}</Text></View>
        )}
      </Each>
    </View>
  );
}

const narrow: TimelineItem = {
  kind: "approval", id: "approval-width", state: "pending", who: "Claude Code", command: "ls", cwd: ".", reason: "检查文件",
};
function WidthProbe(props: { store: Store }) {
  const width = signal(520);
  keymap.bind("f9", () => width.set(width() === 520 ? 360 : 520));
  return (
    <View style={{ width: width() }}>
      <TimelineRow item={() => narrow} store={props.store} />
    </View>
  );
}

mount(() => {
  const source = new FakeDataSource({
    connectDelayMs: 0,
    timelineFixture: thread => scenario === "subagent" ? subagent : scenario === "width" ? [narrow] : [question(thread)],
  });
  if (scenario === "decline") Object.assign(source, { commandActions: {
    declineQuestion: async (thread: string, id: string) => source.deliver(thread, { ...question(id), state: "declined" }),
  } });
  const store = createStore(source);
  const trace = signal<string[]>([]);
  if (scenario === "recycle") cardMotionTrace.shadersAvailable = () => false;
  cardMotionTrace.on = event => trace.update(events => [...events, [event.kind, event.identity, event.duration,
    event.fade].filter(Boolean).join("/")]);
  cleanup(() => { cardMotionTrace.on = undefined; cardMotionTrace.shadersAvailable = undefined; });
  const ready = signal(false);
  void store.load().then(() => ready.set(true));
  const render = () => {
    if (scenario === "recycle") return <RowReuse />;
    if (scenario === "groups") return <Groups store={store} />;
    if (scenario === "stack") return <Stack store={store} />;
    if (scenario === "width") return <WidthProbe store={store} />;
    if (scenario === "subagent") return (
      <Each of={store.displayItems()} key={item => item.id}>
        {item => <TimelineRow item={item} store={store} />}
      </Each>
    );
    if (scenario === "arrows") return (
      <View>
        <WaitingQuestion store={store} item={() => question("multi")} />
        <Text>{`picks-${picks(store, "multi").selection?.join("/") ?? ""}`}</Text>
      </View>
    );
    return <Dock store={store} />;
  };
  return (
    <View class="flex-1">
      <View testID="trace"><Text>{trace().join(",") || "idle"}</Text></View>
      <If when={ready()}>{render()}</If>
    </View>
  );
});
