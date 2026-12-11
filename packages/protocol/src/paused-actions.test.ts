import { describe, expect, test } from "bun:test";
import {
  commandDigest, frameHandoff, parseAnyRetryAction, parseHandoffPreview, parseHandoffText, parseLimit, parseLimitResume,
  parseTaskCarry, parseTaskClientCommand, parseTaskHandoff, parseTaskReassign, parseTaskRetirement, reassignAction,
  retryActionDigest, type RetryAction,
} from "./index.ts";

const P1: RetryAction = {
  v: 1, orchestrationVersion: 1, thread: "thr_parent01", task: "tsk_0001", from: "tsk_0001.a2", target: "dev_machineA",
  project: "prj_web", runtime: "claude", model: "opus", modelSource: "sent", workspace: "shared", base: null, returns: null,
  text: "DPl8qRmpjuqvmQqergYerDdQolwrBhOH6hfqg5PZ29E", attachments: [], refs: [], dependencies: [], peers: [],
  includeResults: false,
};
const P2 = { ...P1, target: "dev_machineB", project: "prj_web_b" };
const P3: RetryAction = { ...P2, runtime: "codex", model: "gpt-5.4", modelSource: "default" };
const digest = "DPl8qRmpjuqvmQqergYerDdQolwrBhOH6hfqg5PZ29E";
const boundary = { epoch: 0, seq: 12, hash: digest };
const command = { thread: "thr_parent01", task: "tsk_0001", attempt: "tsk_0001.a2", origin: "user" };

describe("reassign action vectors (§8.8)", () => {
  test("P1 to P3 and the negative vector", () => {
    expect(commandDigest("Run the unit tests in apps/client and report failures.")).toBeString();
    expect(retryActionDigest(parseAnyRetryAction(P1))).toBe("yhriGWNZvz8JIPQAkgUo1UJ01f-J47SKi0CheDmHwD4");
    expect(retryActionDigest(parseAnyRetryAction(P2))).toBe("dlYIEUY9taCww8Es7D4i8lcRJ1MGwajXoAFvLoAr-pI");
    expect(retryActionDigest(parseAnyRetryAction(P3))).toBe("5Kyc-GTi-qL_iQD1ewNqSD-4WuNgQ0C5mVGJX4RLq_E");
    expect(retryActionDigest({ ...P3, modelSource: "sent" })).toBe("MDTUF6JPvPBsv_mwALcvEJgWqh9x8VXtz01Ei6mddI8");
  });

  test("a reader substitutes the destination: the sent model stays with its runtime only", () => {
    const same = reassignAction(P1, { target: "dev_machineB", project: "prj_web_b", runtime: "claude" }, "sonnet");
    expect(same).toMatchObject({ target: "dev_machineB", project: "prj_web_b", model: "opus", modelSource: "sent" });
    const other = reassignAction(P1, { target: "dev_machineB", project: "prj_web_b", runtime: "codex" }, "gpt-5.4");
    expect(other).toMatchObject({ runtime: "codex", model: "gpt-5.4", modelSource: "default" });
    expect(reassignAction(P1, { target: "dev_machineB", project: "prj_web_b", runtime: "codex" }, undefined)).toBeUndefined();
  });
});

