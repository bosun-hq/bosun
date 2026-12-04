import { expect, test } from "bun:test";
import type { RecordBody } from "@bosun/protocol";
import { CachedHistory, summarizeCachedThread, type CachedStoreBridge } from "../../apps/client/src/data/cached";
import { summarize } from "../../apps/client/src/data/record-view";
import { codexChildThread, runningRelationships, threadRelationships } from "../../apps/client/src/data/threadRelationships";

const parentId = "thr_parent";
const childId = "thr_child";
const target = "dev_remote";
const task = "tsk_fixture";
const attempt = `${task}.a2`;
const record = (item: string, kind: RecordBody["kind"], data: RecordBody["data"], status: RecordBody["status"] = "completed"): RecordBody =>
  ({ item, kind, status, data, ts: 100 });
const header = (data: RecordBody["data"]) => record("itm_thread", "thread", data);
const childParent = { thread: parentId, task, attempt };
const targetData = { machine: target, runtime: "codex" };
const taskRecord = (data: RecordBody["data"] = {}) => record("itm_card", "task", {
  task, attempt, childThread: childId, target: targetData, title: "Check the release", state: "running", ...data,
}, "running");
const parent = (body = taskRecord()) => summarize(parentId, "dev_parent", [header({ runtime: "claude" }), body]);
const child = (parent: RecordBody["data"] = childParent, writer = target) =>
  summarize(childId, writer, [header({ runtime: "codex", machine: target, parent })]);

test("projects the remote attempt and opens only its indexed, writer-authenticated child", () => {
  expect(threadRelationships(parent(), [], [child()])).toEqual([{
    id: "itm_card", kind: "remote", title: "Check the release", runtime: "Codex", machine: target,
    state: "running", openThread: childId,
  }]);
  for (const index of [[], [child({ ...childParent, thread: "other" })], [child({ ...childParent, task: "tsk_other" })],
    [child({ ...childParent, attempt: `${task}.a1` })], [child({ thread: parentId, task })], [child(childParent, "other_writer")]]) {
    const rows = threadRelationships(parent(), [], index);
    expect(rows[0]?.openThread).toBeUndefined();
    expect(runningRelationships(rows)).toBe(1);
  }
  for (const data of [{ childThread: parentId }, { childThread: undefined }, { attempt: "bogus.a2" }, { attempt: null }]) {
    expect(threadRelationships(parent(taskRecord(data)), [], [child()])[0]?.openThread).toBeUndefined();
  }
});

test("a reassigned attempt uses its own destination and state instead of the older card or child", () => {
  const card = taskRecord({ state: "paused", childThread: "thr_new", attempt: `${task}.a3` });
  const earlierCard = { id: card.item, title: "Previous attempt", machine: target, runtime: "Codex", state: "running" };
  const nextChild = { ...child({ ...childParent, attempt: `${task}.a3` }), id: "thr_new" };
  const rows = threadRelationships(parent(card), [earlierCard], [child(), nextChild]);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ openThread: "thr_new", state: "paused" });
  expect(runningRelationships(rows)).toBe(0);
});

test("native transcripts need same-writer lineage; previous native sessions have no thread destination", () => {
  const writer = "dev_parent";
  const importedFrom = { source: "t3" };
  const home = summarize(parentId, writer, [header({ runtime: "codex", importedFrom, nativeSessions: [
    { provider: "dsh", id: "session_old", active: false },
    { provider: "codex", id: "session_active", active: true },
    { provider: "codex", id: "session_active", active: false },
  ] }), record("native", "subagent", { title: "Native review", childThread: childId }, "running"),
  record("native-id-only", "subagent", { nativeChild: childId }, "completed")]);
  const index = [child({ thread: parentId }, writer)];
  const [native, unavailable, previous] = threadRelationships(home, [], index);
  expect(native).toMatchObject({ kind: "native", openThread: childId, runtime: "Codex", state: "running" });
  expect(unavailable?.openThread).toBeUndefined();
  expect(previous).toMatchObject({ kind: "previous", title: "DSH" });
  expect(previous?.openThread).toBeUndefined();
  expect(threadRelationships(home, [], [child({ thread: parentId, task: null }, writer)])[0]?.openThread).toBeUndefined();
  expect(threadRelationships(home, [], [child({ thread: parentId }, target)])[0]?.openThread).toBeUndefined();
});

