// The 编排图 as data: one orchestration drawn left to right. The root thread (the lead) dispatches tasks; a task whose child
// thread dispatches tasks of its own is their dispatcher in turn. A task and its child thread are one node.
//
// The nodes are the 任务 view's own cards (data/task-board): the same inputs, the same current attempt, the same words, dot and
// `needsYou`, so the map never says something the board does not. An inbox request whose parent thread is not here belongs to no
// orchestration and is in no map. Native runtime subagents are not drawn: the verified summaries carry them only for a thread
// whose records are read in full (a cached index entry has none), and a map must be the same on every client.
//
// Edges point left to right. A task that depends on nothing hangs from its dispatcher (`dispatch`); a task with dependencies
// hangs from each of them that is a card of the same dispatcher (`after`), and an entry that names no such card is kept as text.
// A cycle in `dependsOn` cannot be drawn left to right: its members hang from their dispatcher and are flagged.
//
// Layout: the lead is column 0; a task's column is one more than the largest column among the sources of its edges. Rows come
// from a tidy tree over one chosen incoming edge per node (the source in the largest column, the earliest card on a tie): leaves
// take consecutive rows, a source sits at the middle of its targets, and each dispatcher's tasks, with everything below them,
// keep one block of rows. Cards keep the order their parent's records list them in.
//
// The result does not depend on the order of the inputs. Pure, no UI imports: the root `bun test` covers it
// (tests/client-orchestration-map).
import { linkedChild } from "./pending-approvals";
import { threadActivity, type ThreadActivity } from "./sidebar-rows";
import { isImported } from "./t3";
import { attemptNumber, taskBoard, type TaskBoard, type TaskCard } from "./task-board";
import type { IncomingTaskEntry } from "./incoming-tasks";
import type { Machine, MachineId, SubtaskState, ThreadId, ThreadSummary } from "./types";

/** At most this many nodes are laid out; the rest are counted, never drawn. */
export const MAP_NODE_CAP = 300;

export type MapInput = {
  threads: readonly ThreadSummary[];
  incoming?: readonly IncomingTaskEntry[];
  machines?: readonly Machine[];
  now: number;
};

type NodeBase = {
  id: string;
  col: number;
  row: number;
  title: string;
  machineId: MachineId;
  /** "Claude Code", "Codex", "DSH"; empty when the record names none. */
  runtime: string;
  needsYou: boolean;
  /** Drawn as running: only the board's `running` (never stalled, paused, waiting or a state this build does not know). */
  running: boolean;
};

export type LeadNode = NodeBase & {
  kind: "lead";
  threadId: ThreadId;
  /** The model the thread's header names, when it names one. */
  model: string;
  /** What the sidebar's dot says about the thread itself. */
  activity: ThreadActivity;
};

export type TaskNode = NodeBase & {
  kind: "task";
  /** The board's card, as the board draws it. */
  card: TaskCard;
  /** The attempt's number, or 0 when the record names none. */
  attempt: number;
  /** The node that dispatched it: the lead, or the task whose child thread did. */
  dispatcher: string;
  /** Nodes it waits on (its `after` sources), in card order. */
  after: string[];
  /** Nodes that wait on it, in card order. */
  before: string[];
  /** `dependsOn` entries that name no card of the same dispatcher. */
  unresolved: string[];
  /** Member of a `dependsOn` cycle: drawn from its dispatcher; the cards it names stay in `undrawn`. */
  cycle?: true;
  /** For a cycle's member: the nodes it names that are not drawn as edges, in card order. */
  undrawn: string[];
};

export type MapNode = LeadNode | TaskNode;

export type MapEdge = {
  id: string;
  kind: "dispatch" | "after";
  from: string;
  to: string;
  /** The target's record state; null for a card that is only an inbox request. */
  targetState: SubtaskState | null;
};

export type OrchestrationMap = {
  rootId: ThreadId;
  leadId: string;
  /** Column by column (left to right), each top to bottom. */
  nodes: MapNode[];
  edges: MapEdge[];
  columns: number;
  rows: number;
  taskCount: number;
  machineCount: number;
  /** Nodes that wait for a person (the lead included). */
  needsYou: number;
  /** Set when the orchestration has more nodes than `MAP_NODE_CAP`: how many there are in all. */
  truncated?: { total: number };
};

