// §11.5 `threadFork`: published as a literal boolean while the build forks threads, and stripped from anything else.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  accountKey, addEntry, buildGrant, committedAccountKey, createAccount, createDevice, deviceSigner,
  genesisEntry, joinRequest, Keyring, openDiscovery, type DiscoveryEnvelope,
} from "@bosun/identity";
import { MachineIdentity } from "../identity.ts";
import { InventoryPublisher, type DiscoveryInventory } from "./discovery.ts";

const now = 1_796_074_800_000;

test("a writer that forks threads publishes the flag, a change republishes, and list_targets never carries it", async () => {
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
  const inventory: DiscoveryInventory = { refreshRuntimes: async () => [], inventory: () => [], rateLimits: () => [],
    quotaSink: () => () => {}, accountFor: () => "unknown" };
  const envelopes: DiscoveryEnvelope[] = [];
  let enabled = true;
  const publisher = new InventoryPublisher({ name: "fork fixture", allowLegacyAccountKey: true, inventory, threadFork: () => enabled },
    identity, db, envelope => { envelopes.push(envelope); return true; }, () => now);
  publisher.acceptGrant(buildGrant(material, { id: machine.device, box: machine.box.publicKey }, client, identity.list));
  const open = () => openDiscovery(envelopes.at(-1), { list: identity.list, accountKeys: keyring }).inventory;
  try {
    await publisher.refresh();
    publisher.publish();
    expect(open().threadFork).toBe(true);
    expect(publisher.taskTargets()[0]).not.toHaveProperty("threadFork");
    const published = envelopes.length;
    publisher.publish();
    expect(envelopes).toHaveLength(published);
    enabled = false;
    publisher.publish();
    expect(envelopes).toHaveLength(published + 1);
    expect(open()).not.toHaveProperty("threadFork");
  } finally { db.close(); }
});
