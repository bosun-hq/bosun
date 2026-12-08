// Test app for OrchestrationMap.test.tsx and OrchestrationMapScreenshots.test.tsx: the production app shell over the fake source,
// with a synthetic orchestration on t-pay (Mac mini): tasks on dev-vm, the Mac mini and the MacBook Pro (offline), in mixed states,
// a dependency chain and a join, one task whose verified child thread dispatches two tasks of its own, long titles, and a second
// orchestration on t-berth for the root picker. Synthetic fixtures only.
//   map=1      open 任务 as 编排图 from the start
//   empty=1    no thread has dispatched anything
//   single=1   only the t-pay orchestration (no root picker)
//   ended=1    every task of t-pay has ended (nothing runs, nothing pulses)
//   readonly=1 the source is read-only
// Every port call is printed in `fixture-calls`; `go-offline` drops the connection.
import { host, mount, signal, Text, View } from "nsh";
import { commandDigest, type RecordBody, type RetryAction } from "@bosun/protocol";
import { AppShell } from "../src/AppShell";
import type { ProjectSource } from "../src/data/projects";
import { summarize, timelineItem } from "../src/data/record-view";
import type { TaskCommandOutcome } from "../src/data/subtask-actions";
import type { SubtaskApproval } from "../src/data/subtask-records";
import type { TaskRetryOutcome } from "../src/data/subtask-retry";
import type { ThreadIndexEntry, ThreadSummary } from "../src/data/types";
import { createStore } from "../src/store";
import { FakeDataSource } from "./fixtures/fake";
import { taskRecord } from "./task-card-fixtures";

const params = host.params as Record<string, string | undefined>;
const LEAD = "t-pay";
const SECOND = "t-berth";
const CHILD = "t-map-scan";
const ENDED = !!params.ended;

const RETRY_TEXT = "Synthetic: rerun the flaky settlement suite and report failures.";
const retryOffer = (task: string) => {
  const action: RetryAction = {
    v: 1, orchestrationVersion: 1, thread: LEAD, task, from: `${task}.a1`, target: "dev-vm", project: "pay-core", runtime: "codex",
    model: "gpt-5.4", modelSource: "sent", workspace: "shared", base: null, returns: null, text: commandDigest(RETRY_TEXT),
    attachments: [], refs: [], dependencies: [], peers: [], includeResults: false,
  };
  return { used: 0, limit: 3, mode: "auto_edit", action };
};

type Card = { id: string; state: string; title: string; machine?: string; runtime?: string; deps?: string[]; child?: string; extra?: Record<string, unknown> };

/** t-pay's tasks: running, needs you (approval), waiting for input, queued behind a dependency, done, failed with retry, offline. */
const LEAD_CARDS: Card[] = [
  { id: "scan", state: ENDED ? "done" : "running", title: "Synthetic scan of the callback handlers across every gateway region", child: CHILD,
    extra: { summary: "Synthetic step 2 of 4: scanning the handlers" } },
  { id: "approve", state: ENDED ? "done" : "waiting_approval", title: "Synthetic migration dry run", extra: { pending: { approval: "itm_none" } } },
  { id: "question", state: ENDED ? "cancelled" : "waiting_input", title: "Synthetic settlement question", machine: "mac-mini", runtime: "claude",
    extra: { pending: { question: "itm_q" } } },
  { id: "build", state: "done", title: "Synthetic build", extra: { result: { summary: "Synthetic result: build passed" } } },
  { id: "verify", state: ENDED ? "done" : "blocked", title: "Synthetic verify", deps: ["tsk_build", "tsk_scan"],
    extra: ENDED ? {} : { blockedBy: ["tsk_scan"] } },
  { id: "report", state: ENDED ? "done" : "queued", title: "Synthetic report", machine: "mac-mini", runtime: "claude", deps: ["tsk_verify"],
    extra: ENDED ? {} : { queue: { reason: "fan_out", position: 1, limit: 4 } } },
  { id: "flaky", state: "failed", title: "Synthetic flaky settlement suite",
    extra: { reason: "runtime_logged_out", contextSent: { text: RETRY_TEXT, refs: [], attachments: [], parentHistory: false }, retry: retryOffer("tsk_flaky") } },
  { id: "offline", state: ENDED ? "cancelled" : "not_delivered", title: "Synthetic profile capture", machine: "mbp", runtime: "claude" },
];

/** The child thread of tsk_scan (on dev-vm) sends two tasks of its own. */
const CHILD_CARDS: Card[] = [
  { id: "scan_east", state: ENDED ? "done" : "running", title: "Synthetic scan east", machine: "mac-mini", runtime: "claude" },
  { id: "scan_west", state: "done", title: "Synthetic scan west", machine: "mac-mini", runtime: "claude" },
];

const SECOND_CARDS: Card[] = [
  { id: "berth_tests", state: "running", title: "Synthetic worker tests" },
  { id: "berth_docs", state: "done", title: "Synthetic worker docs", deps: ["tsk_berth_tests"] },
];

