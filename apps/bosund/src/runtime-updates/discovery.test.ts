// Where the update hints sit in discovery (protocol §11.5): attached last, dropped first, never at anything else's cost.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  accountKey, addEntry, buildGrant, committedAccountKey, createAccount, createDevice, type DiscoveryEnvelope, deviceSigner,
  genesisEntry, joinRequest, Keyring, openDiscovery, readRuntimeSummaries, type RuntimeUpdate,
} from "@bosun/identity";
import { envelopeBytes, MAX_CLAUDE_QUOTA_WINDOWS, MAX_ENVELOPE_BYTES, readMachineSettings, type RuntimeBillingSnapshot } from "@bosun/protocol";
import { MachineIdentity } from "../identity.ts";
import { type DiscoveryInventory, InventoryPublisher } from "../inventory/discovery.ts";
import type { NativeClaudeQuotaWindow } from "../inventory/runtime-quota-native.ts";
import { currentClaudeQuota } from "../inventory/runtime-quota-state.ts";
import type { RuntimeInventory } from "../inventory/types.ts";
import type { RuntimeUpdatePublication } from "./service.ts";

const NOW = 1_796_074_800_000;
const BUDGET = Math.floor((MAX_ENVELOPE_BYTES - 1024) * 3 / 4);
const account = "acct_bbbbbbbbbbbbbbbbbbbbbbbbbb";

const update: RuntimeUpdate = {
  v: 1, kind: "npm_global", source: "npm", channel: "latest", status: "newer", latest: "2.1.0", offer: "2.1.0",
  hint: "command", checkedAt: NOW,
};
const publication = (patch: Partial<RuntimeUpdatePublication> = {}): RuntimeUpdatePublication => ({
  checks: { v: 1, enabled: true, revision: 1, localOff: false }, updates: new Map([["claude", update], ["codex", update]]), ...patch,
});
const runtime = (id: "claude" | "codex"): RuntimeInventory => ({
  id, name: id, installed: true, path: `/opt/${id}`, version: "2.0.0", login: "logged_in", accounts: [], health: { ok: true } as RuntimeInventory["health"],
});
const billing: RuntimeBillingSnapshot = { v: 1, claude: { mode: "subscription", revision: 1, apiKeyAvailable: false } };

type ClaudeQuota = ReturnType<typeof currentClaudeQuota>;

function publisher(options: { host?: string; hints?: () => RuntimeUpdatePublication; quota?: ClaudeQuota }) {
  const { keys } = createAccount();
  const machine = createDevice("machine");
  const client = createDevice("client");
  const db = new Database(":memory:");
  const identity = new MachineIdentity(machine, keys.account, db);
  identity.list.append(genesisEntry(keys, joinRequest(client, keys.account), NOW - 100));
  identity.list.append(addEntry(identity.list, deviceSigner(client), joinRequest(machine, keys.account), NOW - 50));
  const key = accountKey({ list: identity.list, author: client, at: NOW });
  identity.list.append(key.entry);
  const material = committedAccountKey(keys.account, key.material);
  const keyring = new Keyring(keys.account);
  keyring.add(material);
  const envelopes: DiscoveryEnvelope[] = [];
  const inventory: DiscoveryInventory = {
    refreshRuntimes: async () => [], inventory: () => [runtime("claude"), runtime("codex")], rateLimits: () => [],
    quotaSink: () => () => {}, accountFor: () => account,
    ...(options.quota && { runtimeQuota: () => ({ claude: options.quota! }), readCodexResetCreditDetails: async () => null }),
  };
  let at = NOW;
  const instance = new InventoryPublisher({
    name: "updates fixture", allowLegacyAccountKey: true, inventory, ...(options.host && { sshHost: options.host }),
    runtimeBilling: () => billing, ...(options.hints && { runtimeUpdates: options.hints }),
  }, identity, db, envelope => { envelopes.push(envelope); return true; }, () => at);
  instance.acceptGrant(buildGrant(material, { id: machine.device, box: machine.box.publicKey }, client, identity.list));
  return {
    envelopes,
    async publish(force = false) {
      await instance.refresh();
      return instance.publish(force);
    },
    republish: () => instance.publish(false),
    advance: (ms: number) => { at += ms; },
    open: () => openDiscovery(envelopes.at(-1)!, { list: identity.list, accountKeys: keyring }).inventory,
    close: () => db.close(),
  };
}

