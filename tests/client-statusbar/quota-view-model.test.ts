import { describe, expect, test } from "bun:test";
import { USAGE_STALE_MS, type RuntimeQuotaGroup, type RuntimeSummary } from "@bosun/identity";
import {
  buildPopoverQuotaView,
  extractRuntimeQuotaGroups,
  formatResetShort,
  isLowRemaining,
  LOW_REMAINING,
  parseNativeUsageQuotaGroups,
  shortWindowLabel,
} from "../../apps/client/src/data/quota-view-model";
import { runtimeRemaining, statusReadings, type StatusAccount } from "../../apps/client/src/data/status";
import { quotaFailures } from "../../apps/client/src/data/quota-error";
import type { Machine } from "../../apps/client/src/data/types";
import { usageAccounts, usageBarRuntimes, usageHistory } from "../../apps/client/src/data/usage-history";
import { hasFresherQuota, hasMissingLiveQuota, quotaObservationDigest, usageQuota } from "../../apps/client/src/data/usage-quota";
import { quotaGroups } from "../../apps/client/src/data/usage-quota-groups";
import { VISIBLE_RUNTIMES } from "../../apps/client/src/data/runtime-registry";
import { limitsView } from "../../apps/client/src/ui/mobile/usageLimitsModel";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 13, 10, 0);

const baseRuntime = (id: RuntimeSummary["id"], over: Partial<RuntimeSummary> = {}): RuntimeSummary => ({
  id,
  version: "1.0.0",
  login: "logged_in",
  accountCount: 1,
  healthy: true,
  limits: [],
  ...(id === "agy" && { profiles: ["agy_native_default"] }),
  ...(id === "opencode" && { profiles: ["opencode_native_default"] }),
  ...(id === "dsh" && { profiles: ["dsh_native_default"] }),
  ...(id === "grok" && { profiles: ["grok_native_default"] }),
  ...over,
});

const agyGroups = (at = NOW): RuntimeQuotaGroup[] => [
  {
    key: "gemini",
    label: "Gemini 模型",
    windows: [
      // Intentionally out of order (weekly before five_hour) to verify consistent five_hour-first sorting.
      { window: "weekly", remaining: 0.22, resetAt: NOW + 19 * HOUR + 14 * MIN, observedAt: at, limited: false },
      { window: "five_hour", remaining: 1, resetAt: NOW + 5 * HOUR, observedAt: at, limited: false, notStarted: true },
    ],
  },
  {
    key: "3p",
    label: "Claude & GPT 模型",
    windows: [
      { window: "five_hour", remaining: 0.97, resetAt: NOW + 3 * HOUR + 24 * MIN, observedAt: at, limited: false },
      { window: "weekly", remaining: 0.68, resetAt: NOW + 6 * DAY + 15 * HOUR, observedAt: at, limited: false },
    ],
  },
];

describe("quota-view-model thresholds and formatting", () => {
  test("LOW_REMAINING is 0.15 and handles floating-point 1 - 0.85 consistently", () => {
    expect(LOW_REMAINING).toBe(0.15);
    expect(isLowRemaining(0.15)).toBe(true);
    expect(isLowRemaining(1 - 0.85)).toBe(true);
    expect(isLowRemaining(0.149)).toBe(true);
    expect(isLowRemaining(0.151)).toBe(false);
    expect(isLowRemaining(1 - 0.849)).toBe(false);
    expect(isLowRemaining(0.9, true)).toBe(true);
    expect(isLowRemaining(null, true)).toBe(true);
    expect(isLowRemaining(null, false)).toBe(false);
  });

  test("shortWindowLabel and formatResetShort produce crisp compact labels", () => {
    expect(shortWindowLabel("five_hour")).toBe("5小时");
    expect(shortWindowLabel("weekly")).toBe("每周");
    expect(shortWindowLabel("primary")).toBe("主窗口");
    expect(shortWindowLabel("secondary")).toBe("副窗口");
    expect(shortWindowLabel("unknown")).toBe("当前");

    expect(formatResetShort(NOW + 5 * HOUR, NOW, true)).toBe("未开始");
    expect(formatResetShort(NOW + 3 * HOUR + 24 * MIN, NOW)).toBe("3h24m 重置");
    expect(formatResetShort(NOW + 6 * DAY + 15 * HOUR, NOW)).toBe("6d15h 重置");
    expect(formatResetShort(NOW + 19 * HOUR + 14 * MIN, NOW)).toBe("19h14m 重置");
    expect(formatResetShort(NOW + 45 * MIN, NOW)).toBe("45m 重置");
    expect(formatResetShort(NOW, NOW)).toBe("");
    expect(formatResetShort(NOW - MIN, NOW)).toBe("");
    expect(formatResetShort(null, NOW)).toBe("");
  });
});