test("legacy T3 task links match the imported child and task ID, including cold index headers", () => {
  const writer = "dev_importer";
  const importedFrom = { source: "t3" };
  const historical = taskRecord({ attempt: undefined, state: "done", target: { runtime: "codex" } });
  const home = summarize(parentId, writer, [header({ importedFrom }), historical]);
  const cached = summarizeCachedThread({ id: childId, machineId: writer, projectId: null, archived: false,
    header: header({ importedFrom, parent: { thread: parentId, task } }) });
  expect(threadRelationships(home, [], [cached])[0]?.openThread).toBe(childId);
  expect(threadRelationships(parent(historical), [], [cached])[0]?.openThread).toBeUndefined();
  expect(threadRelationships(home, [], [child({ thread: parentId, task }, writer)])[0]?.openThread).toBeUndefined();
});

test("noncanonical or incomplete headers cannot turn an indexed ID into an openable child", async () => {
  const spoof = header({ runtime: "codex", parent: childParent });
  const incomplete = { ...spoof, status: "pending" as const };
  const indexed = summarize(childId, target, [{ ...spoof, item: "noncanonical" }, incomplete]);
  expect(threadRelationships(parent(), [], [indexed])[0]?.openThread).toBeUndefined();
  class FixtureCache extends CachedHistory {
    constructor(body?: RecordBody) {
      const empty = async () => [];
      const bridge: CachedStoreBridge = {
        listThreads: empty, timeline: empty, timelineAfter: empty, search: empty, searchThread: empty,
        timelineAround: async () => {
          if (!body) throw new Error("offline lookup unavailable");
          return { item: { threadId: childId, itemId: "itm_thread", item: body } };
        },
      };
      super(bridge);
    }
    read() {
      return this.cachedSummary({ id: childId, machineId: target, projectId: null, archived: false,
        header: { ...spoof.data, cachedIndex: { title: "Cached child", messageCount: 12, updatedAt: 200 } } });
    }
  }
  expect(threadRelationships(parent(), [], [await new FixtureCache(incomplete).read()])[0]?.openThread).toBeUndefined();
  expect(threadRelationships(parent(), [], [await new FixtureCache(spoof).read()])[0]?.openThread).toBe(childId);
  const unavailable = await new FixtureCache().read();
  expect(unavailable).toMatchObject({ title: "Cached child", messageCount: 12, updatedAt: 200, parentThreadId: parentId });
  expect(threadRelationships(parent(), [], [unavailable])[0]?.openThread).toBeUndefined();
  expect(child()).toMatchObject({ parentThreadId: parentId });
});

test("Codex collaboration records use per-child states and merge later native activity", () => {
  const producer = { parent: "provider-session", nativeChildren: ["one", "two"], nativeChild: "one",
    title: "Parallel review", agentsStates: { one: { status: "pendingInit" }, two: { status: "running" } } };
  const home = (updates: RecordBody[]) => summarize(parentId, target,
    [header({ runtime: "codex" }), record("spawn", "subagent", producer), ...updates]);
  const before = threadRelationships(home([]), [], []);
  const after = threadRelationships(home([record("activity", "subagent", {
    parent: "provider-session", nativeChild: "one", lastActivity: "completed",
  })]), [], []);
  expect(before.map(({ state }) => state)).toEqual(["not_started", "running"]);
  expect(runningRelationships(before)).toBe(1);
  expect(after.map(({ title, state }) => [title, state])).toEqual([["Parallel review", "done"], ["Parallel review", "running"]]);
  expect(after.map(({ id }) => id)).toEqual(before.map(({ id }) => id));
});

test("a live Codex card cannot resolve a sibling transcript with the same parent and writer", () => {
  const card = { ...record("codex:child:worker", "subagent", {
    origin: "native", parent: "parent-session", nativeChild: "worker", childThread: childId,
  }), native: { provider: "codex", thread: "parent-session" } };
  const home = summarize(parentId, target, [header({ runtime: "codex" }), card]);
  const indexed = (thread: string, mode = "read_only") => summarize(childId, target, [{
    ...header({ runtime: "codex", mode, parent: { thread: parentId } }), native: { provider: "codex", thread },
  }]);
  expect(codexChildThread(home, card.item, [indexed("worker")])).toBe(childId);
  expect(codexChildThread(home, card.item, [indexed("sibling")])).toBeUndefined();
  expect(codexChildThread(home, card.item, [indexed("worker", "approval_required")])).toBeUndefined();
});
