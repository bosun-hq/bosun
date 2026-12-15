import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  accountKey, addEntry, buildGrant, committedAccountKey, createAccount, createDevice, deviceSigner,
  genesisEntry, joinRequest, Keyring, openDiscovery, readRuntimeSummaries, runtimeQuotaAccountAlias, runtimeQuotaWindowId, type DiscoveryEnvelope,
} from "@bosun/identity";
import { envelopeBytes, MAX_CLAUDE_QUOTA_WINDOWS, MAX_ENVELOPE_BYTES, RUNTIME_QUOTA_FRESHNESS_MS } from "@bosun/protocol";
import { installedRuntimes, runtimeCatalogs } from "../../../client/src/models.ts";
import { MachineIdentity } from "../identity.ts";
import { InventoryPublisher, type DiscoveryInventory } from "./discovery.ts";
import { InventoryService } from "./index.ts";
import { REPORTED_USAGE_MANUAL_COOLDOWN_MS, ReportedUsage } from "./reported-usage.ts";
import { ITEMS_SCHEMA } from "../submissions.ts";
import type { NativeClaudeQuota, NativeClaudeQuotaWindow, NativeCodexQuota } from "./runtime-quota-native.ts";
import { currentClaudeQuota, sealableRuntimeQuota } from "./runtime-quota-state.ts";

const now = 1_796_074_800_000;
const codexLocalAccount = "acct_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const claudeLocalAccount = "acct_bbbbbbbbbbbbbbbbbbbbbbbbbb";

function codex(account = codexLocalAccount): NativeCodexQuota {
  return { account, observedAt: now - 500, plan: "pro", ordinaryUsageAllowed: false, spendControlReached: false,
    paidCredits: { balance: "2.75", hasCredits: true, unlimited: false }, resetCreditCount: 2, access: "paid_only" };
}

function claudeWindow(id: string, options: Partial<NativeClaudeQuotaWindow> = {}): NativeClaudeQuotaWindow {
  return { id, kind: "weekly", scope: { kind: "family", family: "opus" }, remaining: 0, resetAt: null, blocked: true,
    observedAt: now - 500, ...options };
}

function publisherFixture(inventory: DiscoveryInventory, sshHost?: string, clock = () => now) {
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
  const grant = buildGrant(material, { id: machine.device, box: machine.box.publicKey }, client, identity.list);
  const envelopes: DiscoveryEnvelope[] = [];
  const publisher = new InventoryPublisher({ name: "quota fixture", allowLegacyAccountKey: true, inventory,
    ...(sshHost && { sshHost }) }, identity, db, envelope => { envelopes.push(envelope); return true; }, clock);
  publisher.acceptGrant(grant);
  return { db, publisher, material, envelopes, open: () => openDiscovery(envelopes.at(-1), { list: identity.list, accountKeys: keyring }) };
}

test("discovery seals quota to existing envelope and rechecks the verified account generation", async () => {
  let account = codexLocalAccount;
  let generation = 1;
  const fixture = publisherFixture({ refreshRuntimes: async () => [], inventory: () => [], rateLimits: () => [],
    quotaSink: () => () => {}, accountFor: () => account, runtimeQuota: () => ({ codex: codex(account) }),
    codexQuotaGeneration: () => generation,
    readCodexResetCreditDetails: async () => ({ account, observedAt: now - 250, availableCount: 2,
      earliestExpiryAt: null, complete: false, credits: null }),
  });
  try {
    await fixture.publisher.refresh();
    fixture.publisher.publish();
    expect(Object.keys(fixture.envelopes[0]!).sort()).toEqual(["account", "author", "ct", "key", "nonce", "seq", "sig", "t", "v"]);
    const first = fixture.publisher.codexQuotaBinding()!;
    expect(first.account).toBe(runtimeQuotaAccountAlias(fixture.material.secret, "codex", account));
    const { inventory } = fixture.open();
    expect(inventory).toMatchObject({ runtimeQuotaV1: true, runtimeQuota: { v: 1, codex: {
      account: first.account, resetCreditCount: 2, plan: "pro", access: "paid_only", paidCredits: { balance: "2.75" },
    } } });
    expect(inventory.runtimeQuota?.codex).not.toHaveProperty("credits");
    expect(JSON.stringify(inventory)).not.toContain(codexLocalAccount);
    expect(await fixture.publisher.readCodexResetCreditDetails(first.localAccount)).toMatchObject({ account: codexLocalAccount, availableCount: 2 });

    account = "acct_cccccccccccccccccccccccccc";
    generation++;
    await fixture.publisher.refresh();
    expect(fixture.publisher.codexQuotaBinding()?.account).not.toBe(first.account);
    account = codexLocalAccount;
    generation++;
    await fixture.publisher.refresh();
    expect(fixture.publisher.codexQuotaBinding()).toBeUndefined();
    fixture.publisher.disconnect();
    expect(fixture.publisher.codexQuotaBinding()).toBeUndefined();
  } finally { fixture.db.close(); }
});

