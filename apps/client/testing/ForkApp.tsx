// Test app for Fork.test.tsx: a thread whose writer advertises `threadFork`, with a fork port that records what it is asked.
// `phone=1` shows the iPhone timeline; `old=1` a writer without the capability.
import { host, mount, signal, Text, View } from "nsh";
import { FakeDataSource } from "./fixtures/fake";
import { createStore } from "../src/store";
import { TimelineRow } from "../src/ui/Timeline";
import { ForkDialog, ForkLines, MobileForkSheet } from "../src/ui/ForkSheet";
import { ThreadTimeline } from "../src/ui/mobile/ThreadTimeline";
import type { TimelineItem } from "../src/data/types";

const rows: TimelineItem[] = [
  { kind: "user", id: "msg-u1", md: "第一个问题", run: "run-1" },
  { kind: "assistant", id: "msg-a1", md: "第一个回答", run: "run-1", streaming: false },
  { kind: "user", id: "msg-u2", md: "第二个问题", run: "run-2" },
  { kind: "assistant", id: "msg-a2", md: "第二个回答", run: "run-2", streaming: false },
  { kind: "notice", id: "itm_fork_seed_u_fsa", tone: "warning", icon: "alert", title: "无法确认第一轮是否已收到摘录。", body: "",
    fork: { code: "fork_seed_uncertain", attempt: "fsa_" + "a".repeat(26), item: "msg-u2" } },
];

mount(() => {
  const phone = host.params.phone === "1";
  const source = new FakeDataSource({ connectDelayMs: 0, timelineFixture: (thread, items) => thread === "t-pay" ? [...rows] : items });
  const machines = source.machines.bind(source);
  source.machines = async () => (await machines()).map((machine) =>
    ({ ...machine, worktreeWorkspace: true as const, ...(host.params.old !== "1" && { threadFork: true as const }) }));
  const asked = signal("");
  const archive = host.params.archive;
  const sent = signal("");
  if (archive) Object.assign(source, {
    sendMessage: async (thread: string, text: string, attachments: unknown[], refs?: unknown[]) => {
      sent.set(JSON.stringify({ thread, text, attachments, refs: refs ?? [] }));
    },
    setThreadArchived: async () => {
      if (archive === "fail") throw new Error("archive fixture failure");
    },
  });
  Object.assign(source, { threadFork: {
    preview: async () => ({ kept: 1, excerpt: "第二个问题", draft: "第二个问题", reattach: ["sign.py"] }),
    fork: async (_thread: string, request: unknown) => { asked.set(JSON.stringify(request)); return archive ? { ok: true, threadId: "t-sync" } : { ok: false, reason: "busy" }; },
    settle: async (_thread: string, item: string, attempt: string, choice: string) => {
      asked.set(JSON.stringify({ item, attempt, choice }));
      return { ok: true };
    },
  } });
  const store = createStore(source);
  void store.load().then(() => store.select("t-pay"));
  return (
    <View class="h-full w-full">
      <If when={!!archive}>
        <View testID="send-fork-draft" role="button" onPress={() => void store.sendWhenUploaded(store.draft(), false)}>
          <Text>发送分叉草稿</Text>
        </View>
        <Text testID="fork-send-result">{sent()}</Text>
        <Text testID="fork-selected">{store.selectedId()}</Text>
        <Text testID="fork-draft">{store.draft()}</Text>
        <Text testID="fork-archive-state">{store.threadFailure().get("t-pay") ?? String(store.archiveWaitingFor("t-pay"))}</Text>
      </If>
      <If when={phone} else={
        <View class="gap-3 px-6">
          <Each of={store.items()} key={(item) => item.id}>{(item) => <TimelineRow item={item} store={store} />}</Each>
          <ForkLines store={store} />
          <ForkDialog store={store} />
        </View>
      }>
        <ThreadTimeline store={store} onScrollOffset={() => {}} />
        <MobileForkSheet store={store} />
      </If>
      <Text testID="asked">{asked()}</Text>
    </View>
  );
});
