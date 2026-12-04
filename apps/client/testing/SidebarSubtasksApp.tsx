// For SidebarSubtasks.test.tsx: the production app shell over a fake source that indexes a subtask's child thread beside its parent,
// as the live source does (the fake source leaves child threads out of its index, which is why the demo never showed the bug).
// The demo's t-pay holds the subtask pay-st1 (on dev-vm, project pay-core); its child thread `pay-st1` is in the index here with the
// header a live child has (parent, task and attempt), and t-pay's task points back at it.
//   (no params)   the child is indexed and verified: it must be listed once, under its parent
//   unlinked=1    the child's header names no parent task: nothing verifies it, so it is a thread of its own
//   archived=1    t-pay is archived: it is not in the project tree, so the child cannot be shown under it
//   running=1     pay-st1 runs instead of waiting for an approval
//   done=1        pay-st1 has ended and its thread holds a result nobody has opened (badge new_result); with read=1 it was opened
//   codex=1       a Codex worker's thread (a header parent, no task) is indexed too, in a project of its own
//   unindexed=1   the child is not in the index (the baseline for the counts)
//   search=<text> the sidebar's search text
//   mobile=1      the iPhone shell instead of the desktop one
import { host, mount } from "nsh";
import { AppShell } from "../src/AppShell";
import type { DataEvent, ThreadIndexEntry, ThreadSummary } from "../src/data/types";
import { createStore } from "../src/store";
import { MobileShell } from "../src/ui/mobile/MobileShell";
import { FakeDataSource } from "./fixtures/fake";
import { FakeProjectSource } from "./fixtures/projects";
import { TouchProbe } from "./touchProbe";

const params = host.params as Record<string, string | undefined>;
const TASK = { task: "tsk_pay", attempt: "tsk_pay.a1" } as const;

class Source extends FakeDataSource {
  /** What a live source's summaries carry: the parent's task names its attempt, the child's header names its parent task. */
  private live<T extends ThreadSummary>(summary: T): T {
    if (summary.id === "t-pay") {
      return { ...summary, ...(params.archived === "1" && { archived: true }),
        subtasks: summary.subtasks.map((st) => st.id === "pay-st1"
          ? { ...st, ...TASK, ...(params.running === "1" && { state: "running" as const }), ...(params.done === "1" && { state: "done" as const }) } : st) };
    }
    if (summary.id === "pay-st1") {
      return { ...summary, relationshipHeader: { parent: params.unlinked === "1" ? undefined : { thread: "t-pay", ...TASK }, imported: false, previous: [] },
        ...(params.running === "1" && { waiting: [], badge: "running" as const }),
        ...(params.done === "1" && { waiting: [], badge: params.read === "1" ? null : "new_result" as const }) };
    }
    return summary;
  }
  override async threads(): Promise<ThreadIndexEntry[]> {
    const index = (await super.threads()).map((row) => this.live(row));
    if (params.unindexed === "1") return index;
    const child = await super.thread("pay-st1");
    const worker: ThreadIndexEntry[] = params.codex !== "1" ? [] : [{
      ...child.summary, id: "codex-w1", title: "Codex worker", seq: 1, waiting: [], badge: null, parentThreadId: "t-pay",
      location: { ...child.summary.location, project: "codex-worker" },
      relationshipHeader: { parent: { thread: "t-pay" }, imported: false, previous: [], codexChild: "worker-a" },
    }];
    return [...index, { ...this.live(child.summary), seq: 1 }, ...worker];
  }
  override async thread(id: string) {
    const snapshot = await super.thread(id);
    return { ...snapshot, summary: this.live(snapshot.summary) };
  }
  override subscribe(listener: (event: DataEvent) => void) {
    return super.subscribe((event) => listener(event.type === "thread" ? { ...event, summary: this.live(event.summary) } : event));
  }
}

mount(() => {
  const store = createStore(new Source({ connectDelayMs: 0 }));
  void store.load().then(() => { if (params.search) store.search.set(params.search); });
  return params.mobile === "1"
    ? <><MobileShell store={store} projectSource={new FakeProjectSource()} /><TouchProbe /></>
    : <AppShell store={store} projectSource={new FakeProjectSource()} />;
});
