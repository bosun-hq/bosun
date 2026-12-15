// The status bar's pure model (Desktop-Statusbar): the one compact duration format, the per-runtime quota blocks,
// the machine rows and the offline note. The module has no UI imports; apps/client is ignored by `bun test`
// (bunfig.toml), so this file lives here, where CI collects it.
import { describe, expect, test } from "bun:test";
import { USAGE_CLOCK_SKEW_MS, USAGE_STALE_MS } from "@bosun/identity";
import type { UsageSourceReport } from "@bosun/protocol";
import {
  ageText, compactSpan, lowRemaining, offlineFor, offlineNote, projectQuotaStatus, quotaBlocks, quotaRowLabel, quotaStaleLine, quotaState, resetIn,
  runningOn, runtimeRemaining, staleObservation, statusDensity, statusReadings, statusSlots, type StatusAccount, type StatusTask,
} from "../../apps/client/src/data/status";
import type { Machine } from "../../apps/client/src/data/types";
import type { MachineQuota } from "../../apps/client/src/data/usage-quota";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe("compactSpan", () => {
  test("uses the board's compact units: the two largest, no spaces, a zero tail dropped", () => {
    expect(compactSpan(0)).toBe("0s");
    expect(compactSpan(40_000)).toBe("40s");
    expect(compactSpan(59_999)).toBe("59s");
    expect(compactSpan(MIN)).toBe("1m");
    expect(compactSpan(12 * MIN)).toBe("12m");
    expect(compactSpan(48 * MIN)).toBe("48m");
    expect(compactSpan(HOUR)).toBe("1h");
    expect(compactSpan(2 * HOUR + 48 * MIN)).toBe("2h48m");
    expect(compactSpan(4 * HOUR + 10 * MIN)).toBe("4h10m");
    expect(compactSpan(23 * HOUR + 59 * MIN)).toBe("23h59m");
    expect(compactSpan(DAY)).toBe("1d");
    expect(compactSpan(4 * DAY + 6 * HOUR)).toBe("4d6h");
    expect(compactSpan(4 * DAY + 6 * HOUR + 59 * MIN)).toBe("4d6h");
  });

  test("never goes negative, and a value that is not a number is zero rather than NaNd", () => {
    expect(compactSpan(-5 * MIN)).toBe("0s");
    expect(compactSpan(Number.NaN)).toBe("0s");
    expect(compactSpan(Infinity)).toBe("0s");
    expect(compactSpan(-Infinity)).toBe("0s");
  });

  test("a very long span stays in days", () => {
    expect(compactSpan(1000 * DAY)).toBe("1000d");
    expect(compactSpan(1234 * DAY + 5 * HOUR)).toBe("1234d5h");
  });
});

describe("resetIn", () => {
  test("rounds up to a whole minute and speaks the compact units", () => {
    expect(resetIn(61 * MIN, 0)).toBe("1h1m");
    expect(resetIn(2 * HOUR + 48 * MIN - 1, 0)).toBe("2h48m");
    expect(resetIn(4 * DAY + 6 * HOUR, 0)).toBe("4d6h");
    expect(resetIn(90_001, 0)).toBe("2m");
    expect(resetIn(MIN, 0)).toBe("1m");
  });

  test("keeps its two words for a reset that is due or unknown", () => {
    expect(resetIn(null, 0)).toBe("重置时间未知");
    expect(resetIn(0, 0)).toBe("待更新");
    expect(resetIn(-HOUR, 0)).toBe("待更新");
  });

  test("a reset or clock that is not a number is unknown, never Infinityd", () => {
    expect(resetIn(Infinity, 0)).toBe("重置时间未知");
    expect(resetIn(Number.NaN, 0)).toBe("重置时间未知");
    expect(resetIn(HOUR, Number.NaN)).toBe("重置时间未知");
  });
});

test("ageText is the time since, with no seconds: the bar's clock ticks once a minute", () => {
  expect(ageText(1_000_000 - 40_000, 1_000_000)).toBe("刚刚");
  expect(ageText(1_000_000 - 59_999, 1_000_000)).toBe("刚刚");
  expect(ageText(1_000_000 - MIN, 1_000_000)).toBe("1m");
  expect(ageText(1_000_000 - 3 * MIN, 1_000_000)).toBe("3m");
  expect(ageText(1_000_000 - (2 * HOUR + 5 * MIN), 1_000_000)).toBe("2h5m");
  expect(ageText(1_000_000 + 5_000, 1_000_000)).toBe("刚刚");
  expect(ageText(Number.NaN, 1_000_000)).toBe("刚刚");
});

