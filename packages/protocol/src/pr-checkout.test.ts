import { expect, test } from "bun:test";
import { parsePrCheckoutReply, parsePrCheckoutRequest } from "./pr-checkout.ts";
import { ProtocolError } from "./validate.ts";

const thread = "thr_" + "a".repeat(26);
const request = { op: "pr.checkout", thread, repo: "bosun-hq/bosun", number: 1,
  expectedHeadSha: "a".repeat(40), origin: "user", expiresAt: 1 } as const;
const common = { op: "command_result", replyTo: "cmd_1", at: 1,
  ckpt: { account: "acc_" + "a".repeat(26), seq: 1, hash: "A".repeat(43) } };
const unavailable = { ...common, outcome: "rejected", reason: "unavailable" };
const generic = { replyTo: common.replyTo, at: common.at, outcome: "rejected", reason: "unavailable" } as const;

test("PR checkout parses the base request or a literal signed opt-in", () => {
  expect(parsePrCheckoutRequest(request)).toMatchObject(request);
  expect(parsePrCheckoutRequest(request)).not.toHaveProperty("refusalDetails");
  expect(parsePrCheckoutRequest({ ...request, refusalDetails: true }).refusalDetails).toBe(true);
  for (const refusalDetails of [undefined, false, null, 1, "true", {}]) {
    expect(() => parsePrCheckoutRequest({ ...request, refusalDetails })).toThrow(ProtocolError);
  }
});

test.each(["partial_clone", "sparse_checkout", "git_filter", "unsupported_config"])(
  "PR checkout preserves %s only when the requester opted in",
  detail => {
    const legacy = parsePrCheckoutRequest(request);
    const optedIn = parsePrCheckoutRequest({ ...request, refusalDetails: true });
    expect(parsePrCheckoutReply(unavailable, thread, legacy.refusalDetails)).toEqual(generic);
    expect(() => parsePrCheckoutReply({ ...unavailable, detail }, thread, legacy.refusalDetails)).toThrow(ProtocolError);
    expect(parsePrCheckoutReply({ ...unavailable, detail }, thread, optedIn.refusalDetails)).toEqual({ ...generic, detail });
  },
);

test("PR checkout uses the generic refusal for an absent or future detail", () => {
  expect(parsePrCheckoutReply(unavailable, thread, true)).toEqual(generic);
  expect(parsePrCheckoutReply({ ...unavailable, detail: "future_config" }, thread, true)).toEqual(generic);
  expect(() => parsePrCheckoutReply({ ...unavailable, detail: "future_config" }, thread)).toThrow(ProtocolError);
});

test("PR checkout rejects malformed details and other extra rejection fields", () => {
  for (const detail of [undefined, null, 4, [], {}, "", "a".repeat(33), "remote.origin.promisor", "/tmp/git", "git_filter\n"]) {
    expect(() => parsePrCheckoutReply({ ...unavailable, detail }, thread, true)).toThrow(ProtocolError);
  }
  expect(() => parsePrCheckoutReply({ ...unavailable, detail: "git_filter", thread }, thread, true)).toThrow(ProtocolError);
});

test("PR checkout allows detail only on an unavailable rejection", () => {
  const accepted = { ...common, outcome: "accepted", disposition: "applied", thread,
    prCheckout: { repo: "bosun-hq/bosun", number: 1, headSha: "a".repeat(40) } };
  const indeterminate = { ...common, outcome: "indeterminate", reason: "delivery_unknown", thread };
  const conflict = { ...common, outcome: "rejected", reason: "conflict" };
  for (const reply of [accepted, indeterminate, conflict]) {
    expect(parsePrCheckoutReply(reply, thread, true)).toMatchObject({ outcome: reply.outcome });
    expect(() => parsePrCheckoutReply({ ...reply, detail: "partial_clone" }, thread, true)).toThrow(ProtocolError);
  }
});
