// Test app for TaskBoard.test.tsx: the production app shell over the fake source, with synthetic task cards added to the t-pay
// thread and one incoming request whose parent thread this client does not have. Synthetic fixtures only.
//   port=0     the source has no stop / cancel port
//   cancel     what the cancel port answers: applied (default) | stale | closed | busy | unknown | ...
//   readonly=1 the source is read-only
//   empty=1    no threads and no inbox
//   ended=N    add N finished cards (for 显示更多)
//   offer=1    only the inbox request waits for you (no approval or question card)
//   expire=MS  the inbox request's deadline, from now (default 2 h)
//   kind=plan  the child's approval of tsk_approval is a plan review (default: a tool approval)
//   approval=0 the source has no signed subtask approval port
//   receipt=1  accepted target has completed before the parent receives its ack
//   ahead=1    the target's new attempt is waiting while the parent still shows its earlier approval
// Every port call is printed in `fixture-calls`; `go-offline` drops the connection. The inbox decision resolves its request.
import { host, mount, signal, Text, View } from "nsh";
import type { RecordBody } from "@bosun/protocol";
import { AppShell } from "../src/AppShell";
import type { IncomingTaskEntry, IncomingTaskSource } from "../src/data/incoming-tasks";
import type { SubtaskApproval } from "../src/data/subtask-records";
import type { ProjectSource } from "../src/data/projects";
import { summarize, timelineItem } from "../src/data/record-view";
import type { TaskCommandOutcome } from "../src/data/subtask-actions";
import { createStore } from "../src/store";
import { FakeDataSource } from "./fixtures/fake";
import { incoming, taskRecord } from "./task-card-fixtures";

const params = host.params as Record<string, string | undefined>;

/** Cards on t-pay: the board's three groups, an offline target (mbp) and a summary line. */
const CARDS: { id: string; state: string; machine?: string; extra?: Record<string, unknown> }[] = [
  { id: "approval", state: "waiting_approval", extra: { pending: { approval: "itm_none" } } },
  { id: "question", state: "waiting_input", extra: { pending: { question: "itm_q" } } },
  { id: "queued", state: "queued", extra: { queue: { reason: "fan_out", position: 2, limit: 4 } } },
  { id: "undelivered", state: "not_delivered", machine: "mbp" },
  { id: "future", state: "teleporting" },
  { id: "running", state: "running", extra: { summary: "Synthetic step 3 of 5: running the checks" } },
  { id: "done", state: "done", extra: { result: { summary: "Synthetic result: 12 checks passed" } } },
  { id: "failed", state: "failed", extra: { reason: "runtime_logged_out" } },
];
if (params.receipt) CARDS.push({ id: "remote", state: "requested", extra: {
  summary: "Waiting for target machine", childThread: "thr_remote",
  ...(params.receipt === "retry" && { attempt: "tsk_remote.a2" }),
} });
const ENDED = Number(params.ended ?? 0);
const WAITING = new Set(["approval", "question"]);

/** The parent agent confirmed the done card's result; the failed card's outcome has no receipt yet. */
const receipts: RecordBody[] = [{
  item: "ntc_task_result_tsk_done.a1", kind: "notice", run: "run_1", ts: 2_000, status: "completed",
  data: { level: "info", code: "task_result_delivered", task: "tsk_done", attempt: "tsk_done.a1" },
}];

const records = () => [
  ...CARDS.filter(({ id }) => !params.offer || !WAITING.has(id)).map(({ id, state, machine, extra }, index) => ({
    ...taskRecord(state, { task: `tsk_${id}`, attempt: `tsk_${id}.a1`, title: `Board ${id}`,
      target: { machine: machine ?? "dev-vm", project: "pay-core", runtime: "codex" }, ...extra }),
    item: `b_${id}`, ts: 1_000 + index,
  })),
  ...Array.from({ length: ENDED }, (_, index) => ({
    ...taskRecord("done", { task: `tsk_old${index}`, attempt: `tsk_old${index}.a1`, title: `Board old ${index}` }),
    item: `b_old${index}`, ts: 10 + index,
  })),
];

