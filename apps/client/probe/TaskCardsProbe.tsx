import { mount } from "nsh";
import { FakeProjectSource } from "../testing/fixtures/projects";
import { Desktop } from "../Desktop";
import { FakeDataSource } from "../testing/fixtures/fake";
import { currentIncomingTask, type IncomingTaskEntry } from "../src/data/incoming-tasks";
import type { SubtaskQuestion } from "../src/data/subtask-records";
import { timelineItem } from "../src/data/record-view";
import { incoming, taskRecord } from "../testing/task-card-fixtures";

mount(() => {
  let requests: readonly IncomingTaskEntry[] = [
    incoming({ expiresAt: Date.now() + 5_000 }),
    incoming({ target: "mbp", request: "req_2", spawnDigest: "B".repeat(43) }),
  ];
  const linked = { itemId: "pay-st1", task: "tsk_callback", attempt: "tsk_callback.a1" };
  let answered = false;
  const source = new FakeDataSource({
    timelineFixture: (thread, items) => {
      const pending = timelineItem({ ...taskRecord("pending_policy", { task: "tsk_incoming", attempt: "tsk_incoming.a1" }), item: "itm_pending" })!;
      if (thread === "t-imp-retry") return [...items, pending];
      const child = items.find(item => item.kind === "subtask" && item.id === linked.itemId);
      const childCard = child?.kind === "subtask" ? { ...child, state: "waiting_input" as const,
        task: linked.task, attempt: linked.attempt, childThreadId: child.id } : undefined;
      return thread === "t-pay" ? [...items.filter(item => item.id !== linked.itemId),
        timelineItem({ ...taskRecord("failed", { task: "tsk_build", attempt: "tsk_build.a2", title: "Build the project" }), item: "itm_build" })!,
        timelineItem({ ...taskRecord("paused", { task: "tsk_running", attempt: "tsk_running.a1", title: "Check the logs" }), item: "itm_logs" })!,
        timelineItem({ ...taskRecord("blocked", { task: "tsk_waiting", attempt: "tsk_waiting.a1", blockedBy: ["tsk_missing", "tsk_running"] }), item: "itm_waiting" })!,
        timelineItem(taskRecord("blocked_failed", { dependsOn: ["tsk_build"], blockedBy: ["tsk_build"] }))!,
        timelineItem({ ...taskRecord("blocked", {
          task: "tsk_retry", attempt: "tsk_retry.a2", supersedes: "tsk_retry.a1", title: "Retry verification",
        }), item: "itm_retry" })!,
        pending, ...(childCard ? [childCard] : []),
      ] : items;
    },
    incomingTasks: (changed) => ({
      snapshot: () => requests,
      async decide(input) {
        const current = currentIncomingTask(requests, input.request);
        if (!current) return "not_sent";
        if (source.connection() !== "connected" || (input.remember && !current.canRemember)) return "not_sent";
        requests = requests.map(entry => entry !== current ? entry :
          { ...entry, state: "resolved", decision: input.decision, decidedBy: "this-device", at: Date.now(),
            availability: "forbidden", canRemember: false });
        changed();
        return "confirmed";
      },
    }),
  });
  const machines = source.machines.bind(source);
  const threadSnapshot = source.thread.bind(source);
  const taskCards = Object.assign(source, {
    readOnlySubtasks: true,
    async machines() {
      return (await machines()).map(machine => machine.id === "dev-vm" ? { ...machine, name: "Remote Dev VM" } : machine);
    },
    async thread(id: string) {
      const snapshot = await threadSnapshot(id);
      if (id !== linked.itemId) return snapshot;
      return { ...snapshot, run: "run_callback", progress: { startedAt: Date.now(), waiting: true } };
    },
    async subtaskQuestion(parent: string, item: string): Promise<SubtaskQuestion | undefined> {
      if (answered || parent !== "t-pay" || item !== linked.itemId) return;
      return {
        child: item, attempt: linked.attempt, request: "req_callback", bind: "signed-question",
        item: { id: "itm_callback", kind: "question", machine: "dev-vm", runtime: "Codex", state: "waiting",
          questions: [{ id: "q1", header: "Verification", prompt: "Which release should I verify?", multiSelect: false,
            allowOther: true, options: [{ label: "Stable release" }] }] },
      };
    },
    async answerSubtaskQuestion() { answered = true; },
    async subtaskContext(parent: string, item: string) {
      if (parent === "t-pay" && item === linked.itemId) return { text: "Verify the callback", refs: ["ref_1"], attachments: ["fixture.log"] };
    },
  });
  return <Desktop source={taskCards} projectSource={new FakeProjectSource()} />;
});
