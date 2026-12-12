import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { buildDiscovery, buildGrant, committedAccountKey, DeviceList, Keyring, openDiscovery, type DiscoveryEnvelope } from "@bosun/identity";
import { account, ACCOUNT_KEY, ACTIVE, AT, fixtureEntries, mini, phone } from "../../packages/identity/src/fixture.ts";
import { MachineIdentity } from "../../apps/bosund/src/identity.ts";
import { InventoryPublisher, type DiscoveryInventory } from "../../apps/bosund/src/inventory/discovery.ts";
import type { RuntimeInventory } from "../../apps/bosund/src/inventory/types.ts";
import { MachineDirectory } from "../../apps/client/src/data/machine-directory.ts";
import { installedRuntimes, runtimeCatalogs } from "../../apps/client/src/models.ts";

test("signed first-scan publications expose usable CLIs immediately, then clear pending even when the last rows are unchanged", async () => {
  const db = new Database(":memory:");
  try {
    const identity = new MachineIdentity(mini, account.account, db);
    identity.extendList(fixtureEntries().entries.slice(0, ACTIVE));
    const accountKeys = new Keyring(account.account);
    accountKeys.add(ACCOUNT_KEY);
    const directory = new MachineDirectory();
    directory.sync({ key: ACCOUNT_KEY.key, machines: [mini.device] });
    directory.welcome([mini.device]);
    const rows: RuntimeInventory[] = [];
    const inventory: DiscoveryInventory = {
      async refreshRuntimes(_skipQuota, onAvailable) {
        for (const id of ["claude", "codex"] as const) {
          rows.push({ id, name: id, installed: true, path: null, version: null, login: "logged_in", accounts: [],
            health: { ok: true, checkedAt: AT, failure: null } });
          onAvailable?.();
        }
        return rows;
      },
      inventory: () => rows, rateLimits: () => [], quotaSink: () => () => {}, accountFor: () => "unknown",
    };
    const sent: DiscoveryEnvelope[] = [];
    const publisher = new InventoryPublisher({
      name: "Mac mini", allowLegacyAccountKey: true, publishInitialRuntimes: true, inventory,
      machineSettings: () => ({ daemonVersion: "1", labelRevision: 0, registeredProjects: 0,
        runtimePreferences: { revision: 1, disabled: ["codex"] } }),
    }, identity, db, envelope => { sent.push(envelope); return true; }, () => AT + 10);
    publisher.acceptGrant(buildGrant(committedAccountKey(account.account, ACCOUNT_KEY),
      { id: mini.device, box: mini.box.publicKey }, phone, identity.list));
    await publisher.refresh(() => publisher.publish());
    publisher.publish();
    expect(sent).toHaveLength(3);
    const receive = (envelope: DiscoveryEnvelope) => {
      const discovery = openDiscovery(envelope, { list: identity.list, accountKeys });
      directory.apply(discovery);
      return directory.machines()[0]!;
    };
    const early = receive(sent[0]!);
    expect(early.runtimeScanPending).toBe(true);
    expect(early.installedRuntimes?.map(row => row.id)).toEqual(["claude"]);
    expect(runtimeCatalogs(early, installedRuntimes(early), true)).toMatchObject([
      { runtime: "Claude Code", disabled: false, defaultSwitchVerified: true },
    ]);
    const pending = receive(sent[1]!);
    expect(pending.runtimeScanPending).toBe(true);
    expect(pending.installedRuntimes?.map(row => row.id)).toEqual(["claude", "codex"]);
    const complete = receive(sent[2]!);
    expect(complete).not.toHaveProperty("runtimeScanPending");
    expect(complete.installedRuntimes).toEqual(pending.installedRuntimes);
    expect(installedRuntimes(complete)).toEqual(["Claude Code"]);
    expect(receive(sent[0]!)).toEqual(complete);
  } finally { db.close(); }
});

test("only literal true from a machine identifies an incomplete scan", () => {
  const list = DeviceList.verify(fixtureEntries().entries.slice(0, ACTIVE), { account: account.account });
  const accountKeys = new Keyring(account.account);
  accountKeys.add(ACCOUNT_KEY);
  for (const [author, flag] of [[phone, true], [mini, "true"], [mini, false], [mini, 1]] as const) {
    const extra: Record<string, unknown> = { runtimeScanPending: flag };
    const envelope = buildDiscovery({ account: account.account, author, seq: 1, accountKey: ACCOUNT_KEY,
      inventory: { name: "fixture", at: AT, ...extra } });
    expect(openDiscovery(envelope, { list, accountKeys }).inventory).not.toHaveProperty("runtimeScanPending");
  }
});
