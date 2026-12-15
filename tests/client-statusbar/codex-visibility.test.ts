import { expect, test } from "bun:test";
import { readRuntimeSummaries, type RuntimeSummary } from "@bosun/identity";
import { projectQuotaStatus, runtimeRemaining, statusReadings, statusSlots } from "../../apps/client/src/data/status";
import type { ConnectionState, Machine } from "../../apps/client/src/data/types";
import { usageQuota } from "../../apps/client/src/data/usage-quota";

const now = Date.UTC(2026, 11, 13, 2, 49);
const hour = 3_600_000;
const previous = new Map([["mac", new Set(["codex"])]]);
const weekly = { window: "weekly", remaining: 0.87, limited: false, observedAt: now, resetAt: now + hour } as const;

// Use the same summary decoder, active-account projection and strip width cap as a live client.
function machine(codex: Partial<RuntimeSummary> = {}, id = "mac"): Machine {
  const base = { login: "logged_in", healthy: true, version: "1.0.0", accountCount: 1, limits: [] } as const;
  const runtimes = readRuntimeSummaries([
    { ...base, id: "codex", limits: [weekly], ...codex },
    { ...base, id: "agy", profiles: ["agy_native_default"],
      nativeUsage: [{ label: "Gemini Models", value: 24, unit: "%", at: now, resetAt: now + 24 * hour }] },
    { ...base, id: "opencode", profiles: ["opencode_native_default"],
      nativeUsage: [{ label: "今日输入", value: 30_200, unit: "tokens", at: now }] },
    { ...base, id: "grok", profiles: ["grok_native_default"],
      nativeUsage: [{ label: "今日输出", value: 7_200, unit: "tokens", at: now }] },
  ], now)!;
  return { id, name: "Mac", online: true, lastSeen: "", installedRuntimes: runtimes, runtimes };
}

function read(host: Machine, at = now, connection: ConnectionState = "connected", logins = previous) {
  const quota = usageQuota([host], connection, { machineId: null, runtime: null }, at, true);
  return statusReadings([host], projectQuotaStatus(quota, at), at, logins);
}

function expectRecoverable(data: ReturnType<typeof read>, recheckLogin = false) {
  const strip = data.rows.slice(0, statusSlots(1440));
  expect(strip[0]).toMatchObject({ runtime: "Antigravity", value: "24%" });
  const codex = data.rows.find(r => r.runtime === "Codex");
  expect(codex?.value).toBe("—");
  expect(codex?.remaining == null).toBe(true);
  expect(!!codex?.recheckLogin).toBe(recheckLogin);
  if (recheckLogin) expect(strip[1]).toBe(codex);
  // Hidden V1 runtimes (OpenCode, Grok) are excluded from status readings.
  expect(data.rows.map(r => r.runtime).sort()).toEqual(["Antigravity", "Codex"]);
  // The popover must have a machine row or an account to render, with no old share.
  const accounts = data.accounts.filter(a => a.runtime === "Codex");
  const details = data.details("Codex");
  expect([...accounts.flatMap(a => a.machines), ...details.map(d => d.machine)]).toEqual(["mac"]);
  expect(accounts.flatMap(a => a.windows)).toEqual([]);
  expect(details.flatMap(d => d.readings).every(r => r.value === "—")).toBe(true);
  if (recheckLogin) expect(details[0]?.readings[0]?.recheckLogin).toBe(true);
}

test("a signed transient failure can offer a retry even on the first inventory", () => {
  expectRecoverable(read(machine({ login: "unknown", loginProbeFailed: true }), now, "connected", new Map()), true);
});

test("Codex remains reachable through a quota reset and a missing refresh, then shows the new window once", () => {
  const host = machine();
  const healthy = read(host);
  expect(healthy.rows.find(r => r.runtime === "Codex")?.value).toBe("87%");
  expect(healthy.accounts.find(a => a.runtime === "Codex")?.windows).toHaveLength(1);
  expectRecoverable(read(host, weekly.resetAt));
  expectRecoverable(read(machine({ limits: [] }), weekly.resetAt + 1));
  const refreshed = machine({ limits: [{ ...weekly, observedAt: weekly.resetAt + 2, resetAt: now + 2 * hour, remaining: 0.62 }] });
  const recovered = read(refreshed, weekly.resetAt + 2);
  expect(recovered.rows.filter(r => r.runtime === "Codex").map(r => r.value)).toEqual(["62%"]);
  expect(recovered.accounts.filter(a => a.runtime === "Codex")).toHaveLength(1);
});

