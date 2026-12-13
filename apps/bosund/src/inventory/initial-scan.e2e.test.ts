import { expect, test } from "bun:test";
import { Keyring, openDiscovery, readRuntimeSummaries } from "@bosun/identity";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, until } from "../testing/e2e.ts";
import type { DiscoveryInventory } from "./discovery.ts";
import type { RuntimeInventory } from "./types.ts";

test("local discovery completes before CLI usage, but only after all runtime checks", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const finishScan = Promise.withResolvers<void>();
  const cli = join(f.dir, "opencode");
  const release = join(f.dir, "release");
  const started = join(f.dir, "started");
  try {
    writeFileSync(cli, `#!/bin/sh
set -eu
dir=$(dirname "$0")
[ "$*" = "stats --days 0 --json" ]
touch "$dir/started"
while [ -d "$dir" ] && [ ! -e "$dir/release" ]; do sleep 0.05; done
echo '{"tokens":{"input":321}}'
`);
    chmodSync(cli, 0o700);
    const rows: RuntimeInventory[] = [];
    const inventory: DiscoveryInventory = {
      async refreshRuntimes(_skipQuota, onAvailable) {
        if (!rows.length) {
          rows.push({ id: "opencode", name: "OpenCode", installed: true, path: cli, version: "2.0.20",
            login: "logged_in", accounts: [], health: { ok: true, checkedAt: Date.now(), failure: null } });
          onAvailable?.();
          await finishScan.promise;
          rows.push({ id: "codex", name: "Codex", installed: true, path: null, version: null,
            login: "logged_out", accounts: [], health: { ok: true, checkedAt: Date.now(), failure: null } });
        }
        return rows;
      },
      inventory: () => rows, rateLimits: () => [], quotaSink: () => () => {}, accountFor: () => "unknown",
    };
    const keys = new Keyring(f.account);
    keys.add(f.accountMaterial);
    const latest = () => {
      const row = f.client.inbox.findLast(msg => msg.t === "disc" && msg.author === f.machine.device);
      return row && openDiscovery(row, { list: f.client.list, accountKeys: keys }).inventory;
    };
    const opencode = () => readRuntimeSummaries(latest()?.runtimes)?.find(row => row.id === "opencode");
    await f.bosund({ discovery: { name: "First scan", inventory, publishInitialRuntimes: true } });
    f.client.ws!.send(JSON.stringify({ v: 0, t: "discs", account: f.account }));
    await until(() => latest()?.runtimeScanPending === true, 3_000, "partial CLI inventory");
    expect(latest()?.runtimes?.map(row => row.id)).toEqual(["opencode"]);
    expect(existsSync(started)).toBe(false);
    finishScan.resolve();
    await until(() => existsSync(started), 3_000, "native usage started");
    await until(() => latest()?.runtimes?.length === 2 && !latest()?.runtimeScanPending, 3_000, "complete CLI inventory before usage");
    expect(latest()?.runtimes?.find(row => row.id === "codex")?.login).toBe("logged_out");
    expect(opencode()?.nativeUsage).toBeUndefined();
    expect(await f.client.call({ op: "runtime_refresh" })).toMatchObject({ outcome: "accepted" });
    writeFileSync(release, "");
    await until(() => opencode()?.nativeUsage?.[0]?.value === 321, 3_000, "usage published separately");
    expect(latest()?.runtimeScanPending).toBeUndefined();
    // A new login result must not pick up readings from the previous signed-in row.
    rows[0] = { ...rows[0]!, login: "logged_out" };
    expect(await f.client.call({ op: "runtime_refresh" })).toMatchObject({ outcome: "accepted" });
    await until(() => opencode()?.login === "logged_out", 3_000, "sign-out published");
    for (const msg of f.client.inbox) {
      if (msg.t !== "disc" || msg.author !== f.machine.device) continue;
      const row = openDiscovery(msg, { list: f.client.list, accountKeys: keys }).inventory.runtimes?.find(rt => rt.id === "opencode");
      if (row?.login === "logged_out") expect(row.nativeUsage).toBeUndefined();
    }
  } finally {
    finishScan.resolve();
    writeFileSync(release, "");
    await f.cleanup();
  }
});
