// `worktreeBaseExact` in encrypted discovery (protocol §11.5).
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import {
  accountKey, addEntry, buildDiscovery, buildGrant, committedAccountKey, createAccount, createDevice, deviceSigner,
  genesisEntry, joinRequest, Keyring, openDiscovery, type DiscoveryEnvelope,
} from "@bosun/identity";
import type { WorkspaceCleanup } from "@bosun/protocol";
import { MachineIdentity } from "../identity.ts";
import { NATIVE_PROFILE_ENFORCEMENT, setProfileEnforcement } from "../profile-enforcement.ts";
import { InventoryPublisher, type DiscoveryInventory } from "./discovery.ts";

const now = 1_796_074_800_000;
afterEach(() => setProfileEnforcement(NATIVE_PROFILE_ENFORCEMENT));

function fixture(workspaces: { on: boolean }) {
  const { keys } = createAccount();
  const machine = createDevice("machine");
  const peer = createDevice("machine");
  const client = createDevice("client");
  const db = new Database(":memory:");
  const identity = new MachineIdentity(machine, keys.account, db);
  identity.list.append(genesisEntry(keys, joinRequest(client, keys.account), now - 100));
  for (const device of [machine, peer]) {
    identity.list.append(addEntry(identity.list, deviceSigner(client), joinRequest(device, keys.account), now - 50));
  }
  const key = accountKey({ list: identity.list, author: client, at: now });
  identity.list.append(key.entry);
  const material = committedAccountKey(keys.account, key.material);
  const keyring = new Keyring(keys.account);
  keyring.add(material);
  const inventory: DiscoveryInventory = { refreshRuntimes: async () => [], inventory: () => [], rateLimits: () => [],
    quotaSink: () => () => {}, accountFor: () => "unknown" };
  const envelopes: DiscoveryEnvelope[] = [];
  const publisher = new InventoryPublisher({ name: "exact fixture", allowLegacyAccountKey: true, inventory,
    // The daemon always answers; a publisher without workspaces gets nothing to publish.
    workspaceCleanup: () => (workspaces.on ? { after: "2h", bytes: 0 } : undefined) as WorkspaceCleanup }, identity, db,
  envelope => { envelopes.push(envelope); return true; }, () => now);
  publisher.acceptGrant(buildGrant(material, { id: machine.device, box: machine.box.publicKey }, client, identity.list));
  return { db, publisher, envelopes, peer, account: keys.account, material,
    open: () => openDiscovery(envelopes.at(-1), { list: identity.list, accountKeys: keyring }).inventory };
}

test("it is published only with worktreeWorkspace, only by a writer that enforces profiles, and a change republishes", async () => {
  const workspaces = { on: false };
  const f = fixture(workspaces);
  try {
    await f.publisher.refresh();
    f.publisher.publish();
    expect(f.open()).not.toHaveProperty("worktreeBaseExact");
    expect(f.open()).not.toHaveProperty("worktreeWorkspace");
    workspaces.on = true;
    f.publisher.publish();
    expect(f.open()).toMatchObject({ worktreeWorkspace: true, worktreeBaseExact: true });
    const published = f.envelopes.length;
    f.publisher.publish();
    expect(f.envelopes).toHaveLength(published);
    setProfileEnforcement(false);
    f.publisher.publish();
    expect(f.envelopes).toHaveLength(published + 1);
    expect(f.open()).toMatchObject({ worktreeWorkspace: true });
    expect(f.open()).not.toHaveProperty("worktreeBaseExact");
  } finally { f.db.close(); }
});

test("a target reads it as literal true only", async () => {
  const f = fixture({ on: true });
  try {
    await f.publisher.refresh();
    let seq = 0;
    for (const [value, expected] of [[true, true], ["true", undefined], [1, undefined], [undefined, undefined]] as const) {
      f.publisher.acceptDiscovery(buildDiscovery({ account: f.account, author: f.peer, seq: ++seq, accountKey: f.material,
        inventory: { name: "Peer", at: now, worktreeWorkspace: true, ...(value !== undefined && { worktreeBaseExact: value }) } }));
      const target = f.publisher.taskTargets().find(entry => entry.device === f.peer.device)!;
      expect([value, target.worktreeBaseExact]).toEqual([value, expected]);
    }
  } finally { f.db.close(); }
});
