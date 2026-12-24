import { describe, expect, it } from "bun:test";
import { applyContextEdit, type ProjectContext } from "../index.ts";

const context = (...decisions: [string, string][]): ProjectContext => ({
  rev: 1,
  goal: "",
  rules: "",
  decisions: decisions.map(([id, text]) => ({ id, text, ts: 1 })),
});
const texts = (c: ProjectContext) => c.decisions.map(d => [d.id, d.text]);

describe("applyContextEdit", () => {
  it("does not add a decision twice when the save that looked failed had arrived", () => {
    const edit = { added: [{ id: "new", text: "缓存用 Redis 7", ts: 2 }] };
    expect(texts(applyContextEdit(context(["a", "A"], ["new", "缓存用 Redis"]), edit))).toEqual([["a", "A"], ["new", "缓存用 Redis 7"]]);
    expect(texts(applyContextEdit(context(["new", "缓存用 Redis"]), { ...edit, decisions: { new: "" } }))).toEqual([]);
  });

  it("keeps an edit to a decision that was deleted elsewhere, but not its deletion", () => {
    const base = context(["a", "A"], ["b", "B"]);
    expect(texts(applyContextEdit(context(), { decisions: { a: "A2", b: "" } }, base))).toEqual([["a", "A2"]]);
    expect(texts(applyContextEdit(context(), {}, base))).toEqual([]);
  });
});
