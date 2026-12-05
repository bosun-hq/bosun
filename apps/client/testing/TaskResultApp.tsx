// Fixture app for TaskResult.test.tsx: a subtask's result waiting in the queue next to the user's own queued message, a delivered
// result in the transcript (short and long), and a promote the machine rejects with a known reason. Synthetic data only; the
// subtask is the fake thread t-pay's card `pay-st1` (dev-vm · Codex).
import { mount, Scroll, View } from "nsh";
import { FakeDataSource } from "./fixtures/fake";
import type { QueuedMessage, TaskResultItem } from "../src/data/types";
import { createStore } from "../src/store";
import { QueuedBubbles } from "../src/ui/QueuedBubbles";
import { TimelineRow } from "../src/ui/Timeline";

const RESULT = "itm_task_result_tsk_00000000-0000-4000-8000-000000000001.a1";

class TaskResultSource extends FakeDataSource {
  override async thread(id: string) {
    const snap = await super.thread(id);
    const queued: QueuedMessage[] = [
      { id: "q-user", text: "顺便看一下重试队列" },
      { id: RESULT, text: "签名错误来自商品名的编码。", taskResult: { childThreadId: "pay-st1" } },
    ];
    return { ...snap, run: "run_active", queued };
  }
}

mount(() => {
  const source = Object.assign(new TaskResultSource(), {
    commandActions: {
      createThread: async () => "thr_x",
      // The writer answers a promote of a run that just ended with `stale_run`.
      promoteQueued: async () => { throw Object.assign(new Error("rejected"), { code: "stale_run" }); },
      retryQueued: async () => {},
      answer: async () => {},
      provideSecret: async () => {},
      declineSecret: async () => {},
      deleteSecret: async () => {},
    },
  });
  const store = createStore(source);
  void store.load();
  const short: TaskResultItem = {
    kind: "task_result", id: "itm_task_result_short", md: "签名错误来自商品名的编码，**已修复**并通过 12 个测试。",
    childThreadId: "pay-st1", steer: true, ts: Date.UTC(2026, 11, 1, 10, 0, 0),
  };
  const long: TaskResultItem = {
    kind: "task_result", id: "itm_task_result_long",
    md: Array.from({ length: 30 }, (_, i) => `- 第 ${i + 1} 项检查通过`).join("\n"),
    childThreadId: "pay-st1",
  };
  return (
    <View class="flex-1 bg-background p-4">
      <Scroll class="flex-1">
        <TimelineRow item={() => short} store={store} />
        <TimelineRow item={() => long} store={store} />
        <QueuedBubbles store={store} />
      </Scroll>
    </View>
  );
});