const account = (runtime: StatusAccount["runtime"], id: string, over: Partial<StatusAccount> = {}): StatusAccount => ({
  account: id, runtime, label: "账号 1", machines: ["mac"], billing: "window", limited: null, updatedAt: null, windows: [], ...over,
});

describe("quotaBlocks", () => {
  test("one block per visible runtime in the bar's order, with the newest update among its accounts", () => {
    const blocks = quotaBlocks([
      account("DSH", "d", { updatedAt: 5 }),
      account("Antigravity", "a1", { updatedAt: 5 }),
      account("Codex", "x1", { updatedAt: 10 }),
      account("Claude Code", "c1", { updatedAt: 3 }),
      account("Codex", "x2", { updatedAt: 20 }),
      account("Claude Code", "c2", { updatedAt: null }),
    ]);
    expect(blocks.map((block) => block.runtime)).toEqual(["Claude Code", "Codex", "Antigravity"]);
    expect(blocks.map((block) => block.accounts.map((a) => a.account))).toEqual([["c1", "c2"], ["x1", "x2"], ["a1"]]);
    expect(blocks.map((block) => block.updatedAt)).toEqual([3, 20, 5]);
  });

  test("a runtime with no account has no block, and a block with no update time says so", () => {
    expect(quotaBlocks([])).toEqual([]);
    expect(quotaBlocks([account("Codex", "x")])[0]?.updatedAt).toBeNull();
  });
});

test("quotaRowLabel names the machines, then the account unless the source gave only 当前账号", () => {
  const name = (id: string) => ({ mac: "Mac mini", vm: "dev-vm" })[id] ?? id;
  expect(quotaRowLabel(account("Claude Code", "a", { machines: ["mac"] }), name)).toBe("Mac mini · 账号 1");
  expect(quotaRowLabel(account("Claude Code", "a", { machines: ["mac", "vm"], label: "当前账号" }), name)).toBe("Mac mini、dev-vm");
  expect(quotaRowLabel(account("Claude Code", "a", { machines: ["gone"], label: "" }), name)).toBe("gone");
});

test("runningOn counts the running tasks of one machine", () => {
  const task = (machineId: string): StatusTask => ({ threadId: machineId, title: "t", runtime: "Codex", machineId, since: 0 });
  expect(runningOn([task("a"), task("b"), task("a")], "a")).toBe(2);
  expect(runningOn([task("a")], "c")).toBe(0);
});

describe("offlineNote", () => {
  const now = 10 * DAY;
  test("is null when every machine is online", () => {
    expect(offlineNote([{ name: "a", online: true }], now)).toBeNull();
    expect(offlineNote([], now)).toBeNull();
  });

  test("names the one machine that is away and for how long", () => {
    expect(offlineNote([{ name: "Mac mini", online: true }, { name: "dev-vm", online: false, lastSeenAt: now - 2 * HOUR }], now)).toBe("dev-vm 离线 2h");
  });

  test("does not invent a duration the source did not give, and counts several", () => {
    expect(offlineNote([{ name: "dev-vm", online: false }], now)).toBe("dev-vm 离线");
    expect(offlineNote([{ name: "a", online: false, lastSeenAt: 1 }, { name: "b", online: false }], now)).toBe("2 台离线");
  });

  test("a dropped relay makes presence unknown, not every machine offline", () => {
    const unknown = (name: string, lastSeenAt: number) => ({ name, online: false, presenceUnknown: true, lastSeenAt });
    expect(offlineNote([unknown("a", now - 5 * HOUR), unknown("b", now - 5 * HOUR), unknown("c", now - 5 * HOUR)], now)).toBeNull();
    expect(offlineNote([unknown("a", now - 5 * HOUR), { name: "b", online: false, lastSeenAt: now - 3 * HOUR }], now)).toBe("b 离线 3h");
  });

  test("a time ahead of the clock or under a minute carries no duration", () => {
    expect(offlineNote([{ name: "dev-vm", online: false, lastSeenAt: now + HOUR }], now)).toBe("dev-vm 离线");
    expect(offlineNote([{ name: "dev-vm", online: false, lastSeenAt: now - 30_000 }], now)).toBe("dev-vm 离线");
    expect(offlineNote([{ name: "dev-vm", online: false, lastSeenAt: Number.NaN }], now)).toBe("dev-vm 离线");
  });
});