describe("extractRuntimeQuotaGroups", () => {
  const machine = (over: Partial<Machine> = {}): Machine => ({
    id: "m1",
    name: "Mac mini",
    online: true,
    lastSeen: "",
    ...over,
  });

  test("priority 1: structured runtime.quotaGroups outranks accounts, limits, and nativeUsage", () => {
    const rt = baseRuntime("agy", {
      quotaGroups: agyGroups(),
      limits: [{ window: "five_hour", remaining: 0.5, resetAt: NOW + HOUR, observedAt: NOW, limited: false }],
      nativeUsage: [
        { label: "Gemini Models · weekly 剩余", value: 11, unit: "%", at: NOW, resetAt: NOW + HOUR },
        { label: "今日输入", value: 144_000, unit: "tokens", at: NOW },
      ],
    });
    const groups = extractRuntimeQuotaGroups(machine(), rt, NOW);
    expect(groups).toHaveLength(2);
    expect(groups[0]!.label).toBe("Gemini 模型");
    expect(groups[0]!.windows.map(w => [w.window, w.shortLabel, w.percentText, w.notStarted, w.resetShortText])).toEqual([
      ["five_hour", "5小时", "100%", true, "未开始"],
      ["weekly", "每周", "22%", false, "19h14m 重置"],
    ]);
    expect(groups[1]!.label).toBe("Claude & GPT 模型");
    expect(groups[1]!.windows.map(w => [w.window, w.percentText, w.resetShortText])).toEqual([
      ["five_hour", "97%", "3h24m 重置"],
      ["weekly", "68%", "6d15h 重置"],
    ]);
  });

  test("priority 2: machine.usage.accounts outranks runtime.limits and numbers multiple accounts", () => {
    const m = machine({
      usage: {
        v: 1,
        accounts: [
          { id: "use_b", runtime: "codex", windows: [{ window: "weekly", remaining: 0.68, resetAt: NOW + 6 * DAY, observedAt: NOW, limited: false }] },
          { id: "use_a", runtime: "codex", windows: [{ window: "five_hour", remaining: 0.4, resetAt: NOW + 2 * HOUR, observedAt: NOW, limited: false }] },
        ],
      },
    });
    const rt = baseRuntime("codex", {
      limits: [{ window: "five_hour", remaining: 0.99, resetAt: NOW + HOUR, observedAt: NOW, limited: false }],
    });
    const groups = extractRuntimeQuotaGroups(m, rt, NOW);
    expect(groups.map(g => [g.label, g.windows[0]!.percentText])).toEqual([
      ["账号 1", "40%"],
      ["账号 2", "68%"],
    ]);
  });

  test("priority 3: runtime.limits is used when quotaGroups and accounts are absent", () => {
    const rt = baseRuntime("claude", {
      limits: [
        { window: "weekly", remaining: 0.55, resetAt: NOW + 3 * DAY, observedAt: NOW, limited: false },
        { window: "five_hour", remaining: 0.12, resetAt: NOW + 2 * HOUR, observedAt: NOW, limited: false },
      ],
    });
    const groups = extractRuntimeQuotaGroups(machine(), rt, NOW);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.label).toBeUndefined();
    expect(groups[0]!.windows.map(w => [w.shortLabel, w.percentText, w.low])).toEqual([
      ["5小时", "12%", true],
      ["每周", "55%", false],
    ]);
  });

  test("priority 4: legacy nativeUsage parses % entries into groups and NEVER includes tokens or 次 counters", () => {
    const rt = baseRuntime("agy", {
      nativeUsage: [
        { label: "Gemini Models · weekly 剩余", value: 22, unit: "%", at: NOW, resetAt: NOW + 19 * HOUR + 14 * MIN },
        { label: "Gemini Models · 5h 剩余", value: 88, unit: "%", at: NOW, resetAt: NOW + 4 * HOUR },
        { label: "今日输入", value: 144_000, unit: "tokens", at: NOW },
        { label: "请求次数", value: 42, unit: "次", at: NOW },
      ],
    });
    const groups = extractRuntimeQuotaGroups(machine(), rt, NOW);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.label).toBe("Gemini Models");
    expect(groups[0]!.windows.map(w => [w.shortLabel, w.percentText, w.resetShortText])).toEqual([
      ["5小时", "88%", "4h 重置"],
      ["每周", "22%", "19h14m 重置"],
    ]);

    // Token-only nativeUsage produces zero quota groups.
    expect(parseNativeUsageQuotaGroups([
      { label: "今日输入", value: 144_000, unit: "tokens", at: NOW },
      { label: "今日请求", value: 12, unit: "次", at: NOW },
    ], NOW)).toEqual([]);
  });

  test("expired windows (resetAt <= now) are dropped and never stuck at countdowns", () => {
    const rt = baseRuntime("agy", {
      quotaGroups: [{
        key: "gemini",
        label: "Gemini 模型",
        windows: [
          { window: "five_hour", remaining: 0.5, resetAt: NOW, observedAt: NOW - HOUR, limited: false },
          { window: "weekly", remaining: 0.2, resetAt: NOW - MIN, observedAt: NOW - HOUR, limited: false },
        ],
      }],
      limits: [{ window: "five_hour", remaining: 0.3, resetAt: NOW - 1, observedAt: NOW - HOUR, limited: false }],
      nativeUsage: [{ label: "Gemini · weekly 剩余", value: 15, unit: "%", at: NOW - MIN, resetAt: NOW }],
    });
    expect(extractRuntimeQuotaGroups(machine(), rt, NOW)).toEqual([]);
  });

  test("excludes hidden runtimes, disabled runtimes, offline/unknown machines, and unauthenticated logins", () => {
    const validLimits = [{ window: "five_hour" as const, remaining: 0.5, resetAt: NOW + HOUR, observedAt: NOW, limited: false }];
    expect(extractRuntimeQuotaGroups(machine(), baseRuntime("opencode", { limits: validLimits }), NOW)).toEqual([]);
    expect(extractRuntimeQuotaGroups(machine(), baseRuntime("dsh", { limits: validLimits }), NOW)).toEqual([]);
    expect(extractRuntimeQuotaGroups(machine(), baseRuntime("grok", { limits: validLimits }), NOW)).toEqual([]);
    expect(extractRuntimeQuotaGroups(machine({ online: false }), baseRuntime("codex", { limits: validLimits }), NOW)).toEqual([]);
    expect(extractRuntimeQuotaGroups(machine({ presenceUnknown: true }), baseRuntime("codex", { limits: validLimits }), NOW)).toEqual([]);
    expect(extractRuntimeQuotaGroups(machine(), baseRuntime("codex", { login: "logged_out", limits: validLimits }), NOW)).toEqual([]);
    expect(extractRuntimeQuotaGroups(machine(), baseRuntime("codex", { login: "unknown", apiKeyAuth: true, limits: validLimits }), NOW)).toEqual([]);
    expect(extractRuntimeQuotaGroups(machine({
      machineSettings: { daemonVersion: "1", labelRevision: 1, registeredProjects: 0, runtimePreferences: { revision: 1, disabled: ["codex"] } },
    }), baseRuntime("codex", { limits: validLimits }), NOW)).toEqual([]);
  });
});

