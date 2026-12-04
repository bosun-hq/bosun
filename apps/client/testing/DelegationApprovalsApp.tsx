// Test app for DelegationApprovals.test.tsx: one delegation on the MBP raises two approvals on the same thread, both for
// `bosun.spawn_task`: Codex's own consent (its native ids in `native`) and the daemon's task authorization (`native: null`,
// the resolved action with its digest). Built from the records the writers produce (adapters/codex/approvals.ts,
// subtasks/approval.ts), on the fake source.
import { mount, View } from "nsh";
import { FakeDataSource } from "./fixtures/fake";
import { timelineItem } from "../src/data/record-view";
import { createStore } from "../src/store";
import { TimelineRow } from "../src/ui/Timeline";

const record = (item: string, data: Record<string, unknown>, native?: Record<string, unknown>) =>
  timelineItem({ item, kind: "approval_request", status: "waiting", ts: 1, run: "run_1", ...(native && { native }), data } as never)!;
const ONCE = { type: "tool", tool: "spawn_task", reason: null, choices: ["approve_once", "decline"], scope: ["once"] };
const ids = { provider: "codex", thread: "thr_n", turn: "turn_1", item: "call_1", requestId: 7 };
const call = { target: "dev_mbp", project: "prj_demo", runtime: "codex", text: "Check the fixtures" };
const rows = [
  record("itm_native", { ...ONCE, request: "apr_native", bind: "bind_native", native: ids,
    action: { server: "bosun", name: "spawn_task", input: call } }, ids),
  record("itm_daemon", { ...ONCE, request: "apr_daemon", bind: "bind_daemon", native: null,
    action: { server: "bosun", name: "spawn_task",
      input: { ...call, attempt: "tsk_1.a1", mode: "approval_required", model: null, digest: "d1" } } }),
];
const source = new FakeDataSource({
  connectDelayMs: 0,
  timelineFixture: (thread, items) => thread === "t-pay" ? [...items.filter((item) => item.kind !== "approval"), ...rows] : items,
});

mount(() => {
  const store = createStore(source);
  void store.load();
  return (
    <View class="flex-1 p-4">
      <Each of={store.displayItems().filter(row => rows.some(r => r.id === row.id))} key={row => row.id}>
        {(item) => <TimelineRow item={item} store={store} />}
      </Each>
    </View>
  );
});