describe("offlineFor", () => {
  const now = 10 * DAY;
  test("is the span since the last signed message, for an offline machine with a known presence only", () => {
    expect(offlineFor({ online: false, lastSeenAt: now - 2 * HOUR - 5_000 }, now)).toBe("2h");
    expect(offlineFor({ online: true, lastSeenAt: now - 2 * HOUR }, now)).toBeNull();
    expect(offlineFor({ online: false, presenceUnknown: true, lastSeenAt: now - 2 * HOUR }, now)).toBeNull();
    expect(offlineFor({ online: false }, now)).toBeNull();
    expect(offlineFor({ online: false, lastSeenAt: now + HOUR }, now)).toBeNull();
    expect(offlineFor({ online: false, lastSeenAt: now - 1000 * DAY }, now)).toBe("1000d");
  });
});

describe("stale readings (#553)", () => {
  const now = 100 * HOUR;
  test("a reading is old after USAGE_STALE_MS, when it has no time, or when it is too far ahead of the clock", () => {
    expect(staleObservation(now - USAGE_STALE_MS, now)).toBe(false);
    expect(staleObservation(now - USAGE_STALE_MS - 1, now)).toBe(true);
    expect(staleObservation(null, now)).toBe(true);
    expect(staleObservation(undefined, now)).toBe(true);
    expect(staleObservation(now + USAGE_CLOCK_SKEW_MS, now)).toBe(false);
    expect(staleObservation(now + USAGE_CLOCK_SKEW_MS + 1, now)).toBe(true);
    expect(staleObservation(Number.NaN, now)).toBe(true);
  });

  const win = (observedAt?: number) => ({ window: "five_hour" as const, lengthMin: 300, used: 0.4, resetAt: now + HOUR, ...(observedAt !== undefined && { observedAt }) });

  test("quotaStaleLine says nothing for fresh figures and names the oldest time otherwise", () => {
    expect(quotaStaleLine(account("Codex", "a", { updatedAt: now, windows: [win(now - MIN)] }), now)).toBe("");
    const old = quotaStaleLine(account("Codex", "a", { updatedAt: now, windows: [win(now), { ...win(now - 3 * HOUR), window: "weekly" }] }), now);
    expect(old).toMatch(/^更新于 /);
    expect(quotaStaleLine(account("Codex", "a", { updatedAt: now - 3 * HOUR, windows: [win()] }), now)).toMatch(/^更新于 /);
    expect(quotaStaleLine(account("Codex", "a", { updatedAt: null, windows: [win()] }), now)).toBe("更新时间未知");
  });

  test("an account with no figures has no age line", () => {
    expect(quotaStaleLine(account("Codex", "a", { updatedAt: now - 9 * HOUR }), now)).toBe("");
  });

  const machine = (observedAt: number | undefined, limited = false): MachineQuota => ({
    id: "m", name: "m", state: "reported",
    runtimes: [{ runtime: "Claude Code", accountCount: 1, login: "logged_in", windows: [
      { window: "five_hour", remaining: limited ? 0 : 0.6, resetAt: now + HOUR, ...(observedAt !== undefined && { observedAt }), limited },
    ] }],
  });

  test("projectQuotaStatus marks an account stale only when every figure is observed and old", () => {
    expect(projectQuotaStatus([machine(now - 3 * HOUR)], now)[0]?.stale).toBe(true);
    expect(quotaState(projectQuotaStatus([machine(now - 3 * HOUR)], now)[0]!)).toBe("unknown");
    expect(projectQuotaStatus([machine(now - MIN)], now)[0]?.stale).toBeUndefined();
    expect(projectQuotaStatus([machine(undefined)], now)[0]?.stale).toBeUndefined();
    expect(projectQuotaStatus([machine(now - 3 * HOUR)])[0]?.stale).toBeUndefined();
  });

  test("a limit with its reset still ahead stays a limit however old the reading", () => {
    const [limited] = projectQuotaStatus([machine(now - 3 * HOUR, true)], now);
    expect(limited?.stale).toBeUndefined();
    expect(quotaState(limited!)).toBe("limited");
  });
});