const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export const leadNodeId = (thread: ThreadId) => `lead:${thread}`;
export const taskNodeId = (card: Pick<TaskCard, "key">) => `task:${card.key}`;

/** Everything the maps of these inputs share: the board, the threads by id, cards by parent and child, in a stable order. */
type Context = {
  board: TaskBoard;
  byId: Map<ThreadId, ThreadSummary>;
  /** Cards with a parent, by the parent thread, in the order the parent's records list them. */
  byParent: Map<ThreadId, TaskCard[]>;
  /** The card whose verified child is this thread. */
  byChild: Map<ThreadId, TaskCard>;
  /** Board order: 待处理, 执行中, 已结束. */
  order: TaskCard[];
};

const contexts = new WeakMap<MapInput, Context>();

function context(input: MapInput): Context {
  const cached = contexts.get(input);
  if (cached) return cached;
  const board = taskBoard({ threads: input.threads, incoming: input.incoming ?? [], machines: input.machines ?? [], now: input.now });
  const threads = input.threads.filter((thread) => !isImported(thread));
  // Two summaries of one thread: the newer, then the larger record count, so the choice does not depend on the order given.
  const byId = new Map<ThreadId, ThreadSummary>();
  for (const thread of threads) {
    const seen = byId.get(thread.id);
    if (!seen || thread.updatedAt > seen.updatedAt || (thread.updatedAt === seen.updatedAt && thread.messageCount > seen.messageCount)) {
      byId.set(thread.id, thread);
    }
  }
  const order = [...board.pending, ...board.active, ...board.ended];
  const byParent = new Map<ThreadId, TaskCard[]>();
  for (const card of order) {
    if (!card.parent || !byId.has(card.parent.threadId)) continue;
    const list = byParent.get(card.parent.threadId) ?? [];
    list.push(card);
    byParent.set(card.parent.threadId, list);
  }
  for (const [parentId, cards] of byParent) {
    const parent = byId.get(parentId)!;
    // Where the task first appears in the parent's records (its earliest attempt); the key settles anything else.
    const first = new Map<string, number>();
    parent.subtasks.forEach((subtask, index) => {
      const key = JSON.stringify([parentId, subtask.task ?? `item:${subtask.id}`]);
      if (!first.has(key)) first.set(key, index);
    });
    cards.sort((a, b) => (first.get(a.key) ?? Infinity) - (first.get(b.key) ?? Infinity) || compareText(a.key, b.key));
  }
  // A child thread belongs to the card it verifiably answers (data/pending-approvals `linkedChild`, already applied by the
  // board); were two cards to claim one thread, the smaller key keeps it.
  const byChild = new Map<ThreadId, TaskCard>();
  for (const card of order) {
    if (!card.childThreadId || !card.parent) continue;
    const parent = byId.get(card.parent.threadId);
    if (!parent || !linkedChild(byId, parent, card.parent.subtask)) continue;
    const seen = byChild.get(card.childThreadId);
    if (!seen || compareText(card.key, seen.key) < 0) byChild.set(card.childThreadId, card);
  }
  const value = { board, byId, byParent, byChild, order };
  contexts.set(input, value);
  return value;
}

