import { expect, test } from "bun:test";
import { Keyring, openDiscovery, readRuntimeSummaries } from "@bosun/identity";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture, until } from "../testing/e2e.ts";
import type { DiscoveryInventory } from "./discovery.ts";
import { InventoryService } from "./index.ts";
import type { RuntimeInventory } from "./types.ts";

for (const failure of ["account", "version"] as const) test(`failed Codex ${failure} probe publishes a retryable status before recovering quota`, async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const recovered = Promise.withResolvers<void>();
  let reads = 0;
  let codexChecks = 0;
  let otherChecks = 0;
  const inventory = new InventoryService({
    paths: null, env: { HOME: f.dir, PATH: "" }, sources: {},
    probe: {
      extraDirs: [], extraCandidates: { codex: [process.execPath], claude: ["/bin/sh"] },
      run: async ([binary]) => {
        if (binary === "/bin/sh") otherChecks++;
        else if (++codexChecks === 1 && failure === "version") {
          return { exitCode: 1, timedOut: true, stdout: "", stderr: "" };
        }
        return { exitCode: 0, timedOut: false, stdout: "0.172.0", stderr: "" };
      },
      readCodexAccount: async (_binary, _env, _deadline, mode) => {
        if (mode === "inventory") {
          if (++reads === 1 && failure === "account") throw new Error("app-server unavailable");
          await recovered.promise;
        }
        return {
          account: { account: { type: "chatgpt", planType: "pro" }, userId: "fixture", workspaceRouting: { chatgptAccountId: "test" } },
          rateLimits: { accountId: "test", rateLimits: { limitId: "codex",
            primary: { usedPercent: 22, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 86400 } } },
        };
      },
    },
  });
  const keys = new Keyring(f.account);
  keys.add(f.accountMaterial);
  const latest = () => {
    const row = f.client.inbox.findLast(msg => msg.t === "disc" && msg.author === f.machine.device);
    return row && openDiscovery(row, { list: f.client.list, accountKeys: keys }).inventory;
  };
  const codex = () => readRuntimeSummaries(latest()?.runtimes)?.find(rt => rt.id === "codex");
  try {
    await f.bosund({ discovery: { name: "Transport retry", inventory, publishInitialRuntimes: true } });
    f.client.ws!.send(JSON.stringify({ v: 0, t: "discs", account: f.account }));
    await until(() => codexChecks === 2 && !latest()?.runtimeScanPending && codex()?.login === "unknown", 4000, "first scan");
    expect(codex()?.loginProbeFailed).toBeTrue();
    expect(latest()?.runtimes?.some(rt => rt.id === "claude")).toBeTrue();
    expect(inventory.accountFor("codex")).toBe("unknown");
    expect(await inventory.retryCodexInventory(() => true)).toBeFalse();
    recovered.resolve();
    await until(() => !!codex()?.limits.some(limit => limit.remaining === 0.78), 4000, "recovered weekly quota");
    expect(codex()?.login).toBe("logged_in");
    expect(codex()?.loginProbeFailed).toBeUndefined();
    expect(otherChecks).toBe(1);
    expect(codexChecks).toBe(2);
    expect(reads).toBe(failure === "account" ? 2 : 1);
  } finally {
    recovered.resolve();
    await f.cleanup();
    inventory.close();
  }
});

test("local discovery completes before CLI usage, but only after all runtime checks", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const finishScan = Promise.withResolvers<void>();
  const cli = join(f.dir, "agy");
  const release = join(f.dir, "release");
  const started = join(f.dir, "started");
  try {
    writeFileSync(cli, `#!/bin/sh
set -eu
dir=$(dirname "$0")
[ "$*" = "usage --json" ]
[ "$AGY_CLI_DISABLE_AUTO_UPDATE" = "true" ]
touch "$dir/started"
while [ -d "$dir" ] && [ ! -e "$dir/release" ]; do sleep 0.05; done
echo '{"status":"SUCCESS","num_turns":0,"usage":{"input_tokens":0,"output_tokens":0,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":0},"command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-5h","window":"5h","remaining_fraction":0.82,"reset_time":"2026-12-20T17:00:00Z"}]}]}}}'
`);
    chmodSync(cli, 0o700);
    const rows: RuntimeInventory[] = [];
    const inventory: DiscoveryInventory = {
      async refreshRuntimes(_skipQuota, onAvailable) {
        if (!rows.length) {
          rows.push({ id: "agy", name: "Antigravity", installed: true, path: cli, version: "1.5.25",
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
    const agy = () => readRuntimeSummaries(latest()?.runtimes)?.find(row => row.id === "agy");
    await f.bosund({ discovery: { name: "First scan", inventory, publishInitialRuntimes: true } });
    f.client.ws!.send(JSON.stringify({ v: 0, t: "discs", account: f.account }));
    await until(() => latest()?.runtimeScanPending === true, 3_000, "partial CLI inventory");
    expect(latest()?.runtimes?.map(row => row.id)).toEqual(["agy"]);
    expect(existsSync(started)).toBe(false);
    finishScan.resolve();
    await until(() => existsSync(started), 3_000, "native usage started");
    await until(() => latest()?.runtimes?.length === 2 && !latest()?.runtimeScanPending, 3_000, "complete CLI inventory before usage");
    expect(latest()?.runtimes?.find(row => row.id === "codex")?.login).toBe("logged_out");
    expect(agy()?.nativeUsage).toBeUndefined();
    expect(agy()?.quotaGroups).toBeUndefined();
    expect(await f.client.call({ op: "runtime_refresh" })).toMatchObject({ outcome: "accepted" });
    writeFileSync(release, "");
    await until(() => agy()?.nativeUsage?.[0]?.value === 82, 3_000, "usage published separately");
    expect(agy()?.quotaGroups).toEqual([
      {
        key: "gemini",
        label: "Gemini 模型",
        windows: [expect.objectContaining({ window: "five_hour", remaining: 0.82, limited: false })],
      },
    ]);
    expect(latest()?.runtimeScanPending).toBeUndefined();
    // A new login result must not pick up readings or quotaGroups from the previous signed-in row.
    rows[0] = { ...rows[0]!, login: "logged_out" };
    expect(await f.client.call({ op: "runtime_refresh" })).toMatchObject({ outcome: "accepted" });
    await until(() => agy()?.login === "logged_out", 3_000, "sign-out published");
    for (const msg of f.client.inbox) {
      if (msg.t !== "disc" || msg.author !== f.machine.device) continue;
      const row = openDiscovery(msg, { list: f.client.list, accountKeys: keys }).inventory.runtimes?.find(rt => rt.id === "agy");
      if (row?.login === "logged_out") {
        expect(row.nativeUsage).toBeUndefined();
        expect(row.quotaGroups).toBeUndefined();
      }
    }
  } finally {
    finishScan.resolve();
    writeFileSync(release, "");
    await f.cleanup();
  }
});