test("quota trims scoped windows before replacing existing inventory fields when envelope space is scarce", async () => {
  const budget = Math.floor((MAX_ENVELOPE_BYTES - 1024) * 3 / 4);
  const sshHost = "x".repeat(budget - 512);
  const secret = new Uint8Array(32).fill(14);
  const nativeWindows = Array.from({ length: MAX_CLAUDE_QUOTA_WINDOWS }, (_, n) => claudeWindow(`local-claude-window-${n}`));
  const claude = currentClaudeQuota(claudeLocalAccount, undefined, nativeWindows, now)!;
  expect(envelopeBytes(sealableRuntimeQuota({ claude }, secret, now)!)).toBeGreaterThan(512);
  const fixture = publisherFixture({ refreshRuntimes: async () => [], inventory: () => [], rateLimits: () => [],
    quotaSink: () => () => {}, accountFor: () => claudeLocalAccount, runtimeQuota: () => ({ claude }),
  }, sshHost);
  try {
    await fixture.publisher.refresh();
    fixture.publisher.publish();
    const { inventory, envelope } = fixture.open();
    expect(inventory.sshHost).toBe(sshHost);
    expect(inventory.runtimeQuota?.claude?.windows.length).toBeGreaterThan(0);
    expect(inventory.runtimeQuota?.claude?.windows.length).toBeLessThan(MAX_CLAUDE_QUOTA_WINDOWS);
    expect(envelopeBytes(envelope)).toBeLessThanOrEqual(MAX_ENVELOPE_BYTES);
  } finally { fixture.db.close(); }
});

test("idle discovery refreshes a bound quota before expiry under the shared publication interval", async () => {
  let at = now;
  let observedAt = now;
  let canProbe = true;
  let reads = 0;
  const account = codexLocalAccount;
  const fixture = publisherFixture({
    refreshRuntimes: async () => [], inventory: () => [], rateLimits: () => [], quotaSink: () => () => {},
    accountFor: () => account, runtimeQuota: () => ({ codex: { ...codex(account), observedAt } }),
    canProbeRuntimeQuota: runtime => canProbe && runtime === "codex",
    refreshRuntimeQuota: async () => { reads++; observedAt = at; return true; },
  }, undefined, () => at);
  try {
    const connected = () => true;
    await fixture.publisher.refresh();
    await fixture.publisher.refreshQuota(connected);
    expect(fixture.publisher.publish()).toBeDefined();
    for (const offset of [600_000, 1_200_000]) {
      at = now + offset - 1;
      await fixture.publisher.refreshQuota(connected);
      expect(fixture.publisher.publish(false, true)).toBeUndefined();
      expect(fixture.open().inventory.runtimeQuota?.codex?.observedAt).toBe(now + offset - 600_000);
      at++;
      await fixture.publisher.refreshQuota(connected);
      expect(fixture.publisher.publish(false, true)).toBeDefined();
      expect(fixture.open().inventory.runtimeQuota?.codex?.observedAt).toBe(at);
    }
    expect(reads).toBe(3);
    at += 600_000;
    canProbe = false;
    await fixture.publisher.refreshQuota(connected);
    expect(fixture.publisher.publish(false, true)).toBeUndefined();
    expect(reads).toBe(3);
  } finally { fixture.db.close(); }
});