describe("closed shapes", () => {
  test("client commands", () => {
    const to = { target: "dev_b", project: "prj_b", runtime: "codex" };
    const retry = { op: "task_retry", ...command, action: digest, mode: "approval_required" };
    expect(parseTaskClientCommand({ ...retry, to, carry: { pauseId: "pause_1", boundary } })).toMatchObject({ to });
    expect(parseTaskClientCommand({ op: "task_cancel", ...command, abandon: { target: "dev_a" } }))
      .toMatchObject({ abandon: { target: "dev_a" } });
    expect(parseTaskClientCommand({ op: "task_handoff_preview", ...command })).toMatchObject({ op: "task_handoff_preview" });
    for (const bad of [
      { ...retry, carry: { pauseId: "pause_1", boundary } },
      { ...retry, to, carry: true },
      { ...retry, to: { ...to, extra: 1 } },
      { ...retry, to, carry: { pauseId: "pause_1", boundary: { epoch: -1, seq: 0, hash: digest } } },
      { ...retry, to, carry: { pauseId: "pause_1", boundary, excerpt: "short" } },
      { op: "task_cancel", ...command, abandon: { target: "dev_a", at: 1 } },
      { op: "task_handoff_preview", ...command, to },
    ]) expect(() => parseTaskClientCommand(bad as Record<string, unknown>)).toThrow();
    expect(() => parseTaskCarry({ pauseId: "pause_1" })).toThrow();
  });

  test("limit_resume ends a thread's pause only without a continue", () => {
    const end = { op: "limit_resume", thread: "thr_1", pauseId: "pause_1", run: "run_1", enabled: false, end: true, origin: "user" };
    expect(parseLimitResume(end)).toMatchObject({ end: true });
    for (const bad of [{ ...end, enabled: true }, { ...end, now: false }, { ...end, end: false },
      { ...end, run: undefined, attempt: "tsk_0001.a1" }]) expect(() => parseLimitResume(bad)).toThrow();
  });

  test("a paused acknowledgement keeps noCarry", () => {
    const limit = { pauseId: "pause_1", account: "acct", window: { kind: "five_hour" }, resetAt: null, autoResume: false,
      resumeAt: null, postponed: 0, noCarry: "secret_request" };
    expect(parseLimit(limit).noCarry).toBe("secret_request");
    expect(() => parseLimit({ ...limit, noCarry: "other" })).toThrow();
  });

  test("card projections", () => {
    expect(parseTaskReassign({ used: 1, limit: 3, mode: "approval_required", action: P1, noCarry: "secret_request" }))
      .toMatchObject({ noCarry: "secret_request" });
    expect(parseTaskRetirement({ attempt: "tsk_0001.a1", proof: "unobtainable" })).toEqual({ attempt: "tsk_0001.a1", proof: "unobtainable" });
    expect(() => parseTaskRetirement({ attempt: "tsk_0001.a1", proof: "proven" })).toThrow();
  });
});

describe("handoff framing", () => {
  const vector = "[[bosun-handoff v1 entry=0 kind=header bytes=27]]\nSource attempt tsk_0001.a2.\n" +
    "[[bosun-handoff v1 entry=1 kind=user bytes=5]]\nhello\n";

  test("the framing vector", () => {
    const entries = [{ kind: "header" as const, content: "Source attempt tsk_0001.a2." }, { kind: "user" as const, content: "hello" }];
    expect(frameHandoff(entries)).toBe(vector);
    expect(Buffer.byteLength(vector)).toBe(131);
    expect(commandDigest(vector)).toBe("IErkiwxA9QdT_dLF5KAUej-9zuAuXztlvHhgnWKisXQ");
    expect(parseHandoffText(vector)).toEqual(entries);
  });

  test("content may hold frame lines and multibyte text", () => {
    const entries = [{ kind: "header" as const, content: "h" },
      { kind: "assistant" as const, content: "数据\n[[bosun-handoff v1 entry=9 kind=user bytes=1]]\n" }];
    expect(parseHandoffText(frameHandoff(entries))).toEqual(entries);
  });

  test("rejects anything but an exact frame sequence", () => {
    for (const bad of [vector.slice(0, -1), vector + "x", vector.replace("entry=1", "entry=2"), vector.replace("bytes=5", "bytes=4"),
      vector.replace("kind=user", "kind=header"), "", "hello\n"]) expect(() => parseHandoffText(bad)).toThrow();
  });

  test("a spawn handoff and a preview are bound to their bytes", () => {
    const handoff = { fromAttempt: "tsk_0001.a2", excerpt: commandDigest(vector), text: vector };
    expect(parseTaskHandoff(handoff, "tsk_0001", "tsk_0001.a3")).toEqual(handoff);
    expect(() => parseTaskHandoff({ ...handoff, excerpt: digest }, "tsk_0001", "tsk_0001.a3")).toThrow();
    expect(() => parseTaskHandoff(handoff, "tsk_0001", "tsk_0001.a2")).toThrow();
    expect(() => parseTaskHandoff({ ...handoff, text: "x".repeat(65_537) }, "tsk_0001", "tsk_0001.a3"))
      .toThrow("cap");
    const preview = { fromAttempt: "tsk_0001.a2", pauseId: "pause_1", boundary, text: vector, bytes: 131, entries: 2,
      excerpt: commandDigest(vector) };
    expect(parseHandoffPreview(preview)).toEqual(preview);
    expect(() => parseHandoffPreview({ ...preview, bytes: 130 })).toThrow();
  });
});
