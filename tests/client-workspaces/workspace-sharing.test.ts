// Which threads share a directory (Part A counting rule). The module has no UI imports and apps/client is ignored by
// `bun test` (bunfig.toml), so this file lives here.
import { describe, expect, test } from "bun:test";
import type { RecordBody, WorkspaceView } from "@bosun/protocol";
import { summarize } from "../../apps/client/src/data/record-view";
import type { ThreadSummary } from "../../apps/client/src/data/types";
import {
  checkoutSharers, directoryKey, indexedSharers, runningSharers, runningWarning, sharedLabel, sharers, sharersLine, sharingIndex,
} from "../../apps/client/src/data/workspace-sharing";

const item = (id: string): WorkspaceView => ({
  id, owner: "mac", branch: `bosun/${id}`, baseCommit: "a".repeat(40), pinned: false, state: "active", cleanAt: null,
});

const thread = (id: string, patch: Partial<ThreadSummary> = {}, location: Partial<ThreadSummary["location"]> = {}): ThreadSummary => ({
  id, title: id, updatedAt: 0, badge: null, messageCount: 0, waiting: [], subtasks: [],
  location: { machineId: "mac", runtime: "Codex", project: "app", projectId: "prj_app", path: "/src/app", model: "", branch: "main", mode: "", ...location },
  ...patch,
});

describe("directory keys", () => {
  test("own worktree, checkout, scratch, no project, imported", () => {
    expect(directoryKey(thread("t1", { workspace: item("t1") }))).toBe("ws:mac/t1");
    expect(directoryKey(thread("t2"))).toBe("co:mac/prj_app");
    expect(directoryKey(thread("t3", {}, { scratch: true, projectId: undefined }))).toBeNull();
    expect(directoryKey(thread("t4", {}, { projectId: undefined }))).toBeNull();
    expect(directoryKey(thread("t5", { imported: null }))).toBeNull();
  });

  test("an owner whose workspace item has not arrived is unresolved, not a checkout user", () => {
    // The writer omits the header's checkout path for a thread that owns a worktree.
    expect(directoryKey(thread("t6", {}, { path: "" }))).toBeNull();
  });
});

describe("unresolved bindings, from verified records", () => {
  const header = (project: Record<string, unknown>): RecordBody => ({
    item: "itm_thread", kind: "thread", status: "completed", ts: 1, data: { machine: "mac", runtime: "codex", mode: "approval_required", project },
  });
  test("a checkout header names the path and counts", () => {
    expect(directoryKey(summarize("thr_a", "mac", [header({ id: "prj_app", path: "/src/app" })]))).toBe("co:mac/prj_app");
  });
  test("an owner header without its item yet is not counted", () => {
    expect(directoryKey(summarize("thr_b", "mac", [header({ id: "prj_app" })]))).toBeNull();
  });
  test("its item arriving resolves it to its own worktree", () => {
    const owned = summarize("thr_b", "mac", [header({ id: "prj_app" }),
      { item: "itm_workspace", kind: "workspace", status: "completed", ts: 2, data: item("thr_b") as unknown as Record<string, unknown> }]);
    expect(directoryKey(owned)).toBe("ws:mac/thr_b");
  });
  test("a thread bound through a record kind this client does not know is not counted as a checkout user", () => {
    const attached = summarize("thr_c", "mac", [header({ id: "prj_app" }),
      { item: "itm_attachment", kind: "workspace_attachment", status: "completed", ts: 2, data: { workspace: "thr_b" } } as unknown as RecordBody]);
    expect(directoryKey(attached)).toBeNull();
    const checkout = summarize("thr_a", "mac", [header({ id: "prj_app", path: "/src/app" })]);
    expect(sharers(checkout, [checkout, attached])).toEqual([]);
  });
});

describe("sharers", () => {
  const self = thread("self");
  test("self is excluded; other checkout threads count", () => {
    const list = [self, thread("a"), thread("b")];
    expect(sharers(self, list).map(t => t.id).sort()).toEqual(["a", "b"]);
  });

  test("archived and imported threads are excluded", () => {
    const list = [self, thread("a", { archived: true }), thread("b", { imported: null }), thread("c")];
    expect(sharers(self, list).map(t => t.id)).toEqual(["c"]);
  });

  test("a child task thread in the checkout counts like any other", () => {
    expect(sharers(self, [self, thread("child", { parentThreadId: "p" })]).map(t => t.id)).toEqual(["child"]);
  });

  test("a scratch thread is never shared", () => {
    const scratch = thread("s1", {}, { scratch: true, projectId: undefined });
    expect(sharers(scratch, [scratch, thread("s2", {}, { scratch: true, projectId: undefined })])).toEqual([]);
  });

  test("two project ids on one machine count separately: the client does not know they are one directory", () => {
    const alias = thread("alias", {}, { projectId: "prj_app_2", path: "/src/app" });
    expect(sharers(self, [self, alias])).toEqual([]);
  });

  test("an unresolved thread is counted nowhere", () => {
    expect(sharers(self, [self, thread("pending", {}, { path: "" })])).toEqual([]);
  });

  test("the same project id on another machine is another directory", () => {
    expect(sharers(self, [self, thread("far", {}, { machineId: "linux" })])).toEqual([]);
  });

  test("a worktree thread does not share the checkout, nor another worktree", () => {
    const wt = thread("w", { workspace: item("w") });
    expect(sharers(self, [self, wt])).toEqual([]);
    expect(sharers(wt, [self, wt, thread("w2", { workspace: item("w2") })])).toEqual([]);
  });

  test("running sharers first, and counted", () => {
    const list = [self, thread("idle", { updatedAt: 9 }), thread("run", { badge: "running", updatedAt: 1 }),
      thread("ask", { badge: "waiting_approval", updatedAt: 2 }), thread("done", { badge: "new_result", updatedAt: 3 })];
    const found = sharers(self, list);
    expect(found.map(t => t.id)).toEqual(["ask", "run", "idle", "done"]);
    expect(runningSharers(found).map(t => t.id)).toEqual(["ask", "run"]);
  });
});

describe("index", () => {
  const list = [thread("a"), thread("b", { badge: "running" }), thread("c", { archived: true }), thread("w", { workspace: item("w") }),
    thread("x", {}, { machineId: "linux" })];
  const index = sharingIndex(list);

  test("indexed sharers equal the direct rule", () => {
    for (const t of list) expect(indexedSharers(t, index).map(x => x.id)).toEqual(sharers(t, list).map(x => x.id));
  });

  test("a new 主目录 thread shares with every unarchived checkout thread on that machine", () => {
    expect(checkoutSharers("mac", "prj_app", index).map(t => t.id)).toEqual(["b", "a"]);
    expect(checkoutSharers("linux", "prj_app", index).map(t => t.id)).toEqual(["x"]);
    expect(checkoutSharers("mac", "prj_other", index)).toEqual([]);
  });
});

describe("copy", () => {
  test("the 主目录 label and the running warning", () => {
    expect(sharedLabel(0)).toBe("主目录");
    expect(sharedLabel(2)).toBe("主目录 · 另有 2 个本机已同步线程");
    expect(sharersLine(0)).toBeNull();
    expect(sharersLine(3)).toBe("本机已同步的线程中，另有 3 个使用此目录");
    expect(runningWarning(0)).toBeNull();
    expect(runningWarning(1)).toBe("本机已同步的线程中有 1 个正在主目录运行，可能互相改动文件");
  });
});
