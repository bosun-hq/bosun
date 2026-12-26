import { expect, test } from "bun:test";
import { b64u } from "./b64.ts";
import cases from "./relay-auth.cases.json";
import { relayAuthDigest, type RelayAuthMode } from "./relay-auth.ts";

// The Rust client reads the same file (`envelopes.rs`): what it signs is what the server checks.
test.each(cases)("the statement that proves a $mode is the same in every client", ({ mode, account, device, challenge, digest }) => {
  expect(b64u(relayAuthDigest(account, device, challenge, mode as RelayAuthMode))).toBe(digest);
});
