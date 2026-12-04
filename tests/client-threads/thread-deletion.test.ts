// The pure side of permanent thread deletion (§5.2.4, #731): the closed body, the failure mapping, the strict reply reader
// and the writer capability read from a signed inventory.
import { describe, expect, test } from "bun:test";
import { MachineDirectory } from "../../apps/client/src/data/machine-directory";
import {
  parseThreadDeleteReply, threadDeleteBody, threadDeleteFailure, THREAD_DELETE_DEADLINE_MAX_MS, THREAD_DELETE_DEADLINE_MS,
} from "../../apps/client/src/data/thread-deletion";

const THREAD = "thr_abcdefghijklmnopqrstuvwxyz";
const common = { op: "command_result", replyTo: "cmd_abc", at: 5, ckpt: { account: "acc_x", seq: 1, hash: "h" } };

describe("threadDeleteBody", () => {
  test("is closed: op, thread and an integer deadline under the writer's 300 s limit", () => {
    const body = threadDeleteBody(THREAD, 1_700_000_000_000.9);
    expect(body).toEqual({ op: "thread_delete", thread: THREAD, expiresAt: 1_700_000_000_000 + THREAD_DELETE_DEADLINE_MS });
    expect(Number.isSafeInteger(body.expiresAt)).toBe(true);
    expect(THREAD_DELETE_DEADLINE_MS).toBeLessThan(THREAD_DELETE_DEADLINE_MAX_MS);
  });

  test("refuses ids that are not thread ids and clocks that are not numbers", () => {
    for (const thread of ["", "prj_a", "thr_", "thr_A", "../thr_a", "thr_a/b", "thr_victim1", "thr_abcdefghijklmnopqrstuvwxy", "thr_abcdefghijklmnopqrstuvwxyz1"]) expect(() => threadDeleteBody(thread, 1)).toThrow();
    expect(() => threadDeleteBody(THREAD, Number.NaN)).toThrow();
  });
});

describe("threadDeleteFailure", () => {
  const refused = (reason: string) => ({ code: reason, result: { outcome: "rejected", reason } });

  test("before signing nothing can have reached the writer", () => {
    expect(threadDeleteFailure({ code: "fork" }, false)).toEqual({ kind: "paused" });
    expect(threadDeleteFailure({ code: "list_behind" }, false)).toEqual({ kind: "behind" });
    expect(threadDeleteFailure(new Error("boom"), false)).toEqual({ kind: "not_sent" });
    expect(threadDeleteFailure(undefined, false)).toEqual({ kind: "not_sent" });
  });

  test("a signed refusal is definite; an unknown_thread is a failure, never a deletion", () => {
    expect(threadDeleteFailure(refused("busy"))).toEqual({ kind: "busy" });
    expect(threadDeleteFailure(refused("unknown_thread"))).toEqual({ kind: "failed" });
    expect(threadDeleteFailure(refused("anything_else"))).toEqual({ kind: "failed" });
    expect(threadDeleteFailure(refused("internal_error"))).toEqual({ kind: "failed" });
  });

  test("a refusal a repeat cannot change is told apart from a transient one", () => {
    for (const reason of ["fork", "missing_checkpoint", "not_client", "wrong_account", "list_behind"]) expect(threadDeleteFailure(refused(reason))).toEqual({ kind: "refused" });
  });

  test("after signing, no authenticated answer is uncertain; only a relay that never took it is not sent", () => {
    expect(threadDeleteFailure({ code: "expired" })).toEqual({ kind: "unknown" });
    expect(threadDeleteFailure({ code: "closed" })).toEqual({ kind: "unknown" });
    expect(threadDeleteFailure({ code: "invalid" })).toEqual({ kind: "unknown" });
    expect(threadDeleteFailure(new Error("x"))).toEqual({ kind: "unknown" });
    expect(threadDeleteFailure({ code: "not_sent" })).toEqual({ kind: "not_sent" });
    expect(threadDeleteFailure({ code: "mailbox_full" })).toEqual({ kind: "not_sent" });
    expect(threadDeleteFailure({ code: "delivery_unknown", result: { outcome: "indeterminate", reason: "delivery_unknown" } })).toEqual({ kind: "unknown" });
  });
});

