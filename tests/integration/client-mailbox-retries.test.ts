import { expect, test } from "bun:test";
import type { CommandEnvelope } from "@bosun/protocol";
import { MailboxRetries } from "../../apps/client/src/commands/mailbox-retries";

const envelope = (id: string, to = "machine", ct = "sealed"): CommandEnvelope =>
  ({ v: 0, t: "cmd", from: "client", nonce: "nonce", ct, sig: "signature", to, id });

test("bounds mailbox retry entries per recipient and by sealed envelope bytes", () => {
  const retries = new MailboxRetries(() => true);
  const deadline = Date.now() + 60_000;
  for (let n = 0; n < 32; n++) expect(retries.add(envelope(String(n)), deadline)).toBe(true);
  expect(retries.add(envelope("full"), deadline)).toBe(false);
  retries.release("1");
  expect(retries.add(envelope("after"), deadline)).toBe(true);
  expect(retries.add(envelope("too-large", "other", "x".repeat(4 * 1024 * 1024)), deadline)).toBe(false);
  expect(retries.refuse("after", "other")).toBe(false);
  expect(retries.refuse("after", "machine")).toBe(true);
  expect(retries.refused("after")).toBe(true);
  retries.release("after");
  expect(retries.refused("after")).toBe(false);
});