describe("buildPopoverQuotaView", () => {
  test("unifies all 3 visible runtimes, sorts urgent first and healthy in VISIBLE_RUNTIMES order, and eliminates ghost rows", () => {
    const host: Machine = {
      id: "mini",
      name: "Mac mini",
      online: true,
      lastSeen: "",
      runtimes: [
        baseRuntime("claude", {
          limits: [{ window: "five_hour", remaining: 0.82, resetAt: NOW + 2 * HOUR, observedAt: NOW - MIN, limited: false }],
        }),
        baseRuntime("codex", {
          limits: [{ window: "weekly", remaining: 0.12, resetAt: NOW + 3 * DAY, observedAt: NOW - 2 * MIN, limited: false }],
        }),
        baseRuntime("agy", {
          quotaGroups: agyGroups(NOW),
        }),
        baseRuntime("opencode", {
          nativeUsage: [{ label: "今日输入", value: 144_000, unit: "tokens", at: NOW }],
        }),
      ],
    };
    const emptyAgyAccount: StatusAccount = {
      account: "mini:Antigravity", runtime: "Antigravity", label: "当前账号", machines: ["mini"],
      billing: "window", limited: null, updatedAt: null, windows: [],
    };
    const view = buildPopoverQuotaView([host], "connected", NOW, { accounts: [emptyAgyAccount] });
    expect(view.sharedMachineName).toBe("Mac mini");
    expect(view.multiMachine).toBe(false);
    // Codex (12% <= 15%) is urgent and hoists to top; Claude (82%) and Antigravity (22%) follow in VISIBLE_RUNTIMES order.
    expect(view.sections.map(s => [s.runtime, s.title])).toEqual([
      ["Codex", "Codex"],
      ["Claude Code", "Claude"],
      ["Antigravity", "Antigravity"],
    ]);
    // Ghost empty Antigravity account did NOT create a missing placeholder beside structured quotaGroups.
    const agySection = view.sections.find(s => s.runtime === "Antigravity")!;
    expect(agySection.groups.every(g => g.emptyState === undefined)).toBe(true);
    expect(agySection.groups.map(g => g.label)).toEqual(["Gemini 模型", "Claude & GPT 模型"]);
  });

  test("marks stale windows when observedAt is older than USAGE_STALE_MS or missing", () => {
    const host: Machine = {
      id: "mini",
      name: "Mac mini",
      online: true,
      lastSeen: "",
      runtimes: [
        baseRuntime("claude", {
          limits: [{ window: "five_hour", remaining: 0.7, resetAt: NOW + 2 * HOUR, observedAt: NOW - USAGE_STALE_MS - 1, limited: false }],
        }),
      ],
    };
    const view = buildPopoverQuotaView([host], "connected", NOW);
    expect(view.sections[0]!.groups[0]!.windows[0]!.stale).toBe(true);
  });

  test("returns empty sections when disconnected or machines are offline/presenceUnknown", () => {
    const host: Machine = {
      id: "mini",
      name: "Mac mini",
      online: true,
      lastSeen: "",
      runtimes: [baseRuntime("agy", { quotaGroups: agyGroups() })],
    };
    expect(buildPopoverQuotaView([host], "reconnecting", NOW).sections).toEqual([]);
    expect(buildPopoverQuotaView([{ ...host, online: false }], "connected", NOW).sections).toEqual([]);
    expect(buildPopoverQuotaView([{ ...host, presenceUnknown: true }], "connected", NOW).sections).toEqual([]);
  });

  test("multi-machine merges shared account ids with newest observation and labels distinct machines", () => {
    const m1: Machine = {
      id: "m1", name: "Mac mini", online: true, lastSeen: "",
      runtimes: [baseRuntime("codex")],
      usage: { v: 1, accounts: [{ id: "use_shared", runtime: "codex", windows: [{ window: "weekly", remaining: 0.5, resetAt: NOW + DAY, observedAt: NOW - 5 * MIN, limited: false }] }] },
    };
    const m2: Machine = {
      id: "m2", name: "dev-vm", online: true, lastSeen: "",
      runtimes: [baseRuntime("codex")],
      usage: { v: 1, accounts: [{ id: "use_shared", runtime: "codex", windows: [{ window: "weekly", remaining: 0.42, resetAt: NOW + DAY, observedAt: NOW, limited: false }] }] },
    };
    const view = buildPopoverQuotaView([m1, m2], "connected", NOW);
    expect(view.multiMachine).toBe(true);
    expect(view.sharedMachineName).toBeNull();
    expect(view.sections[0]!.groups).toHaveLength(1);
    expect(view.sections[0]!.groups[0]!.machineName).toBe("Mac mini、dev-vm");
    expect(view.sections[0]!.groups[0]!.windows[0]!.percentText).toBe("42%");
  });
});