test("density and runtime count use the width of the main panel", () => {
  for (const [width, density, count] of [[960, "full", 3], [959, "medium", 2], [720, "medium", 2], [719, "numbers", 1]] as const) {
    expect(statusDensity(width)).toBe(density);
    expect(statusSlots(width)).toBe(count);
  }
});

test("turn counters use only the latest explicit UTC daily total, never a capped thread breakdown or cached tokens", () => {
  const now = Date.UTC(2026, 11, 10, 12);
  const latest = { day: "2026-12-10", at: now, cached: 10 };
  // ReportedUsage.turns orders by at DESC, thread DESC. The most recent thread ties the daily total.
  const turns = [
    { ...latest, thread: "b", input: 32, output: 4 },
    { ...latest, thread: "", input: 200, output: 25, cached: 50 },
    { ...latest, thread: "a", at: now - MIN, input: 60, output: 8 },
    { ...latest, thread: "", day: "2026-12-09", at: now - DAY, input: 400, output: 40 },
  ];
  const read = (turnUsage: typeof turns) => statusReadings([{
    id: "mac", online: true, name: "Mac", lastSeen: "", runtimes: [
      { id: "agy", profiles: ["agy_native_default"], login: "logged_in", version: null, accountCount: 1, limits: [], turnUsage },
    ],
  }], [], now).rows[0]!;
  for (const order of [turns, [...turns].reverse()]) {
    expect(read(order)).toMatchObject({ runtime: "Antigravity", at: now, value: "225", period: "12-10", description: "输入与输出" });
  }
  expect(read(turns.filter(row => row.thread))).toMatchObject({ runtime: "Antigravity", value: "—" });
});

describe("status bar HTTP readings", () => {
  const now = Date.UTC(2026, 11, 10, 12);
  const source: UsageSourceReport = {
    runtime: "codex", id: "relay", host: "relay.example", at: now, values: { used: 99, limit: 100 },
  };
  const quota = account("Codex", "active", { updatedAt: now - MIN,
    windows: [{ window: "weekly", lengthMin: 10080, used: 0.25, resetAt: now + HOUR }] });
  const read = (usageSources: UsageSourceReport[], accounts: StatusAccount[] = []) => statusReadings([{
    id: "mac", online: true, name: "Mac", lastSeen: "",
    runtimes: [{ id: "codex", version: null, accountCount: 1, limits: [], login: "logged_in" }],
    machineSettings: { daemonVersion: "1", labelRevision: 1, registeredProjects: 0, usageSources },
  }], accounts, now).rows[0]!;

  test("a failed refresh, stale observation or elapsed reset cannot warn or displace a healthy reading", () => {
    for (const stale of [
      { ...source, error: "HTTP 503" },
      { ...source, at: now - USAGE_STALE_MS - 1, values: { ...source.values, reset: now + HOUR } },
      { ...source, at: now + USAGE_CLOCK_SKEW_MS + 1 },
      { ...source, values: { ...source.values, reset: now } },
      { ...source, values: { ...source.values, reset: (now - MIN) / 1000 } },
    ]) {
      const previous = read([stale]);
      expect(previous).toMatchObject({ value: "1%", at: stale.at, stale: true, period: "上次" });
      expect(lowRemaining(previous)).toBe(false);
      expect(read([stale], [quota])).toMatchObject({ value: "75%", stale: false });
      const healthy = { ...source, id: "healthy", at: now - MIN, values: { tokens: 341 } };
      for (const runtime of ["codex", "all"]) {
        expect(read([stale, { ...healthy, runtime }])).toMatchObject({ value: "341", period: "Token", stale: false });
      }
    }
  });

  test("fresh percentages still warn with seconds or milliseconds and at both clock boundaries", () => {
    for (const reset of [now + MIN, (now + MIN) / 1000]) {
      for (const at of [now - USAGE_STALE_MS, now + USAGE_CLOCK_SKEW_MS]) {
        const current = read([{ ...source, at, values: { ...source.values, reset } }], [quota]);
        expect(current).toMatchObject({ value: "1%", period: "剩余", stale: false });
        expect(lowRemaining(current)).toBe(true);
      }
    }
  });

  test("machine-wide last successful token, balance and used figures also carry their stale marker", () => {
    for (const [key, value] of [["tokens", "42"], ["balance", "$42.00"], ["used", "42"]] as const) {
      const failed = { ...source, runtime: "all", values: { [key]: 42 }, error: "HTTP 503" };
      expect(read([failed])).toMatchObject({ value, stale: true, period: "上次" });
      expect(read([failed], [quota])).toMatchObject({ value: "75%", stale: false });
    }
  });
});