/** The map of the orchestration whose root thread is `rootId`, or null when that thread is not here. */
export function orchestrationMap(input: MapInput, rootId: ThreadId): OrchestrationMap | null {
  const ctx = context(input);
  const root = ctx.byId.get(rootId);
  if (!root) return null;

  const leadId = leadNodeId(root.id);
  const activity = threadActivity(root);
  const lead: LeadNode = {
    kind: "lead", id: leadId, col: 0, row: 0, threadId: root.id, title: root.title, machineId: root.location.machineId,
    runtime: root.location.runtime, model: root.location.model, activity,
    needsYou: activity === "waiting", running: activity === "running",
  };

  // Every node reachable from the lead, breadth first by dispatcher, cards in order: the cap keeps the nearest ones.
  const tasks = new Map<string, TaskNode>();
  const children = new Map<string, TaskNode[]>(); // dispatcher → its tasks, in card order
  const seenThreads = new Set<ThreadId>([root.id]);
  const queue: { dispatcher: string; thread: ThreadId }[] = [{ dispatcher: leadId, thread: root.id }];
  let total = 1;
  let full = false;
  while (queue.length > 0) {
    const { dispatcher, thread } = queue.shift()!;
    const cards = ctx.byParent.get(thread) ?? [];
    const list: TaskNode[] = [];
    for (const card of cards) {
      total += 1;
      if (full || tasks.size + 1 >= MAP_NODE_CAP) {
        full = true;
        // Count what is below it too, so the total is the orchestration's.
        if (card.childThreadId && ctx.byChild.get(card.childThreadId) === card && !seenThreads.has(card.childThreadId)) {
          seenThreads.add(card.childThreadId);
          total += countBelow(ctx, card.childThreadId, seenThreads);
        }
        continue;
      }
      const node: TaskNode = {
        kind: "task", id: taskNodeId(card), col: 0, row: 0, card, title: card.title, machineId: card.machineId,
        runtime: card.runtime, needsYou: card.needsYou, running: card.state === "running",
        attempt: attemptNumber(card.task, card.attempt), dispatcher, after: [], before: [], unresolved: [], undrawn: [],
      };
      tasks.set(node.id, node);
      list.push(node);
      if (card.childThreadId && ctx.byChild.get(card.childThreadId) === card && !seenThreads.has(card.childThreadId)) {
        seenThreads.add(card.childThreadId);
        queue.push({ dispatcher: node.id, thread: card.childThreadId });
      }
    }
    if (list.length > 0) children.set(dispatcher, list);
  }

  // Dependencies, within one dispatcher's cards.
  const edges: MapEdge[] = [];
  const edge = (kind: MapEdge["kind"], from: string, to: TaskNode) =>
    edges.push({ id: `${kind}:${from}->${to.id}`, kind, from, to: to.id, targetState: to.card.state });
  for (const [dispatcher, list] of children) {
    const byTask = new Map<string, TaskNode>();
    for (const node of list) if (node.card.task && !byTask.has(node.card.task)) byTask.set(node.card.task, node);
    const deps = new Map<string, TaskNode[]>();
    for (const node of list) {
      const named = node.card.parent?.subtask.dependsOn ?? [];
      const resolved: TaskNode[] = [];
      for (const task of [...new Set(named)]) {
        const source = byTask.get(task);
        if (source && source !== node) {
          if (!resolved.includes(source)) resolved.push(source);
        } else node.unresolved.push(task);
      }
      resolved.sort((a, b) => list.indexOf(a) - list.indexOf(b));
      deps.set(node.id, resolved);
    }
    for (const id of cyclic(list, deps)) {
      tasks.get(id)!.cycle = true;
    }
    for (const node of list) {
      // A cycle's member hangs from its dispatcher. A task that waits on a member is still drawn after it.
      const sources = node.cycle ? [] : deps.get(node.id)!;
      if (node.cycle) node.undrawn = deps.get(node.id)!.map((source) => source.id);
      if (sources.length === 0) edge("dispatch", dispatcher, node);
      for (const source of sources) {
        edge("after", source.id, node);
        node.after.push(source.id);
        source.before.push(node.id);
      }
    }
  }

  // Columns: sources before targets. A dispatcher's tasks follow it; a task follows its sources.
  const nodes = new Map<string, MapNode>([[leadId, lead], ...tasks]);
  const incoming = new Map<string, MapEdge[]>();
  for (const e of edges) incoming.set(e.to, [...incoming.get(e.to) ?? [], e]);
  const colOf = new Map<string, number>([[leadId, 0]]);
  const column = (id: string): number => {
    const known = colOf.get(id);
    if (known !== undefined) return known;
    colOf.set(id, 0); // guards a loop the cycle check missed
    const col = 1 + Math.max(...(incoming.get(id) ?? []).map((e) => column(e.from)), -1);
    colOf.set(id, col);
    return col;
  };
  for (const node of nodes.values()) node.col = column(node.id);

  // Rows: a tidy tree over one incoming edge per node, the source in the largest column (the earliest card on a tie).
  const rank = new Map<string, number>();
  for (const list of children.values()) list.forEach((node, index) => rank.set(node.id, index));
  const treeKids = new Map<string, MapNode[]>();
  for (const node of tasks.values()) {
    const options = incoming.get(node.id) ?? [];
    const parent = options.reduce<MapEdge | undefined>((best, e) => {
      if (!best) return e;
      const a = nodes.get(e.from)!.col, b = nodes.get(best.from)!.col;
      if (a !== b) return a > b ? e : best;
      return (rank.get(e.from) ?? -1) < (rank.get(best.from) ?? -1) ? e : best;
    }, undefined);
    const from = parent?.from ?? node.dispatcher;
    treeKids.set(from, [...treeKids.get(from) ?? [], node]);
  }
  // A node's tree children: its dependents of the same dispatcher first (card order), then its own child thread's tasks.
  for (const [id, kids] of treeKids) {
    kids.sort((a, b) => {
      const ga = (a as TaskNode).dispatcher === id ? 1 : 0, gb = (b as TaskNode).dispatcher === id ? 1 : 0;
      return ga - gb || (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0);
    });
  }
  let nextRow = 0;
  const place = (node: MapNode) => {
    const kids = treeKids.get(node.id) ?? [];
    if (kids.length === 0) {
      node.row = nextRow++;
      return;
    }
    for (const kid of kids) place(kid);
    node.row = Math.floor((kids[0]!.row + kids[kids.length - 1]!.row) / 2);
  };
  place(lead);

  const ordered = [...nodes.values()].sort((a, b) => a.col - b.col || a.row - b.row);
  const taskList = [...tasks.values()];
  const machines = new Set([lead.machineId, ...taskList.map((node) => node.machineId)].filter(Boolean));
  edges.sort((a, b) => {
    const fa = nodes.get(a.from)!, fb = nodes.get(b.from)!, ta = nodes.get(a.to)!, tb = nodes.get(b.to)!;
    return fa.col - fb.col || fa.row - fb.row || ta.col - tb.col || ta.row - tb.row || compareText(a.id, b.id);
  });
  return {
    rootId: root.id, leadId, nodes: ordered, edges,
    columns: Math.max(...ordered.map((node) => node.col)) + 1,
    rows: Math.max(nextRow, 1),
    taskCount: taskList.length,
    machineCount: machines.size,
    needsYou: ordered.filter((node) => node.needsYou).length,
    ...(full && { truncated: { total } }),
  };
}

