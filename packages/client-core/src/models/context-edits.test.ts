import { expect, test } from "bun:test";
import { applyContextEdits, diffContext, readProjectContext, type ContextEdit, type ProjectContext } from "../index.ts";
import cases from "./context-edits.cases.json" with { type: "json" };

for (const { name, context, edits, result } of cases) {
  test(name, () => {
    expect(readProjectContext(applyContextEdits(readProjectContext(context)!, edits as unknown as ContextEdit[]))).toEqual(result as unknown as ProjectContext);
  });
}

test("an edit names only what the person changed", () => {
  const before: ProjectContext = { rev: 1, goal: "a", rules: "r", decisions: [{ id: "d1", text: "one", ts: 1 }, { id: "d2", text: "two", ts: 2 }] };
  const after = { ...before, goal: "b", decisions: [{ id: "d2", text: "zwei", ts: 2 }, { id: "d3", text: "three", ts: 3 }] };
  expect(diffContext(before, before)).toEqual({});
  expect(diffContext(before, after)).toEqual({
    goal: { from: "a", to: "b" },
    decisions: { d1: { from: "one", to: "" }, d2: { from: "two", to: "zwei" } },
    added: [{ id: "d3", text: "three", ts: 3 }],
  });
});
