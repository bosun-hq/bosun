// The 编排图 as data (apps/client/src/data/orchestration-map.ts): one orchestration's nodes (the board's own cards), its
// dispatch and dependency edges, columns and rows, and the helpers the view reads. All records here are synthetic.
import { describe, expect, test } from "bun:test";
import type { RecordBody } from "@bosun/protocol";
import type { IncomingTask, IncomingTaskEntry } from "../../apps/client/src/data/incoming-tasks";
import {
  busy, defaultSelection, MAP_NODE_CAP, neighbours, nodeOfThread, orchestrationMap, pathOf, rootOf, rootsOf,
  type MapInput, type OrchestrationMap, type TaskNode,
} from "../../apps/client/src/data/orchestration-map";
import { summarize } from "../../apps/client/src/data/record-view";
import { taskBoard } from "../../apps/client/src/data/task-board";
import type { Machine, SubtaskState, ThreadSummary } from "../../apps/client/src/data/types";

const MAC = "dev_mac";
const VM = "dev_vm";
const PI = "dev_pi";
const NOW = 1_000_000;

type Parent = { thread: string; task: string; attempt: string };
const header = (thread: string, parent?: Parent, ts = 1): RecordBody => ({
  item: "itm_thread", kind: "thread", run: "run_0", ts, status: "completed",
  data: { title: `Thread ${thread}`, runtime: "claude", model: "opus", project: { id: "prj_demo", name: "demo" }, ...(parent && { parent }) },
});

type TaskOptions = { item?: string; attempt?: number; ts?: number; child?: string; machine?: string; deps?: string[]; noTask?: boolean };
const task = (id: string, state: string, o: TaskOptions = {}): RecordBody => ({
  item: o.item ?? `itm_${id}`, kind: "task", run: "run_1", ts: o.ts ?? 10, status: "pending",
  data: {
    ...(!o.noTask && { task: id, attempt: `${id}.a${o.attempt ?? 1}` }),
    target: { machine: o.machine ?? VM, runtime: "codex", project: "prj_demo" },
    title: `Task ${id}`, state, ...(o.child && { childThread: o.child }), ...(o.deps && { dependsOn: o.deps }),
  },
});

const thread = (id: string, writer: string, records: RecordBody[], parent?: Parent, ts?: number): ThreadSummary =>
  summarize(id, writer, [header(id, parent, ts), ...records]);

/** A child thread that answers `task` (attempt 1) of `parent`, written on `machine`. */
const child = (id: string, parent: string, taskId: string, machine: string, records: RecordBody[]): ThreadSummary =>
  thread(id, machine, records, { thread: parent, task: taskId, attempt: `${taskId}.a1` });

const machines: Machine[] = [
  { id: MAC, name: "Synthetic Mac", online: true, lastSeen: "刚刚" },
  { id: VM, name: "Synthetic VM", online: true, lastSeen: "刚刚" },
  { id: PI, name: "Synthetic Pi", online: true, lastSeen: "刚刚" },
];

const input = (threads: ThreadSummary[], incoming: IncomingTaskEntry[] = []): MapInput => ({ threads, incoming, machines, now: NOW });
const map = (threads: ThreadSummary[], root = "thr_lead", incoming: IncomingTaskEntry[] = []) => orchestrationMap(input(threads, incoming), root)!;
const at = (graph: OrchestrationMap) => Object.fromEntries(graph.nodes.map((n) => [n.kind === "lead" ? "lead" : (n as TaskNode).card.task ?? n.title, [n.col, n.row]]));
const id = (task: string, parent = "thr_lead") => `task:${JSON.stringify([parent, task])}`;
const edgeIds = (graph: OrchestrationMap) => graph.edges.map((e) => `${e.kind} ${e.from.replace(/^task:\["[^"]+","(.+)"\]$/, "$1")}->${e.to.replace(/^task:\["[^"]+","(.+)"\]$/, "$1")}`);

