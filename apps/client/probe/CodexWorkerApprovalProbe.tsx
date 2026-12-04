import { mount } from "nsh";
import type { RecordBody } from "@bosun/protocol";
import { AppShell } from "../src/AppShell";
import { summarize, timelineItem } from "../src/data/record-view";
import type { ApprovalDecision, DataEvent, ThreadSnapshot } from "../src/data/types";
import { createStore } from "../src/store";
import { FakeDataSource } from "../testing/fixtures/fake";

const parent = "thr_parent";
const child = "thr_worker";
const native = { provider: "codex", thread: "native-parent" } as const;
const worker = { provider: "codex", thread: "worker" } as const;
const now = Date.now();
const record = (item: string, kind: RecordBody["kind"], data: RecordBody["data"],
  status: RecordBody["status"] = "completed"): RecordBody => ({ item, kind, data, status, ts: now });

const parentHeader = record("itm_thread", "thread", { title: "Review the release", runtime: "codex", mode: "approval_required" });
const card = { ...record("codex:child:worker", "subagent", {
  title: "Verify the build", origin: "native", parent: native.thread, nativeChild: worker.thread, childThread: child,
}, "running"), native };
const childRecords = [
  { ...record("itm_thread", "thread", {
    title: "Verify the build", runtime: "codex", mode: "read_only", parent: { thread: parent },
  }), native: worker },
  record("worker-message", "assistant_message", { text: "The fixture is ready for verification." }),
];
const summary = (thread: string, records: RecordBody[]) => summarize(thread, "mac-mini", records);

class WorkerApprovalFixture extends FakeDataSource {
  readonly readOnlySubtasks = true;
  private readonly subscribers = new Set<(event: DataEvent) => void>();
  private approval = { ...record("worker-approval", "approval_request", {
    type: "command", command: ["touch", "worker-fixture.txt"], actionKind: "command",
    subagent: card.item, choices: ["approve_once", "decline"], scope: ["once"],
  }, "waiting"), native: worker };
  private seq = 3;

  override async threads() {
    return (await Promise.all([this.thread(parent), this.thread(child)]))
      .map(({ summary, seq }) => ({ ...summary, seq }));
  }

  override async thread(id: string): Promise<ThreadSnapshot> {
    const records = id === parent ? [parentHeader, card, this.approval] : childRecords;
    return { summary: summary(id, records), run: null, queued: [], details: null, seq: this.seq };
  }

  override async timeline(thread: string) {
    const records = thread === parent ? [card, this.approval] : childRecords.slice(1);
    return records.map((record, index) => ({
      threadId: thread, item: timelineItem(record)!, position: { epoch: 1, seq: index + 1 }, seq: index + 1,
    })).reverse();
  }

  override subscribe(listener: (event: DataEvent) => void) {
    this.subscribers.add(listener);
    return () => { this.subscribers.delete(listener); };
  }

  override async approve(thread: string, item: string, decision: ApprovalDecision) {
    if (thread !== parent || item !== this.approval.item || decision !== "approve_once") {
      throw new Error("Expected approval on the parent thread");
    }
    this.approval = { ...this.approval, status: "completed", data: {
      ...this.approval.data, resolution: { decision, by: "this-mac", at: now },
    } };
    const event: DataEvent = { type: "item", threadId: parent, item: timelineItem(this.approval)!,
      position: { epoch: 1, seq: 2 }, seq: ++this.seq };
    for (const listener of this.subscribers) listener(event);
  }
}

mount(() => {
  const store = createStore(new WorkerApprovalFixture({ empty: true }));
  void store.load();
  return <AppShell store={store} />;
});
