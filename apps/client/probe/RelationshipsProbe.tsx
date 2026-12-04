import { mount, platform, Text, View } from "nsh";
import type { RecordBody } from "@bosun/protocol";
import { FakeDataSource } from "../testing/fixtures/fake";
import { summarize } from "../src/data/record-view";
import type { DataEvent, ThreadSnapshot, ThreadSummary } from "../src/data/types";
import { createStore } from "../src/store";
import { AppShell } from "../src/AppShell";

const parentId = "thr_parent";
const childId = "thr_child";
const task = "tsk_remote";
const attempt = `${task}.a2`;
const remoteMachine = "dev-vm";
const record = (item: string, kind: RecordBody["kind"], data: RecordBody["data"], status: RecordBody["status"] = "completed"): RecordBody =>
  ({ item, kind, data, status, ts: 100 });

const parent = (state: string): ThreadSummary => summarize(parentId, "mac-mini", [
  record("itm_thread", "thread", { title: "Release", runtime: "claude", nativeSessions: [
    { provider: "codex", id: "old", active: false },
    { provider: "claude", id: "current", active: true },
  ] }),
  record("native", "subagent", { origin: "native", title: "Local reviewer" }),
  record("remote", "task", { title: "Remote Codex verification", task, attempt, state, childThread: childId,
    target: { machine: remoteMachine, runtime: "codex" } }),
  record("unavailable", "task", { title: "Missing transcript", task: "tsk_missing", attempt: "tsk_missing.a1",
    childThread: "thr_missing", state: "not_started", target: { machine: remoteMachine, runtime: "codex" } }),
]);

const child = summarize(childId, remoteMachine, [record("itm_thread", "thread", {
  title: "Remote transcript", runtime: "codex", parent: { thread: parentId, task, attempt },
})]);

class RelationshipsFixture extends FakeDataSource {
  readonly readOnly = true;
  readonly readOnlySubtasks = true;
  private readonly fixtureListeners = new Set<(event: DataEvent) => void>();
  private parent = parent("running");
  private seq = 0;

  override async threads() { return [{ ...this.parent, seq: this.seq }, { ...child, seq: 0 }]; }
  override async thread(id: string): Promise<ThreadSnapshot> {
    return { summary: id === parentId ? this.parent : child, run: null, queued: [], details: null, seq: this.seq };
  }
  override async resolveSubtaskThread(parent: string, item: string) {
    return parent === parentId && item === "remote" ? childId : undefined;
  }
  override async timeline() { return []; }
  override subscribe(listener: (event: DataEvent) => void) {
    this.fixtureListeners.add(listener);
    return () => { this.fixtureListeners.delete(listener); };
  }
  finish() {
    this.parent = parent("done");
    const event = { type: "thread" as const, summary: this.parent, seq: ++this.seq };
    for (const listener of this.fixtureListeners) listener(event);
  }
}

mount(() => {
  const source = new RelationshipsFixture();
  const store = createStore(source);
  if (platform.os === "ios") store.sidebarOpen.set(false);
  void store.load();
  return (
    <View class="flex-1">
      <AppShell store={store} />
      <View role="button" testID="finish-remote" onPress={() => source.finish()}><Text>Complete task</Text></View>
    </View>
  );
});
