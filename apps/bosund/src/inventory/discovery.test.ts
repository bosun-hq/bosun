// What other devices and `list_targets` read of the two sign-in probes, through a published and reopened inventory.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  accountKey, addEntry, buildDiscovery, buildGrant, committedAccountKey, createAccount, createDevice, deviceSigner,
  genesisEntry, joinRequest, Keyring, openDiscovery, type DiscoveryEnvelope,
} from "@bosun/identity";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MachineIdentity } from "../identity.ts";
import { InventoryPublisher, type DiscoveryInventory } from "./discovery.ts";
import { InventoryService } from "./index.ts";
import type { CodexAccountReader, ProbeOptions } from "./runtimes-probe.ts";

const now = 1_796_074_800_000;

/** Probes a fixture home with fake CLIs, publishes the inventory and returns it with the writer's own targets. `peer` is
 * the runtime list another machine of the account published, read by this writer's `list_targets` as well. */
async function published(probe: (root: string, home: string) => Partial<ProbeOptions>,
  peer?: { id: string; [key: string]: unknown }[]) {
  const root = mkdtempSync(join(tmpdir(), "bosun-signin-discovery-"));
  const bin = join(root, "bin");
  const home = join(root, "home");
  mkdirSync(bin);
  mkdirSync(home);
  for (const name of ["claude", "codex"]) {
    writeFileSync(join(bin, name), `#!/bin/sh\n[ "$1" = "--version" ] && echo "${name} 2.0.0"\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const { keys } = createAccount();
  const machine = createDevice("machine");
  const client = createDevice("client");
  const other = createDevice("machine");
  const db = new Database(":memory:");
  const identity = new MachineIdentity(machine, keys.account, db);
  identity.list.append(genesisEntry(keys, joinRequest(client, keys.account), now - 100));
  identity.list.append(addEntry(identity.list, deviceSigner(client), joinRequest(machine, keys.account), now - 50));
  identity.list.append(addEntry(identity.list, deviceSigner(client), joinRequest(other, keys.account), now - 40));
  const key = accountKey({ list: identity.list, author: client, at: now });
  identity.list.append(key.entry);
  const material = committedAccountKey(keys.account, key.material);
  const keyring = new Keyring(keys.account);
  keyring.add(material);
  const service = new InventoryService({
    paths: null, env: { PATH: bin, HOME: home }, now: () => now,
    probe: { extraDirs: [], extraCandidates: {}, now: () => now, skipQuota: true,
      readClaudeModels: async () => undefined, ...probe(root, home) },
  });
  const inventory: DiscoveryInventory = {
    refreshRuntimes: () => service.refreshRuntimes(true), inventory: () => service.inventory(),
    rateLimits: () => [], quotaSink: () => () => {}, accountFor: runtime => service.accountFor(runtime),
  };
  const envelopes: DiscoveryEnvelope[] = [];
  const publisher = new InventoryPublisher({ name: "sign-in fixture", allowLegacyAccountKey: true, inventory }, identity, db,
    envelope => { envelopes.push(envelope); return true; }, () => now);
  try {
    publisher.acceptGrant(buildGrant(material, { id: machine.device, box: machine.box.publicKey }, client, identity.list));
    await publisher.refresh();
    publisher.publish();
    if (peer) publisher.acceptDiscovery(buildDiscovery({ account: identity.list.account, author: other, seq: 1,
      accountKey: material, inventory: { name: "peer", at: now, projects: [], runtimes: peer } }));
    const body = openDiscovery(envelopes.at(-1), { list: identity.list, accountKeys: keyring }).inventory;
    const targets = publisher.taskTargets();
    const loggedIn = (device: string) => (id: string) =>
      targets.find(entry => entry.device === device)?.runtimes.find(entry => entry.id === id)?.loggedIn;
    return {
      row: (id: string) => (body.runtimes as { id: string; login: string; accountCount: number | null }[])
        .find(entry => entry.id === id),
      loggedIn: loggedIn(machine.device), peerLoggedIn: loggedIn(other.device),
    };
  } finally {
    service.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

const codexAccount = (type: string): CodexAccountReader => async () => ({
  account: { account: { type }, userId: "user-fixture", workspaceRouting: { chatgptAccountId: "acct-fixture" } },
  rateLimits: null,
});

test("a Codex API-key login is published as unknown, and list_targets reports it as not signed in", async () => {
  const apiKey = await published(() => ({ readCodexAccount: codexAccount("apiKey") }));
  expect(apiKey.row("codex")).toMatchObject({ login: "unknown", accountCount: null });
  expect(apiKey.row("codex")).toHaveProperty("apiKeyAuth", true);
  expect(apiKey.loggedIn("codex")).toBe(false);
  const chatgpt = await published(() => ({ readCodexAccount: codexAccount("chatgpt") }));
  expect(chatgpt.row("codex")).toMatchObject({ login: "logged_in" });
  expect(chatgpt.row("codex")).not.toHaveProperty("apiKeyAuth");
  expect(chatgpt.loggedIn("codex")).toBe(true);
  const unavailable = await published(() => ({ readCodexAccount: async () => { throw new Error("unreachable"); } }));
  expect(unavailable.row("codex")).toMatchObject({ login: "unknown" });
  expect(unavailable.row("codex")).not.toHaveProperty("apiKeyAuth");
});

test("a Claude account in another home than the launch's is published as unknown, with no account", async () => {
  const account = JSON.stringify({ oauthAccount: { accountUuid: "uuid-home", emailAddress: "someone@example.com" } });
  const result = await published((root, home) => {
    writeFileSync(join(home, ".claude.json"), account);
    mkdirSync(join(root, "policy"));
    return { readCodexAccount: codexAccount("chatgpt"), claudeLaunchPolicy: { configDir: join(root, "policy") } };
  });
  expect(result.row("claude")).toMatchObject({ login: "unknown", accountCount: null });
  expect(result.loggedIn("claude")).toBe(false);
});

test("list_targets still honours the legacy loggedIn flag an older writer published without a login field", async () => {
  const result = await published(() => ({ readCodexAccount: codexAccount("apiKey") }), [
    { id: "claude", loggedIn: true }, { id: "codex", login: "unknown" }, { id: "dsh", loggedIn: false },
  ]);
  expect(result.peerLoggedIn("claude")).toBe(true);
  expect(result.peerLoggedIn("codex")).toBe(false);
  expect(result.peerLoggedIn("dsh")).toBe(false);
});
