// For ApprovalBatch.test.tsx: the app shell on the fake source with a thread (t-pay) that has several approvals
// waiting, and a second thread (t-berth) that can be opened beside it. Every signed command the source gets is
// written to `probe-calls`. `mode` picks how the machine and the source differ:
//   loop        each approval is signed on its own (the contract has no batch command)
//   fail        as loop, but the second command's approval is refused
//   declined    as loop, but the second command's record ends declined although the command was accepted
//   slow        as loop, but each approval takes 200 ms to be accepted (a double click lands while it runs)
//   elsewhere   as loop, but while the first is signed the second is approved from its card
// Probes: `probe-arrive` adds another `git status` approval to t-pay while the person is looking; `probe-rebind`
// gives the second one a new bind; `probe-open-berth` opens t-berth beside the thread.
import { ProtocolError } from "@bosun/protocol";
import { signal, Text, View } from "nsh";
import { FakeDataSource } from "./fixtures/fake";
import { timelineItem } from "../src/data/record-view";
import type { ApprovalDecision, TimelineItem } from "../src/data/types";
import { AppShell } from "../src/AppShell";
import { createStore } from "../src/store";
import { KEYWORDS, PLAIN, SELECT, sandboxRecord, toolSearchRecord } from "./networkApprovals";

export type Mode = "loop" | "fail" | "declined" | "slow" | "elsewhere";

const record = (item: string, kind: string, status: string, data: Record<string, unknown>, bind = `bind_${item}`) =>
  timelineItem({ item, kind, status, ts: 1, data: { ...data, bind } } as never)!;
const ONCE = { scope: ["once"], choices: ["approve_once", "decline"] };
const command = (item: string, shell: string, subagent?: string, bind?: string) =>
  record(item, "approval_request", "waiting", { request: `apr_${item}`, type: "command", tool: "Bash", reason: null, cwd: ".",
    command: { shell }, action: {}, ...ONCE, ...(subagent && { subagent }) }, bind);
const read = (item: string, file: string) =>
  record(item, "approval_request", "waiting", { request: `apr_${item}`, type: "tool", tool: "Read", reason: null,
    action: { server: "claude", name: "Read", input: { file_path: `/work/demo/${file}` } }, ...ONCE });
const diff = (file: string, after = "b") => `--- a/${file}\n+++ b/${file}\n@@ -1,1 +1,1 @@\n-a\n+${after}\n`;
const edit = (item: string, ...files: string[]) =>
  record(item, "approval_request", "waiting", { request: `apr_${item}`, type: "file_change", tool: "Edit", reason: null, cwd: ".", ...ONCE,
    changes: files.map((path) => ({ path, kind: "update", additions: 1, deletions: 1, diff: diff(path) })) });
/** The same file as `edit`, with another patch. */
const editOther = (item: string, file: string) =>
  record(item, "approval_request", "waiting", { request: `apr_${item}`, type: "file_change", tool: "Edit", reason: null, cwd: ".", ...ONCE,
    changes: [{ path: file, kind: "update", additions: 1, deletions: 1, diff: diff(file, "c") }] });
const network = (item: string, hosts: string[], ports?: number[], protocol = "https") =>
  record(item, "approval_request", "waiting", { request: `apr_${item}`, type: "network", reason: null, cwd: ".",
    action: { hosts, ...(ports && { ports }), ...(hosts.length === 1 && { network: { host: hosts[0], protocol } }) },
    ...ONCE });

export const LONG = "bun test apps/client/ApprovalBatch.test.tsx --timeout 30000 --bail --reporter=junit --coverage --verbose";
export const VERY_LONG = `echo ${"segment ".repeat(40)}TAILMARK`;

const plan: TimelineItem = { kind: "plan_review", id: "itm_plan", machine: "Mac mini", runtime: "Claude Code", title: "重构计划",
  steps: ["拆分模块"], modes: ["只读", "需审批"], currentMode: "需审批", state: "waiting" };
const secret: TimelineItem = { kind: "secret", id: "itm_secret", machine: "Mac mini", runtime: "Claude Code", label: "STRIPE_KEY",
  reason: "", consumer: null, login: null, ttlHours: 4, state: "waiting" };