test("relay loss and offline presence never leak live percentages or readings from unavailable machines", () => {
  const host = machine();
  const reconnecting = read({ ...host, online: false, presenceUnknown: true }, now, "reconnecting");
  expect(reconnecting.rows).toEqual([]);
  expect(reconnecting.accounts).toEqual([]);
  expect(reconnecting.logins.get("mac")?.has("codex")).toBe(true);
  const offline = read({ ...host, online: false });
  expect(offline.rows).toEqual([]);
  expect(offline.accounts).toEqual([]);
  expect(read(host).rows.find(r => r.runtime === "Codex")?.value).toBe("87%");
});

test("a logged-in Codex with a failed availability check keeps a blank reading even on first load", () => {
  const host = machine({ healthy: false });
  expectRecoverable(read(host, now, "connected", new Map()), true);
  expect(runtimeRemaining(host, "Codex", now)).toBeNull();
});

test("an inconclusive Codex version or account probe only keeps a blank reading for a previous login on this machine", () => {
  let logins = read(machine(), now, "connected", new Map()).logins;
  for (const healthy of [false, true]) {
    const host = machine({ login: "unknown", healthy, nativeUsage: [{ label: "old", value: 88, unit: "%", at: now }] });
    const next = read(host, now, "connected", logins);
    expectRecoverable(next, true);
    logins = next.logins;
    expect(runtimeRemaining(host, "Codex", now)).toBeNull();
  }
  const restored = read(machine(), now, "connected", logins);
  expect(restored.rows.find(r => r.runtime === "Codex")?.value).toBe("87%");
  expect(restored.details("Codex")).toEqual([]);
});

test("a real Codex window on another machine wins over a recoverable placeholder regardless of inventory order", () => {
  const transient = machine({ login: "unknown", healthy: false });
  const online = machine({ limits: [{ ...weekly, remaining: 0.09 }] }, "mini");
  for (const hosts of [[transient, online], [online, transient]]) {
    const quota = usageQuota(hosts, "connected", { machineId: null, runtime: null }, now, true);
    const data = statusReadings(hosts, projectQuotaStatus(quota, now), now, previous);
    expect(data.rows[0]).toMatchObject({ runtime: "Codex", value: "9%" });
    expect(data.rows.filter(r => r.runtime === "Codex")).toHaveLength(1);
    expect(data.accounts.filter(a => a.runtime === "Codex" && a.windows.length).flatMap(a => a.machines)).toEqual(["mini"]);
  }
});

test("a different machine, first unknown probe, API key, sign-out or disabled Codex cannot revive subscription readings", () => {
  const disabled = machine();
  disabled.machineSettings = { daemonVersion: "1", labelRevision: 1, registeredProjects: 0,
    runtimePreferences: { revision: 1, disabled: ["codex"] } };
  const removed = machine();
  removed.runtimes = removed.installedRuntimes = removed.runtimes!.filter(r => r.id !== "codex");
  const unknown = machine({ login: "unknown", healthy: false });
  for (const data of [
    read(machine({ login: "unknown", healthy: false }, "other")),
    read(unknown, now, "connected", new Map()),
    read(machine({ login: "unknown" }), now, "connected", new Map()),
    read(unknown, now, "connected", new Map([["mac", new Set(["claude"])]])),
    read(machine({ login: "unknown", apiKeyAuth: true })),
    read(machine({ login: "logged_out", accountCount: 0 })),
    read(disabled),
    read(removed),
  ]) {
    expect(data.rows.map(r => r.runtime).sort()).toEqual(["Antigravity"]);
    expect(data.accounts.some(a => a.runtime === "Codex")).toBe(false);
    expect(data.details("Codex")).toEqual([]);
    expect(data.logins.get("mac")?.has("codex")).not.toBe(true);
    const next = read(unknown, now, "connected", data.logins);
    expect(next.rows.some(row => row.runtime === "Codex")).toBe(false);
  }
});
