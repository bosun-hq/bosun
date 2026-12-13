// The iPhone cards (src/ui/mobile/cards) on the fake source, in a scroll column at phone width: `mobileCard` for every
// card-kind item of one thread. Presses reach the store, so a test can approve, answer, fill a secret and read what changed.
//   thread=<id>   which fake thread to show (default t-pay)
//   states=1      adds the subtask states of Desktop-Subtask-States to t-pay
//   only=<ids>    comma separated item ids to draw
//   subagents=1   the thread with two native subagents
//   fail=1        every signed approval fails (the failure notice)
//   spawns=1        with subagents=1: the synthetic Claude subagent records with spawn approvals
//   sibling=1     a button that delivers a third subagent of the same run after the first render
//   network=1     Claude's network permission for three hosts (testing/networkApprovals.ts) and a decided one, on t-pay
//   batch=1       two identical `git status` approvals on t-pay, and the batch bar under the column
// `opened:<id>` shows the child thread a card asked to open (what the thread page would push).
import { host, mount, Scroll, signal, Text, View } from "nsh";
import { SUBAGENT_RUN, SUBAGENT_THREAD_ID } from "../src/data/subagentFixtures";
import { timelineItem } from "../src/data/record-view";
import { createStore } from "../src/store";
import { MobileApprovalBatchBar } from "../src/ui/mobile/cards/ApprovalBatchBar";
import { mobileCard } from "../src/ui/mobile/cards/registry";
import { FakeDataSource } from "./fixtures/fake";
import { subagentItems } from "./fixtures/subagentRecords";
import { subtaskBoardStates, taskRecord } from "./task-card-fixtures";
import { BIDI, IDN, KEYWORDS, PLAIN, SELECT, sandboxRecord, toolSearchRecord } from "./networkApprovals";
import { TouchProbe } from "./touchProbe";
import { wirePlan } from "./wirePlan";

const KINDS = new Set(["approval", "question", "plan_review", "secret", "subtask", "subagent", "subagent_group"]);
const params = host.params as Record<string, string | undefined>;
const states = subtaskBoardStates.map(({ id, wire }) => timelineItem({
  ...taskRecord(wire, { task: `tsk_${id}`, attempt: `tsk_${id}.a1`, title: `Card ${id}` }), item: `s_${id}`,
})!);
const git = (item: string) => timelineItem({
  item, kind: "approval_request", status: "waiting", ts: 1,
  data: { request: `apr_${item}`, type: "command", tool: "Bash", reason: null, cwd: ".", command: { shell: "git status" }, action: {},
    scope: ["once"], choices: ["approve_once", "decline"], bind: `bind_${item}` },
} as never)!;
const batch = [git("itm_g1"), git("itm_g2")];
const network = [
  sandboxRecord("itm_net_plain", { host: PLAIN }), sandboxRecord("itm_net_bidi", { host: BIDI }), sandboxRecord("itm_net_idn", { host: IDN }),
  sandboxRecord("itm_net_done", { host: PLAIN, port: 8443 }, "completed", { resolution: { decision: "approve_once", by: "policy", at: 1700000000000 } }),
  toolSearchRecord("itm_ts_select", { query: SELECT, max_results: 5 }), toolSearchRecord("itm_ts_words", { query: KEYWORDS }),
  toolSearchRecord("itm_ts_done", { query: KEYWORDS }, "completed", { resolution: { decision: "approve_once", by: "policy", at: 1700000000000 } }),
];
const only = params.only ? new Set(params.only.split(",")) : undefined;
/** `fail=1`: the signed decision fails, the way the source can. */
class Source extends FakeDataSource {
  override async approve(...args: Parameters<FakeDataSource["approve"]>) {
    if (params.fail === "1") throw Object.assign(new Error("boom"), { code: "internal_error" });
    return super.approve(...args);
  }
}
const source = new Source({
  connectDelayMs: 0,
  subagents: params.subagents === "1",
  timelineFixture: (thread, items) => params.wirePlan === "1" ? wirePlan(thread, items) : params.spawns === "1" && thread === SUBAGENT_THREAD_ID ? subagentItems() : thread !== "t-pay" ? items : [...items, ...(params.states === "1" ? states : []), ...(params.batch === "1" ? batch : []), ...(params.network === "1" ? network : [])],
});

mount(() => {
  const store = createStore(source);
  const opened = signal<string[]>([]);
  void store.load().then(() => store.select(params.subagents === "1" ? SUBAGENT_THREAD_ID : params.thread ?? "t-pay"));
  const rows = () => store.displayItems().filter((item) => KINDS.has(item.kind) && (!only || only.has(item.id)));
  return (
    <View class="min-h-0 flex-1 bg-background">
      <Scroll testID="cards" keyboardShouldPersistTaps="handled" class="min-h-0 flex-1" contentClass="gap-3 px-4 py-4">
        <Each of={rows()} key={(item) => item.id}>
          {(item) => mobileCard(store, item(), { openThread: (id) => opened.update((list) => [...list, id]) })}
        </Each>
      </Scroll>
      <If when={params.batch === "1"}><MobileApprovalBatchBar store={store} /></If>
      <Each of={opened()} key={(id) => id}>{(id) => <Text class="absolute opacity-0">{`opened:${id()}`}</Text>}</Each>
      <If when={params.sibling === "1"}>
        <View role="button" testID="deliver-sibling" class="h-11 justify-center px-4"
          onPress={() => source.deliver(SUBAGENT_THREAD_ID, { kind: "subagent", id: "sa-extra", state: "running", title: "查幂等键",
            body: "读取 idempotency.py", run: SUBAGENT_RUN, runtime: "Claude Code", startedAt: Date.now() - 20_000 })}>
          <Text class="text-sm text-title">加一个子智能体</Text>
        </View>
      </If>
      <TouchProbe />
    </View>
  );
});