/** How many task nodes hang below a child thread (its tasks and theirs), for the total of a truncated map. */
function countBelow(ctx: Context, thread: ThreadId, seen: Set<ThreadId>): number {
  let count = 0;
  const queue = [thread];
  while (queue.length > 0) {
    for (const card of ctx.byParent.get(queue.shift()!) ?? []) {
      count += 1;
      if (card.childThreadId && ctx.byChild.get(card.childThreadId) === card && !seen.has(card.childThreadId)) {
        seen.add(card.childThreadId);
        queue.push(card.childThreadId);
      }
    }
  }
  return count;
}

/** The members of every cycle among one dispatcher's dependencies (Tarjan's strongly connected components of size > 1). */
function cyclic(list: readonly TaskNode[], deps: ReadonlyMap<string, readonly TaskNode[]>): Set<string> {
  const index = new Map<string, number>(), low = new Map<string, number>();
  const stack: string[] = [], on = new Set<string>(), out = new Set<string>();
  let counter = 0;
  const visit = (node: TaskNode) => {
    index.set(node.id, counter); low.set(node.id, counter); counter += 1;
    stack.push(node.id); on.add(node.id);
    for (const next of deps.get(node.id) ?? []) {
      if (!index.has(next.id)) {
        visit(next);
        low.set(node.id, Math.min(low.get(node.id)!, low.get(next.id)!));
      } else if (on.has(next.id)) low.set(node.id, Math.min(low.get(node.id)!, index.get(next.id)!));
    }
    if (low.get(node.id) === index.get(node.id)) {
      const members: string[] = [];
      let id: string;
      do { id = stack.pop()!; on.delete(id); members.push(id); } while (id !== node.id);
      if (members.length > 1) for (const member of members) out.add(member);
    }
  };
  for (const node of list) if (!index.has(node.id)) visit(node);
  return out;
}

// --- derived ---------------------------------------------------------------------------------------------------------------

/** Whether an edge's target is drawn as running: only the board's `running`. A state this build does not know never is. */
export function busy(edge: Pick<MapEdge, "targetState">): boolean {
  return edge.targetState === "running";
}

export type MapPath = { nodes: ReadonlySet<string>; edges: ReadonlySet<string> };