test("Claude row freshness uses only emitted components and never refreshes an older sample", () => {
  const oldest = now - RUNTIME_QUOTA_FRESHNESS_MS + 1;
  const probe: NativeClaudeQuota = { account: claudeLocalAccount, observedAt: oldest, plan: "max", extraUsage: null,
    windows: [claudeWindow("five_hour", { scope: { kind: "account" }, kind: "five_hour", observedAt: oldest,
      remaining: 0.98, blocked: null, resetAt: now + 60_000 })],
  };
  const events = [claudeWindow("current-model-window"), claudeWindow("recently-reset", { resetAt: now })];
  const current = currentClaudeQuota(claudeLocalAccount, probe, events, now)!;
  const secret = new Uint8Array(32).fill(11);
  const claude = sealableRuntimeQuota({ claude: current }, secret, now)!.claude!;
  expect(claude).toMatchObject({ observedAt: oldest, plan: "max" });
  expect(claude?.windows.map(window => window.scope.kind)).toEqual(["account", "family"]);
  expect(claude?.windows[0]?.id).toBe(runtimeQuotaWindowId(secret, claude.account, "five_hour"));
  expect(claude?.windows[1]?.id).toBe(runtimeQuotaWindowId(secret, claude.account, "current-model-window"));
  const later = currentClaudeQuota(claudeLocalAccount, probe, events, now + 1)!;
  expect(sealableRuntimeQuota({ claude: later }, secret, now + 1)?.claude).toMatchObject({
    observedAt: now - 500, plan: null, windows: [expect.objectContaining({ blocked: true, remaining: 0 })],
  });
  expect(sealableRuntimeQuota({ claude: later }, new Uint8Array(32).fill(12), now + 1)?.claude?.account).not.toBe(claude?.account);
});

test("a Claude model quota from a live event is scoped without changing the legacy window or health", async () => {
  const home = mkdtempSync(join(tmpdir(), "bosun-quota-test-"));
  const service = new InventoryService({ paths: null, sources: {}, now: () => now, env: { HOME: home, PATH: "" },
    probe: {
      extraDirs: [], extraCandidates: { claude: [process.execPath] },
      run: async () => ({ stdout: "2.1.326", stderr: "", exitCode: 0, timedOut: false }),
      readClaudeModels: async () => undefined, readClaudeUsage: async () => undefined,
    },
  });
  try {
    await Bun.write(join(home, ".claude.json"), JSON.stringify({ oauthAccount: {
      accountUuid: "00000000-0000-4000-8000-000000000002", emailAddress: "fixture@example.com",
    } }));
    await service.refreshRuntimes();
    const account = service.accountFor("claude");
    expect(account).not.toBe("unknown");
    service.quotaSink()({ runtime: "claude", account, window: "seven_day_opus", status: "rejected",
      utilization: 1, resetsAt: now + 60_000, at: now });
    expect(service.runtimeQuota().claude?.windows).toEqual([expect.objectContaining({
      kind: "weekly", scope: { kind: "family", family: "opus" }, blocked: true, remaining: 0,
    })]);
    expect(service.rateLimits()).toEqual([expect.objectContaining({ native: "seven_day_opus", limited: true })]);
    expect(service.inventory().find(runtime => runtime.id === "claude")?.health.ok).toBe(true);
  } finally {
    service.close();
    rmSync(home, { force: true, recursive: true });
  }
});