describe("parseThreadDeleteReply", () => {
  test("success is accepted/applied naming this thread and no other field", () => {
    expect(parseThreadDeleteReply({ ...common, outcome: "accepted", disposition: "applied", thread: THREAD }, THREAD))
      .toEqual({ replyTo: "cmd_abc", at: 5, outcome: "accepted", disposition: "applied", thread: THREAD });
    for (const body of [
      { ...common, outcome: "accepted", disposition: "applied", thread: "thr_other" },
      { ...common, outcome: "accepted", disposition: "applied" },
      { ...common, outcome: "accepted", disposition: "queued", thread: THREAD },
      { ...common, outcome: "accepted", disposition: "applied", thread: THREAD, purged: true },
      { ...common, op: "other", outcome: "accepted", disposition: "applied", thread: THREAD },
      { ...common, at: -1, outcome: "accepted", disposition: "applied", thread: THREAD },
    ]) expect(() => parseThreadDeleteReply(body, THREAD)).toThrow();
    expect(() => parseThreadDeleteReply({ ...common, outcome: "accepted", disposition: "applied", thread: THREAD }, undefined)).toThrow();
  });

  test("a rejection carries exactly the common fields; a reason outside the contract is a generic internal_error", () => {
    expect(parseThreadDeleteReply({ ...common, outcome: "rejected", reason: "busy" }, THREAD)).toMatchObject({ outcome: "rejected", reason: "busy" });
    expect(parseThreadDeleteReply({ ...common, outcome: "rejected", reason: "novel" }, THREAD)).toMatchObject({ reason: "internal_error" });
    expect(() => parseThreadDeleteReply({ ...common, outcome: "rejected", reason: "busy", thread: THREAD }, THREAD)).toThrow();
    expect(() => parseThreadDeleteReply({ ...common, outcome: "rejected" }, THREAD)).toThrow();
  });

  test("the only indeterminate answer is delivery_unknown, with this thread or none", () => {
    expect(parseThreadDeleteReply({ ...common, outcome: "indeterminate", reason: "delivery_unknown" }, THREAD)).toMatchObject({ outcome: "indeterminate" });
    expect(parseThreadDeleteReply({ ...common, outcome: "indeterminate", reason: "delivery_unknown", thread: THREAD }, THREAD)).toMatchObject({ thread: THREAD });
    expect(() => parseThreadDeleteReply({ ...common, outcome: "indeterminate", reason: "busy" }, THREAD)).toThrow();
    expect(() => parseThreadDeleteReply({ ...common, outcome: "indeterminate", reason: "delivery_unknown", thread: "thr_other" }, THREAD)).toThrow();
  });
});

describe("the writer's capability", () => {
  const machine = `dev_${"a".repeat(26)}`;
  const advertised = (inventory: Record<string, unknown>) => {
    const dir = new MachineDirectory();
    dir.sync({ key: "k1", machines: [machine] } as never);
    dir.apply({ envelope: { author: machine, key: "k1", seq: 1 }, inventory: { name: "Mini", at: 1, ...inventory } } as never);
    return dir.machines()[0]!.threadDeletion;
  };

  test("is advertised only by the literal true in the signed inventory", () => {
    expect(advertised({ threadDeletion: true })).toBe(true);
    for (const inventory of [{}, { threadDeletion: "true" }, { threadDeletion: 1 }, { threadDeletion: false }, { threadDeletion: {} }, { projectRemoval: true }]) {
      expect(advertised(inventory)).toBeUndefined();
    }
  });

  test("a newer inventory that stops advertising it withdraws the capability", () => {
    const dir = new MachineDirectory();
    dir.sync({ key: "k1", machines: [machine] } as never);
    dir.apply({ envelope: { author: machine, key: "k1", seq: 1 }, inventory: { name: "Mini", at: 1, threadDeletion: true } } as never);
    expect(dir.machines()[0]!.threadDeletion).toBe(true);
    dir.apply({ envelope: { author: machine, key: "k1", seq: 2 }, inventory: { name: "Mini", at: 2 } } as never);
    expect(dir.machines()[0]!.threadDeletion).toBeUndefined();
  });
});
