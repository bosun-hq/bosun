import { expect, test } from "bun:test";
import { canonicalBytes, sealBox, xchacha20poly1305Seal } from "@bosun/crypto";
import { b64u, CODEX_RESET_CREDIT_DETAILS, type RuntimeQuotaSnapshot } from "@bosun/protocol";
import { account, ACCOUNT_KEY, ACTIVE, AT, fixtureEntries, mac, mini, phone, vm } from "./fixture.ts";
import {
  buildCommand, buildDiscovery, DeviceList, deviceSigner, keyActiveEntry, keyCommit, keyEntry, Keyring, newKey,
  openCommand, openDiscovery, runtimeQuotaAccountAlias, runtimeQuotaWindowId,
} from "./index.ts";
import { randomBytes, sign, without } from "./wire.ts";

const localAccount = "acct_" + "a".repeat(26);
const alias = runtimeQuotaAccountAlias(ACCOUNT_KEY.secret, "codex", localAccount);
const quota = {
  v: 1,
  codex: {
    account: alias, observedAt: AT, plan: "pro", paidCredits: null, spendControlReached: null,
    ordinaryUsageAllowed: true, access: "ordinary", resetCreditCount: 2,
  },
  claude: {
    account: runtimeQuotaAccountAlias(ACCOUNT_KEY.secret, "claude", localAccount),
    observedAt: AT, plan: "max", extraUsage: null, windows: [{
      id: runtimeQuotaWindowId(ACCOUNT_KEY.secret, alias, "five_hour"),
      kind: "five_hour", scope: { kind: "account" }, remaining: 0.98, resetAt: AT + 1_000, blocked: false,
    }],
  },
} satisfies RuntimeQuotaSnapshot;

function listWithKey() {
  const list = DeviceList.verify(fixtureEntries().entries.slice(0, ACTIVE), { account: account.account });
  list.append(keyActiveEntry(list, deviceSigner(mac), ACCOUNT_KEY.key, AT + 10));
  const accountKeys = new Keyring(account.account);
  accountKeys.add(ACCOUNT_KEY);
  return { list, accountKeys };
}

test("quota inventory and capability are authenticated machine data under the active account key", () => {
  const { list, accountKeys } = listWithKey();
  const base = { name: "fixture", at: AT, usage: { v: 1, accounts: [] } };
  const inventory = { ...base, runtimeQuotaV1: true as const, runtimeQuota: quota };
  const input = { account: account.account, accountKey: ACCOUNT_KEY, seq: 1 };
  const machine = buildDiscovery({ ...input, author: mini, inventory });
  expect(Object.keys(machine).sort()).toEqual(["account", "author", "ct", "key", "nonce", "seq", "sig", "t", "v"]);
  expect(JSON.stringify(machine)).not.toContain(alias);
  expect(openDiscovery(machine, { list, accountKeys }).inventory).toEqual(inventory);

  const client = buildDiscovery({ ...input, author: mac, inventory });
  expect(openDiscovery(client, { list, accountKeys }).inventory).toEqual(base);
  const older = buildDiscovery({ ...input, author: mini, inventory: base });
  expect(openDiscovery(older, { list, accountKeys }).inventory).toEqual(base);

  const key = newKey(account.account, { key: "k2" });
  list.append(keyEntry(list, deviceSigner(mac), key.key, keyCommit(key.secret), AT + 11));
  list.append(keyActiveEntry(list, deviceSigner(mac), key.key, AT + 12));
  expect(openDiscovery(machine, { list, accountKeys }).inventory).toEqual(base);
  expect(runtimeQuotaAccountAlias(key.secret, "codex", localAccount)).not.toBe(alias);
});

test("an ambiguous quota capability or nested quota row cannot replace safe data", () => {
  const { list, accountKeys } = listWithKey();
  const nonce = randomBytes(24);
  const header = {
    v: 0 as const, t: "disc" as const, account: account.account, author: mini.device, seq: 1,
    key: ACCOUNT_KEY.key, nonce: b64u(nonce),
  };
  const codex = JSON.stringify(quota.codex);
  const claude = JSON.stringify(quota.claude).replace('"scope":{"kind":"account"}', '"scope":{"kind":"unresolved","kind":"account"}');
  const body = `{"name":"fixture","at":${AT},"runtimeQuotaV1":false,"runtimeQuota\\u00561":true,"runtimeQuota":{"v":1,"codex":${codex},"claude":${claude}}}`;
  const ct = xchacha20poly1305Seal(ACCOUNT_KEY.secret, nonce, new TextEncoder().encode(body), canonicalBytes(header));
  const envelope = { ...header, ct: b64u(ct), sig: b64u(sign(mini.sign.seed, header, ct)) };
  const opened = openDiscovery(envelope, { list, accountKeys }).inventory;
  expect(opened.runtimeQuota).toEqual({ v: 1, codex: quota.codex });
  expect(opened.runtimeQuotaV1).toBeUndefined();
});

test("only active signed clients can request private reset credits and successful replies are sensitive", () => {
  const { list } = listWithKey();
  const command = { op: CODEX_RESET_CREDIT_DETAILS, account: alias, expiresAt: AT + 60_000 };
  const input = { list, to: mini.device, id: "fixture", body: command };
  const client = buildCommand({ ...input, from: mac });
  expect(Object.keys(client).sort()).toEqual(["ct", "from", "id", "nonce", "sig", "t", "to", "v"]);
  expect(JSON.stringify(client)).not.toContain(alias);
  expect(openCommand(client, { list, me: mini }).body).toEqual({ ...command, ckpt: list.checkpoint() });
  const machine = buildCommand({ ...input, from: vm });
  expect(() => openCommand(machine, { list, me: mini })).toThrow(expect.objectContaining({ code: "not_client" }));

  const reply = { op: "command_result", replyTo: client.id, outcome: "accepted", disposition: "applied",
    at: AT, codexResetCredits: { account: alias, availableCount: 2, observedAt: AT, complete: false,
      earliestExpiryAt: null, credits: null } };
  const accepted = buildCommand({ list, from: mini, to: mac.device, id: "reply", body: reply });
  expect(openCommand(accepted, { list, me: mac }).body).toMatchObject(reply);
  expect(() => openCommand(accepted, { list, me: phone })).toThrow(expect.objectContaining({ code: "wrong_recipient" }));

  const header = without(accepted, "ct", "sig");
  const ct = sealBox(mac.box.publicKey, canonicalBytes(reply));
  const missing = { ...header, ct: b64u(ct), sig: b64u(sign(mini.sign.seed, header, ct)) };
  expect(() => openCommand(missing, { list, me: mac })).toThrow(expect.objectContaining({ code: "missing_checkpoint" }));
});
