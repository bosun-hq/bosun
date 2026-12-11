// A replacement that ended before it was sent (protocol §8.8) as the client reads it: its card carries the text it was to
// send, marked as never sent, beside a retry and a reassign. The client accepts the reassign for that card only, never
// shows the text as context the child received, and offers nothing to stop or to carry. Pure TypeScript.
import { expect, test } from "bun:test";
import { commandDigest, retryActionDigest, type RecordBody, type RetryAction } from "@bosun/protocol";
import { taskItem } from "../../apps/client/src/data/record-view";
import { CARRY_NOT_SENT, carryBlocked, pausedFieldsOf, reassignConfirmation, reassignRows } from "../../apps/client/src/data/paused-actions";
import { subtaskRetryOf } from "../../apps/client/src/data/subtask-retry";
import type { Machine } from "../../apps/client/src/data/types";

const PARENT = "thr_abcdefghijklmnopqrstuvwxyz";
const TASK = "tsk_3";
const B = "tsk_3.a2";
const TEXT = "Run the unit tests in apps/client and report failures.";

const action: RetryAction = {
  v: 1, orchestrationVersion: 1, thread: PARENT, task: TASK, from: B, target: "dev_vm", project: "prj_pay", runtime: "codex",
  model: "gpt-5.4", modelSource: "sent", workspace: "shared", base: null, returns: null, text: commandDigest(TEXT),
  attachments: [], refs: [], dependencies: [], peers: [], includeResults: false,
};
const offer = { used: 1, limit: 3, mode: "auto_edit", action };

function card(data: Record<string, unknown> = {}, sent: Record<string, unknown> = { unsent: true }): RecordBody {
  return {
    item: TASK, kind: "task", run: "run_1", ts: 100, status: "cancelled",
    data: {
      task: TASK, attempt: B, state: "cancelled", target: { machine: "dev_vm", runtime: "codex", project: "prj_pay" }, title: TEXT,
      contextSent: { text: TEXT, refs: [], attachments: [], parentHistory: false, ...sent },
      retry: offer, reassign: offer, ...data,
    },
  };
}

const machine = (id: string, name: string): Machine => ({ id, name, online: true, pauseActions: true, taskOrchestrationV1: true,
  runtimes: ["codex", "claude"].map(runtime => ({ id: runtime, loggedIn: true, models: [{ id: "model-a", default: true }] })) }) as unknown as Machine;
const machines = [machine("dev_vm", "VM"), machine("dev_mini", "Mac mini")];
const projects = [
  { id: "prj_pay", machineId: "dev_vm", name: "pay", remote: "host/o/pay", branch: null },
  { id: "prj_mini", machineId: "dev_mini", name: "pay", remote: "host/o/pay", branch: null },
] as never;

test("a cancelled or expired replacement is offered both actions, checked against the text it was to send", () => {
  for (const state of ["cancelled", "not_started"]) {
    const body = card({ state });
    expect(subtaskRetryOf(body, PARENT)).toMatchObject({ used: 1, text: TEXT, digest: retryActionDigest(action) });
    expect(pausedFieldsOf(body, PARENT).reassign).toMatchObject({ used: 1, text: TEXT, unsent: true });
  }
});

test("without the marker the reassign stays for a paused or failed card only", () => {
  expect(pausedFieldsOf(card({}, {}), PARENT).reassign).toBeUndefined();
  expect(pausedFieldsOf(card({ state: "failed" }, {}), PARENT).reassign).toMatchObject({ used: 1 });
  expect(pausedFieldsOf(card({ state: "paused" }, {}), PARENT).reassign).toMatchObject({ used: 1 });
  // The marker does not widen it to a state that may have run.
  for (const state of ["done", "running", "failed"]) {
    expect([state, pausedFieldsOf(card({ state }), PARENT).reassign?.unsent]).toEqual([state, undefined]);
  }
  // A text that is not the one the action binds is not trusted either.
  expect(pausedFieldsOf(card({}, { unsent: true, text: "Something else" }), PARENT).reassign).toBeUndefined();
});

test("the card never says the context was taken along, and nothing can be carried or stopped", () => {
  expect(taskItem(card()).contextAvailable).toBeUndefined();
  expect(taskItem(card({}, {})).contextAvailable).toBe(true);
  const reassign = pausedFieldsOf(card(), PARENT).reassign!;
  const [row] = reassignRows(reassign, machines, projects).filter(candidate => !candidate.disabled);
  expect(row).toBeDefined();
  expect(carryBlocked(reassign, machines, row!)).toBe(CARRY_NOT_SENT);
  const lines = reassignConfirmation({ offer: reassign, row: row!, mode: "auto_edit", carry: false }).lines;
  expect(lines).toContain("将用掉 1 次重试（已用 1/3）。");
  expect(lines.join("")).not.toContain("原尝试会被停止");
  expect(lines.join("")).not.toContain("原机器确认停止");
  // A paused attempt still says both.
  const paused = pausedFieldsOf(card({ state: "paused" }, {}), PARENT).reassign!;
  expect(reassignConfirmation({ offer: paused, row: row!, mode: "auto_edit", carry: false }).lines.join(""))
    .toContain("原尝试会被停止");
  expect(carryBlocked(paused, machines, row!)).toBeUndefined();
});