test("manual quota refresh publishes immediately under cooldown and strictly obeys HTTP 429 Retry-After", async () => {
  let at = now;
  let observedAt = now;
  let reads = 0;
  let mode: "ok" | "rate_limited" = "ok";
  const account = codexLocalAccount;
  const fixture = publisherFixture({
    refreshRuntimes: async () => [], inventory: () => [], rateLimits: () => [], quotaSink: () => () => {},
    accountFor: () => account, runtimeQuota: () => ({ codex: { ...codex(account), observedAt } }),
    canProbeRuntimeQuota: runtime => runtime === "codex",
    refreshRuntimeQuotaDetailed: async () => {
      reads++;
      if (mode === "rate_limited") return { ok: false, rateLimited: true, retryAfterMs: 120_000 };
      observedAt = at;
      return { ok: true };
    },
  }, undefined, () => at);
  try {
    const connected = () => true;
    await fixture.publisher.refresh();
    await fixture.publisher.refreshQuota(connected);
    expect(fixture.publisher.publish()).toBeDefined();
    expect(reads).toBe(1);

    // Manual refresh within normal 10m interval triggers probe + forced quota publication immediately.
    at += 5_000;
    const manualOk = await fixture.publisher.refreshQuota(connected, { manual: true });
    expect(manualOk.refreshed).toBe(true);
    expect(fixture.publisher.publish(true, true)).toBeDefined();
    expect(fixture.open().inventory.runtimeQuota?.codex?.observedAt).toBe(at);
    expect(reads).toBe(2);

    // Immediate second manual refresh hits the 15s cooldown.
    at += 5_000;
    const cooled = await fixture.publisher.refreshQuota(connected, { manual: true });
    expect(cooled.cooldown).toBe(true);
    expect(cooled.attempted).toBe(false);
    expect(reads).toBe(2);

    // After cooldown expires, a 429 with Retry-After=120s blocks subsequent manual refresh until 120s pass.
    at += 15_000;
    mode = "rate_limited";
    const limited = await fixture.publisher.refreshQuota(connected, { manual: true });
    expect(limited.rateLimited).toBe(true);
    expect(reads).toBe(3);

    at += 60_000;
    const blocked = await fixture.publisher.refreshQuota(connected, { manual: true });
    expect(blocked.rateLimited).toBe(true);
    expect(blocked.attempted).toBe(false);
    expect(reads).toBe(3);

    at += 60_000;
    mode = "ok";
    const recovered = await fixture.publisher.refreshQuota(connected, { manual: true });
    expect(recovered.refreshed).toBe(true);
    expect(reads).toBe(4);
  } finally { fixture.db.close(); }
});

test("probeCodex rethrows HTTP 429 in quota mode so Retry-After is obeyed and cached Codex quota windows are preserved", async () => {
  const home = mkdtempSync(join(tmpdir(), "bosun-codex-429-"));
  let failWith429 = false;
  const service = new InventoryService({
    paths: null,
    sources: {},
    now: () => now,
    env: { HOME: home, PATH: "" },
    probe: {
      extraDirs: [],
      extraCandidates: { codex: [process.execPath] },
      run: async () => ({ stdout: "0.172.0", stderr: "", exitCode: 0, timedOut: false }),
      readCodexAccount: async (_binary, _env, _timeout, mode) => {
        if (mode === "quota" && failWith429) {
          throw Object.assign(new Error("HTTP 429 Too Many Requests"), { status: 429, headers: { "Retry-After": "120" } });
        }
        return {
          account: {
            account: { type: "chatgpt", email: "codex@example.com", planType: "pro" },
            userId: "user-429-test",
            workspaceRouting: { chatgptAccountId: "ws-429-test" },
          },
          rateLimits: {
            accountId: "ws-429-test",
            ordinaryUsageAllowed: true,
            spendControlReached: false,
            rateLimits: {
              primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: Math.floor((now + 3_600_000) / 1000) },
            },
          },
        };
      },
    },
  });
  try {
    await service.refreshRuntimes(true);
    const first = await service.refreshRuntimeQuotaDetailed("codex", () => true);
    expect(first).toEqual({ ok: true });
    expect(service.runtimeQuota(now).codex).toBeDefined();
    expect(service.rateLimits().length).toBeGreaterThan(0);

    failWith429 = true;
    const limited = await service.refreshRuntimeQuotaDetailed("codex", () => true);
    expect(limited).toEqual({ ok: false, rateLimited: true, retryAfterMs: 120_000 });
    // Cached Codex quota windows and rate limits must NOT be wiped by the 429 error.
    expect(service.runtimeQuota(now).codex).toBeDefined();
    expect(service.rateLimits().length).toBeGreaterThan(0);
  } finally {
    service.close();
    rmSync(home, { force: true, recursive: true });
  }
});