const payRows: TimelineItem[] = [
  command("itm_c1", "git status"),
  command("itm_c2", "git status"),
  command("itm_c3", "git status"),
  // A different command line is a different scope: it never shares a row with `git status`.
  command("itm_c6", "git log --oneline"),
  // Long command lines: the whole text is in the confirmation (the very long one behind 展开).
  command("itm_l1", LONG),
  command("itm_l2", LONG),
  command("itm_v1", VERY_LONG),
  command("itm_v2", VERY_LONG),
  // The command did not load: its card shows nothing to review, so it never joins a batch.
  command("itm_c4", ""),
  // Raised inside a subagent (#396): they show in the subagent's own panel, not in the thread, so they never join a batch.
  command("itm_s1", "ls src", "itm_agent"),
  command("itm_s2", "ls docs", "itm_agent"),
  read("itm_r1", "README.md"),
  read("itm_r2", "README.md"),
  read("itm_r3", "math.ts"),
  edit("itm_f1", "math.ts"),
  edit("itm_f4", "math.ts"),
  edit("itm_f5", "other.ts"),
  // The same path with another patch is a different change: it never groups with `itm_f1` and `itm_f4`.
  editOther("itm_f6", "math.ts"),
  // A request that changes two files has a card of its own, however alike two of them are.
  edit("itm_f2", "a.ts", "b.ts"),
  edit("itm_f3", "a.ts", "b.ts"),
  network("itm_n1", ["api.example.test"], [443]),
  network("itm_n2", ["api.example.test"], [443]),
  network("itm_n3", ["api.example.test"], [9443]),
  network("itm_n4", ["api.example.test"]),
  network("itm_n5", ["api.example.test"]),
  network("itm_n6", ["api.example.test", "cdn.example.test"], [443, 9443]),
  network("itm_n7", ["api.example.test"], [443], "socks5Udp"),
  // A network permission and a tool lookup are decided one at a time, whatever they have in common: two hosts, the same host
  // twice, two queries, the same query twice.
  sandboxRecord("itm_sn1", { host: PLAIN }), sandboxRecord("itm_sn2", { host: "cdn.example.test" }),
  sandboxRecord("itm_sn3", { host: PLAIN }), sandboxRecord("itm_sn4", { host: PLAIN }),
  toolSearchRecord("itm_ts1", { query: SELECT, max_results: 5 }), toolSearchRecord("itm_ts2", { query: KEYWORDS }),
  toolSearchRecord("itm_ts3", { query: KEYWORDS }), toolSearchRecord("itm_ts4", { query: KEYWORDS }),
  // Offers only 拒绝: nothing to sign as 批准一次, so it never joins a batch.
  record("itm_c5", "approval_request", "waiting", { request: "apr_c5", type: "command", tool: "Bash", reason: null, cwd: ".",
    command: { shell: "git status" }, action: {}, scope: ["once"], choices: ["decline"] }),
  record("itm_perm1", "approval_request", "waiting", { request: "apr_perm1", type: "permissions", tool: "Bash", reason: null,
    command: { shell: "git status" }, cwd: ".", action: {}, ...ONCE }),
  record("itm_perm2", "approval_request", "waiting", { request: "apr_perm2", type: "permissions", tool: "Bash", reason: null,
    command: { shell: "git status" }, cwd: ".", action: {}, ...ONCE }),
  plan,
  secret,
];
const berthRows: TimelineItem[] = [command("itm_b1", "git status"), command("itm_b2", "pwd")];

export function BatchApp(props: { mode: Mode }) {
  const calls = signal<string[]>([]);
  const log = (line: string) => calls.update((all) => [...all, line]);
  let late = 0;

  class Source extends FakeDataSource {
    override async approve(thread: string, item: string, decision: ApprovalDecision, options?: Parameters<FakeDataSource["approve"]>[3]) {
      if (props.mode === "fail" && item === "itm_c2") throw new ProtocolError("bind_mismatch", "The request changed");
      log(`approve:${item}:${decision}:${options?.scope ?? "once"}`);
      if (props.mode === "slow") await new Promise((resolve) => setTimeout(resolve, 200));
      if (props.mode === "elsewhere" && item === "itm_c1") {
        // The person approves the second request from its card while the batch is on the first.
        await super.approve(thread, item, decision, options);
        await super.approve(thread, "itm_c2", "approve_once", { scope: "once" });
        return;
      }
      if (props.mode === "declined" && item === "itm_c2") {
        // The command is accepted, but the record that follows says declined (a policy, a runtime refusal).
        const state = (this as unknown as { get(id: string): unknown }).get(thread);
        const current = (this as unknown as { items(t: unknown): TimelineItem[] }).items(state).find((entry) => entry.id === item);
        if (current?.kind === "approval") {
          (this as unknown as { replace(t: unknown, i: TimelineItem): void }).replace(state, { ...current, state: "declined",
            resolution: "已拒绝", decision: { by: "policy", decision: "decline" } });
        }
        return;
      }
      return super.approve(thread, item, decision, options);
    }
    /** What a writer does while the person reads the confirmation: a new request arrives, or one is replaced. */
    change(edit: (items: TimelineItem[]) => TimelineItem[], arrive?: TimelineItem) {
      const internals = this as unknown as { get(id: string): unknown; items(t: unknown): TimelineItem[]; push(t: unknown, i: TimelineItem): void;
        replace(t: unknown, i: TimelineItem): void };
      const state = internals.get("t-pay");
      if (arrive) internals.push(state, arrive);
      for (const item of edit(internals.items(state))) internals.replace(state, item);
    }
  }
  const source = new Source({
    connectDelayMs: 0,
    timelineFixture: (thread, items) => thread === "t-pay" ? payRows : thread === "t-berth" ? berthRows : items,
  });
  const store = createStore(source);
  void store.load();
  return (
    <View class="flex-1">
      <AppShell store={store} />
      <View class="absolute bottom-1 left-1 flex-row gap-2">
        <View role="button" testID="probe-open-berth" onPress={() => store.openThreadTab("t-berth")} class="bg-surface px-1">
          <Text class="text-[10px]">berth</Text>
        </View>
        <View role="button" testID="probe-arrive" onPress={() => source.change(() => [], command(`itm_late${++late}`, "git status"))} class="bg-surface px-1">
          <Text class="text-[10px]">arrive</Text>
        </View>
        <View role="button" testID="probe-rebind"
          onPress={() => source.change((items) => items.flatMap((item) => item.id === "itm_c2" && item.kind === "approval"
            ? [{ ...item, approvalBind: "bind_changed" }] : []))}
          class="bg-surface px-1">
          <Text class="text-[10px]">rebind</Text>
        </View>
        <Text testID="probe-calls" class="text-[10px]">{calls().join(" ")}</Text>
      </View>
    </View>
  );
}
