import { expect, test } from "bun:test";
import { parseCommandResult } from "./envelopes.ts";
import { MAX_CONTINUES_HISTORY_BYTES, parseThreadContinues, parseThreadMove, THREAD_MOVED_ITEM } from "./thread-move.ts";
import { parseRecordBody } from "./validate.ts";

const thread = "thr_old";
const to = "thr_new";
const bundle = { blob: "A".repeat(43), fileKey: "A".repeat(43), size: 12 };
const invalid = expect.objectContaining({ code: "invalid" });

test("a thread move has three phases: only preparing has a deadline, and only the end has a clock", () => {
  const move = { op: "thread_move", thread, to } as const;
  expect(parseThreadMove({ ...move, phase: "prepare", expiresAt: 10, ckpt: {} })).toEqual({ ...move, phase: "prepare", expiresAt: 10 });
  const hlc = { wall: 5, n: 0, dev: "dev_1" };
  expect(parseThreadMove({ ...move, phase: "commit", hlc, ckpt: {} })).toEqual({ ...move, phase: "commit", hlc });
  expect(parseThreadMove({ ...move, phase: "cancel", ckpt: {} })).toEqual({ ...move, phase: "cancel" });
  for (const change of [{ phase: "commit", hlc, expiresAt: 10 }, { phase: "commit" }, { phase: "commit", hlc: { ...hlc, wall: -1 } }, { phase: "cancel", hlc }, { phase: "prepare", expiresAt: 10, hlc }]) {
    expect(() => parseThreadMove({ ...move, ...change })).toThrow(invalid);
  }
  for (const change of [{ phase: "prepare" }, { phase: "undo" }, { phase: "cancel", to: thread }, { phase: "cancel", to: "new" }, { phase: "cancel", force: true }]) {
    expect(() => parseThreadMove({ ...move, ...change })).toThrow(invalid);
  }
});

test("a continued thread brings a bounded history and at most one package", () => {
  expect(parseThreadContinues({ thread, history: "" })).toEqual({ thread, history: "" });
  expect(parseThreadContinues({ thread, history: "hi", package: bundle })).toEqual({ thread, history: "hi", package: bundle });
  expect(() => parseThreadContinues({ thread, history: "字".repeat(MAX_CONTINUES_HISTORY_BYTES / 3 + 1) })).toThrow(invalid);
  expect(() => parseThreadContinues({ thread, history: "", package: { ...bundle, url: "x" } })).toThrow(invalid);
  expect(() => parseThreadContinues({ thread, history: "", files: [] })).toThrow(invalid);
});

test("a result carries the package, and a refusal names the thread that takes over", () => {
  const common = { op: "command_result", replyTo: "cmd_1", at: 1 };
  const move = { to, package: bundle, skipped: [".env"], skippedMore: 2, schedules: 1, queued: 3 };
  const accepted = { ...common, outcome: "accepted", disposition: "applied" };
  expect(parseCommandResult({ ...accepted, move }).move).toEqual(move);
  for (const change of [{ to: "x" }, { queued: -1 }, { skipped: [1] }, { package: {} }]) {
    expect(() => parseCommandResult({ ...accepted, move: { ...move, ...change } })).toThrow(invalid);
  }
  for (const reason of ["moving", "closed"]) {
    expect(parseCommandResult({ ...common, outcome: "rejected", reason, to })).toMatchObject({ reason, to });
  }
  // Other operations also reject with `closed`, and an odd `to` never hides the reason.
  expect(parseCommandResult({ ...common, outcome: "rejected", reason: "closed", to: 1 })).toEqual({ ...common, op: "command_result", outcome: "rejected", reason: "closed" });
  expect(parseCommandResult({ ...common, outcome: "rejected", reason: "missing_commits" }).reason).toBe("missing_commits");
});

test("the record of a move has one item and a known state", () => {
  const body = { item: THREAD_MOVED_ITEM, kind: "thread_moved", ts: 1, status: "completed", data: { state: "moving", to } };
  expect(parseRecordBody({ ...body, data: { ...body.data, later: true } }).data).toEqual({ state: "moving", to });
  expect(() => parseRecordBody({ ...body, item: "itm_other" })).toThrow(invalid);
  expect(() => parseRecordBody({ ...body, data: { state: "gone", to } })).toThrow(invalid);
});
