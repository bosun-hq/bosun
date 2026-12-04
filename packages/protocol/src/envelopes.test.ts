import { expect, test } from "bun:test";
import { envelopeBytes, MAX_ENVELOPE_BYTES, parseCommandResult, ProtocolError, resultCommandId, resultReason, userMessageItemId } from "./index.ts";

const code = (fn: () => unknown) => {
  try { fn(); } catch (e) { return e instanceof ProtocolError ? e.code : String(e); }
  return "ok";
};
// Independently computed with Python hashlib + base64.b32encode.
const DERIVED = { msg: "msg_ukrrca2axrefbfmcjgs5lgnvdh", res: "res_t4hqw3ppjcrcgx66vyrqqioh7b" };

test("derived ids are fixed width and domain separated over {from, to, id}", () => {
  const ref = { from: "dev_client", to: "dev_machine", id: "cmd_1" };
  const msg = userMessageItemId(ref);
  const res = resultCommandId(ref);
  expect(msg).toBe(DERIVED.msg);
  expect(res).toBe(DERIVED.res);
  expect(userMessageItemId({ ...ref, from: "dev_other" })).not.toBe(msg);
  expect(userMessageItemId({ ...ref, to: "dev_other" })).not.toBe(msg);
  expect(userMessageItemId({ ...ref, id: "x".repeat(128) })).toMatch(/^msg_[a-z2-7]{26}$/);
});

test("command results: accepted with a disposition, rejected/indeterminate with a bounded reason", () => {
  expect(parseCommandResult({ op: "command_result", replyTo: "cmd_1", outcome: "accepted", disposition: "queued", item: "msg_x", at: 1 }))
    .toEqual({ op: "command_result", replyTo: "cmd_1", outcome: "accepted", disposition: "queued", item: "msg_x", at: 1 });
  expect(parseCommandResult({ op: "command_result", replyTo: "cmd_1", outcome: "rejected", reason: "stale_run", at: 1 }).reason).toBe("stale_run");
  expect(code(() => parseCommandResult({ op: "command_result", replyTo: "cmd_1", outcome: "rejected", reason: "made up", at: 1 }))).toBe("invalid");
  expect(code(() => parseCommandResult({ op: "command_result", replyTo: "cmd_1", outcome: "accepted", at: 1 }))).toBe("invalid");
  expect(resultReason("weird")).toBe("internal_error");
  expect(resultReason("fork")).toBe("fork");
});

test("envelope size is measured on the compact UTF-8 wire text", () => {
  expect(MAX_ENVELOPE_BYTES).toBe(1024 * 1024);
  expect(envelopeBytes({ a: "é" })).toBe(10);
});
