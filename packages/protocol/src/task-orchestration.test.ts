import { describe, expect, test } from "bun:test";
import { ed25519PublicKey } from "@bosun/crypto";
import {
  buildRecord, encodeTaskJson, genesisHash, makeTaskOutputData, openRecord, parseRecordBody,
  parseTaskAckOrchestration, parseTaskClientCommand, parseTaskReturnSchema, parseTaskSpawnOrchestration,
  ProtocolError, resultReason, TASK_OUTPUT_ENVELOPE_BYTES, TASK_OUTPUT_VALUE_BYTES, TASK_RESULT_INLINE_BYTES,
  type RecordBody, type TaskJson,
} from "./index.ts";

const pair = { task: "tsk_1", attempt: "tsk_1.a1" };
const v1 = { orchestrationVersion: 1 as const };
const structured = { ...v1, structured: true };

function rejection(fn: () => unknown): string {
  try { fn(); } catch (error) { if (error instanceof ProtocolError) return error.code; throw error; }
  throw new Error("expected ProtocolError");
}

function nested(depth: number): TaskJson {
  let value: TaskJson = null;
  for (let i = 1; i < depth; i++) value = [value];
  return value;
}

describe("§8 task orchestration wire fields", () => {
  test("schema document bounds distinguish canonical characters from UTF-16 units", () => {
    expect(parseTaskSpawnOrchestration({})).toEqual({});
    expect(parseTaskSpawnOrchestration({ ...v1, returns: false })).toEqual({ ...v1, returns: false });
    expect(rejection(() => parseTaskSpawnOrchestration({ returns: {} }))).toBe("invalid");
    expect(rejection(() => parseTaskSpawnOrchestration({ orchestrationVersion: 2 }))).toBe("invalid");
    const width = 32_000 - '{"title":""}'.length;
    const title = "🫧".repeat(width);
    expect(parseTaskReturnSchema({ title })).toEqual({ title });
    expect(rejection(() => parseTaskReturnSchema({ title: title + "x" }))).toBe("too_large");
    expect(parseTaskReturnSchema({ enum: nested(31) })).toEqual({ enum: nested(31) });
    expect(rejection(() => parseTaskReturnSchema({ enum: nested(32) }))).toBe("invalid_schema");
    expect(parseTaskReturnSchema({ enum: Array(1_998).fill(null) })).toBeDefined();
    expect(rejection(() => parseTaskReturnSchema({ enum: Array(1_999).fill(null) }))).toBe("invalid_schema");
  });

  test("V1 ack binds typed values and overflow to the exact negotiated shape", () => {
    const done = { state: "done", resultFormat: "json" };
    for (const result of [null, false, 0, "", []]) {
      expect(parseTaskAckOrchestration({ ...done, result }, structured)).toEqual({ resultFormat: "json", result });
    }
    expect(parseTaskAckOrchestration({ state: "done", result: "legacy" }, {})).toEqual({});
    expect(rejection(() => parseTaskAckOrchestration({ state: "done", result: "legacy" }, structured))).toBe("invalid");
    expect(rejection(() => parseTaskAckOrchestration({ ...done, result: null }, v1))).toBe("invalid");
    expect(rejection(() => parseTaskAckOrchestration({ ...done, result: null }, {}))).toBe("invalid");
    const overflow = makeTaskOutputData(pair.task, pair.attempt, "x".repeat(TASK_RESULT_INLINE_BYTES));
    const pointer = { item: "itm_output", bytes: overflow.bytes, digest: overflow.digest };
    expect(parseTaskAckOrchestration({ ...done, resultOverflow: pointer }, structured)).toEqual({ resultFormat: "json", resultOverflow: pointer });
    expect(rejection(() => parseTaskAckOrchestration({ ...done, result: null, resultOverflow: pointer }, structured))).toBe("invalid");
    expect(rejection(() => parseTaskAckOrchestration({ ...done, resultOverflow: { ...pointer, bytes: TASK_RESULT_INLINE_BYTES } }, structured))).toBe("invalid");
    expect(rejection(() => parseTaskAckOrchestration({ ...done, resultOverflow: { ...pointer, path: "/invalid" } }, structured))).toBe("invalid");
    expect(rejection(() => parseTaskAckOrchestration({ ...done, result: overflow.result }, structured))).toBe("too_large");
  });

  test("target proof cannot be attached to queued or active attempts", () => {
    expect(parseTaskAckOrchestration({ state: "not_started", startFailure: "native_start_refused" }, v1)).toEqual({ startFailure: "native_start_refused" });
    expect(parseTaskAckOrchestration({ state: "done", followupsClosed: true, destroyed: true }, v1)).toEqual({ followupsClosed: true, destroyed: true });
    for (const invalid of [
      { state: "queued" }, { state: "running", destroyed: true }, { state: "failed", followupsClosed: true },
      { state: "not_started", startFailure: "policy_rejected" }, { state: "failed", startFailure: "native_start_refused" },
      { state: "done", destroyed: false },
    ]) expect(rejection(() => parseTaskAckOrchestration(invalid, v1))).toBe("invalid");
  });

  test("signed client operation shape is closed and bound to an exact attempt", () => {
    const cancel = { ...pair, op: "task_cancel", thread: "thr_1", origin: "user" } as const;
    const reopen = { ...cancel, op: "task_reopen", chain: "chain1" } as const;
    expect(parseTaskClientCommand(cancel)).toEqual(cancel);
    expect(parseTaskClientCommand(reopen)).toEqual(reopen);
    for (const invalid of [
      { ...cancel, origin: "agent" }, { ...cancel, reason: "not allowed" }, { ...reopen, attempt: "tsk_2.a1" },
      { ...reopen, chain: "" }, { ...reopen, target: "dev_new" },
    ]) expect(rejection(() => parseTaskClientCommand(invalid))).toBe("invalid");
    expect(resultReason("breaker_not_open")).toBe("breaker_not_open");
  });

  test("record readers keep legacy summaries and understand encrypted task projections", () => {
    const task: RecordBody = { item: pair.task, ts: 1, kind: "task", status: "completed", data: {
      ...pair, state: "done", childThread: "thr_child", result: { summary: "existing summary" },
    } };
    expect(parseRecordBody(task)).toEqual(task);
    const queued: RecordBody = { ...task, status: "pending", data: { ...pair, state: "queued", isolation: "worktree",
      queue: { reason: "fan_out", position: 5, limit: 4 }, breaker: { chain: "chain1", failedStarts: 0, state: "closed" },
      lifecycle: { attemptState: "queued", settled: false, ended: false, destroyed: false },
    } };
    expect(parseRecordBody(queued)).toEqual(queued);
    expect(rejection(() => parseRecordBody({ ...queued, data: { ...queued.data, childThread: "thr_child" } }))).toBe("invalid");
    expect(rejection(() => parseRecordBody({ ...queued, data: { ...queued.data,
      lifecycle: { attemptState: "queued", settled: false, ended: false, destroyed: true },
    } }))).toBe("invalid");
    expect(rejection(() => parseRecordBody({ ...queued, data: { ...queued.data,
      breaker: { chain: "chain1", failedStarts: 1, state: "open" },
    } }))).toBe("invalid");
    const typed = { ...task, data: { ...task.data, resultFormat: "json", result: null } };
    expect(parseRecordBody(typed)).toEqual(typed);
    const notice: RecordBody = { item: "itm_notice", ts: 1, kind: "notice", status: "completed",
      data: { ...pair, level: "info", code: "task_result_delivered" } };
    expect(parseRecordBody(notice)).toEqual(notice);
    expect(rejection(() => parseRecordBody({ ...notice, data: { ...notice.data, attempt: "tsk_2.a1" } }))).toBe("invalid");
  });

  test("child-only output retains the whole value and verifies its bounds and digest", () => {
    const result = "x".repeat(TASK_OUTPUT_VALUE_BYTES - 2);
    const data = makeTaskOutputData(pair.task, pair.attempt, result);
    expect(data.bytes).toBe(TASK_OUTPUT_VALUE_BYTES);
    const output: RecordBody = { item: "itm_output", kind: "task_output", status: "completed", ts: 1, data };
    expect(parseRecordBody(output)).toEqual(output);
    for (const invalid of [{ ...data, bytes: data.bytes - 1 }, { ...data, result: result.replace(/^x/, "y") },
      { ...data, childThread: "thr_child" }]) {
      expect(rejection(() => parseRecordBody({ ...output, data: invalid }))).toBe("invalid");
    }
    expect(rejection(() => encodeTaskJson(result + "x"))).toBe("too_large");
    expect(encodeTaskJson(nested(64)).length).toBeGreaterThan(0);
    expect(rejection(() => encodeTaskJson(nested(65)))).toBe("result_invalid");
    const signingSeed = new Uint8Array(32);
    const threadKey = { id: "k1", key: new Uint8Array(32) };
    const signer = { deviceId: "dev_target", signingSeed };
    const thread = "thr_child";
    const input = { thread, epoch: 0, seq: 1, prev: genesisHash(), threadKey, writer: signer };
    const { envelope } = buildRecord({ ...input, body: output });
    const opened = openRecord(envelope, { thread, writer: { deviceId: signer.deviceId, publicKey: ed25519PublicKey(signingSeed) },
      threadKeys: () => threadKey.key });
    expect(opened.supported && opened.body).toEqual(output);
    expect(JSON.stringify(envelope).length).toBeLessThanOrEqual(TASK_OUTPUT_ENVELOPE_BYTES);
    expect(JSON.stringify(envelope)).not.toContain(result.slice(0, 32));
    expect(rejection(() => buildRecord({ ...input, body: { ...output, native: { thread: "t".repeat(100_000) } } }))).toBe("too_large");
  });

  test("existing readers parse a top-level workspace before measurement, after it and once cleaned", () => {
    const data = {
      id: "thr_child", owner: "dev_target", branch: "bosun/thr_child", baseCommit: "a".repeat(40), pinned: false,
      cleanAt: null,
    };
    for (const patch of [{ state: "active" }, { state: "kept", bytes: 4096 }, { state: "cleaned", bytes: 0 }]) {
      const workspace: RecordBody = { item: "itm_workspace", kind: "workspace", status: "completed", ts: 1, data: { ...data, ...patch } };
      expect(parseRecordBody(workspace)).toEqual(workspace);
    }
  });

  test("blocked workspace cleanup is visible without a discard binding", () => {
    const workspace: RecordBody = { item: "itm_workspace", kind: "workspace", status: "completed", ts: 1, data: {
      id: "thr_child", owner: "dev_target", branch: "bosun/thr_child", baseCommit: "a".repeat(40), pinned: false,
      state: "kept", cleanAt: null, bytes: 4096, cleanupBlockers: ["changes", "stash"],
    } };
    expect(parseRecordBody(workspace)).toEqual(workspace);
    for (const patch of [{ cleanupBlockers: ["changes", "changes"] }, { cleanupBlockers: ["unknown"] },
      { cleanAt: 1 }, { discardBind: "forbidden" }, { state: "cleaned" }, { bytes: -1 }]) {
      expect(rejection(() => parseRecordBody({ ...workspace, data: { ...workspace.data, ...patch } }))).toBe("invalid");
    }
  });
});
