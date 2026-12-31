import { describe, expect, it } from "bun:test";
import {
  buildProjectIndex,
  buildWorkTasks,
  pullRequestsOpenedIn,
  DemoDataSource,
  type AttentionItem,
  type DeliveryWatchRecord,
  type Machine,
  type ProjectInfo,
  type SubtaskItem,
  type ThreadSummary,
  type ThreadSnapshot,
  type WorkTask,
  type WorkTaskInput,
} from "../index.ts";

const REMOTE = "github.com/acme/app";

function machine(id: string, projects: Partial<ProjectInfo>[]): Machine {
  return {
    id,
    name: id,
    os: "Linux",
    online: true,
    lastSeen: "",
    runtimes: [],
    projects: projects.map((p, i) => ({ id: `prj_${id}_${i}`, name: "app", path: "", ...p })),
  };
}

function thread(id: string, extra: Partial<ThreadSummary> = {}, location: Partial<ThreadSummary["location"]> = {}): ThreadSummary {
  return {
    id,
    title: id,
    location: {
      machineId: "a",
      machineName: "a",
      runtimeId: "claude",
      runtime: "Claude Code",
      project: "app",
      projectId: "prj_a_0",
      path: "",
      branch: "main",
      workspaceMode: "project",
      model: "",
      permissionMode: "auto_edit",
      ...location,
    },
    updatedAt: 100,
    badge: null,
    unread: 0,
    messageCount: 3,
    waiting: [],
    running: false,
    ...extra,
  } as ThreadSummary;
}

function subtask(id: string, extra: Partial<SubtaskItem> = {}): SubtaskItem {
  return {
    kind: "subtask",
    id,
    parentThreadId: "root",
    parentThreadTitle: "root",
    title: id,
    machine: "a",
    runtime: "Claude Code",
    state: "running",
    summary: "",
    updatedAt: 100,
    ts: 100,
    ...extra,
  };
}

function approval(threadId: string, itemId: string): AttentionItem {
  return {
    id: `${threadId}:${itemId}`,
    threadId,
    threadTitle: threadId,
    machineId: "a",
    machineName: "a",
    runtime: "Claude Code",
    kind: "approval",
    itemId,
    title: "rm build",
    subtitle: "",
    ts: 100,
  };
}

function watch(id: string, state: DeliveryWatchRecord["state"], updatedAtMs: number): DeliveryWatchRecord {
  return { id, threadId: "root", kind: "ci", repo: REMOTE, workflow: "ci", environment: "pr", state, updatedAtMs } as DeliveryWatchRecord;
}

function tasksById(input: Partial<WorkTaskInput>): Map<string, WorkTask> {
  const tasks = buildWorkTasks({
    threads: [thread("root")],
    subtasks: [],
    machines: [machine("a", [{ remote: REMOTE }])],
    attentionItems: [],
    ...input,
  });
  return new Map(tasks.map(t => [t.id, t]));
}

describe("buildProjectIndex", () => {
  it("merges one repository across machines even when each machine names it differently", () => {
    const index = buildProjectIndex([
      machine("a", [{ remote: REMOTE, name: "my-app" }]),
      machine("b", [{ remote: "github.com/Acme/App", name: "renamed" }]),
    ]);
    expect(index.registered.map(p => [p.name, p.members.length])).toEqual([["app", 2]]);
  });

  it("keeps same-named projects with different remotes apart", () => {
    const index = buildProjectIndex([
      machine("a", [{ remote: REMOTE }]),
      machine("b", [{ remote: "github.com/other/app" }]),
      machine("c", [{}]),
    ]);
    expect(index.registered).toHaveLength(3);
  });

  it("keeps two packages of one monorepo apart and matches each by name on another machine", () => {
    const index = buildProjectIndex([
      machine("a", [{ remote: REMOTE, name: "web" }, { remote: REMOTE, name: "api" }]),
      machine("b", [{ remote: REMOTE, name: "api" }]),
    ]);
    expect(index.registered.map(p => [p.name, p.members.length])).toEqual([["web", 1], ["api", 2]]);
  });

  it("keeps two clones on one machine apart and gives every project its own key", () => {
    const index = buildProjectIndex([machine("a", [{ remote: REMOTE }, { remote: REMOTE }]), machine("b", [{}, {}])]);
    expect(new Set(index.registered.map(p => p.key)).size).toBe(4);
  });

  it("resolves a session by name when its machine has not published an inventory, unless the name is ambiguous", () => {
    const location = thread("t", {}, { machineId: "z", projectId: "prj_z" }).location;
    const one = buildProjectIndex([machine("a", [{ remote: REMOTE }])]);
    expect(one.resolve(location)).toBe(one.registered[0]!);
    const two = buildProjectIndex([machine("a", [{ remote: REMOTE }]), machine("b", [{ remote: "github.com/other/app" }])]);
    expect(two.registered).not.toContain(two.resolve(location));
  });

  it("never joins same-named directories without a remote", () => {
    const index = buildProjectIndex([machine("a", [{}]), machine("b", [{}])]);
    expect(index.registered.map(p => p.members.map(m => m.machineId))).toEqual([["a"], ["b"]]);
  });

  it("groups scratch sessions per machine", () => {
    const index = buildProjectIndex([]);
    expect(index.resolve(thread("t", {}, { workspaceMode: "scratch" }).location).key).toBe("scratch:a");
  });
});

