// Test app for NativeProfiles.test.tsx: the production app shell over the fake source with execution-profile fixtures on t-pay.
// Synthetic fixtures only. Params:
//   thread     the header profile of t-pay, which then runs DSH: valid | legacy (none recorded) | stale (an earlier epoch's)
//   advertise  1: Mac mini's DSH row lists its execution profile and both machines advertise profile subtasks
//   adopt      what the adoption port answers: applied (default) | stale_runtime | unsupported_setting | runtime_unavailable | denied
//   port=0     the source has no adoption port
//   cards=1    spawn approvals on t-pay: one bound to the profile, a batch, one naming an unknown profile, one malformed; and two task
//              cards: one waiting for its source approval, one ended with a version-2 retry offer
//   incoming=1 an incoming DSH request with the profile, and one the target withdrew
//   phone=1    the iPhone shell instead of the desktop one
// Every port call is printed in `fixture-calls`.
import { host, mount, signal, Text, View } from "nsh";
import type { RuntimeSummary } from "@bosun/identity";
import { commandDigest, type RecordBody } from "@bosun/protocol";
import { AppShell } from "../src/AppShell";
import { MobileShell } from "../src/ui/mobile/MobileShell";
import type { ApprovalOptions } from "../src/commands/types";
import type { IncomingTaskEntry, IncomingTaskSubmission, TaskDecisionResult } from "../src/data/incoming-tasks";
import type { ProjectSource } from "../src/data/projects";
import { summarize, timelineItem } from "../src/data/record-view";
import type { TaskRetryOutcome } from "../src/data/subtask-retry";
import type { ApprovalDecision, Machine, ThreadId } from "../src/data/types";
import { createStore } from "../src/store";
import { FakeDataSource } from "./fixtures/fake";
import { incoming, taskRecord } from "./task-card-fixtures";

const params = host.params as Record<string, string | undefined>;
const PARENT = "t-pay";
const DSH = "dsh_native_default" as const;
const TEXT = "Synthetic: run the payment checks under DSH.";

const approval = (item: string, data: Record<string, unknown>): RecordBody =>
  ({ item, kind: "approval_request", status: "waiting", ts: 2_000, data: { type: "tool", choices: ["approve_once", "decline"], scope: ["once"],
    native: null, runtimeGen: 1, ...data } });
const spawn = (task: string, extra: Record<string, unknown> = {}) => ({
  task, attempt: `${task}.a1`, target: "dev-vm", project: "pay-core", runtime: "dsh", mode: "approval_required", text: TEXT, profile: DSH, ...extra,
});

const cards = (): RecordBody[] => !params.cards ? [] : [
  approval("ap_single", { request: "apr_single", bind: "bind_single", profile: DSH,
    action: { server: "bosun", name: "spawn_task", input: spawn("tsk_single") } }),
  approval("ap_batch", { request: "apr_batch", bind: "bind_batch", profile: DSH,
    action: { server: "bosun", name: "spawn_tasks", input: { profile: DSH, tasks: [
      { ...spawn("tsk_b1"), dependencies: [] }, { ...spawn("tsk_b2"), dependencies: ["tsk_b1"] },
    ] } } }),
  approval("ap_unknown", { request: "apr_unknown", bind: "bind_unknown", profile: "future_profile",
    action: { server: "bosun", name: "spawn_task", input: spawn("tsk_unknown", { profile: "future_profile" }) } }),
  approval("ap_malformed", { request: "apr_malformed", bind: "bind_malformed", profile: DSH,
    action: { server: "bosun", name: "spawn_task", input: spawn("tsk_malformed", { profile: "agy_native_default" }) } }),
  { ...taskRecord("blocked", { task: "tsk_single", attempt: "tsk_single.a1", title: "Awaiting approval", profile: DSH,
    target: { machine: "dev-vm", runtime: "dsh", project: "pay-core" } }), item: "r_await", ts: 2_100, status: "waiting" },
  { ...taskRecord("failed", { task: "tsk_retry", attempt: "tsk_retry.a1", title: "Retry under DSH", profile: DSH,
    target: { machine: "dev-vm", runtime: "dsh", project: "pay-core" },
    contextSent: { text: TEXT, refs: [], attachments: [], parentHistory: false },
    retry: { used: 0, limit: 3, mode: "approval_required", action: {
      v: 2, orchestrationVersion: 2, thread: PARENT, task: "tsk_retry", from: "tsk_retry.a1", target: "dev-vm", project: "pay-core", runtime: "dsh",
      model: "dsh-1", modelSource: "sent", workspace: "shared", base: null, returns: null, text: commandDigest(TEXT),
      attachments: [], refs: [], dependencies: [], peers: [], includeResults: false, profile: DSH,
    } } }), item: "r_retry2", ts: 2_200, status: "failed" },
];

