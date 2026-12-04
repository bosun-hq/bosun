// A native subagent's relationship row is keyed by the runtime of the run that wrote it, not the thread's current runtime (#302). For a
// thread that has already switched, that id changes once on upgrade. Nothing persists the id: the open subagent tab is keyed by the card's
// item id and kept for the session only (data/split.ts saves thread tabs), the row's id is a list key and test id, and opening a row looks
// it up by id in the current rows. So a stale `native:[…]` id finds no row: nothing opens and nothing throws. Pure data, root `bun test`.
import { expect, test } from "bun:test";
import type { RecordBody } from "@bosun/protocol";
import { nativeRelationships, threadRelationships } from "../../apps/client/src/data/threadRelationships";
import { summarize } from "../../apps/client/src/data/record-view";

const card = (item: string): RecordBody => ({
  item, kind: "subagent", status: "completed", ts: 5, run: "run_1",
  data: { origin: "native", nativeChild: "child_1", parent: "native_session", title: "查调用方" },
});

test("a subagent record without a provider is keyed by the runtime that wrote it, and by none when none is recorded", () => {
  const rows = (runtime: string) => nativeRelationships([card("sa0")], "dev_a", () => runtime);
  expect(rows("Claude Code")[0]).toMatchObject({ runtime: "Claude Code", id: `native:${JSON.stringify(["Claude Code", "native_session", "child_1"])}` });
  expect(rows("Codex")[0]!.id).not.toBe(rows("Claude Code")[0]!.id);
  expect(rows("")[0]).toMatchObject({ runtime: "", id: `native:${JSON.stringify(["", "native_session", "child_1"])}` });
});

test("through summarize the runtime is the one the labels give the record, so a switch does not rename an earlier child", () => {
  const header: RecordBody = { item: "itm_thread", kind: "thread", status: "completed", ts: 1, data: { runtime: "codex" } };
  const summary = summarize("thr", "dev_a", [header, card("sa0")], undefined, () => ({ runtime: "Claude Code" }));
  expect(summary.location.runtime).toBe("Codex");
  expect(summary.childRelationships?.[0]).toMatchObject({ kind: "native", runtime: "Claude Code", item: "sa0" });
  const unknown = summarize("thr", "dev_a", [header, card("sa0")], undefined, () => ({}));
  expect(unknown.childRelationships?.[0]).toMatchObject({ runtime: "" });
});

test("a relationship id from before the upgrade finds no row: the rows are rebuilt from the records and nothing throws", () => {
  const header: RecordBody = { item: "itm_thread", kind: "thread", status: "completed", ts: 1, data: { runtime: "codex" } };
  const summary = summarize("thr", "dev_a", [header, card("sa0")], undefined, () => ({ runtime: "Claude Code" }));
  const rows = threadRelationships(summary, [], []);
  const stale = `native:${JSON.stringify(["Codex", "native_session", "child_1"])}`;
  expect(rows.find(({ id }) => id === stale)).toBeUndefined();
  // The row is still there under its new id and still opens the subagent by its card, not by the id.
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ kind: "native", subagentItem: "sa0" });
  expect(rows[0]!.id).not.toBe(stale);
});