describe("buildWorkTasks", () => {
  it("leaves a waiting subtask's request on its own row, even when it is reported for the parent", () => {
    const tasks = tasksById({
      threads: [thread("root"), thread("child")],
      subtasks: [subtask("tsk_1", { childThreadId: "child", state: "waiting_input" })],
      attentionItems: [approval("root", "tsk_1"), approval("child", "itm_ask")],
    });
    const requests = [...tasks.values()].flatMap(t => t.requests.map(r => r.target));
    expect(tasks.get("root")!.requests).toEqual([]);
    expect(requests).toEqual([expect.objectContaining({ threadId: "child", itemId: "itm_ask" })]);
  });

  it("shows a dispatched session once, as its subtask", () => {
    const tasks = tasksById({
      threads: [thread("root"), thread("child", { parentThreadId: "root" })],
      subtasks: [subtask("s", { childThreadId: "child" })],
    });
    expect([...tasks.keys()].sort()).toEqual(["root", "s"]);
    expect(tasks.get("root")).toMatchObject({ status: "running", note: "1 个子任务未结束" });
  });

  it("asks for the current attempt only and keeps the earlier ones in its history", () => {
    const attempt = (n: number) => thread(`child_${n}`, { taskId: "s", taskAttempt: n, parentThreadId: "root", badge: "new_result" });
    const input = (childThreadId?: string) => ({
      threads: [thread("root"), attempt(2), attempt(1), attempt(3)],
      subtasks: [subtask("s", { state: childThreadId ? "running" as const : "queued" as const, ...(childThreadId ? { childThreadId } : {}) })],
    });
    const tasks = tasksById(input("child_3"));
    expect([...tasks.keys()].sort()).toEqual(["root", "s"]);
    expect(tasks.get("s")!.earlierAttempts).toEqual([{ threadId: "child_1", attempt: 1 }, { threadId: "child_2", attempt: 2 }]);
    // A queued attempt has no thread yet.
    expect(tasksById(input()).get("s")!.earlierAttempts).toHaveLength(3);
  });

  it("puts a child session's approval on the subtask only, and points at the exact item", () => {
    const tasks = tasksById({
      threads: [thread("root", { badge: "waiting_approval" }), thread("child", { parentThreadId: "root" })],
      subtasks: [subtask("s", { childThreadId: "child", state: "waiting_approval" })],
      attentionItems: [approval("child", "itm")],
    });
    expect(tasks.get("s")).toMatchObject({
      status: "needs_you",
      requests: [{ target: { type: "thread", threadId: "child", itemId: "itm" } }],
    });
    expect(tasks.get("root")).toMatchObject({ status: "running", requests: [] });
  });

  it("maps every session to a state", () => {
    const status = (extra: Partial<ThreadSummary>) => tasksById({ threads: [thread("root", extra)] }).get("root")!.status;
    expect(status({ waiting: ["question"] })).toBe("needs_you");
    expect(status({ running: true, badge: "running" })).toBe("running");
    expect(status({ badge: "new_result" })).toBe("review");
    expect(status({ messageCount: 0 })).toBe("todo");
    expect(status({})).toBe("done");
    expect(status({ archived: true, waiting: ["question"] })).toBe("done");
  });

  it("maps every subtask state, and an offline machine does not change it", () => {
    const task = (extra: Partial<SubtaskItem>) => tasksById({ subtasks: [subtask("s", extra)] }).get("s")!;
    expect(task({ state: "failed" })).toMatchObject({ status: "needs_you", note: "失败" });
    expect(task({ state: "paused" })).toMatchObject({ status: "running", note: "已暂停" });
    expect(task({ state: "running", machineOnline: false })).toMatchObject({ status: "running" });
    expect(task({ state: "done" }).status).toBe("done");
    expect(task({ state: "cancelled" })).toMatchObject({ status: "ended", note: "已取消" });
    expect(task({ state: "declined" })).toMatchObject({ status: "ended", note: "已拒绝" });
    expect(task({ state: "not_started", errorDetail: "过期了" })).toMatchObject({ status: "needs_you", note: "没有启动", latest: "过期了" });
  });

  it("stops asking about a failed subtask once its session moved on, and keeps the failure visible", () => {
    const task = (updatedAt: number) =>
      tasksById({ threads: [thread("root", { updatedAt })], subtasks: [subtask("s", { parentThreadId: "root", state: "failed", updatedAt: 200 })] }).get("s")!;
    expect(task(200)).toMatchObject({ status: "needs_you", note: "失败" });
    expect(task(300)).toMatchObject({ status: "ended", note: "失败" });
  });

  it("treats a pending check as running, and a failed one as waiting for the user until the session moves on", () => {
    const root = (watches: DeliveryWatchRecord[], updatedAt = 100) =>
      tasksById({ threads: [thread("root", { updatedAt, badge: "new_result" })], deliveryWatches: watches }).get("root")!;
    expect(root([watch("w", "watching", 200)])).toMatchObject({ status: "running", note: "等 CI" });
    expect(root([watch("w", "failed", 200)])).toMatchObject({ status: "needs_you", requests: [{ label: "CI 失败" }] });
    expect(root([watch("w", "failed", 200)], 300).status).toBe("review");
    expect(root([watch("w1", "failed", 200), watch("w2", "passed", 250)]).status).toBe("review");
    // A pass on one pull request does not hide the failure of another
    expect(root([{ ...watch("w1", "failed", 200), prNumber: 1 }, { ...watch("w2", "passed", 250), prNumber: 2 }]).status).toBe("needs_you");
  });

  it("shows a pull request on the task that owns it, with the state of its checks", () => {
    const prUrl = "https://github.com/acme/app/pull/7";
    const at = (watches: Partial<DeliveryWatchRecord>[]) =>
      tasksById({
        subtasks: [subtask("s")],
        deliveryWatches: watches.map((w, i) => ({ ...watch(`w${i}`, "passed", 100), workflow: `ci-${i}`, prUrl, ...w })),
      });
    expect(at([{}]).get("root")!.pullRequests).toEqual([
      { repo: "acme/app", number: 7, url: prUrl, state: "checks_passed" },
    ]);
    expect(at([{}, { state: "watching" }]).get("root")!.pullRequests[0]!.state).toBe("checks_running");
    expect(at([{ state: "watching" }, { state: "failed" }, {}]).get("root")!.pullRequests[0]!.state).toBe("checks_failed");
    expect(at([{ subtaskId: "s" }]).get("s")!.pullRequests).toHaveLength(1);
    expect(at([{ subtaskId: "s" }]).get("root")!.pullRequests).toEqual([]);
    expect(at([{ subtaskId: "gone" }]).get("root")!.pullRequests).toHaveLength(1);
    expect(at([{ prUrl: "javascript:alert(1)" }]).get("root")!.pullRequests).toEqual([]);
  });

  it("finds the pull requests a session opened, not the ones it mentions", () => {
    const step = (code: string, output: string) => ({ id: code, kind: "shell", status: "ok", title: "", code, duration: "", output });
    const snapshot = {
      summary: {},
      items: [{
        kind: "tool_run", id: "t", summary: "", ts: 1,
        steps: [
          step("gh pr create --fill", "https://github.com/acme/app/pull/9\n"),
          step("gh pr view 3", "https://github.com/acme/app/pull/3"),
        ],
      }],
    } as unknown as ThreadSnapshot;
    expect(pullRequestsOpenedIn(snapshot).map(pr => pr.number)).toEqual([9]);
  });

  it("asks for each thing once across the demo data", () => {
    const demo = new DemoDataSource();
    const requests = buildWorkTasks({
      threads: demo.threads(),
      subtasks: demo.subtasks(),
      machines: demo.machines(),
      attentionItems: demo.attentionItems(),
      plans: demo.planLifecycles(),
      childDecisions: demo.childDecisions(),
      deliveryWatches: demo.deliveryWatches(),
      wakeJobs: demo.wakeJobs(),
    }).flatMap(t => t.requests.map(r => r.id));
    expect(new Set(requests).size).toBe(requests.length);
    // A stage is asked for by the row of its subtask itself.
    for (const item of demo.attentionItems().filter(({ kind }) => kind !== "stage")) expect(requests).toContain(item.id);
    demo.close();
  });
});
