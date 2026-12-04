import { expect, test } from "bun:test";
import type { RecordBody } from "@bosun/protocol";
import { changedFileStatus } from "../../apps/client/src/data/file-status";
import { fileChangeRow } from "../../apps/client/src/data/record-rows";
import type { TimelineItem } from "../../apps/client/src/data/types";

const root = "/Users/me/project";

let next = 0;
/** A thread's file_change record as the projection turns it into an item. */
function record(changes: Record<string, unknown>[], status = "completed"): TimelineItem {
  return fileChangeRow({ item: `fc_${++next}`, kind: "file_change", run: "run_1", status, ts: 1, data: { changes } } as RecordBody) as TimelineItem;
}
const update = (path: string) => ({ path, kind: "update", diff: "@@ -1 +1 @@\n-a\n+b\n" });
const add = (path: string) => ({ path, kind: "add", diff: "--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+a\n" });

test("an updated file is M and a created file is A", () => {
  const status = changedFileStatus([record([update("src/auth/callback.ts"), add("test/callback.test.ts")])], root);
  expect(status.get("src/auth/callback.ts")).toBe("M");
  expect(status.get("test/callback.test.ts")).toBe("A");
  expect(status.size).toBe(2);
});

test("a native Codex kind object is read the same way", () => {
  const status = changedFileStatus([record([{ path: "a.ts", kind: { type: "add" }, diff: "x\n" }])], root);
  expect(status.get("a.ts")).toBe("A");
});

test("absolute recorded paths inside the project root become project-relative", () => {
  expect(changedFileStatus([record([update(`${root}/src/a.ts`)])], root).get("src/a.ts")).toBe("M");
});

test("a path outside the project root gets no badge", () => {
  expect(changedFileStatus([record([update("/etc/hosts")])], root).size).toBe(0);
});

test("a file added and then edited stays A", () => {
  expect(changedFileStatus([record([add("a.ts")]), record([update("a.ts")])], root).get("a.ts")).toBe("A");
});

test("a deleted file has no badge, and a later add counts again", () => {
  expect(changedFileStatus([record([update("a.ts")]), record([{ path: "a.ts", kind: "delete" }])], root).size).toBe(0);
  expect(changedFileStatus([record([{ path: "a.ts", kind: "delete" }]), record([add("a.ts")])], root).get("a.ts")).toBe("A");
});

test("a moved file's old path loses its badge; the record names no requestable new path", () => {
  const move = { path: "src/old.ts", kind: "update", movePath: "src/new.ts", diff: "@@ -1 +1 @@\n-a\n+b\n" };
  const moved = record([move]);
  // The real producer gives a moved row no previewPath at all.
  expect(moved.kind === "worklog" && moved.files?.[0]?.previewPath).toBeUndefined();
  expect(moved.kind === "worklog" && moved.files?.[0]?.moved).toBe("new.ts");
  expect(changedFileStatus([record([update("src/old.ts")]), moved], root).size).toBe(0);
  expect(changedFileStatus([moved], root).size).toBe(0);
});

test("a change that targets something other than a path gets no badge", () => {
  expect(changedFileStatus([record([{ path: "a.ts", kind: "update", target: "x" }])], root).size).toBe(0);
});

test("only finished changes count", () => {
  expect(changedFileStatus([record([update("running.ts")], "running")], root).size).toBe(0);
  expect(changedFileStatus([record([update("failed.ts")], "failed")], root).size).toBe(0);
  expect(changedFileStatus([record([add("interrupted.ts")], "interrupted")], root).size).toBe(0);
  expect([...changedFileStatus([record([update("done.ts")])], root)]).toEqual([["done.ts", "M"]]);
});

test("a window that does not reach the thread's start reports only what is certain", () => {
  const items = [record([update("a.ts"), add("b.ts")])];
  // Older records may have added a.ts, so M is not certain; b.ts was added in what is loaded.
  expect([...changedFileStatus(items, root, { older: true })]).toEqual([["b.ts", "A"]]);
  // Newer records may have deleted or moved either file: nothing is certain.
  expect(changedFileStatus(items, root, { newer: true }).size).toBe(0);
  expect(changedFileStatus(items, root, { older: true, newer: true }).size).toBe(0);
});

test("items other than file changes are ignored", () => {
  const items = [{ kind: "user", id: "u", md: "hi" }, { kind: "worklog", id: "w", summary: "", steps: [] }] as unknown as TimelineItem[];
  expect(changedFileStatus(items, root).size).toBe(0);
});