/** Seeded shuffle, so a failure can be replayed. */
const shuffle = <T>(list: readonly T[], seed: number): T[] => {
  const out = [...list];
  let s = seed;
  for (let i = out.length - 1; i > 0; i--) {
    s = (s * 1_103_515_245 + 12_345) % 2_147_483_648;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
};

describe("layout", () => {
  test("a lead with parallel tasks: one column, the lead at their middle", () => {
    const lead = thread("thr_lead", MAC, ["a", "b", "c", "d", "e"].map((t, i) => task(`tsk_${t}`, "running", { ts: 10 + i })));
    const graph = map([lead]);
    expect(at(graph)).toEqual({ lead: [0, 2], tsk_a: [1, 0], tsk_b: [1, 1], tsk_c: [1, 2], tsk_d: [1, 3], tsk_e: [1, 4] });
    expect(graph.edges.every((e) => e.kind === "dispatch" && e.from === "lead:thr_lead")).toBe(true);
    expect(graph.columns).toBe(2);
    expect(graph.rows).toBe(5);
    expect(graph.taskCount).toBe(5);
    expect(graph.machineCount).toBe(2);
  });

  test("a dependency chain: one column each, only `after` edges past the first", () => {
    const lead = thread("thr_lead", MAC, [task("tsk_a", "done"), task("tsk_b", "running", { deps: ["tsk_a"] }), task("tsk_c", "blocked", { deps: ["tsk_b"] })]);
    const graph = map([lead]);
    expect(at(graph)).toEqual({ lead: [0, 0], tsk_a: [1, 0], tsk_b: [2, 0], tsk_c: [3, 0] });
    expect(edgeIds(graph)).toEqual(["dispatch lead:thr_lead->tsk_a", "after tsk_a->tsk_b", "after tsk_b->tsk_c"]);
    const c = graph.nodes.find((n) => n.id === id("tsk_c")) as TaskNode;
    // Its dispatcher is still named.
    expect(c.dispatcher).toBe("lead:thr_lead");
    expect(c.after).toEqual([id("tsk_b")]);
  });

  test("a diamond: the join sits after both branches, in the column after the larger", () => {
    const lead = thread("thr_lead", MAC, [
      task("tsk_a", "done"), task("tsk_b", "running", { deps: ["tsk_a"] }), task("tsk_c", "done", { deps: ["tsk_a"] }),
      task("tsk_d", "blocked", { deps: ["tsk_b", "tsk_c"] }),
    ]);
    const graph = map([lead]);
    expect(at(graph)).toEqual({ lead: [0, 0], tsk_a: [1, 0], tsk_b: [2, 0], tsk_c: [2, 1], tsk_d: [3, 0] });
    expect(edgeIds(graph)).toEqual(["dispatch lead:thr_lead->tsk_a", "after tsk_a->tsk_b", "after tsk_a->tsk_c", "after tsk_b->tsk_d", "after tsk_c->tsk_d"]);
  });

  test("nested child-thread tasks two levels deep: a task and its child thread are one node, each group keeps one block", () => {
    const lead = thread("thr_lead", MAC, [
      task("tsk_a", "running", { child: "thr_a" }), task("tsk_b", "running"),
    ]);
    const a = child("thr_a", "thr_lead", "tsk_a", VM, [task("tsk_a1", "running", { machine: PI, child: "thr_a1" }), task("tsk_a2", "done", { machine: PI })]);
    const a1 = child("thr_a1", "thr_a", "tsk_a1", PI, [task("tsk_x", "running", { machine: MAC }), task("tsk_y", "queued", { machine: MAC })]);
    const graph = map([lead, a, a1]);
    expect(at(graph)).toEqual({
      lead: [0, 2], tsk_a: [1, 1], tsk_b: [1, 3],
      tsk_a1: [2, 0], tsk_a2: [2, 2],
      tsk_x: [3, 0], tsk_y: [3, 1],
    });
    // No node for the child threads themselves.
    expect(graph.nodes.some((n) => n.kind === "lead" && n.id !== "lead:thr_lead")).toBe(false);
    expect(graph.taskCount).toBe(6);
    const x = graph.nodes.find((n) => n.id === id("tsk_x", "thr_a1")) as TaskNode;
    expect(x.dispatcher).toBe(id("tsk_a1", "thr_a"));
    expect(graph.machineCount).toBe(3);
    // Each group's edges do not cross another group's.
    expect(noCrossing(graph)).toBe(true);
  });

  test("no two nodes share a cell", () => {
    const lead = thread("thr_lead", MAC, [
      task("tsk_a", "done", { child: "thr_a" }), task("tsk_b", "running", { deps: ["tsk_a"] }), task("tsk_c", "done", { deps: ["tsk_a"] }),
      task("tsk_d", "blocked", { deps: ["tsk_b", "tsk_c"] }), task("tsk_e", "running"),
    ]);
    const a = child("thr_a", "thr_lead", "tsk_a", VM, [task("tsk_q", "done"), task("tsk_r", "done", { deps: ["tsk_q"] })]);
    const graph = map([lead, a]);
    const cells = graph.nodes.map((n) => `${n.col},${n.row}`);
    expect(new Set(cells).size).toBe(cells.length);
    for (const e of graph.edges) {
      const from = graph.nodes.find((n) => n.id === e.from)!, to = graph.nodes.find((n) => n.id === e.to)!;
      expect(to.col).toBeGreaterThan(from.col);
    }
  });

  test("the result does not depend on the order of the inputs", () => {
    const threads = [
      thread("thr_lead", MAC, [
        task("tsk_a", "running", { child: "thr_a", ts: 10 }), task("tsk_b", "waiting_approval", { ts: 11 }),
        task("tsk_c", "blocked", { deps: ["tsk_a", "tsk_b"], ts: 12 }), task("tsk_d", "failed", { ts: 13 }),
        task("tsk_d", "running", { item: "itm_d2", attempt: 2, ts: 14 }),
      ]),
      child("thr_a", "thr_lead", "tsk_a", VM, [task("tsk_a1", "done"), task("tsk_a2", "running", { deps: ["tsk_a1"] })]),
      thread("thr_other", PI, [task("tsk_z", "running")]),
    ];
    const incoming = [{ request: request("tsk_far"), state: "pending" as const, availability: "ready" as const, canRemember: true }];
    const base = JSON.stringify(orchestrationMap(input(threads, incoming), "thr_lead"));
    for (let seed = 1; seed < 12; seed++) {
      expect(JSON.stringify(orchestrationMap(input(shuffle(threads, seed), shuffle(incoming, seed)), "thr_lead"))).toBe(base);
    }
  });
});

const request = (task: string): IncomingTask => ({
  target: VM, thread: "thr_incoming", request: `req_${task}`, source: PI, task, attempt: `${task}.a1`,
  spawnDigest: "A".repeat(43), project: "prj_demo", runtime: "codex", mode: "approval_required",
  textPreview: `Synthetic request ${task}`, expiresAt: NOW + 60_000, policyRevision: 1,
});

/** Edges of different dispatchers' groups never cross: for every pair of edges spanning the same two columns, the order of
 * their ends is the same at both columns. */
function noCrossing(graph: OrchestrationMap): boolean {
  const node = (id: string) => graph.nodes.find((n) => n.id === id)!;
  const group = (id: string) => { const n = node(id); return n.kind === "task" ? (n as TaskNode).dispatcher : n.id; };
  for (const a of graph.edges) {
    for (const b of graph.edges) {
      if (a === b || group(a.to) === group(b.to)) continue;
      const [af, at, bf, bt] = [node(a.from), node(a.to), node(b.from), node(b.to)];
      if (af.col !== bf.col || at.col !== bt.col) continue;
      if ((af.row - bf.row) * (at.row - bt.row) < 0) return false;
    }
  }
  return true;
}

describe("guards", () => {
  test("a cycle in dependsOn: its members hang from the dispatcher and are flagged; a dependent of a member is still after it", () => {
    const lead = thread("thr_lead", MAC, [
      task("tsk_a", "blocked", { deps: ["tsk_b"] }), task("tsk_b", "blocked", { deps: ["tsk_a"] }), task("tsk_c", "blocked", { deps: ["tsk_b"] }),
    ]);
    const graph = map([lead]);
    const a = graph.nodes.find((n) => n.id === id("tsk_a")) as TaskNode, b = graph.nodes.find((n) => n.id === id("tsk_b")) as TaskNode;
    expect(a.cycle).toBe(true);
    expect(b.cycle).toBe(true);
    expect(a.undrawn).toEqual([id("tsk_b")]);
    expect(edgeIds(graph)).toEqual(["dispatch lead:thr_lead->tsk_a", "dispatch lead:thr_lead->tsk_b", "after tsk_b->tsk_c"]);
    expect(at(graph)).toEqual({ lead: [0, 0], tsk_a: [1, 0], tsk_b: [1, 1], tsk_c: [2, 1] });
  });

  test("an unresolved dependsOn entry is listed as text and not drawn", () => {
    const lead = thread("thr_lead", MAC, [task("tsk_a", "blocked", { deps: ["tsk_gone", "tsk_b"] }), task("tsk_b", "done")]);
    const graph = map([lead]);
    const a = graph.nodes.find((n) => n.id === id("tsk_a")) as TaskNode;
    expect(a.unresolved).toEqual(["tsk_gone"]);
    expect(edgeIds(graph)).toEqual(["dispatch lead:thr_lead->tsk_b", "after tsk_b->tsk_a"]);
  });

  test("only unresolved entries: the task hangs from its dispatcher", () => {
    const graph = map([thread("thr_lead", MAC, [task("tsk_a", "blocked", { deps: ["tsk_gone"] })])]);
    expect(edgeIds(graph)).toEqual(["dispatch lead:thr_lead->tsk_a"]);
  });

  test("a task without a task ID is a node of its own, from its dispatcher", () => {
    const graph = map([thread("thr_lead", MAC, [task("tsk_legacy", "running", { noTask: true, item: "itm_legacy" })])]);
    expect(graph.nodes.map((n) => n.id)).toEqual(["lead:thr_lead", `task:${JSON.stringify(["thr_lead", "item:itm_legacy"])}`]);
    expect((graph.nodes[1] as TaskNode).attempt).toBe(0);
  });

  test("a retry: only the current attempt, with its number", () => {
    const lead = thread("thr_lead", MAC, [task("tsk_a", "failed"), task("tsk_a", "running", { item: "itm_a2", attempt: 2, ts: 20 })]);
    const graph = map([lead]);
    const tasks = graph.nodes.filter((n) => n.kind === "task") as TaskNode[];
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.attempt).toBe(2);
    expect(tasks[0]!.card.state).toBe("running");
  });

  test("an inbox-only card whose parent is not here is in no map", () => {
    const lead = thread("thr_lead", MAC, [task("tsk_a", "running")]);
    const incoming = [{ request: request("tsk_far"), state: "pending" as const, availability: "ready" as const, canRemember: true }];
    const graph = map([lead], "thr_lead", incoming);
    expect(graph.nodes.some((n) => n.kind === "task" && (n as TaskNode).card.task === "tsk_far")).toBe(false);
    expect(rootsOf(input([lead], incoming)).map((r) => r.threadId)).toEqual(["thr_lead"]);
  });

  test("a child thread whose parent is missing is not a root of its own when it has no tasks", () => {
    const orphan = child("thr_a", "thr_gone", "tsk_a", VM, []);
    expect(rootOf(input([orphan]), "thr_a")).toBeNull();
    expect(rootsOf(input([orphan]))).toEqual([]);
  });

  test("the words, dot and needsYou are the board's own", () => {
    const states: SubtaskState[] = ["running", "waiting_approval", "waiting_input", "queued", "done", "failed", "stalled", "paused"];
    const lead = thread("thr_lead", MAC, states.map((s, i) => task(`tsk_${s}`, s, { ts: 10 + i })));
    const graph = map([lead]);
    const board = taskBoard({ threads: [lead], machines, now: NOW });
    for (const card of [...board.pending, ...board.active, ...board.ended]) {
      const node = graph.nodes.find((n) => n.id === `task:${card.key}`) as TaskNode;
      expect(node.card).toEqual(card);
      expect(node.needsYou).toBe(card.needsYou);
    }
  });

  test("past the cap the map reports the total and stops growing", () => {
    const many = Array.from({ length: MAP_NODE_CAP + 20 }, (_, i) => task(`tsk_${String(i).padStart(4, "0")}`, "done", { ts: 10 + i }));
    const graph = map([thread("thr_lead", MAC, many)]);
    expect(graph.nodes).toHaveLength(MAP_NODE_CAP);
    expect(graph.truncated).toEqual({ total: MAP_NODE_CAP + 21 });
    expect(map([thread("thr_lead", MAC, many.slice(0, 10))]).truncated).toBeUndefined();
  });
});

