import { host, mount, signal, Text, View } from "nsh";
import { FakeProjectSource } from "./fixtures/projects";
import { sourceHash, type DiffTokens, type RecordBody } from "@bosun/protocol";
import { AppShell } from "../src/AppShell";
import type { CommandActions } from "../src/commands/types";
import { FakeDataSource } from "./fixtures/fake";
import { diffReplyText, reviewableChange } from "../src/data/live-diff-notes";
import { timelineItem } from "../src/data/record-view";
import { createStore } from "../src/store";

const patch = "diff --git a/src/sign.ts b/src/sign.ts\n--- a/src/sign.ts\n+++ b/src/sign.ts\n@@ -12,2 +12,4 @@\n-old\n+# one\n+# two\n+new\n keep\n";
const tokens: DiffTokens = {
  v: 0, t: "diff", engine: "fixture", theme: "berth@1", hash: sourceHash(patch),
  base: { light: { fg: "#161616", bg: "#ffffff" }, dark: { fg: "#e5dcd9", bg: "#242321" } },
  styles: [["#161616", "#e5dcd9", 0], ["#9a3b8f", "#d48ccc", 0]],
  files: [{
    name: "src/sign.ts", type: "change", lang: "typescript",
    hunks: [{
      old: [12, 2], new: [12, 4], before: 11,
      rows: [["-", "old", [3, 1], [0, 3]], ["+", "# one", [5, 0]], ["+", "# two", [5, 0]],
        ["+", "new", [3, 1], [0, 3]], ["c", "keep", [4, 0]]],
    }],
  }],
};
const file: RecordBody = {
  item: "itm_diff", kind: "file_change", status: "completed", run: "run_1", ts: 1,
  data: { changes: [{ path: "src/sign.ts", diff: patch, tokens }] },
};
const task: RecordBody = {
  item: "itm_diff_task", kind: "task", status: "completed", ts: 2,
  data: { task: "tsk_1", attempt: "tsk_1.a1", childThread: "thr_diff_child", state: "done", title: "回调修复",
    target: { runtime: "codex", machine: "dev-vm" } },
};
const result = signal("");
const unavailable = async () => { throw new Error("Unavailable in the diff notes fixture"); };
const commandActions: CommandActions = {
  createThread: unavailable, promoteQueued: unavailable, retryQueued: unavailable, answer: unavailable,
  provideSecret: unavailable, declineSecret: unavailable, deleteSecret: unavailable,
  async subtaskDiffs(parent, attempt) {
    if (parent !== "t-pay" || attempt.thread !== "thr_diff_child") throw new Error("Wrong attempt");
    return [{ ...reviewableChange(file, 0)!, item: file.item }];
  },
  async sendDiffNotes(reply, isCurrent) {
    await new Promise<void>(resolve => {
      if (host.params.holdSend) host.on("release-send", () => resolve());
      else setTimeout(resolve, 100);
    });
    const thread = reply.recipient?.thread ?? reply.source.parent?.thread ?? reply.source.thread;
    result.set(isCurrent() ? `${thread}\n${diffReplyText(file, reply.source, reply.notes)}` : "Stale");
  },
};
const source = Object.assign(new FakeDataSource({
  timelineFixture: (thread, items) => thread === "t-pay" ? [...items, timelineItem(file)!, timelineItem(task)!] : items,
}), { commandActions });

mount(() => {
  const store = createStore(source);
  void store.load();
  return (
    <View class="flex-1">
      <View class="flex-1"><AppShell store={store} projectSource={new FakeProjectSource()} /></View>
      <Text testID="diff-result">{result()}</Text>
    </View>
  );
});
