import { expect, test } from "bun:test";
import { Keyring, openDiscovery } from "@bosun/identity";
import { fixture, until } from "../testing/e2e.ts";
import type { DiscoveryInventory } from "./discovery.ts";
import type { LocalUsageHistory } from "./usage-summary.ts";
import type { RuntimeInventory } from "./types.ts";

for (const local of [true, false]) test(`historical usage is opt-in, local-only, and independent of delivery (local=${local})`, async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const gate = Promise.withResolvers<LocalUsageHistory>();
  const reads: string[][] = [];
  let scans = 0;
  const rows: RuntimeInventory[] = [{ id: "codex", name: "Codex", installed: true, path: null, version: null,
    login: "logged_in", accounts: [], health: { ok: true, checkedAt: Date.now(), failure: null } }];
  const inventory: DiscoveryInventory = {
    async refreshRuntimes() { return rows; },
    inventory: () => rows, rateLimits: () => [], quotaSink: () => () => {}, accountFor: () => "unknown",
    async refreshUsage() { scans++; return undefined; },
    async cachedUsage() { return undefined; },
    async importUsage(enabled) { reads.push([...enabled]); return gate.promise; },
  };
  const keys = new Keyring(f.account);
  keys.add(f.accountMaterial);
  const latest = () => {
    const row = f.client.inbox.findLast(msg => msg.t === "disc" && msg.author === f.machine.device);
    return row && openDiscovery(row, { list: f.client.list, accountKeys: keys }).inventory;
  };
  try {
    await f.bosund({ discovery: { name: "Test", inventory, allowUsageImport: local } });
    f.client.ws!.send(JSON.stringify({ v: 0, t: "discs", account: f.account }));
    await until(() => !!latest()?.runtimes?.length, 3000, "initial runtime inventory");
    expect(latest()?.usageImport).toBe(local ? "idle" : undefined);
    expect(await f.client.call({ op: "runtime_refresh" })).toMatchObject({ outcome: "accepted" });
    await f.client.call({ op: "quota_refresh" });
    expect(scans).toBe(0);
    expect(reads).toHaveLength(0);
    const command = { op: "usage_history_import", expiresAt: Date.now() + 30_000 };
    expect(await f.client.call({ ...command, expiresAt: Date.now() - 1000 })).toMatchObject({ reason: "expired" });
    expect(await f.client.call({ ...command, path: "/tmp" })).toMatchObject({ reason: "invalid" });
    expect(reads).toHaveLength(0);
    if (!local) {
      expect(await f.client.call(command)).toMatchObject({ outcome: "rejected" });
      expect(reads).toHaveLength(0);
      return;
    }
    expect(await f.client.call(command)).toMatchObject({ outcome: "accepted" });
    await until(() => latest()?.usageImport === "running", 3000, "background import started");
    expect(await f.client.call(command)).toMatchObject({ outcome: "accepted" });
    expect(reads).toEqual([["codex"]]);
    const thread = await f.createThread();
    expect(await f.client.call({ op: "send", thread, text: "hello", delivery: "new" })).toMatchObject({ outcome: "accepted" });
    expect(latest()?.usageImport).toBe("running");
    gate.resolve({ at: Date.now(), through: "2026-12-13", from: "2026-12-13", rows: [] });
    await until(() => latest()?.usageImport === "complete", 3000, "import published");
    expect(scans).toBe(0);
  } finally {
    gate.resolve({ at: Date.now(), through: "2026-12-13", from: "2026-12-13", rows: [] });
    await f.cleanup();
  }
});
