// Test app for SubtaskRetry.test.tsx: the production app shell over the fake source, with synthetic ended task cards on t-pay whose
// summaries are projected from parent task records (so each carries the writer's `retry` offer exactly as a live parent's would).
// Synthetic fixtures only.
//   port=0     the source has no retry port
//   cap=none   no machine advertises `taskUserRetry: true`
//   retry      what the retry port answers: applied (default) | changed | retry_limit | queue_full | unknown | busy | ...
//   delay=ms   the port answers after this many milliseconds
//   readonly=1 the source is read-only
//   phone=1    the iPhone shell instead of the desktop one
//   worktree=1 one more ended card, `tree`, whose attempt ran in its own worktree, with that worktree kept for its changes
// Every port call is printed in `fixture-calls`; `go-offline` drops the connection.
import { effect, host, mount, signal, Text, View } from "nsh";
import { commandDigest, type RecordBody, type RetryAction } from "@bosun/protocol";
import { AppShell } from "../src/AppShell";
import { MobileShell } from "../src/ui/mobile/MobileShell";
import type { ProjectSource } from "../src/data/projects";
import { summarize, timelineItem } from "../src/data/record-view";
import type { TaskCommandOutcome } from "../src/data/subtask-actions";
import type { TaskRetryOutcome } from "../src/data/subtask-retry";
import { createStore } from "../src/store";
import { FakeDataSource } from "./fixtures/fake";
import { taskRecord } from "./task-card-fixtures";

const params = host.params as Record<string, string | undefined>;
const PARENT = "t-pay";
const SHORT = "Synthetic: run the payment checks and report failures.";
const LONG = Array.from({ length: 30 }, (_, n) => `Synthetic step ${n + 1}: check the callback handler and its retries.`).join("\n");

const context = (text: string) => ({ text, refs: [], attachments: [], parentHistory: false });
const action = (task: string, text: string, overrides: Partial<RetryAction> = {}): RetryAction => ({
  v: 1, orchestrationVersion: 1, thread: PARENT, task, from: `${task}.a1`, target: "dev-vm", project: "pay-core", runtime: "codex",
  model: "gpt-5.4", modelSource: "sent", workspace: "shared", base: null, returns: null, text: commandDigest(text),
  attachments: [], refs: [], dependencies: [], peers: [], includeResults: false, ...overrides,
});
const offer = (task: string, text: string, used = 0, overrides: Partial<RetryAction> = {}) =>
  ({ used, limit: 3, mode: "auto_edit", action: action(task, text, overrides) });

/** Ended cards on t-pay. `tampered` and `limit` carry an offer the client must not trust; their cards stay as they are. */
const CARDS: { id: string; state: string; text: string; extra?: Record<string, unknown> }[] = [
  { id: "retry", state: "failed", text: SHORT, extra: { reason: "runtime_logged_out", retry: offer("tsk_retry", SHORT, 1) } },
  { id: "default", state: "cancelled", text: LONG,
    extra: { retry: offer("tsk_default", LONG, 0, { model: "default", modelSource: "default" }) } },
  { id: "tampered", state: "failed", text: SHORT, extra: { retry: offer("tsk_tampered", "Synthetic: something else.") } },
  { id: "limit", state: "failed", text: SHORT, extra: { retry: offer("tsk_limit", SHORT, 3) } },
  { id: "queued", state: "not_started", text: SHORT, extra: { retry: offer("tsk_queued", SHORT) } },
  { id: "tripped", state: "failed", text: SHORT,
    extra: { reason: "start_breaker_open", breaker: { chain: "chain_1", failedStarts: 3, state: "open" }, retry: offer("tsk_tripped", SHORT) } },
];

const BASE = "89abcdef0123456789abcdef0123456789abcdef";
const EARLIER = "thr_retry_child";
if (params.worktree) {
  CARDS.push({ id: "tree", state: "not_started", text: SHORT, extra: { reason: "invalid_base", isolation: "worktree",
    childThread: EARLIER, retry: offer("tsk_tree", SHORT, 0, { workspace: "worktree", base: BASE }) } });
}