describe("V1 3-runtime lock and quotaGroups across usage-quota, usage-history, quotaGroups, limitsView, and status", () => {
  test("usageQuota, hasMissingLiveQuota, and quotaObservationDigest recognize quotaGroups and hide non-V1 runtimes", () => {
    const m = (at: number, withGroups = true): Machine => ({
      id: "m1", name: "Mac mini", online: true, lastSeen: "",
      runtimes: [
        baseRuntime("agy", { ...(withGroups && { quotaGroups: agyGroups(at) }) }),
        baseRuntime("opencode", { limits: [{ window: "five_hour", remaining: 0.5, resetAt: NOW + HOUR, observedAt: at, limited: false }] }),
        baseRuntime("dsh", { limits: [] }),
      ],
    });

    const q = usageQuota([m(NOW)], "connected", { machineId: null, runtime: null }, NOW);
    expect(q[0]?.state).toBe("reported");
    expect(q[0]?.runtimes?.map(r => r.runtime)).toEqual(["Antigravity"]);
    expect(q[0]?.runtimes?.[0]?.quotaGroups).toHaveLength(2);

    // Populated quotaGroups is NOT missing live quota; empty Antigravity IS missing live quota.
    expect(hasMissingLiveQuota([m(NOW, true)], NOW)).toBe(false);
    expect(hasMissingLiveQuota([m(NOW, false)], NOW)).toBe(true);

    // Digest tracks quotaGroups observedAt updates.
    const d1 = quotaObservationDigest([m(NOW - MIN)], NOW);
    const d2 = quotaObservationDigest([m(NOW)], NOW);
    expect(hasFresherQuota(d1, d1)).toBe(false);
    expect(hasFresherQuota(d1, d2)).toBe(true);
  });

  test("usage-quota-groups and mobile limitsView render structured quotaGroups with notStarted support and no ghost gaps", () => {
    const machine: Machine = {
      id: "m1", name: "Mac mini", online: true, lastSeen: "",
      runtimes: [baseRuntime("agy", { quotaGroups: agyGroups() })],
    };
    const reported = usageQuota([machine], "connected", { machineId: null, runtime: null }, NOW);

    const desktopGroups = quotaGroups(reported, VISIBLE_RUNTIMES.map(r => r.label));
    expect(desktopGroups).toHaveLength(1);
    expect(desktopGroups[0]!.runtime).toBe("Antigravity");
    expect(desktopGroups[0]!.gaps).toEqual([]);
    expect(desktopGroups[0]!.windows.map(w => [w.groupLabel, w.window, w.bars[0]!.limit.notStarted])).toEqual([
      ["Gemini 模型", "weekly", undefined],
      ["Claude & GPT 模型", "weekly", undefined],
      ["Claude & GPT 模型", "five_hour", undefined],
      ["Gemini 模型", "five_hour", true],
    ]);

    const mobile = limitsView(reported, "connected", NOW);
    expect(mobile.sections).toHaveLength(1);
    expect(mobile.sections[0]!.silent).toEqual([]);
    expect(mobile.sections[0]!.blocks.map(b => [b.label, b.headline.text, b.reset, b.rows[0]!.pace === null])).toEqual([
      ["Gemini 模型 · 会话（5 小时）", "100%", "未开始", true],
      ["Gemini 模型 · 每周", "22%", expect.stringContaining("重置"), false],
      ["Claude & GPT 模型 · 会话（5 小时）", "97%", expect.stringContaining("重置"), false],
      ["Claude & GPT 模型 · 每周", "68%", expect.stringContaining("重置"), false],
    ]);
  });

  test("usage-history filters hidden runtimes from pickers, accounts, and totals", () => {
    const day = "2026-12-13";
    const machine: Machine = {
      id: "m1", name: "Mac mini", online: true, lastSeen: "",
      runtimes: [baseRuntime("claude"), baseRuntime("opencode"), baseRuntime("dsh")],
      usage: {
        v: 1,
        accounts: [
          { id: "acc_claude", runtime: "claude", windows: [] },
          { id: "acc_dsh", runtime: "dsh", windows: [] },
          { id: "acc_opencode", runtime: "opencode", windows: [] },
        ],
        history: {
          at: NOW, from: day, through: day, foldedAccounts: false,
          days: [
            { day, runtime: "claude", account: "acc_claude", input: 100, output: 50, requests: 1, unpriced: 0, costUsd: 1.5 },
            { day, runtime: "opencode", account: "acc_opencode", input: 500, output: 200, requests: 2, unpriced: 0, costUsd: 9.0 },
            { day, runtime: "dsh", account: "acc_dsh", input: 300, output: 100, requests: 1, unpriced: 0, costUsd: 3.0 },
          ],
        },
      },
    };
    expect(usageBarRuntimes([machine], null, "cost").map(r => r.label)).toEqual(["Claude Code"]);
    expect(usageAccounts([machine], { machineId: null, runtime: null })).toEqual(["acc_claude"]);
    const report = usageHistory([machine], { machineId: null, runtime: null }, NOW);
    expect(report?.usage.map(u => u.runtime)).toEqual(["Claude Code"]);
    expect(report?.usage[0]?.costUsd).toBe(1.5);
  });

  test("statusReadings and runtimeRemaining recognize structured quotaGroups cleanly", () => {
    const host: Machine = {
      id: "m1", name: "Mac mini", online: true, lastSeen: "",
      runtimes: [baseRuntime("agy", { quotaGroups: agyGroups() })],
    };
    expect(runtimeRemaining(host, "Antigravity", NOW)).toBe(0.22);
    const result = statusReadings([host], [], NOW);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({ runtime: "Antigravity", value: "22%", period: "19h14m" });
  });
});