const records = (cards: Card[], prefix: string): RecordBody[] => cards.map(({ id, state, title, machine, runtime, deps, child, extra }, index) => ({
  ...taskRecord(state, {
    task: `tsk_${id}`, attempt: `tsk_${id}.a1`, title,
    target: { machine: machine ?? "dev-vm", project: "pay-core", runtime: runtime ?? "codex" },
    ...(deps && { dependsOn: deps }), ...(child && { childThread: child }), ...extra,
  }),
  item: `${prefix}_${id}`, ts: 1_000 + index, ...(state === "failed" && { status: "failed" as const }),
}));

const leadRecords = () => records(LEAD_CARDS, "m");
const secondRecords = () => params.single ? [] : records(SECOND_CARDS, "b");
const childRecords = () => records(CHILD_CARDS, "c");

/** The child thread's summary, from its own header (pointing back at tsk_scan, attempt 1) and its task records. */
const childSummary = (): ThreadIndexEntry => ({
  ...summarize(CHILD, "dev-vm", [
    { item: "itm_thread", kind: "thread", run: "run_0", ts: 1, status: "completed",
      data: { title: "Synthetic scan (child)", runtime: "codex", project: { id: "pay-core", name: "pay-core" },
        parent: { thread: LEAD, task: "tsk_scan", attempt: "tsk_scan.a1" } } },
    ...childRecords(),
  ]),
  seq: 1,
});

const withTasks = (thread: ThreadIndexEntry, bodies: RecordBody[]): ThreadIndexEntry => {
  const subtasks: ThreadSummary["subtasks"] = summarize(thread.id, thread.location.machineId, bodies).subtasks;
  return { ...thread, subtasks };
};

mount(() => {
  const calls = signal<string[]>([]);
  const record = (line: string) => calls.set([...calls(), line]);
  class Source extends FakeDataSource {
    override async threads() {
      const list = (await super.threads()).map((thread) => {
        if (params.empty) return { ...thread, subtasks: [] };
        if (thread.id === LEAD) return withTasks(thread, leadRecords());
        if (thread.id === SECOND) return withTasks(thread, secondRecords());
        return { ...thread, subtasks: [] };
      });
      return params.empty ? list : [...list, childSummary()];
    }

    override async machines() {
      return (await super.machines()).map((machine) => ({ ...machine, taskOrchestrationV1: true as const, taskUserRetry: true as const }));
    }
  }
  const fake = new Source({
    connectDelayMs: 0, empty: false,
    timelineFixture: (thread, items) => {
      if (params.empty) return items.filter((item) => item.kind !== "subtask");
      if (thread === LEAD) return [...items.filter((item) => item.kind !== "subtask"), ...leadRecords().map((body) => timelineItem(body)!)];
      if (thread === SECOND) return [...items.filter((item) => item.kind !== "subtask"), ...secondRecords().map((body) => timelineItem(body)!)];
      return items;
    },
  });
  const attempt = "tsk_approve.a1";
  const approvals = {
    async subtaskApproval(parent: string, item: string): Promise<SubtaskApproval | undefined> {
      if (parent !== LEAD || item !== "m_approve") return;
      return { kind: "approval_request", child: "t-pay-child", machine: "dev-vm", attempt, item: "itm_ap", request: "req_ap", bind: "bind_ap",
        detail: "pytest tests/test_migration.py -x", approve: true, decline: true };
    },
    async decideSubtaskApproval(parent: string, item: string, review: SubtaskApproval, decision: "approve_once" | "decline") {
      record(`${decision} ${parent} ${item} ${review.item} ${review.bind}`);
    },
  };
  const source = Object.assign(fake, approvals, {
    ...(params.readonly ? { readOnly: true } : {}),
    subtaskCommands: {
      async cancel(parent: string, binding: { item: string; task: string; attempt: string }): Promise<TaskCommandOutcome> {
        record(`cancel ${parent} ${binding.task} ${binding.attempt}`);
        return { kind: "applied" } as TaskCommandOutcome;
      },
      async reopen(parent: string, binding: { item: string; task: string; attempt: string; chain: string }): Promise<TaskCommandOutcome> {
        record(`reopen ${parent} ${binding.task} ${binding.attempt} ${binding.chain}`);
        return { kind: "applied" } as TaskCommandOutcome;
      },
      async retry(parent: string, binding: { task: string; attempt: string; action: string; mode: string }): Promise<TaskRetryOutcome> {
        record(`retry ${parent} ${binding.task} ${binding.attempt}`);
        return { kind: "applied" } as TaskRetryOutcome;
      },
    },
  });
  const store = createStore(source);
  void store.load();
  if (params.map) store.taskView.set("map");
  const projectSource: ProjectSource = { projects: async () => [] };
  return (
    <View class="flex-1">
      <AppShell store={store} projectSource={projectSource} />
      <If when={!params.screenshot}>
        <Text testID="fixture-calls" class="absolute bottom-0 left-0 text-[10px]">{calls().join("|")}</Text>
        <Text testID="fixture-view" class="absolute bottom-0 left-24 text-[10px]">{`${store.view()}:${store.taskView()}:${store.selectedId() ?? ""}`}</Text>
        <View role="button" testID="go-offline" onPress={() => fake.setConnection("offline")} class="absolute bottom-0 right-0 bg-surface px-1">
          <Text class="text-[10px]">offline</Text>
        </View>
      </If>
    </View>
  );
});