describe("helpers", () => {
  const lead = thread("thr_lead", MAC, [
    task("tsk_a", "done"), task("tsk_b", "running", { deps: ["tsk_a"] }), task("tsk_c", "blocked", { deps: ["tsk_b"] }),
    task("tsk_e", "running"),
  ]);

  test("pathOf a middle node: itself, everything upstream and everything downstream", () => {
    const graph = map([lead]);
    const path = pathOf(graph, id("tsk_b"));
    expect([...path.nodes].sort()).toEqual(["lead:thr_lead", id("tsk_a"), id("tsk_b"), id("tsk_c")].sort());
    expect(path.edges.size).toBe(3);
    expect(path.nodes.has(id("tsk_e"))).toBe(false);
    expect(pathOf(graph, "nope").nodes.size).toBe(0);
  });

  test("defaultSelection: the first that needs you, else the first running, else the lead", () => {
    const waiting = thread("thr_lead", MAC, [task("tsk_a", "running"), task("tsk_b", "waiting_input"), task("tsk_c", "waiting_approval", { ts: 20 })]);
    const graphW = map([waiting]);
    // Board order: of the two waiting, the newer first.
    expect(defaultSelection(graphW, input([waiting]))).toBe(id("tsk_c"));
    const running = thread("thr_lead", MAC, [task("tsk_a", "done"), task("tsk_b", "running")]);
    expect(defaultSelection(map([running]), input([running]))).toBe(id("tsk_b"));
    const ended = thread("thr_lead", MAC, [task("tsk_a", "done")]);
    expect(defaultSelection(map([ended]), input([ended]))).toBe("lead:thr_lead");
  });

  test("rootsOf: dispatching threads that are not linked children, needs you first, then running, then newest", () => {
    const a = thread("thr_a", MAC, [task("tsk_a", "done")], undefined, 50);
    const b = thread("thr_b", MAC, [task("tsk_b", "running")], undefined, 5);
    const c = thread("thr_c", MAC, [task("tsk_c", "waiting_approval", { child: "thr_c_child" })], undefined, 1);
    const cChild = child("thr_c_child", "thr_c", "tsk_c", VM, [task("tsk_n", "running")]);
    const quiet = thread("thr_quiet", MAC, []);
    const roots = rootsOf(input([a, b, c, cChild, quiet]));
    expect(roots.map((r) => r.threadId)).toEqual(["thr_c", "thr_b", "thr_a"]);
    expect(roots[0]!.needsYou).toBe(true);
    expect(rootOf(input([a, b, c, cChild]), "thr_c_child")).toBe("thr_c");
    expect(rootOf(input([a, b, c, cChild]), "thr_c")).toBe("thr_c");
    expect(rootOf(input([quiet]), "thr_quiet")).toBeNull();
    expect(nodeOfThread(input([c, cChild]), "thr_c_child")).toBe(id("tsk_c", "thr_c"));
    expect(nodeOfThread(input([c, cChild]), "thr_c")).toBe("lead:thr_c");
  });

  test("neighbours at ragged column heights", () => {
    const ragged = thread("thr_lead", MAC, [
      task("tsk_a", "done"), task("tsk_b", "done"), task("tsk_c", "done"), task("tsk_d", "done"),
      task("tsk_x", "running", { deps: ["tsk_d"] }),
    ]);
    const graph = map([ragged]);
    // lead (0,1); a..d (1,0..3); x (2,3)
    expect(at(graph)).toEqual({ lead: [0, 1], tsk_a: [1, 0], tsk_b: [1, 1], tsk_c: [1, 2], tsk_d: [1, 3], tsk_x: [2, 3] });
    expect(neighbours(graph, id("tsk_a"))).toEqual({ up: null, down: id("tsk_b"), left: "lead:thr_lead", right: id("tsk_x") });
    expect(neighbours(graph, id("tsk_d"))).toEqual({ up: id("tsk_c"), down: null, left: "lead:thr_lead", right: id("tsk_x") });
    expect(neighbours(graph, "lead:thr_lead")).toEqual({ up: null, down: null, left: null, right: id("tsk_b") });
    expect(neighbours(graph, id("tsk_x"))).toEqual({ up: null, down: null, left: id("tsk_d"), right: null });
  });

  test("busy: only a running target, never stalled, paused, waiting or a state this build does not know", () => {
    const ALL: SubtaskState[] = ["sending", "accepted", "not_delivered", "waiting_permission", "blocked", "blocked_failed", "pending_policy",
      "queued", "not_started", "running", "waiting_approval", "waiting_input", "stalled", "cancelling", "done", "failed", "declined",
      "cancelled", "paused", "unknown"];
    for (const state of ALL) expect(busy({ targetState: state })).toBe(state === "running");
    expect(busy({ targetState: "teleporting" as SubtaskState })).toBe(false);
    expect(busy({ targetState: null })).toBe(false);
    // A record with a state this build does not know is never drawn as running.
    const graph = map([thread("thr_lead", MAC, [task("tsk_a", "teleporting")])]);
    expect(graph.nodes[1]!.running).toBe(false);
    expect(graph.edges.some(busy)).toBe(false);
  });
});
