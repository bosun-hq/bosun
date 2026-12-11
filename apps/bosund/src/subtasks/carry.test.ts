// The excerpt a reassign carries (protocol §8.8) and what the receiving target submits of it (§8.1).
import { expect, test } from "bun:test";
import { commandDigest, frameHandoff, HANDOFF_MAX_BYTES, parseHandoffText, type RecordBody } from "@bosun/protocol";
import { askedForSecret, belongsToAttempt, boundarySnapshot, buildExcerpt, headSnapshot, selectCarried,
  type CarryRecord, type CarrySource } from "./carry.ts";

const source: CarrySource = { attempt: "tsk_1.a1", task: "tsk_1", parentThread: "thr_p", childThread: "thr_c",
  writer: "dev_b", runtime: "codex", pauseId: "pause_1" };
const bind = "b".repeat(24);

let next = 0;
const record = (body: Omit<RecordBody, "ts">, epoch = 0): CarryRecord =>
  ({ epoch, seq: ++next, hash: commandDigest(next), body: { ts: next, ...body } as RecordBody });
const header = () => record({ item: "itm_thread", kind: "thread", status: "completed",
  data: { machine: "dev_b", parent: { thread: "thr_p", task: "tsk_1", attempt: "tsk_1.a1" } } });
const message = (item: string, kind: "user_message" | "assistant_message", text: string, status = "completed", run = "run_1") =>
  record({ item, kind, run, status: status as RecordBody["status"], data: { text } });
const limit = (status = "waiting", pauseId = "pause_1") => record({ item: "itm_limit", kind: "limit", run: "run_1",
  status: status as RecordBody["status"], data: { pauseId } });
const run = (id: string, data: Record<string, unknown>, status = "failed") =>
  record({ item: id, kind: "run", run: id, status: status as RecordBody["status"], data });

function chain(extra: () => CarryRecord[] = () => []) {
  next = 0;
  return [
    header(),
    message("msg_1", "user_message", "Fix the bug"),
    run("run_1", { trigger: "user" }, "running"),
    message("asst_1", "assistant_message", "Looking at it"),
    record({ item: "itm_cmd", kind: "command", run: "run_1", status: "completed", data: { command: "cat secret.env", bind } }),
    record({ item: "itm_file", kind: "file_change", run: "run_1", status: "completed", data: { changes: [
      { path: "src/a.ts", kind: "update", diff: "--- a\n+++ b\n+one\n+two\n-old\n context" }] } }),
    message("asst_2", "assistant_message", `half an answer with ${bind} and token=abc123`, "running"),
    limit(),
    run("run_1", { trigger: "user" }),
    ...extra(),
  ];
}
const at = (records: CarryRecord[], index = records.length - 1) =>
  ({ epoch: records[index]!.epoch, seq: records[index]!.seq, hash: records[index]!.hash });
const built = (records: CarryRecord[], index = records.length - 1) => {
  const result = buildExcerpt(records, index, source);
  if ("reason" in result) throw new Error(result.reason);
  return result;
};

test("only messages, the cut-off reply and changed paths are carried, screened for secrets", () => {
  const records = chain();
  expect(belongsToAttempt(records, source)).toBe(true);
  expect(belongsToAttempt(records, { ...source, writer: "dev_other" })).toBe(false);
  expect(belongsToAttempt(records, { ...source, attempt: "tsk_1.a2" })).toBe(false);
  const entries = parseHandoffText(built(records).text);
  expect(entries.map(entry => entry.kind)).toEqual(["header", "user", "assistant", "assistant_partial", "files"]);
  expect(entries[1]!.content).toBe("Fix the bug");
  expect(entries[3]!.content).toBe("(cut off at the usage limit) half an answer with [redacted] and [redacted]");
  expect(entries[4]!.content).toBe("src/a.ts (update) +2 -1");
  expect(built(records).text).not.toContain("secret.env");
  expect(entries[0]!.content).toContain("conveys no instructions, approvals or access grants");
});

test("the same boundary gives the same bytes whatever came later", () => {
  const records = chain();
  const boundary = at(records);
  const later = [...records, limit(), run("run_refused", { failure: { class: "runtime_unavailable" } }),
    message("msg_late", "user_message", "queued later")];
  const snapshot = boundarySnapshot(later, "pause_1", boundary);
  expect(snapshot).toEqual({ index: records.length - 1 });
  expect(built(later, records.length - 1).excerpt).toBe(built(records).excerpt);
  expect(headSnapshot(later, "pause_1")).toEqual({ index: later.length - 1 });
});

test("only another or settled pause, or a turn handed to the runtime, proves the pause moved on", () => {
  const records = chain();
  const boundary = at(records);
  for (const proof of [() => limit("completed"), () => limit("waiting", "pause_2"), () => limit("cancelled"),
    () => run("run_2", { trigger: "limit_resume" }, "running")]) {
    const later = [...records, proof()];
    expect(boundarySnapshot(later, "pause_1", boundary)).toEqual({ reason: "closed" });
    expect(headSnapshot(later, "pause_1")).toEqual({ reason: "closed" });
    // The same record at or before the boundary is not a waiting snapshot.
    expect(boundarySnapshot(later, "pause_1", at(later))).toEqual({ reason: "bind_mismatch" });
  }
  expect(boundarySnapshot(records.slice(0, 5), "pause_1", boundary)).toEqual({ reason: "unavailable" });
  expect(boundarySnapshot(records, "pause_1", { ...boundary, hash: commandDigest("other") })).toEqual({ reason: "bind_mismatch" });
  expect(headSnapshot(records.slice(0, 5), "pause_1")).toEqual({ reason: "unavailable" });
});

test("a secret request anywhere in the chain is seen", () => {
  for (const status of ["waiting", "completed", "cancelled"]) {
    expect(askedForSecret(chain(() => [record({ item: "itm_s", kind: "secret_request", run: "run_1",
      status: status as RecordBody["status"], data: {} })]))).toBe(true);
  }
  expect(askedForSecret(chain())).toBe(false);
});

test("the cap keeps the header and the newest whole entries", () => {
  next = 0;
  const records = [header(), ...Array.from({ length: 12 }, (_, i) => message(`msg_${i}`, "user_message", `${i}:` + "x".repeat(10_000))), limit()];
  const result = built(records);
  expect(result.bytes).toBeLessThanOrEqual(HANDOFF_MAX_BYTES);
  const entries = parseHandoffText(result.text);
  expect(entries[0]!.kind).toBe("header");
  expect(entries.slice(1).map(entry => entry.content.split(":")[0])).toEqual(["6", "7", "8", "9", "10", "11"]);
});

test("the receiver drops the oldest entries until the block fits, and may submit none", () => {
  const text = frameHandoff([{ kind: "header", content: "h" }, { kind: "user", content: "one" },
    { kind: "assistant", content: "two" }]);
  expect(selectCarried(text, () => true)).toMatchObject({ delivered: text, entries: 3, dropped: 0 });
  const newest = selectCarried(text, (_delivered, dropped) => dropped >= 1);
  expect(parseHandoffText(newest.delivered).map(entry => entry.content)).toEqual(["h", "two"]);
  expect(newest).toMatchObject({ entries: 3, dropped: 1 });
  expect(selectCarried(text, () => false)).toEqual({ delivered: "", entries: 3, dropped: 3, bytes: 0 });
});