/** The node, everything upstream of it and everything downstream: what lights up when it is selected. */
export function pathOf(graph: OrchestrationMap, nodeId: string): MapPath {
  const nodes = new Set<string>(), edges = new Set<string>();
  if (!graph.nodes.some((node) => node.id === nodeId)) return { nodes, edges };
  nodes.add(nodeId);
  const walk = (forward: boolean) => {
    const queue = [nodeId], seen = new Set([nodeId]);
    while (queue.length > 0) {
      const id = queue.shift()!;
      for (const e of graph.edges) {
        if ((forward ? e.from : e.to) !== id) continue;
        const other = forward ? e.to : e.from;
        edges.add(e.id);
        nodes.add(other);
        if (!seen.has(other)) { seen.add(other); queue.push(other); }
      }
    }
  };
  walk(false);
  walk(true);
  return { nodes, edges };
}

/** The node to select when the map opens: the first that needs you (board order, the lead after its tasks), else the first
 * running task, else the lead. */
export function defaultSelection(graph: OrchestrationMap, input: MapInput): string {
  const shown = new Map(graph.nodes.map((node) => [node.id, node]));
  const cards = context(input).order.map((card) => shown.get(taskNodeId(card))).filter((node): node is MapNode => !!node);
  const lead = shown.get(graph.leadId)!;
  return (cards.find((node) => node.needsYou) ?? (lead.needsYou ? lead : undefined) ?? cards.find((node) => node.running) ?? lead).id;
}

export type MapRoot = { threadId: ThreadId; title: string; needsYou: boolean; running: boolean; updatedAt: number };

/** The threads that have dispatched tasks and are not a linked child themselves: needs you first, then running, then newest. */
export function rootsOf(input: MapInput): MapRoot[] {
  const ctx = context(input);
  const roots: MapRoot[] = [];
  for (const [threadId] of ctx.byParent) {
    if (ctx.byChild.has(threadId)) continue;
    const graph = orchestrationMap(input, threadId);
    if (!graph) continue;
    const thread = ctx.byId.get(threadId)!;
    roots.push({ threadId, title: thread.title, needsYou: graph.needsYou > 0, running: graph.nodes.some((node) => node.running),
      updatedAt: thread.updatedAt });
  }
  return roots.sort((a, b) => Number(b.needsYou) - Number(a.needsYou) || Number(b.running) - Number(a.running) ||
    b.updatedAt - a.updatedAt || compareText(a.threadId, b.threadId));
}

/** The root of the orchestration a thread belongs to (it, or the thread its linked parents lead up to), or null when it
 * belongs to none (no tasks of its own and not a linked child). */
export function rootOf(input: MapInput, threadId: ThreadId): ThreadId | null {
  const ctx = context(input);
  if (!ctx.byId.has(threadId)) return null;
  let current = threadId;
  const seen = new Set<ThreadId>([current]);
  for (;;) {
    const card = ctx.byChild.get(current);
    const parent = card?.parent?.threadId;
    if (!parent || seen.has(parent) || !ctx.byId.has(parent)) break;
    seen.add(parent);
    current = parent;
  }
  return current !== threadId || ctx.byParent.has(threadId) ? current : null;
}

/** The node a thread is drawn as in its root's map: the lead for the root, the task node of the card it answers otherwise. */
export function nodeOfThread(input: MapInput, threadId: ThreadId): string | null {
  const ctx = context(input);
  const card = ctx.byChild.get(threadId);
  if (card) return taskNodeId(card);
  return ctx.byId.has(threadId) ? leadNodeId(threadId) : null;
}

export type Neighbours = { up: string | null; down: string | null; left: string | null; right: string | null };

/** Arrow keys: ↑/↓ within the column, ←/→ to the nearest row of the next column that has nodes (the upper one on a tie). */
export function neighbours(graph: OrchestrationMap, nodeId: string): Neighbours {
  const node = graph.nodes.find((n) => n.id === nodeId);
  if (!node) return { up: null, down: null, left: null, right: null };
  const column = (col: number) => graph.nodes.filter((n) => n.col === col).sort((a, b) => a.row - b.row);
  const same = column(node.col);
  const at = same.indexOf(node);
  const nearest = (step: -1 | 1): string | null => {
    for (let col = node.col + step; col >= 0 && col < graph.columns; col += step) {
      const list = column(col);
      if (list.length === 0) continue;
      return list.reduce((best, n) => Math.abs(n.row - node.row) < Math.abs(best.row - node.row) ? n : best).id;
    }
    return null;
  };
  return { up: same[at - 1]?.id ?? null, down: same[at + 1]?.id ?? null, left: nearest(-1), right: nearest(1) };
}