test("relay balances retain cents and all-runtime sources only fill missing readings", () => {
  const now = Date.now();
  const base = { version: null, accountCount: 1, limits: [], login: "logged_in" as const };
  const machine: Machine = { id: "mac", online: true, name: "Mac", lastSeen: "", runtimes: [
    { ...base, id: "codex" }, { ...base, id: "claude" },
    { ...base, id: "agy", profiles: ["agy_native_default"], nativeUsage: [
      { label: "Gemini · weekly 剩余", unit: "%", value: 63, at: now - MIN },
    ] },
  ], machineSettings: { daemonVersion: "1", labelRevision: 1, registeredProjects: 0, usageSources: [
    { id: "relay", host: "relay.example", runtime: "all", at: now, values: { balance: 42.8, used: 17.2 } },
  ] } };
  const quota = account("Codex", "active", { updatedAt: now - MIN,
    windows: [{ window: "weekly", lengthMin: 10080, used: 0.25, resetAt: now + HOUR }] });
  const readings = () => statusReadings([machine], [quota], now).rows;
  expect(readings().find(r => r.runtime === "Claude Code")).toMatchObject({ value: "$42.80", period: "余额" });
  const sources = machine.machineSettings!.usageSources!;
  sources.push({ id: "urgent", host: "shared.example", runtime: "all", at: now, values: { used: 99, limit: 100 } });
  expect(readings().find(r => r.runtime === "Codex")?.value).toBe("75%");
  expect(readings().find(r => r.runtime === "Antigravity")?.value).toBe("63%");
  expect(readings().find(r => r.runtime === "Claude Code")?.value).toBe("1%");
  sources.push({ id: "dedicated", host: "claude.example", runtime: "claude", at: now - MIN, values: { balance: 42.8 } });
  for (const order of [sources, [...sources].reverse()]) {
    machine.machineSettings!.usageSources = order;
    expect(readings().find(r => r.runtime === "Claude Code")).toMatchObject({ value: "$42.80", period: "余额" });
  }
});

test("native usage is not duplicated by empty quota accounts or unrelated retry placeholders", () => {
  const now = Date.now();
  const base = { version: null, accountCount: 1, limits: [], login: "logged_in" as const };
  const machine: Machine = { id: "mac", online: true, name: "Mac", lastSeen: "", runtimes: [
    { ...base, id: "agy", profiles: ["agy_native_default"], nativeUsage: [
      { label: "Gemini Models", value: 24, unit: "%", at: now },
    ] },
    { ...base, id: "opencode", profiles: ["opencode_native_default"], nativeUsage: [
      { label: "今日输入", value: 30200, unit: "tokens", at: now },
    ] },
    { ...base, id: "dsh", profiles: ["dsh_native_default"] },
    { ...base, id: "grok", profiles: ["grok_native_default"] },
    { ...base, id: "codex" },
  ] };
  const empty = (runtime: StatusAccount["runtime"]): StatusAccount => ({ runtime, account: runtime,
    label: "当前账号", machines: ["mac"], billing: "window", limited: null, updatedAt: null, windows: [] });
  const { accounts, rows } = statusReadings([machine],
    [empty("Antigravity"), empty("OpenCode"), empty("DSH"), empty("Codex")], now);
  expect(accounts.map(account => account.runtime)).toEqual(["Codex"]);
  expect(rows.map(row => [row.runtime, row.value])).toEqual([
    ["Antigravity", "24%"], ["Codex", "—"],
  ]);
});

