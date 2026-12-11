// Test app for PausedActions.test.tsx: the production shell over the fake source with the signed paused actions, so 改派,
// 放弃原尝试 and the two controls of a paused thread go through the store's own gates. Synthetic fixtures only.
//   noCarry=1   the paused child asked for a secret
//   cap=none    no machine advertises `pauseActions`
//   phone=1     the iPhone shell instead of the desktop one
//   unreadable=N  the first N excerpt reads answer `unavailable`
//   group=1     a second paused child on the same account, so the two are shown as one group
// Every port call is printed in `fixture-calls`.
import { host, mount, signal, Text, View } from "nsh";
import { commandDigest, type RecordBody, type RetryAction } from "@bosun/protocol";
import { AppShell } from "../src/AppShell";
import { MobileShell } from "../src/ui/mobile/MobileShell";
import type { LimitSource } from "../src/data/limits";
import type { PausedActionPort } from "../src/data/paused-port";
import type { Project, ProjectSource } from "../src/data/projects";
import { summarize, timelineItem } from "../src/data/record-view";
import { createStore } from "../src/store";
import { FakeDataSource } from "./fixtures/fake";
import { taskRecord } from "./task-card-fixtures";

const params = host.params as Record<string, string | undefined>;
const PARENT = "t-pay";
const TEXT = "Synthetic: run the payment checks and report failures.";
const context = { text: TEXT, refs: [], attachments: [], parentHistory: false };

const action = (task: string): RetryAction => ({
  v: 1, orchestrationVersion: 1, thread: PARENT, task, from: `${task}.a1`, target: "dev-vm", project: "pay-core", runtime: "codex",
  model: "gpt-5.4", modelSource: "sent", workspace: "shared", base: null, returns: null, text: commandDigest(TEXT),
  attachments: [], refs: [], dependencies: [], peers: [], includeResults: false,
});
const card = (id: string, state: string, extra: Record<string, unknown>): RecordBody => ({
  ...taskRecord(state, { task: `tsk_${id}`, attempt: `tsk_${id}.a1`, title: `Card ${id}`, contextSent: context,
    childThread: `thr_child_${id}`, ...extra }),
  item: `r_${id}`, ts: 1_000, status: state === "failed" ? "failed" : "waiting",
});

const records: RecordBody[] = [
  card("paused", "paused", { limit: { pauseId: "pause_1", account: "acct", window: { kind: "five_hour" }, resetAt: null,
    autoResume: false, resumeAt: null, postponed: 0 },
    reassign: { used: 1, limit: 3, mode: "approval_required", action: action("tsk_paused"),
      ...(params.noCarry && { noCarry: "secret_request" }) } }),
  card("stuck", "failed", { retirement: { attempt: "tsk_stuck.a0", target: "gone", proof: "unobtainable" },
    giveUp: { attempt: "tsk_stuck.a0", target: "gone" } }),
  card("lost", "failed", { reason: "delivery_unconfirmed" }),
  ...(params.group ? [card("paused2", "paused", { limit: { pauseId: "pause_2", account: "acct", window: { kind: "five_hour" },
    resetAt: null, autoResume: false, resumeAt: null, postponed: 0 },
    reassign: { used: 0, limit: 3, mode: "approval_required", action: action("tsk_paused2") } })] : []),
];

const projects: Project[] = ["dev-vm", "mac-mini"].map(machineId => ({
  id: "pay-core", machineId, name: "pay-core", remote: "github.com/example/pay-core", branch: null, runtimes: [], lastUsedAt: null,
}));
const runtimes = ["codex", "claude"].map(id => ({
  id, version: "1.0.0", login: "logged_in", accountCount: 1, healthy: true, limits: [],
  models: [{ id: `${id}-default`, label: id, default: true }],
}));
const EXCERPT = ["[[bosun-handoff v1 entry=0 kind=header bytes=6]]\nheader\n",
  ...Array.from({ length: 60 }, (_, n) => `[[bosun-handoff v1 entry=${n + 1} kind=user bytes=6]]\nline ${n % 10}\n`)].join("");