test("Codex recovering via 5s initial backoff publishes immediately even when Claude already published at t=0", async () => {
  let at = now;
  let claudeObserved: number | undefined;
  let codexObserved: number | undefined;
  let codexFailOnce = true;
  const fixture = publisherFixture({
    refreshRuntimes: async () => [],
    inventory: () => [],
    rateLimits: () => [],
    quotaSink: () => () => {},
    accountFor: runtime => runtime === "codex" ? codexLocalAccount : runtime === "claude" ? claudeLocalAccount : "unknown",
    runtimeQuota: () => ({
      ...(claudeObserved !== undefined && {
        claude: currentClaudeQuota(claudeLocalAccount, undefined, [claudeWindow("five_hour", { observedAt: claudeObserved, remaining: 0.8, blocked: false })], at)!,
      }),
      ...(codexObserved !== undefined && {
        codex: { ...codex(codexLocalAccount), observedAt: codexObserved },
      }),
    }),
    canProbeRuntimeQuota: () => true,
    refreshRuntimeQuotaDetailed: async runtime => {
      if (runtime === "claude") {
        claudeObserved = at;
        return { ok: true };
      }
      if (codexFailOnce) {
        codexFailOnce = false;
        return { ok: false };
      }
      codexObserved = at;
      return { ok: true };
    },
  }, undefined, () => at);
  try {
    const connected = () => true;
    await fixture.publisher.refresh();
    // t=0: Claude succeeds, Codex fails -> publishes Claude only.
    const r0 = await fixture.publisher.refreshQuota(connected);
    expect(r0.refreshed).toBe(true);
    expect(fixture.publisher.publish()).toBeDefined();
    expect(fixture.open().inventory.runtimeQuota?.claude?.observedAt).toBe(now);
    expect(fixture.open().inventory.runtimeQuota?.codex).toBeUndefined();

    // t+5s: Codex retries via short initial backoff and recovers -> must publish immediately without waiting 10m!
    at = now + 5_000;
    const r1 = await fixture.publisher.refreshQuota(connected);
    expect(r1.refreshed).toBe(true);
    expect(fixture.publisher.publish(false, true)).toBeDefined();
    expect(fixture.open().inventory.runtimeQuota?.claude?.observedAt).toBe(now);
    expect(fixture.open().inventory.runtimeQuota?.codex?.observedAt).toBe(now + 5_000);

    // t+10m: Claude's periodic refresh still publishes on schedule (not pushed back by Codex's t+5s publication).
    at = now + 600_000;
    const r2 = await fixture.publisher.refreshQuota(connected);
    expect(r2.refreshed).toBe(true);
    expect(fixture.publisher.publish(false, true)).toBeDefined();
    expect(fixture.open().inventory.runtimeQuota?.claude?.observedAt).toBe(now + 600_000);
    expect(fixture.open().inventory.runtimeQuota?.codex?.observedAt).toBe(now + 5_000);
  } finally { fixture.db.close(); }
});

test("manual refreshQuota coalesces onto an in-flight background probe instead of returning early", async () => {
  let at = now;
  let observedAt = now;
  let probeCalls = 0;
  let gate = Promise.withResolvers<{ ok: boolean; rateLimited?: boolean; retryAfterMs?: number }>();
  const fixture = publisherFixture({
    refreshRuntimes: async () => [],
    inventory: () => [],
    rateLimits: () => [],
    quotaSink: () => () => {},
    accountFor: runtime => runtime === "codex" ? codexLocalAccount : "unknown",
    runtimeQuota: () => ({ codex: { ...codex(codexLocalAccount), observedAt } }),
    canProbeRuntimeQuota: runtime => runtime === "codex",
    refreshRuntimeQuotaDetailed: async () => {
      probeCalls++;
      const outcome = await gate.promise;
      if (outcome.ok) observedAt = at;
      return outcome;
    },
  }, undefined, () => at);
  try {
    const connected = () => true;
    await fixture.publisher.refresh();
    const background = fixture.publisher.refreshQuota(connected);
    await Bun.sleep(0);
    expect(probeCalls).toBe(1);

    let manualSettled = false;
    const manual = fixture.publisher.refreshQuota(connected, { manual: true }).then(res => {
      manualSettled = true;
      return res;
    });
    await Bun.sleep(10);
    // Manual refresh must wait for the in-flight probe rather than returning early with attempted=false.
    expect(manualSettled).toBe(false);
    expect(probeCalls).toBe(1);

    gate.resolve({ ok: false, rateLimited: true, retryAfterMs: 60_000 });
    const [bgRes, manualRes] = await Promise.all([background, manual]);
    expect(bgRes.rateLimited).toBe(true);
    expect(manualRes.attempted).toBe(true);
    expect(manualRes.refreshed).toBe(false);
    expect(manualRes.rateLimited).toBe(true);
    expect(probeCalls).toBe(1);

    // Next attempt after 60s coalesces on success too.
    at += 60_000;
    gate = Promise.withResolvers();
    const bg2 = fixture.publisher.refreshQuota(connected);
    await Bun.sleep(0);
    const manual2 = fixture.publisher.refreshQuota(connected, { manual: true });
    gate.resolve({ ok: true });
    const [, m2] = await Promise.all([bg2, manual2]);
    expect(m2.attempted).toBe(true);
    expect(m2.refreshed).toBe(true);
    expect(probeCalls).toBe(2);
  } finally { fixture.db.close(); }
});

