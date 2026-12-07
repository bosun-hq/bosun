import { expect, test } from "bun:test";
import type { RecordBody } from "../types.ts";
import { AcpPermissions, oneTimeChoices, type AcpPermissionHooks, type AcpTurn } from "./permission.ts";
import type { RpcId } from "./peer.ts";

const OPTIONS = [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }];

function harness(extra: Partial<AcpPermissionHooks<AcpTurn>> = {}) {
  const replies: { id: RpcId; result: object }[] = [];
  const records: RecordBody[] = [];
  let next = 0;
  let permissions!: AcpPermissions<AcpTurn>;
  const hooks: AcpPermissionHooks<AcpTurn> = {
    server: "test", displayName: "Test", notice: "test_permission_unavailable", runtimeGen: "gen",
    actionInput: ({ status: _status, ...tool }) => tool,
    isRecallCall: () => false,
    managedRules: () => undefined,
    choices: oneTimeChoices,
    reply: (id, result) => { replies.push({ id, result }); },
    record: (_turn, kind, status, data, item = `itm_${next++}`, ids = {}) => ({ item, kind, status, data, ts: 0, native: { provider: "test", thread: "t", ...ids } }),
    emit: record => { records.push(record); },
    newId: prefix => `${prefix}_${next++}`,
    now: () => 0,
    ...extra,
  };
  permissions = new AcpPermissions(hooks);
  const turn: AcpTurn = { tools: new Map([["c1", { name: "run", kind: "execute", rawInput: { command: "ls" } }]]) };
  const card = () => records.filter(record => record.kind === "approval_request" && record.status === "waiting").at(-1)!;
  const decide = (decision: "approve_once" | "decline" | "cancel") => permissions.resolve(turn, {
    request: String(card().data.request), bind: String(card().data.bind), decision, scope: "once", by: "device",
  });
  return { replies, records, turn, card, decide, get permissions() { return permissions; } };
}

test("a hook that cancels every open card while a decision is answered cannot reply to that request twice", () => {
  let h!: ReturnType<typeof harness>;
  h = harness({ answered: () => { h.permissions.cancelAll("quarantined", true); } });
  h.permissions.request(h.turn, 7, { toolCall: { toolCallId: "c1" }, options: OPTIONS });
  expect(h.decide("decline")).toEqual({ ok: true });
  expect(h.replies.filter(reply => reply.id === 7)).toEqual([{ id: 7, result: { outcome: { outcome: "selected", optionId: "deny" } } }]);
  expect(h.records.filter(record => record.kind === "approval_request").map(record => record.status)).toEqual(["waiting", "declined"]);
});

test("a hook that cancels every open card while cancelling them replies to each request once", () => {
  let h!: ReturnType<typeof harness>;
  h = harness({ answered: () => { h.permissions.cancelAll("quarantined", true); } });
  h.permissions.request(h.turn, 7, { toolCall: { toolCallId: "c1" }, options: OPTIONS });
  h.permissions.request(h.turn, 8, { toolCall: { toolCallId: "c1" }, options: OPTIONS });
  h.permissions.cancelAll("run_ended", true);
  expect(h.replies.map(reply => reply.id).sort()).toEqual([7, 8]);
});

test("the answered hook learns whether the reply was delivered", () => {
  const seen: [string, boolean][] = [];
  const h = harness({
    answered: (_tool, _id, outcome, _call, delivered) => { seen.push([outcome, delivered]); },
    reply: () => { throw new Error("gone"); },
  });
  h.permissions.request(h.turn, 7, { toolCall: { toolCallId: "c1" }, options: OPTIONS });
  h.permissions.cancelAll("runtime_restarted", false);
  h.permissions.request(h.turn, 8, { toolCall: { toolCallId: "c1" }, options: OPTIONS });
  expect(h.permissions.cancelAll("run_ended", true)).toBe(false);
  expect(seen).toEqual([["cancelled", false], ["cancelled", false]]);
});

test("an approval the runtime may no longer grant is answered cancelled instead", () => {
  const h = harness({ mayGrant: () => false, answered: () => {} });
  h.permissions.request(h.turn, 7, { toolCall: { toolCallId: "c1" }, options: OPTIONS });
  expect(h.decide("approve_once")).toMatchObject({ ok: false, code: "unknown_request" });
  expect(h.replies).toEqual([{ id: 7, result: { outcome: { outcome: "cancelled" } } }]);
  expect(h.records.at(-1)).toMatchObject({ status: "cancelled", data: { reason: "not_grantable" } });
});