mount(() => {
  const calls = signal<string[]>([]);
  const record = (line: string) => calls.set([...calls(), line]);
  let unreadable = Number(params.unreadable ?? 0);
  class Source extends FakeDataSource {
    override async threads() {
      return (await super.threads()).map(thread => {
        if (thread.id !== PARENT) return thread;
        const projected = new Map(summarize(thread.id, thread.location.machineId, records).subtasks.map(task => [task.id, task]));
        const known = new Set(thread.subtasks.map(task => task.id));
        return { ...thread, subtasks: [...thread.subtasks.map(task => projected.get(task.id) ?? task),
          ...[...projected.values()].filter(task => !known.has(task.id))] };
      });
    }

    override async machines() {
      return (await super.machines()).map(machine => ({ ...machine, taskOrchestrationV1: true as const, taskUserRetry: true as const,
        ...(params.cap !== "none" && { pauseActions: true as const }), runtimes: runtimes as never }));
    }
  }
  const fake = new Source({
    connectDelayMs: 0,
    timelineFixture: (thread, items) => thread === PARENT ? [...items, ...records.map(body => timelineItem(body)!)] : items,
  });
  const limits = fake.limits;
  const paused: LimitSource = {
    now: () => limits.now(),
    subscribe: listener => limits.subscribe(listener),
    snapshot: () => {
      const snapshot = limits.snapshot();
      const grouped = params.group ? Object.fromEntries(["r_paused", "r_paused2"].map(attempt => [attempt, { attempt,
        thread: PARENT, state: "paused" as const, reason: "usage_limit" as const, window: "five_hour" as const,
        account: snapshot.accounts[0]!.account, resetAt: limits.now() + 3_600_000, autoResume: false, resumeAt: null, attempts: 0,
        since: limits.now() }])) : {};
      return { ...snapshot, attempts: { ...snapshot.attempts, ...grouped }, threads: { ...snapshot.threads, [PARENT]: { account: snapshot.accounts[0]!.account,
        window: "five_hour", resetAt: limits.now() + 3_600_000, autoResume: false, resumeAt: null, attempts: 0, run: "run_pay",
        since: limits.now(), pauseId: "pause_thread" } } };
    },
    limitResume: async () => {},
    retryNow: async () => false,
    reassign: async () => {},
    cancelAttempt: async () => {},
  };
  const pausedActions: PausedActionPort = {
    async reassign(parent, binding) {
      record(`reassign ${parent} ${binding.attempt} ${binding.to.target} ${binding.to.runtime} ${binding.carry ? "carry" : "plain"}`);
      return { kind: "applied" };
    },
    async preview(_parent, binding) {
      record(`preview ${binding.attempt}`);
      if (unreadable > 0) {
        unreadable--;
        return { kind: "unavailable" };
      }
      return { preview: { fromAttempt: binding.attempt, pauseId: "pause_1", boundary: { epoch: 0, seq: 9, hash: commandDigest("h") },
        text: EXCERPT, bytes: EXCERPT.length, entries: 61, excerpt: commandDigest(EXCERPT) } };
    },
    async giveUp(_parent, binding) {
      record(`give-up ${binding.attempt} ${binding.target}`);
      return { kind: "applied" };
    },
    async endPause(thread, pauseId) { record(`end ${thread} ${pauseId}`); },
    async switchAtPause(thread, _epoch, runtime, pauseId) { record(`switch ${thread} ${runtime} ${pauseId}`); },
    async handoffNotice() { return undefined; },
  };
  const source = Object.assign(fake, { limits: paused, pausedActions });
  const store = createStore(source);
  void store.load();
  const projectSource: ProjectSource = { projects: async () => projects };
  return (
    <View class="flex-1">
      <If when={!params.phone} else={<MobileShell store={store} projectSource={projectSource} />}>
        <AppShell store={store} projectSource={projectSource} />
      </If>
      <Text testID="fixture-calls" class="absolute bottom-0 left-0 text-[10px]">{calls().join("|")}</Text>
    </View>
  );
});
