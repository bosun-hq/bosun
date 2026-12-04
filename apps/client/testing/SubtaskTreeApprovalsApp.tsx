// Test app for SubtaskTreeApprovals.test.tsx: the app shell on the fake source, behaving as the signed source does for a child
// session: it is read-only (`readOnlySubtasks`), except for its own approval when the source says it can decide it
// (host param `capability=off` leaves the child's approval historical). The demo's t-pay thread holds the subtask pay-st1 that
// waits for an approval; its child thread pay-st1 holds the request itself. `delivery` shows the first signed approval the
// client sent: "thread item decision scope". `stale=1` makes the writer refuse it as it does a request that changed.
// Other params: `rollup=1` (t-pay has no request of its own), `subagents=1` (the demo's subagent thread exists), `child=<thread>`
// makes that thread a child of t-pay (the signed source's read-only child session) and `open=<thread>` opens it in the main
// area, `scopes=1` (pay-ap1 is a request that offers session and project too), `force-session` (a button that presses the
// session scope on pay-ap1 through the store, whatever the card offers; `forced` shows the error code or `sent`).
import { host, mount, signal, Text, View } from "nsh";
import { AppShell } from "../src/AppShell";
import type { ApprovalOptions, CommandActions } from "../src/commands/types";
import type { SubtaskApproval } from "../src/data/subtask-records";
import type { ApprovalDecision, DataEvent, SecretItem, ThreadSummary, TimelineItem } from "../src/data/types";
import { createStore } from "../src/store";
import { approvalTiming } from "../src/ui/SubtaskCard";
import { MobileShell } from "../src/ui/mobile/MobileShell";
import { FakeDataSource } from "./fixtures/fake";
import { FakeProjectSource } from "./fixtures/projects";
import { wirePlanItem } from "./wirePlan";

const params = host.params as Record<string, string | undefined>;
if (params.settle) approvalTiming.settleMs = Number(params.settle);

