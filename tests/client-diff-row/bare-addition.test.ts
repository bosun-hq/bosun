import { expect, test } from "bun:test";
import type { RecordBody } from "@bosun/protocol";
import { reviewableChange } from "../../apps/client/src/data/live-diff-notes";

const record = (change: Record<string, unknown>): RecordBody => ({
  item: "itm_add", kind: "file_change", status: "completed", run: "run_1", ts: 1, data: { changes: [change] },
});

test("Codex's bare addition payload becomes a diff of added lines", () => {
  const change = reviewableChange(record({ path: "/p/new.txt", kind: { type: "add" }, diff: "one\ntwo\n" }), 0);
  expect(change?.snippet).toBe(false);
  expect(change?.diff.file).toBe("/p/new.txt");
  expect(change?.diff.lines).toEqual([
    { type: "add", newLine: 1, text: "one" },
    { type: "add", newLine: 2, text: "two" },
  ]);
});

test("a string add kind and content that looks like a patch header stay literal added lines", () => {
  const change = reviewableChange(record({ path: "a.md", kind: "add", diff: "--- a\n+++ b\n" }), 0);
  expect(change?.diff.lines.map(line => line.text)).toEqual(["--- a", "+++ b"]);
});

test("a bare payload for an update stays undeclared", () => {
  expect(reviewableChange(record({ path: "a.txt", kind: { type: "update" }, diff: "one\n" }), 0)).toBeUndefined();
});

test("an empty addition has no diff to show", () => {
  expect(reviewableChange(record({ path: "a.txt", kind: { type: "add" }, diff: "" }), 0)).toBeUndefined();
});