test("quota details keep each machine's latest model windows, exclude invalid samples and retain the strip's one priority reading", () => {
  const now = Date.now();
  const sample = { label: "A · weekly 剩余", unit: "%" as const, value: 60, at: now, resetAt: now + HOUR };
  const machine = (id: string, login: "logged_in" | "logged_out" = "logged_in"): Machine => ({
    id, name: id, online: true, lastSeen: "", runtimes: [{
      id: "agy", version: null, login, accountCount: 1, profiles: ["agy_native_default"], limits: [],
      nativeUsage: [sample, { ...sample, value: 70, at: now - MIN },
        { ...sample, label: "B · weekly 剩余", value: 10, at: now + MIN },
        { ...sample, label: "expired", resetAt: now }, { ...sample, label: "future", at: now + USAGE_CLOCK_SKEW_MS + 1 },
        { ...sample, label: "negative", value: -1 }, { ...sample, label: "over", value: 120 },
        { ...sample, label: "nan", value: NaN }, { ...sample, label: "   " }],
    }],
  });
  const result = statusReadings([machine("one"), machine("two"), machine("hidden", "logged_out")], [], now);
  expect(result.rows.map(row => row.value)).toEqual(["10%"]);
  expect(result.details("Antigravity").map(g => [g.machine, ...g.readings.map(r => r.value)])).toEqual([
    ["one", "60%", "10%"], ["two", "60%", "10%"],
  ]);
  const limited: StatusAccount = { runtime: "Antigravity", account: "a", label: "账号 1", machines: ["one"],
    billing: "window", limited: { window: "weekly", resetAt: now + HOUR }, windows: [], updatedAt: now };
  const quotaWins = statusReadings([machine("one")], [limited], now);
  expect(quotaWins.rows[0]?.limited).toBe(true);
  expect(quotaWins.details("Antigravity")[0]?.readings.map(r => r.value)).toEqual(["60%", "10%"]);
});

test("only verified logins on the reporting machine contribute account, native and model readings", () => {
  const now = Date.now();
  const base = { version: null, accountCount: 1, limits: [], login: "logged_in" as const };
  const machine: Machine = { id: "ok", online: true, name: "A", lastSeen: "", runtimes: [
    { ...base, id: "claude", login: "logged_out" },
    { ...base, id: "cursor", login: "unknown" },
    { ...base, id: "codex", limits: [{ window: "primary", limited: false, remaining: 0.1, resetAt: now + HOUR }] },
    { ...base, id: "dsh" },
    { ...base, id: "grok", healthy: false },
    { ...base, id: "agy", profiles: ["agy_native_default"], nativeUsage: [
      { label: "Gemini Models · weekly 剩余", value: 27, unit: "%", at: now },
    ] },
    { ...base, id: "opencode", profiles: ["opencode_native_default"], nativeUsage: [
      { label: "今日输入", value: 72513, unit: "tokens", at: now },
    ] },
  ] };
  const account: StatusAccount = { account: "active", runtime: "Codex", label: "当前账号", machines: ["ok", "hidden"],
    billing: "window", limited: null, updatedAt: now, windows: [{ window: "primary", lengthMin: 300, used: 0.9, resetAt: now + HOUR }] };
  const { rows, accounts } = statusReadings([machine], [account, { ...account, runtime: "Claude Code" }, { ...account, machines: ["hidden"] }], now);
  expect(accounts.map(a => a.machines)).toEqual([["ok"]]);
  expect(rows.map(({ runtime, value, period }) => [runtime, value, period])).toEqual([
    ["Codex", "10%", "1h"], ["Antigravity", "27%", "周"],
  ]);
  // Offline and presenceUnknown machines must never leak live quota readings.
  expect(statusReadings([{ ...machine, online: false }], [account], now).rows).toEqual([]);
  expect(statusReadings([{ ...machine, presenceUnknown: true }], [account], now).rows).toEqual([]);
  expect(runtimeRemaining(machine, "Codex", now)).toBe(0.1);
  expect(runtimeRemaining(machine, "Codex", now + HOUR)).toBeNull();
  expect(runtimeRemaining({ ...machine, online: false }, "Codex", now)).toBeNull();
});