test.each([
  ["codex:primary at 100%", {
    ordinaryUsageAllowed: false,
    rateLimits: {
      limitId: "codex",
      primary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: Date.parse("2026-12-04T00:38:00+09:00") / 1000 },
    },
  }, { window: "weekly" as const, remaining: 0, resetAt: Date.parse("2026-12-04T00:38:00+09:00"), limited: true }],
  ["account block without window", { ordinaryUsageAllowed: false },
    { window: "unknown" as const, remaining: null, resetAt: null, limited: true }],
])("published discovery keeps Codex healthy and selectable under %s", async (_label, rateLimits, expectedLimit) => {
  const home = mkdtempSync(join(tmpdir(), "bosun-codex-health-"));
  const at = Date.parse("2026-11-30T10:51:37+09:00");
  const service = new InventoryService({
    paths: null, sources: {}, now: () => at, env: { HOME: home, PATH: "" },
    probe: {
      extraDirs: [], extraCandidates: { codex: [process.execPath] },
      run: async () => ({ stdout: "codex-cli 0.172.0", stderr: "", exitCode: 0, timedOut: false }),
      readCodexAccount: async () => ({
        account: { account: { type: "chatgpt", planType: "pro" }, userId: "user-fixture",
          workspaceRouting: { chatgptAccountId: "acct-fixture" } },
        rateLimits,
        models: [{ model: "gpt-5.4", displayName: "GPT-5.4", isDefault: true }],
      }),
    },
  });
  const fixture = publisherFixture(service, undefined, () => at);
  try {
    await fixture.publisher.refresh();
    await fixture.publisher.refreshQuota(() => true);
    expect(fixture.publisher.publish(true)).toBeDefined();
    const { inventory } = fixture.open();
    const runtimes = readRuntimeSummaries(inventory.runtimes);
    expect(runtimes).toEqual([expect.objectContaining({
      id: "codex", login: "logged_in", healthy: true,
      limits: [expect.objectContaining(expectedLimit)],
      models: [{ id: "gpt-5.4", label: "GPT-5.4", default: true }],
    })]);
    const machine = { id: "dev_machine", name: "Fixture Machine", online: true, lastSeen: "", runtimes };
    const available = installedRuntimes(machine);
    expect(available).toEqual(["Codex"]);
    const catalogs = runtimeCatalogs(machine, available);
    expect(catalogs).toEqual([expect.objectContaining({
      runtime: "Codex", disabled: false, defaultModel: "gpt-5.4",
      models: [{ id: "gpt-5.4", name: "GPT-5.4" }],
    })]);
  } finally {
    fixture.db.close();
    service.close();
    rmSync(home, { force: true, recursive: true });
  }
});

