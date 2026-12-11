import { expect, test } from "bun:test";
import { matchesForkNotice, parseForkedFrom, readForkedFrom } from "./fork.ts";

const source = "thr_" + "a".repeat(26);
const fork = "thr_" + "b".repeat(26);
const origin = { sourceThread: source, anchor: "itm_a", through: "run_1", method: "context", seed: "excerpt" } as const;
const header = (forkedFrom: unknown, extra: Record<string, unknown> = {}) =>
  ({ item: "itm_thread", kind: "thread", status: "completed", data: { machine: "dev_writer", forkedFrom, ...extra } });

test("forkedFrom is closed and allows only the two seed and cut pairs", () => {
  expect(parseForkedFrom(origin)).toEqual(origin);
  expect(parseForkedFrom({ ...origin, through: null, seed: "none" })).toEqual({ ...origin, through: null, seed: "none" });
  for (const bad of [
    { ...origin, through: null }, { ...origin, seed: "none" }, { ...origin, method: "native" }, { ...origin, extra: 1 },
    { ...origin, sourceThread: "thr_short" }, { ...origin, anchor: "" }, { ...origin, through: 1 },
    { sourceThread: source, anchor: "itm_a", method: "context", seed: "none" }, null, [],
  ]) expect(parseForkedFrom(bad)).toBeUndefined();
});

test("a reader accepts lineage only from the writer's own genesis, never beside another origin", () => {
  expect(readForkedFrom(header(origin), fork, "dev_writer")).toEqual(origin);
  expect(readForkedFrom(header(origin), fork, "dev_other")).toBeUndefined();
  expect(readForkedFrom(header(origin), source, "dev_writer")).toBeUndefined();
  for (const field of ["continuedFrom", "importedFrom", "parent"]) {
    expect(readForkedFrom(header(origin, { [field]: {} }), fork, "dev_writer")).toBeUndefined();
  }
});

test("a thread_forked notice matches only the header's own lineage", () => {
  expect(matchesForkNotice({ code: "thread_forked", ...origin, level: "info", text: "x" }, origin)).toBe(true);
  for (const change of [{ code: "other" }, { sourceThread: fork }, { anchor: "itm_b" }, { through: null }, { seed: "none" }]) {
    expect(matchesForkNotice({ code: "thread_forked", ...origin, ...change }, origin)).toBe(false);
  }
});
