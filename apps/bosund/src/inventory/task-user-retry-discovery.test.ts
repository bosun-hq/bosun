import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  accountKey, addEntry, buildGrant, committedAccountKey, createAccount, createDevice, deviceSigner,
  genesisEntry, joinRequest, Keyring, openDiscovery, type DiscoveryEnvelope,
} from "@bosun/identity";
import { MachineIdentity } from "../identity.ts";
import { InventoryPublisher, type DiscoveryInventory } from "./discovery.ts";
import type { RuntimeInventory } from "./types.ts";

const now = 1_796_074_800_000;

function runtime(id: RuntimeInventory["id"], models?: RuntimeInventory["models"]): RuntimeInventory {
  return { id, name: id, installed: true, path: null, version: null, login: "logged_in", accounts: [],
    health: { ok: true, checkedAt: now, failure: null }, ...(models && { models }) };
}

function publisherFixture(runtimes: RuntimeInventory[], retry: { enabled: boolean }, cleanup: { on: boolean } = { on: false }) {
  const { keys } = createAccount();
  const machine = createDevice("machine");
  const client = createDevice("client");
  const db = new Database(":memory:");
  const identity = new MachineIdentity(machine, keys.account, db);
  identity.list.append(genesisEntry(keys, joinRequest(client, keys.account), now - 100));
  identity.list.append(addEntry(identity.list, deviceSigner(client), joinRequest(machine, keys.account), now - 50));
  const key = accountKey({ list: identity.list, author: client, at: now });
  identity.list.append(key.entry);
  const material = committedAccountKey(keys.account, key.material);
  const keyring = new Keyring(keys.account);
  keyring.add(material);
  const inventory: DiscoveryInventory = { refreshRuntimes: async () => runtimes, inventory: () => runtimes, rateLimits: () => [],
    quotaSink: () => () => {}, accountFor: () => "unknown" };
  const envelopes: DiscoveryEnvelope[] = [];
  const publisher = new InventoryPublisher({ name: "retry fixture", allowLegacyAccountKey: true, inventory,
    taskUserRetry: () => retry.enabled, ...(cleanup.on && { workspaceCleanup: () => ({ after: "2h" as const, bytes: 0 }) }) },
    identity, db, envelope => { envelopes.push(envelope); return true; }, () => now);
  publisher.acceptGrant(buildGrant(material, { id: machine.device, box: machine.box.publicKey }, client, identity.list));
  return { db, publisher, envelopes, machine,
    open: () => openDiscovery(envelopes.at(-1), { list: identity.list, accountKeys: keyring }).inventory };
}

test("a parent writer that applies user retries publishes the flag, and a change republishes", async () => {
  const retry = { enabled: true };
  const fixture = publisherFixture([runtime("claude")], retry);
  try {
    await fixture.publisher.refresh();
    fixture.publisher.publish();
    expect(fixture.open().taskUserRetry).toBe(true);
    const published = fixture.envelopes.length;
    fixture.publisher.publish();
    expect(fixture.envelopes).toHaveLength(published);
    retry.enabled = false;
    fixture.publisher.publish();
    expect(fixture.envelopes).toHaveLength(published + 1);
    expect(fixture.open()).not.toHaveProperty("taskUserRetry");
  } finally { fixture.db.close(); }
});

test("task targets carry each runtime's single published default model, and only from a structured catalog", async () => {
  const fixture = publisherFixture([
    runtime("claude", [{ id: "default", label: "Default", default: true }, { id: "opus", label: "Opus" }]),
    runtime("codex", [{ id: "gpt-a", label: "A" }, { id: "gpt-b", label: "B" }]),
    runtime("dsh"),
  ], { enabled: true });
  try {
    await fixture.publisher.refresh();
    const [local] = fixture.publisher.taskTargets();
    expect(local).toMatchObject({ device: fixture.machine.device, defaultModels: { claude: "default" } });
    expect(local!.defaultModels).not.toHaveProperty("codex");
    expect(local!.defaultModels).not.toHaveProperty("dsh");
    expect(local!.runtimes.find(entry => entry.id === "claude")?.models).toEqual(["default", "opus"]);
  } finally { fixture.db.close(); }
});

test("a writer with isolated workspaces advertises attaching to one, on its own entry and in task targets", async () => {
  for (const on of [true, false]) {
    const fixture = publisherFixture([runtime("claude")], { enabled: false }, { on });
    try {
      await fixture.publisher.refresh();
      fixture.publisher.publish();
      const [target] = fixture.publisher.taskTargets();
      for (const entry of [fixture.open(), target!]) {
        expect(entry.worktreeWorkspace).toBe(on ? true : undefined);
        expect(entry.workspaceAttach).toBe(on ? true : undefined);
      }
      const published = fixture.envelopes.length;
      fixture.publisher.publish();
      expect(fixture.envelopes).toHaveLength(published);
    } finally { fixture.db.close(); }
  }
});