test("manual refreshQuota refreshes Antigravity quotaGroups via ReportedUsage, enforces 180s cooldown, and publishes on quotaOnly", async () => {
  let at = now;
  let fraction = 0.85;
  let calls = 0;
  const reset = new Date(at + 3_600_000).toISOString();
  const agyRow = {
    id: "agy" as const,
    name: "Antigravity",
    installed: true,
    path: "/bin/agy",
    version: "1.5.25",
    login: "logged_in" as const,
    accounts: [],
    health: { ok: true, checkedAt: at, failure: null },
  };
  const { keys } = createAccount();
  const machine = createDevice("machine");
  const client = createDevice("client");
  const db = new Database(":memory:");
  db.run(ITEMS_SCHEMA);
  const reportedUsage = new ReportedUsage(db, "machine", 600_000);
  const run = async () => {
    calls++;
    return {
      stdout: JSON.stringify({
        status: "SUCCESS",
        num_turns: 0,
        usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
        command: {
          name: "usage",
          data: {
            groups: [
              { name: "Gemini Models", buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: fraction, reset_time: reset }] },
            ],
          },
        },
      }),
      stderr: "",
      timedOut: false,
      exitCode: 0,
    };
  };
  const identity = new MachineIdentity(machine, keys.account, db);
  identity.list.append(genesisEntry(keys, joinRequest(client, keys.account), now - 100));
  identity.list.append(addEntry(identity.list, deviceSigner(client), joinRequest(machine, keys.account), now - 50));
  const key = accountKey({ list: identity.list, author: client, at: now });
  identity.list.append(key.entry);
  const material = committedAccountKey(keys.account, key.material);
  const keyring = new Keyring(keys.account);
  keyring.add(material);
  const grant = buildGrant(material, { id: machine.device, box: machine.box.publicKey }, client, identity.list);
  const envelopes: DiscoveryEnvelope[] = [];
  const publisher = new InventoryPublisher({
    name: "agy quota fixture",
    allowLegacyAccountKey: true,
    inventory: {
      refreshRuntimes: async () => [agyRow],
      inventory: () => [agyRow],
      rateLimits: () => [],
      quotaSink: () => () => {},
      accountFor: () => "unknown",
    },
    nativeUsage: (rows, options) => reportedUsage.refresh(rows, [], {}, at, run, options),
  }, identity, db, envelope => { envelopes.push(envelope); return true; }, () => at);
  publisher.acceptGrant(grant);
  try {
    await publisher.refresh();
    await publisher.refreshNativeUsage();
    expect(publisher.publish()).toBeDefined();
    expect(calls).toBe(1);
    const first = openDiscovery(envelopes.at(-1), { list: identity.list, accountKeys: keyring }).inventory;
    expect(readRuntimeSummaries(first.runtimes)?.[0]?.quotaGroups?.[0]?.windows[0]?.remaining).toBe(0.85);

    // Manual quota refresh bypasses background interval and publishes via quotaOnly=true.
    at += 5_000;
    fraction = 0.62;
    const m1 = await publisher.refreshQuota(() => true, { manual: true });
    expect(m1.refreshed).toBe(true);
    expect(m1.attempted).toBe(true);
    expect(m1.cooldown).toBe(false);
    expect(publisher.publish(true, true)).toBeDefined();
    const updated = openDiscovery(envelopes.at(-1), { list: identity.list, accountKeys: keyring }).inventory;
    expect(readRuntimeSummaries(updated.runtimes)?.[0]?.quotaGroups?.[0]?.windows[0]?.remaining).toBe(0.62);
    expect(calls).toBe(2);

    // Second manual refresh within 180s hits cooldown and does not spawn CLI.
    at += 10_000;
    const m2 = await publisher.refreshQuota(() => true, { manual: true });
    expect(m2.refreshed).toBe(false);
    expect(m2.cooldown).toBe(true);
    expect(m2.nextRetryAt).toBe(now + 5_000 + REPORTED_USAGE_MANUAL_COOLDOWN_MS);
    expect(calls).toBe(2);

    // After 180s cooldown, manual refresh succeeds again.
    at = now + 5_000 + REPORTED_USAGE_MANUAL_COOLDOWN_MS;
    fraction = 0.41;
    const m3 = await publisher.refreshQuota(() => true, { manual: true });
    expect(m3.refreshed).toBe(true);
    expect(m3.cooldown).toBe(false);
    expect(publisher.publish(true, true)).toBeDefined();
    const afterCooldown = openDiscovery(envelopes.at(-1), { list: identity.list, accountKeys: keyring }).inventory;
    expect(readRuntimeSummaries(afterCooldown.runtimes)?.[0]?.quotaGroups?.[0]?.windows[0]?.remaining).toBe(0.41);
    expect(calls).toBe(3);
  } finally {
    db.close();
  }
});
