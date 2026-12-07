import { expect, test } from "bun:test";
import { computeBind, type BindInput } from "../bind.ts";
import type { RecordBody } from "../types.ts";
import { errorCodes, promptError, stopOutcome, stopReasons, type AcpOutcomeProfile } from "./outcome.ts";
import { AcpPermissions, oneTimeChoices, type AcpTurn } from "./permission.ts";
import { AcpRpcError, type RpcId } from "./peer.ts";

const other: AcpOutcomeProfile = { displayName: "Other", http429UsageLimit: false };

function permissions() {
  const records: RecordBody[] = [];
  const replies: [RpcId, object][] = [];
  let ids = 0;
  const turn: AcpTurn & { id: string } = { id: "run", tools: new Map() };
  const unit = new AcpPermissions<typeof turn>({
    server: "other", displayName: "Other", notice: "other_permission_unavailable", runtimeGen: "gen",
    actionInput: ({ status, ...tool }) => tool,
    isRecallCall: fields => fields.title === "recall",
    managedRules: () => undefined,
    choices: oneTimeChoices,
    reply: (id, result) => replies.push([id, result]),
    record: (run, kind, status, data, item = `itm_${++ids}`, native = {}) =>
      ({ item, kind, status, data, run: run.id, ts: 1, native: { provider: "other", thread: "native", ...native } }),
    emit: record => records.push(record),
    newId: prefix => `${prefix}_${++ids}`,
    now: () => 2,
  });
  return { unit, turn, records, replies };
}

test("a second runtime's permission cards carry its own server and name and bind its own action fields", () => {
  const { unit, turn, records, replies } = permissions();
  unit.toolCall(turn, "t", { sessionUpdate: "tool_call", toolCallId: "t", status: "pending", rawInput: { path: "/a" } });
  unit.request(turn, 7, { toolCall: { toolCallId: "t" }, options: [{ kind: "reject_once", optionId: "no" }] });
  const card = records.at(-1)!;
  expect(card).toMatchObject({ kind: "approval_request", status: "waiting", native: { provider: "other", item: "t", requestId: 7 } });
  expect(card.data.action).toEqual({ server: "other", name: "Other tool", input: { toolCallId: "t", rawInput: { path: "/a" } } });
  expect(card.data.choices).toEqual(["decline", "cancel"]);
  expect(card.data.bind).toBe(computeBind(card.data as unknown as BindInput));

  // A field outside the bound action leaves the card alone; a change to the input replaces it.
  unit.toolCall(turn, "t", { sessionUpdate: "tool_call_update", toolCallId: "t", status: "in_progress" });
  expect(records).toHaveLength(1);
  unit.toolCall(turn, "t", { sessionUpdate: "tool_call_update", toolCallId: "t", rawInput: { path: "/b" } });
  expect(records.slice(1).map(record => [record.status, record.data.reason])).toEqual([["cancelled", "action_changed"], ["waiting", undefined]]);

  const replaced = records.at(-1)!;
  expect(unit.resolve(turn, { request: String(replaced.data.request), bind: String(replaced.data.bind), by: "dev", decision: "decline", scope: "once" }))
    .toEqual({ ok: true });
  expect(replies).toEqual([[7, { outcome: { outcome: "selected", optionId: "no" } }]]);
  expect(records.at(-1)).toMatchObject({ status: "declined", ts: 2 });
  expect(unit.cancelAll("run_ended", true)).toBe(true);
  expect(replies).toHaveLength(1);
});

test("a second runtime's unreviewable and recall requests are answered cancelled in its own words", () => {
  const { unit, turn, records, replies } = permissions();
  unit.request(turn, 1, { toolCall: { toolCallId: "t", rawInput: {} }, options: [{ kind: "allow_always", optionId: "always" }] });
  expect(records.at(-1)?.data).toEqual({
    level: "warning", code: "other_permission_unavailable", text: "Other did not provide a reviewable one-time permission request",
  });
  unit.request(turn, 2, { toolCall: { toolCallId: "r", title: "recall", rawInput: {} }, options: [{ kind: "allow_once", optionId: "y" }] });
  expect(records).toHaveLength(1);
  expect(replies).toEqual([[1, { outcome: { outcome: "cancelled" } }], [2, { outcome: { outcome: "cancelled" } }]]);
});

test("a second runtime's stop reasons and error codes name it, and its 429 need not be a usage limit", () => {
  expect(stopReasons(other).max_tokens[0]).toEqual({ status: "failed", failure: {
    class: "provider_error", retryable: false, message: "Other reached the output token limit" } });
  expect(errorCodes(other)[-32000][0]).toEqual({ kind: "failure", failure: {
    class: "runtime_unavailable", retryable: false, message: "Other requires sign-in" } });
  expect(stopOutcome(other, "cancelled", true)).toEqual({ status: "interrupted", failure: undefined, known: true });
  expect(stopOutcome(other, "future", false)).toEqual({ status: "failed", known: false, failure: {
    class: "unknown", retryable: false, message: "Other ended the turn for an unrecognized reason" } });

  const limited = new AcpRpcError({ code: -32603, message: "rate limited", data: { statusCode: 429 } }, 0, "Other");
  expect(limited.message).toBe("Other rejected ACP request");
  expect(promptError(other, limited, { unconfirmed: false })).toMatchObject({ kind: "rpc", failure: {
    class: "provider_error", retryable: true, message: "Other failed to complete the request" } });
  expect(promptError({ ...other, http429UsageLimit: true }, limited, { account: "acct", unconfirmed: false }))
    .toMatchObject({ kind: "usage_limit", failure: { class: "usage_limit", account: "acct" } });
  expect(promptError(other, new Error("closed"), { unconfirmed: false })).toEqual({ kind: "transport", failure: {
    class: "transport_error", retryable: true, message: "Other connection failed" } });
  expect(promptError(other, new AcpRpcError({ code: -32603, message: "x" }, 0, "Other"), { unconfirmed: true })).toMatchObject({
    kind: "rpc", failure: { class: "transport_error", retryable: false, message: "Other continue delivery could not be confirmed" } });
});