describe("Build 47 quota identity, unknown/offline/stale honesty, and canonical numbering", () => {
  test("distinct accounts with identical 58%/resetAt stay separate, unknown identity stays separate, offline is excluded, and staleNote stays honest", () => {
    const resetAt = NOW + 5 * DAY;
    const staleAt = NOW - 2 * HOUR;
    const mk = (id: string, name: string, accountId: string | null, opts: { online?: boolean; observedAt?: number; remaining?: number | null } = {}): Machine => ({
      id,
      name,
      online: opts.online ?? true,
      lastSeen: "",
      runtimes: [baseRuntime("codex", {
        ...(accountId === null && {
          limits: [{ window: "weekly", remaining: opts.remaining ?? 0.58, resetAt, observedAt: opts.observedAt ?? NOW, limited: false }],
        }),
      })],
      ...(accountId !== null && {
        usage: {
          v: 1,
          accounts: [{
            id: accountId,
            runtime: "codex",
            windows: [{ window: "weekly", remaining: opts.remaining ?? 0.58, resetAt, observedAt: opts.observedAt ?? NOW, limited: false }],
          }],
        },
      }),
    });

    // 1. Two DISTINCT canonical accounts with identical 58% and resetAt MUST NOT merge (2 groups, never summed).
    const distinct = buildPopoverQuotaView([
      mk("m1", "MacBook Pro", "use_aaaaaaaaaaaaaaaaaaaaaaaaaa"),
      mk("m2", "Mac mini", "use_bbbbbbbbbbbbbbbbbbbbbbbbbb"),
    ], "connected", NOW);
    expect(distinct.sections).toHaveLength(1);
    expect(distinct.sections[0]!.groups).toHaveLength(2);
    expect(distinct.sections[0]!.groups.map(g => [g.label, g.windows[0]!.percentText])).toEqual([
      ["账号 1", "58%"],
      ["账号 2", "58%"],
    ]);

    // 2. Unknown identity (no usage.accounts) with identical 58%/resetAt NEVER merges into identified account.
    const mixedUnknown = buildPopoverQuotaView([
      mk("m1", "MacBook Pro", "use_aaaaaaaaaaaaaaaaaaaaaaaaaa"),
      mk("m2", "Legacy Box", null),
    ], "connected", NOW);
    expect(mixedUnknown.sections[0]!.groups).toHaveLength(2);

    // 3. Offline machine is excluded even if it had identical account/window.
    const withOffline = buildPopoverQuotaView([
      mk("m1", "MacBook Pro", "use_aaaaaaaaaaaaaaaaaaaaaaaaaa"),
      mk("m2", "Offline Mini", "use_bbbbbbbbbbbbbbbbbbbbbbbbbb", { online: false }),
    ], "connected", NOW);
    expect(withOffline.sections[0]!.groups).toHaveLength(1);
    expect(withOffline.sharedMachineName).toBe("MacBook Pro");

    // 4. Stale sample or null remaining exposes honest staleNote.
    const stale = buildPopoverQuotaView([
      mk("m1", "MacBook Pro", "use_aaaaaaaaaaaaaaaaaaaaaaaaaa", { observedAt: staleAt }),
    ], "connected", NOW);
    expect(stale.sections[0]!.groups[0]!.staleNote).toMatch(/^更新于 /);

    // 5. Equal-observedAt tie-breaking is deterministic regardless of machine order (lower remaining / measured wins).
    const a = mk("m1", "Host A", "use_aaaaaaaaaaaaaaaaaaaaaaaaaa", { remaining: 0.60, observedAt: NOW });
    const b = mk("m2", "Host B", "use_aaaaaaaaaaaaaaaaaaaaaaaaaa", { remaining: 0.58, observedAt: NOW });
    const forward = buildPopoverQuotaView([a, b], "connected", NOW);
    const reverse = buildPopoverQuotaView([b, a], "connected", NOW);
    expect(forward.sections[0]!.groups[0]!.windows[0]!.percentText).toBe("58%");
    expect(reverse.sections[0]!.groups[0]!.windows[0]!.percentText).toBe("58%");
  });
});