mount(() => {
  const calls = signal<string[]>([]);
  const record = (line: string) => calls.set([...calls(), line]);
  const dsh = (profiles: boolean): RuntimeSummary => ({ id: "dsh", version: "fixture", login: "logged_in", accountCount: 1, healthy: true, limits: [],
    ...(profiles && { profiles: [DSH] }) });
  const offers = signal<IncomingTaskEntry[]>(!params.incoming ? [] : [
    incoming({ target: "dev-vm", source: "mac-mini", task: "tsk_in", attempt: "tsk_in.a1", request: "req_in", runtime: "dsh", profile: DSH,
      textPreview: "Synthetic: DSH task from Mac mini" }),
    incoming({ target: "dev-vm", source: "mac-mini", task: "tsk_unknown", attempt: "tsk_unknown.a1", request: "req_unknown",
      runtime: "dsh", unsupportedProfile: true, textPreview: "Synthetic: unsupported profile request" }),
    { ...incoming({ target: "dev-vm", source: "mac-mini", task: "tsk_gone", attempt: "tsk_gone.a1", request: "req_gone", runtime: "dsh", profile: DSH,
      textPreview: "Synthetic: withdrawn DSH task" }), state: "expired", withdrawn: true, availability: "forbidden", canRemember: false },
  ]);

  class Source extends FakeDataSource {
    override async machines(): Promise<Machine[]> {
      return (await super.machines()).map(machine => machine.id !== "mac-mini" && machine.id !== "dev-vm" ? machine : {
        ...machine, taskOrchestrationV1: true as const, taskUserRetry: true as const,
        ...(params.advertise && { taskProfileChildren: true as const }),
        runtimes: [...(machine.runtimes ?? []).filter(row => row.id !== "dsh"), dsh(!!params.advertise)],
      });
    }

    override async threads() {
      return (await super.threads()).map(thread => {
        if (thread.id !== PARENT || !params.cards) return thread;
        const projected = summarize(thread.id, thread.location.machineId, cards()).subtasks;
        const ids = new Set(projected.map(task => task.id));
        return { ...thread, subtasks: [...thread.subtasks.filter(task => !ids.has(task.id)), ...projected] };
      });
    }

    override async approve(threadId: ThreadId, itemId: string, decision: ApprovalDecision, options?: ApprovalOptions): Promise<void> {
      record(`approve ${itemId} ${decision} ${options?.profile ?? "-"}`);
      return super.approve(threadId, itemId, decision, options);
    }
  }
  const fake = new Source({
    connectDelayMs: 0,
    timelineFixture: (thread, items) => thread === PARENT ? [...items, ...cards().map(body => timelineItem(body)!)] : items,
    incomingTasks: (changed) => ({
      snapshot: () => offers(),
      async decide(input: IncomingTaskSubmission): Promise<TaskDecisionResult> {
        record(`decide ${input.request.attempt} ${input.decision} remember=${input.remember} profile=${input.request.profile ?? "-"}`);
        offers.update(list => list.map(entry => entry.request.attempt !== input.request.attempt ? entry
          : { ...entry, state: "resolved", decision: input.decision, decidedBy: "dev_phone", at: Date.now(), availability: "forbidden", canRemember: false }));
        changed();
        return "confirmed";
      },
    }),
  });
  if (params.thread) {
    fake.reportSummary(PARENT, {
      location: { machineId: "mac-mini", runtime: "DSH", project: "pay-gateway", path: "~/work/pay-gateway", model: "dsh-1", branch: "main", mode: "需审批" },
      executionProfile: params.thread === "valid" ? { kind: "valid", profile: DSH }
        : { kind: "missing", runtime: "dsh", recorded: params.thread === "stale" },
      runtimeEpoch: params.thread === "stale" ? 3 : 0,
    });
  }
  const source = Object.assign(fake, {
    ...(params.port === "0" ? {} : {
      async adoptThreadProfile(thread: string, adoption: { expectedRuntime: string; expectedRuntimeEpoch: number; profile: string }) {
        record(`adopt ${thread} ${adoption.expectedRuntime} ${adoption.expectedRuntimeEpoch} ${adoption.profile}`);
        if (params.adopt === "hold") await new Promise<void>(() => {});
        const reply = params.adopt ?? "applied";
        if (reply !== "applied") throw Object.assign(new Error(reply), { code: reply, result: { outcome: "rejected", reason: reply } });
      },
    }),
    subtaskCommands: {
      async cancel() { return { kind: "applied" as const }; },
      async reopen() { return { kind: "applied" as const }; },
      async retry(parent: string, binding: { task: string; attempt: string; action: string; mode: string }): Promise<TaskRetryOutcome> {
        record(`retry ${parent} ${binding.task} ${binding.attempt} ${binding.mode}`);
        return { kind: "applied" };
      },
    },
  });
  const store = createStore(source);
  void store.load();
  const projectSource: ProjectSource = {
    projects: async () => [{ id: "pay-core", machineId: "dev-vm", name: "pay-core", remote: null, branch: null, runtimes: ["DSH"], lastUsedAt: null }],
  };
  return (
    <View class="flex-1">
      <If when={params.phone} else={<AppShell store={store} projectSource={projectSource} />}>
        <MobileShell store={store} projectSource={projectSource} />
      </If>
      <Text testID="fixture-calls" class="absolute bottom-0 left-0 text-[10px]">{calls().join("|")}</Text>
    </View>
  );
});