const records = (): RecordBody[] => [
  ...CARDS.map(({ id, state, text, extra }, index) => ({
    ...taskRecord(state, { task: `tsk_${id}`, attempt: `tsk_${id}.a1`, title: `Retry ${id}`, contextSent: context(text), ...extra }),
    item: `r_${id}`, ts: 1_000 + index, status: state === "cancelled" ? "cancelled" as const : "failed" as const,
  })),
  ...(params.newer ? [{
    ...taskRecord("done", { task: "tsk_retry", attempt: "tsk_retry.a2", title: "Retry successor" }),
    item: "r_successor", ts: 4_000, status: "completed" as const,
  }] : []),
  // A sibling with the same title as `retry` completed after it ended: a possible duplicate.
  { ...taskRecord("done", { task: "tsk_again", attempt: "tsk_again.a1", title: "Retry retry", contextSent: context("Synthetic: another text.") }),
    item: "r_again", ts: 5_000, status: "completed" },
  // Two turns of the parent thread after every card ended.
  { item: "run_after_1", kind: "run", ts: 6_000, status: "completed", data: {} },
  { item: "run_after_2", kind: "run", ts: 7_000, status: "completed", data: {} },
  // The result of `queued` still waits in the parent's queue.
  { item: "itm_task_result_tsk_queued.a1", kind: "user_message", ts: 1_100, status: "pending",
    data: { origin: "agent", from: "t-pay-child", text: "[result of tsk_queued]\nSynthetic result", taskResultAttempt: "tsk_queued.a1" } },
];

mount(() => {
  const calls = signal<string[]>([]);
  const record = (line: string) => calls.set([...calls(), line]);
  class Source extends FakeDataSource {
    override async threads() {
      const threads = (await super.threads()).map(thread => {
        if (thread.id !== PARENT) return thread;
        const projected = summarize(thread.id, thread.location.machineId, records()).subtasks;
        const byId = new Map(projected.map(task => [task.id, task]));
        const added = params.worktree ? projected.filter(task => task.id === "r_tree") : [];
        return { ...thread, subtasks: [...thread.subtasks.map(task => byId.get(task.id) ?? task), ...added] };
      });
      const parent = threads.find(thread => thread.id === PARENT);
      if (!params.worktree || !parent) return threads;
      // The ended attempt's own thread, which carries its worktree view.
      return [...threads, { ...parent, id: EARLIER, parentThreadId: PARENT, subtasks: [], waiting: [], workspace: {
        id: EARLIER, owner: parent.location.machineId, branch: `bosun/${EARLIER}`, baseCommit: BASE, pinned: false,
        state: "kept" as const, cleanAt: null, cleanupBlockers: ["changes" as const],
      } }];
    }

    override async machines() {
      return (await super.machines()).map(machine => ({ ...machine, taskOrchestrationV1: true as const,
        ...(params.cap !== "none" && { taskUserRetry: true as const }) }));
    }
  }
  const fake = new Source({
    connectDelayMs: 0,
    timelineFixture: (thread, items) => thread === PARENT
      ? [...items, ...records().filter(body => body.kind === "task").map(body => timelineItem(body)!)] : items,
  });
  const answer = async (name: string): Promise<TaskRetryOutcome> => {
    if (params.delay) await new Promise(resolve => setTimeout(resolve, Number(params.delay)));
    return { kind: name } as TaskRetryOutcome;
  };
  const source = Object.assign(fake, {
    ...(params.readonly ? { readOnly: true } : {}),
    ...(params.port === "0" ? {} : {
      subtaskCommands: {
        async cancel(): Promise<TaskCommandOutcome> { return { kind: "applied" }; },
        async reopen(parent: string, binding: { task: string; attempt: string; chain: string }): Promise<TaskCommandOutcome> {
          record(`reopen ${parent} ${binding.task} ${binding.attempt} ${binding.chain}`);
          return { kind: "applied" };
        },
        async retry(parent: string, binding: { task: string; attempt: string; action: string; mode: string }) {
          record(`retry ${parent} ${binding.task} ${binding.attempt} ${binding.action} ${binding.mode}`);
          return answer(params.retry ?? "applied");
        },
      },
    }),
  });
  const store = createStore(source);
  void store.load();
  effect(() => {
    if (!params.offlineAfterOpen || !store.taskRetryRequest()) return;
    const timer = setTimeout(() => fake.setConnection("offline"), 600);
    return () => clearTimeout(timer);
  });
  const projectSource: ProjectSource = {
    projects: async () => [{
      id: "pay-core", machineId: "dev-vm", name: "pay-core", remote: null, branch: null,
      runtimes: ["Codex"], lastUsedAt: null,
    }],
  };
  return (
    <View class="flex-1">
      <If when={params.phone} else={<AppShell store={store} projectSource={projectSource} />}>
        <MobileShell store={store} projectSource={projectSource} />
      </If>
      <Text testID="fixture-calls" class="absolute bottom-0 left-0 text-[10px]">{calls().join("|")}</Text>
      <View role="button" testID="go-offline" onPress={() => fake.setConnection("offline")} class="absolute bottom-0 right-0 bg-surface px-1">
        <Text class="text-[10px]">offline</Text>
      </View>
    </View>
  );
});