describe("a quota that could not be read again", () => {
  const failed = { reason: "network", at: NOW - 1 } as const;
  const agy = (over: Partial<RuntimeSummary>): Machine => ({
    id: "m1", name: "Mac mini", os: "macOS", state: "ready", online: true, lastSeenAt: NOW, projects: [], runtimes: [baseRuntime("agy", over)],
  } as unknown as Machine);

  test("keeps the last numbers, marked as cached with their time and the reason", () => {
    const machine = agy({ quotaGroups: agyGroups(NOW - 5 * MIN), quotaError: failed });
    const groups = buildPopoverQuotaView([machine], "connected", NOW).sections[0]!.groups;
    expect(groups.flatMap(group => group.windows.map(w => [w.percentText, w.stale]))).toEqual([["100%", true], ["22%", true], ["97%", true], ["68%", true]]);
    expect(groups[0]!.staleNote).toMatch(/^缓存数据，更新于 .+ · 刷新失败：网络连接失败$/);
    expect(quotaFailures([machine], NOW)).toEqual([{ text: expect.stringMatching(/^“Mac mini”的 Antigravity 额度刷新失败：网络连接失败。显示的是 .+ 的缓存数据。$/), cached: true }]);
    expect(quotaFailures([machine], NOW, "Codex")).toEqual([]);
    expect(statusReadings([machine], [], NOW).rows[0]).toMatchObject({ period: "上次" });
  });

  test("a newer number is not cached", () => {
    const machine = agy({ quotaGroups: agyGroups(NOW), quotaError: failed });
    expect(buildPopoverQuotaView([machine], "connected", NOW).sections[0]!.groups.some(group => group.staleNote || group.quotaError)).toBe(false);
  });

  test("without numbers it says why, and shows no zero", () => {
    const machine = agy({ quotaError: { reason: "timeout", at: NOW } });
    expect(quotaFailures([machine], NOW)).toEqual([{ text: "“Mac mini”的 Antigravity 额度刷新失败：读取超时。", cached: false }]);
    expect(buildPopoverQuotaView([machine], "connected", NOW).sections.flatMap(section => section.groups.flatMap(group => group.windows))).toEqual([]);
  });

  test("a missing sign-in is named, and a machine that is offline says nothing", () => {
    const machine = agy({ login: "logged_out" });
    expect(quotaFailures([machine], NOW)).toEqual([{ text: "“Mac mini”的 Antigravity 未登录，请在这台机器上重新登录。", cached: false }]);
    expect(quotaFailures([{ ...machine, online: false }], NOW)).toEqual([]);
  });
});