mount(() => {
  const delivered = signal("");
  const deliveredAll = signal<string[]>([]);
  const forced = signal("");
  let secret: SecretItem = {
    kind: "secret", id: "itm_child_secret", machine: "dev-vm", runtime: "Claude Code", label: "Fixture key",
    reason: "Use the fixture service", ttlHours: 1, state: "waiting", consumer: null, login: null,
    ...(params.childSecret === "1" && { binding: { request: "sec_fixture", bind: "bind_fixture", runtimeGen: "gen_fixture" } }),
  };
  class Source extends FakeDataSource {
    readonly readOnlySubtasks = true;
    readonly canDecideChildApproval = params.capability !== "off";
    /** What is read of a thread: `rollup=1` leaves t-pay no request of its own, `child=` gives a thread its parent. */
    private bare<T extends ThreadSummary>(summary: T): T {
      const rolled = params.rollup === "1" && summary.id === "t-pay" ? { ...summary, waiting: [], badge: null } : summary;
      return params.child && rolled.id === params.child && !rolled.parentThreadId ? { ...rolled, parentThreadId: "t-sign" } : rolled;
    }
    async threads() { return (await super.threads()).map((row) => this.bare(row)); }
    async thread(id: string) { const snapshot = await super.thread(id); return { ...snapshot, summary: this.bare(snapshot.summary) }; }
    async timeline(id: string, limit: number, cursor?: Parameters<FakeDataSource["timeline"]>[2]) {
      const records = await super.timeline(id, limit, cursor);
      if (params.childSecret === "1" && id === "pay-st1" && id === params.child) {
        return cursor ? [] : records.length ? [{ ...records[0]!, item: secret }] : [];
      }
      if (params.review !== "1" || id !== "pay-st1") return records;
      return records.map((rec) => rec.item.kind === "approval" && rec.item.id === "pay-st1-approval"
        ? { ...rec, item: { ...rec.item, request: "apr_child", approvalBind: "bind_child", offeredScopes: ["once"] } as TimelineItem }
        : rec);
    }
    subscribe(listener: (event: DataEvent) => void) {
      return super.subscribe((event) => listener(event.type === "thread" ? { ...event, summary: this.bare(event.summary) } : event));
    }
    async approve(thread: string, item: string, decision: ApprovalDecision, options?: ApprovalOptions) {
      const entry = [thread, item, decision, options?.scope ?? ""].join(" ");
      // The first call is what the card signed (the fake then forwards a child's decision to the parent's task card itself).
      if (!delivered()) delivered.set(entry);
      deliveredAll.update((all) => [...all, entry]);
      if (params.stale === "1") throw Object.assign(new Error("bind_mismatch"), { code: "bind_mismatch" });
      return super.approve(thread, item, decision, options);
    }
  }
  // The live record names the verified child thread of the task, which is what lets its card say 打开子会话.
  const timelineFixture = (thread: string, items: TimelineItem[]) => {
    if (params.childSecret === "1" && thread === params.child) return [secret];
    if (params.plan === "1" && thread === params.child) return [
      { kind: "subagent", id: "sa_plan", state: "running", title: "Prepare the rollout", body: "Review the changes", runtime: "Claude Code" },
      wirePlanItem("sa_plan"),
    ] satisfies TimelineItem[];
    if (params.pending === "1" && thread === params.child) return [
      {
        kind: "question", id: "itm_child_question", machine: "dev-vm", runtime: "Claude Code", state: "waiting",
        subagent: "owner_outside_window", questions: [{ id: "q1", header: "Fixture input", prompt: "Which database?",
          multiSelect: false, allowOther: false, options: [{ label: "Local fixture" }] }],
      },
      secret,
    ] satisfies TimelineItem[];
    if (params.review === "1" && thread === "pay-st1") {
      return items.map((item) => item.kind === "approval" && item.id === "pay-st1-approval"
        ? { ...item, request: "apr_child", approvalBind: "bind_child", offeredScopes: ["once"] } as TimelineItem
        : item);
    }
    return thread !== "t-pay" ? items : items.map((item) =>
    item.kind === "subtask" && item.id === "pay-st1" ? { ...item, childThreadId: "pay-st1", ...(params.parent === "1" && { attempt: "tsk_pay.a1" }) }
      : item.kind === "approval" && item.id === "pay-ap1" && (params.scopes === "1" || params.review === "1")
        ? { ...item, request: "apr_pay", approvalBind: "bind_pay", offeredScopes: ["once", "session", "project"], scopes: ["session"] } as TimelineItem
        : item);
  };
  const source = new Source({ connectDelayMs: 0, timelineFixture, ...(params.subagents === "1" && { subagents: true }) });
  if (params.pending === "1") {
    const commands: Pick<CommandActions, "answer"> = {
      async answer(thread, item, answer) {
        delivered.set(`answer ${thread} ${item} ${answer.q1?.selected[0] ?? ""}`);
        await source.answerQuestion(thread, item, answer);
      },
    };
    Object.assign(source, { commandActions: commands });
  }
  if (params.childSecret === "1") {
    const commands: Pick<CommandActions, "canResolveChildSecret" | "resolveChildSecret"> = {
      canResolveChildSecret: (thread, item, binding) =>
        thread === params.child && item === secret.id && binding.bind === secret.binding?.bind,
      async resolveChildSecret(thread, item, binding, decision) {
        const action = "decline" in decision ? "decline" : decision.delivery;
        delivered.set(`secret ${thread} ${item} ${binding.request} ${action}`);
        if ("decline" in decision) {
          const { binding: _, ...settled } = secret;
          secret = { ...settled, state: "declined" };
          source.deliver(thread, secret);
        }
      },
    };
    Object.assign(source, { commandActions: commands });
  }
  // `parent=1`: the parent's card decides as the signed source does (`subtaskApproval` / `decideSubtaskApproval`: once scope, the
  // exact attempt, request and bind), and the decision moves the parent's task record and the child's request together.
  if (params.parent === "1") {
    Object.assign(source, {
      async subtaskApproval(parent: string, item: string): Promise<SubtaskApproval | undefined> {
        if (parent !== "t-pay" || item !== "pay-st1") return;
        if (params.filePatch === "1") {
          return {
            kind: "approval_request", child: "pay-st1", machine: "dev-vm", attempt: "tsk_pay.a1", item: "pay-st1-approval",
            request: "apr_child", bind: "bind_child",
            detail: "编辑 apps/client/src/ui/mobile/usageLimitsModel.ts\n-const oldLine = 1;\n+const newLine = 2;",
            fileChange: {
              summary: "编辑 apps/client/src/ui/mobile/usageLimitsModel.ts",
              counts: { added: 1, removed: 1 },
              diff: {
                file: "apps/client/src/ui/mobile/usageLimitsModel.ts",
                lines: [
                  { type: "context", oldLine: 1, newLine: 1, text: "export const keep = true;" },
                  { type: "del", oldLine: 2, text: "const oldLine = 1;" },
                  { type: "add", newLine: 2, text: "const newLine = 2;" },
                ],
              },
            },
            approve: true, decline: true,
          };
        }
        return { kind: "approval_request", child: "pay-st1", machine: "dev-vm", attempt: "tsk_pay.a1", item: "pay-st1-approval",
          request: "apr_child", bind: "bind_child", detail: "pip install -e . && pytest tests/test_sign.py", approve: true, decline: true };
      },
      async decideSubtaskApproval(parent: string, item: string, reviewed: SubtaskApproval, decision: "approve_once" | "decline") {
        if (!delivered()) delivered.set([reviewed.child, reviewed.item, decision, "once"].join(" "));
        if (reviewed.request !== "apr_child" || reviewed.bind !== "bind_child") throw new Error("unknown_request");
        // `inert=1`: the writer takes the decision but the verified record does not move.
        if (params.inert === "1") return;
        await FakeDataSource.prototype.approve.call(source, parent, item, decision);
      },
    });
  }
  const store = createStore(source);
  const questionState = () => {
    const item = store.items().find(entry => entry.id === "itm_child_question");
    return item?.kind === "question" ? item.state : "";
  };
  void store.load().then(() => { if (params.open) return store.select(params.open); });
  return (
    <View class="flex-1">
      {params.phone === "1" ? <MobileShell store={store} projectSource={new FakeProjectSource()} />
        : <AppShell store={store} projectSource={new FakeProjectSource()} />}
      <If when={params.pending === "1"}>
        <View role="button" testID="reveal-pending" onPress={() => store.reveal("itm_child_question")} class="absolute bottom-0 left-0">
          <Text>Reveal pending</Text>
        </View>
        <Text class="absolute h-px w-px opacity-0">{`highlight:${store.highlight() ?? ""}`}</Text>
        <Text class="absolute h-px w-px opacity-0">{`question-record:${questionState()}`}</Text>
      </If>
      <Text testID="delivery" class="absolute h-px w-px opacity-0">{delivered()}</Text>
      <Text testID="delivery-all" class="absolute h-px w-px opacity-0">{`all:${deliveredAll().join(" | ")}`}</Text>
      <If when={params.replaceSecret === "1"}>
        <View role="button" testID="replace-secret" class="absolute bottom-0 left-0"
          onPress={() => {
            const thread = params.child;
            if (!thread || !secret.binding) return;
            const loading = store.select(thread);
            secret = { ...secret, label: "Replacement key", binding: { ...secret.binding, request: "sec_replacement", bind: "bind_replacement" } };
            source.deliver(thread, secret);
            void loading;
          }}>
          <Text>Replace fixture request</Text>
        </View>
      </If>
      <View testID="force-session" role="button" class="absolute h-4 w-4 opacity-0"
        onPress={() => void store.approveWith("pay-ap1", "approve_session", { scope: "session", expectedBinding: { request: "apr_pay", bind: "bind_pay" } })
          .then(() => forced.set("sent"), (error: { code?: string }) => forced.set(error.code ?? "error"))}>
        <Text>force</Text>
      </View>
      <Text testID="forced" class="absolute h-px w-px opacity-0">{forced()}</Text>
    </View>
  );
});