mount(() => {
  const calls = signal<string[]>([]);
  const record = (line: string) => calls.set([...calls(), line]);
  const inbox = (changed: () => void): IncomingTaskSource => {
    let entries: IncomingTaskEntry[] = params.empty ? [] : [incoming({ target: "dev-vm", source: "mbp", task: "tsk_far", attempt: "tsk_far.a1",
      request: "req_far", textPreview: "Synthetic request from another machine", expiresAt: Date.now() + Number(params.expire ?? 2 * 3_600_000) })];
    if (params.receipt) {
      const { request } = incoming({ task: "tsk_remote", attempt: "tsk_remote.a1" });
      entries = [{ request, state: "resolved", decision: "accept", decidedBy: "this-device", at: Date.now(),
        availability: "ready", canRemember: false }];
    }
    if (params.ahead) {
      const { request } = incoming({ task: "tsk_approval", attempt: "tsk_approval.a2", request: "req_ahead" });
      entries = [{ request, state: "resolved", decision: "accept", decidedBy: "this-device", at: Date.now(),
        availability: "ready", canRemember: false }];
    }
    return {
      snapshot: () => entries,
      async decide({ request, decision, remember }) {
        record(`decide ${decision} ${request.request} ${remember}`);
        // The target confirms and re-writes the request as resolved.
        entries = entries.map((entry) => entry.request.request === request.request
          ? { request: entry.request, state: "resolved", decision, decidedBy: "this-device", at: Date.now(), availability: "ready", canRemember: false }
          : entry);
        changed();
        return "confirmed";
      },
    };
  };
  class Source extends FakeDataSource {
    override async threads() {
      const threads = (await super.threads()).map(thread => {
        if (thread.id !== "t-pay") return thread;
        const projected = summarize(thread.id, thread.location.machineId, [...records(), ...receipts]).subtasks;
        const byId = new Map(projected.map(task => [task.id, task]));
        return { ...thread, subtasks: thread.subtasks.map(task => byId.get(task.id) ?? task) };
      });
      if (params.receipt) {
        const { summary, seq } = await super.thread("pay-st1");
        return [...threads, {
          ...summary, seq, id: "thr_remote", badge: null, waiting: [],
          location: { ...summary.location, machineId: "dev-vm", runtime: "Codex" as const },
          delegatedRun: { status: "completed" as const, at: Date.now() },
          relationshipHeader: {
            parent: { thread: "t-pay", task: "tsk_remote", attempt: "tsk_remote.a1" },
            imported: false, previous: [],
          },
        }];
      }
      if (!params.ahead) return threads;
      const { summary, seq } = await super.thread("pay-st1");
      return [...threads, {
        ...summary, seq, badge: "waiting_approval" as const, waiting: ["approval" as const],
        delegatedRun: { status: "waiting" as const, at: Date.now() },
        relationshipHeader: {
          parent: { thread: "t-pay", task: "tsk_approval", attempt: "tsk_approval.a2" },
          imported: false, previous: [],
        },
      }];
    }

    override async machines() {
      return (await super.machines()).map(machine => ({ ...machine, taskOrchestrationV1: true as const }));
    }
  }
  const fake = new Source({
    connectDelayMs: 0, empty: !!params.empty, incomingTasks: inbox,
    timelineFixture: (thread, items) => {
      const base = params.offer ? items.filter(item => item.kind !== "subtask" ||
        (item.state !== "waiting_approval" && item.state !== "waiting_input")) : items;
      return thread === "t-pay" ? [...base, ...records().map(record => timelineItem(record)!)] : base;
    },
  });
  const answer = async (name: string): Promise<TaskCommandOutcome> => ({ kind: name } as TaskCommandOutcome);
  const attempt = "tsk_approval.a1";
  const approvals = params.approval === "0" ? {} : {
    async subtaskApproval(parent: string, item: string): Promise<SubtaskApproval | undefined> {
      if (parent !== "t-pay" || item !== "b_approval") return;
      return params.kind === "plan"
        ? { kind: "plan_review", child: "t-pay-child", machine: "dev-vm", attempt, item: "itm_plan", request: "req_plan", bind: "bind_plan",
            planHash: "hash_plan", markdown: "Synthetic plan: inspect the callback.", modes: ["read_only"] }
        : { kind: "approval_request", child: "t-pay-child", machine: "dev-vm", attempt, item: "itm_ap", request: "req_ap", bind: "bind_ap",
            detail: "pytest tests/test_board.py -x", approve: true, decline: true };
    },
    async decideSubtaskApproval(parent: string, item: string, review: SubtaskApproval, decision: "approve_once" | "decline") {
      record(`${decision} ${parent} ${item} ${review.item} ${review.bind}`);
    },
  };
  const source = Object.assign(fake, approvals, {
    ...(params.readonly ? { readOnly: true } : {}),
    ...(params.port === "0" ? {} : {
      subtaskCommands: {
        async cancel(parent: string, binding: { item: string; task: string; attempt: string }) {
          record(`cancel ${parent} ${binding.task} ${binding.attempt}`);
          return answer(params.cancel ?? "applied");
        },
        async reopen(parent: string, binding: { item: string; task: string; attempt: string; chain: string }) {
          record(`reopen ${parent} ${binding.task} ${binding.attempt} ${binding.chain}`);
          return answer("applied");
        },
      },
    }),
  });
  const store = createStore(source);
  void store.load();
  const projectSource: ProjectSource = { projects: async () => [] };
  return (
    <View class="flex-1">
      <AppShell store={store} projectSource={projectSource} />
      <If when={!params.screenshot}>
        <Text testID="fixture-calls" class="absolute bottom-0 left-0 text-[10px]">{calls().join("|")}</Text>
        <Text testID="fixture-view" class="absolute bottom-0 left-24 text-[10px]">{`${store.view()}:${store.selectedId() ?? ""}`}</Text>
        <View role="button" testID="go-offline" onPress={() => fake.setConnection("offline")} class="absolute bottom-0 right-0 bg-surface px-1">
          <Text class="text-[10px]">offline</Text>
        </View>
      </If>
    </View>
  );
});