async function published(options: Parameters<typeof publisher>[0]) {
  const fixture = publisher(options);
  try {
    await fixture.publish(true);
    const inventory = fixture.open();
    expect(envelopeBytes(fixture.envelopes.at(-1)!)).toBeLessThanOrEqual(MAX_ENVELOPE_BYTES);
    return inventory;
  } finally { fixture.close(); }
}

const hinted = (inventory: Awaited<ReturnType<typeof published>>) => inventory.runtimes!.filter(row => row.update !== undefined).length;

test("the objects are published, and the readers keep them", async () => {
  const inventory = await published({ hints: () => publication() });
  expect(inventory.runtimeUpdateChecks).toEqual({ v: 1, enabled: true, revision: 1, localOff: false });
  expect(readRuntimeSummaries(inventory.runtimes, inventory.at)!.map(row => row.update)).toEqual([update, update]);
  expect(readMachineSettings(inventory.machineSettings)).toBeUndefined();
});

test("an off switch is still published, with no row object", async () => {
  const off = publication({ checks: { v: 1, enabled: false, revision: 0, localOff: false }, updates: new Map() });
  const inventory = await published({ hints: () => off });
  expect(inventory.runtimeUpdateChecks).toEqual(off.checks);
  expect(hinted(inventory)).toBe(0);
});

test("a tight budget drops every row's object first, then the setting, and nothing else", async () => {
  const roomy = await published({ host: "h", hints: () => publication() });
  const size = envelopeBytes(roomy);
  const rows = roomy.runtimes!.map(({ update: _update, ...row }) => row);
  const withoutRows = envelopeBytes({ ...roomy, runtimes: rows });
  const padded = (length: number) => published({ host: "h".repeat(length), hints: () => publication() });

  const exact = await padded(BUDGET - size + 1);
  expect(hinted(exact)).toBe(2);
  const noRows = await padded(BUDGET - size + 2);
  expect(hinted(noRows)).toBe(0);
  expect(noRows.runtimeUpdateChecks).toBeDefined();
  expect(noRows.runtimeBilling).toEqual(billing);
  const neither = await padded(BUDGET - withoutRows + 2);
  expect(hinted(neither)).toBe(0);
  expect(neither.runtimeUpdateChecks).toBeUndefined();
  expect(neither.runtimeBilling).toEqual(billing);
  expect(neither.runtimes).toHaveLength(2);
});

test("the objects never take room from runtime quota in the final envelope", async () => {
  const windows = Array.from({ length: MAX_CLAUDE_QUOTA_WINDOWS }, (_, index): NativeClaudeQuotaWindow => ({
    id: `window-${index}`, kind: "weekly", scope: { kind: "family", family: "opus" }, remaining: 0.5, resetAt: null,
    blocked: true, observedAt: NOW - 500,
  }));
  const quota = currentClaudeQuota(account, undefined, windows, NOW)!;
  const probe = await published({ host: "h", quota });
  const { runtimeQuota: _quota, ...rest } = await published({ host: "h", hints: () => publication() });
  expect(probe.runtimeQuota?.claude).toBeDefined();
  // Room for the hints in the plaintext budget, and not for both them and the whole quota in the envelope.
  const host = "h".repeat(BUDGET - envelopeBytes(rest));
  const without = await published({ host, quota });
  const withHints = await published({ host, quota, hints: () => publication() });
  expect(without.runtimeQuota?.claude?.windows.length).toBeGreaterThan(0);
  // Account and window aliases are keyed per fixture; the number of windows that fit is what must not change.
  expect(withHints.runtimeQuota?.claude?.windows.length).toBe(without.runtimeQuota!.claude!.windows.length);
  expect(withHints.runtimeBilling).toEqual(billing);
  expect(hinted(withHints)).toBe(0);
});

test("a change in either object republishes", async () => {
  let current = publication({ updates: new Map() });
  const fixture = publisher({ hints: () => current });
  try {
    await fixture.publish(true);
    expect(fixture.republish()).toBeUndefined();
    fixture.advance(1);
    current = publication();
    expect(fixture.republish()).toBeDefined();
    expect(fixture.republish()).toBeUndefined();
    current = publication({ checks: { v: 1, enabled: true, revision: 3, localOff: false } });
    expect(fixture.republish()).toBeDefined();
  } finally { fixture.close(); }
});
