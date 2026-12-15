import { describe, expect, test } from "bun:test";
import { shiftUsageDay, USAGE_DAYS, USAGE_HOUR_MS, type RuntimeSummary, type UsageSummary } from "@bosun/identity";
import { buildPopoverQuotaView } from "../../apps/client/src/data/quota-view-model";
import type { Machine } from "../../apps/client/src/data/types";
import {
  canonicalAccountLabels,
  canonicalAccountNumbers,
  usageAccounts,
  usageHistory,
} from "../../apps/client/src/data/usage-history";
import { usageQuota } from "../../apps/client/src/data/usage-quota";
import { quotaGroups } from "../../apps/client/src/data/usage-quota-groups";
import { reportNotes } from "../../apps/client/src/ui/mobile/usageCostModel";
import { limitsView } from "../../apps/client/src/ui/mobile/usageLimitsModel";

const NOW = Date.UTC(2026, 11, 14, 18, 0, 0);
const DAY = "2026-12-14";
const HOUR = Math.floor(NOW / USAGE_HOUR_MS) * USAGE_HOUR_MS;
const RESET = NOW + 5 * 86_400_000;

const SRC_MBP = "logsrc_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const SRC_MINI = "logsrc_bbbbbbbbbbbbbbbbbbbbbbbbbb";
const SRC_MINI_ALT = "logsrc_cccccccccccccccccccccccccc";

const USE_LIVE = "use_zzzzzzzzzzzzzzzzzzzzzzzzzz";
const USE_OLD = "use_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const USE_EMPTY = "use_mmmmmmmmmmmmmmmmmmmmmmmmmm";
const USE_LEGACY = "use_yyyyyyyyyyyyyyyyyyyyyyyyyy";
const USE_CLAUDE = "use_cccccccccccccccccccccccccc";

function codexRuntime(overrides: Partial<RuntimeSummary> = {}): RuntimeSummary {
  return {
    id: "codex",
    version: "0.174.0",
    login: "logged_in",
    healthy: true,
    accountCount: 1,
    limits: [],
    ...overrides,
  };
}

function claudeRuntime(overrides: Partial<RuntimeSummary> = {}): RuntimeSummary {
  return {
    id: "claude",
    version: "2.1.330",
    login: "logged_in",
    healthy: true,
    accountCount: 1,
    limits: [],
    ...overrides,
  };
}

function fullHoursUsage(
  requests: number,
  input: number,
  output: number,
  account: string,
  opts: { source?: string; at?: number; extraAccounts?: UsageSummary["accounts"]; extraDays?: NonNullable<UsageSummary["history"]>["days"] } = {},
): UsageSummary {
  const at = opts.at ?? NOW;
  const from = shiftUsageDay(DAY, 1 - USAGE_DAYS);
  const extFrom = shiftUsageDay(DAY, -89);
  const hourFrom = HOUR - 23 * USAGE_HOUR_MS;
  const dayRow = { day: DAY, runtime: "codex" as const, account, input, output, costUsd: 1.0, requests, unpriced: 0 };
  const extraDays = opts.extraDays ?? [];
  return {
    v: 1,
    ...(opts.source && { sources: { codex: opts.source } }),
    accounts: [
      {
        id: account,
        runtime: "codex",
        windows: [{ window: "weekly", remaining: 0.58, resetAt: RESET, observedAt: at, limited: false }],
      },
      ...(opts.extraAccounts ?? []),
    ],
    history: {
      at,
      from,
      through: DAY,
      foldedAccounts: false,
      days: [dayRow, ...extraDays.filter(d => d.day >= from)],
    },
    extended: {
      from: extFrom,
      days: [dayRow, ...extraDays],
      hourFrom,
      hourThrough: HOUR,
      hours: [{ hour: HOUR, runtime: "codex", account, input, output, costUsd: 1.0, requests, unpriced: 0 }],
    },
  };
}

describe("authenticated per-source usage reconciliation and unresolved legacy exclusion", () => {
  test("Build 46 physical repro: MacBook (2,734) + Native Mini (143) + exited legacy Mini with disjoint alias (143) totals 2,877, labels legacy exclusion, and preserves per-device legacy view", () => {
    const mbp: Machine = {
      id: "mbp",
      name: "MacBook Pro",
      online: true,
      lastSeen: "",
      sshHost: "example-MacBook-Pro.local",
      homeDirectory: "/Users/demo-a",
      runtimes: [codexRuntime()],
      usage: fullHoursUsage(2734, 100_000_000, 500_000, USE_LIVE, { source: SRC_MBP }),
    };
    const miniNative: Machine = {
      id: "mini-native",
      name: "demo-Mac-mini.local",
      online: true,
      lastSeen: "",
      sshHost: "demo-Mac-mini.local",
      homeDirectory: "/Users/qa2",
      runtimes: [codexRuntime()],
      usage: fullHoursUsage(143, 4_354_400, 15_600, USE_LIVE, { source: SRC_MINI }),
    };
    const miniLegacy: Machine = {
      id: "mini-legacy",
      name: "demo-Mac-mini.local (legacy)",
      online: false,
      lastSeen: "2h ago",
      sshHost: "demo-Mac-mini.local",
      homeDirectory: "/Users/qa2",
      runtimes: [codexRuntime()],
      // Exited legacy writer: lacks `usage.sources`, has stale timestamp and disjoint legacy account alias!
      usage: fullHoursUsage(143, 4_354_400, 15_600, USE_LEGACY, { at: NOW - 2 * 3_600_000 }),
    };

    const allMachines = usageHistory([mbp, miniNative, miniLegacy], { machineId: null, runtime: "Codex" }, NOW, "24h");
    expect(allMachines).not.toBeNull();
    const totalRequests = allMachines!.usage.reduce((s, r) => s + r.requests, 0);
    // Confirmed total = 2,734 + 143 = 2,877 (NOT 3,020!).
    expect(totalRequests).toBe(2877);
    expect(allMachines!.stale).toBe(false);
    expect(allMachines!.partial).toBe(false);
    expect(allMachines!.unresolvedLegacyMachines).toEqual([
      { id: "mini-legacy", name: "demo-Mac-mini.local (legacy)" },
    ]);
    expect(reportNotes(allMachines!)).toEqual([
      "已从多机合计中排除缺少来源校验的旧版记录：demo-Mac-mini.local (legacy)（可在机器筛选中单独查看）。",
    ]);

    // Single-machine historical view retains the legacy writer's full 143 requests!
    const singleLegacy = usageHistory(
      [mbp, miniNative, miniLegacy],
      { machineId: "mini-legacy", runtime: "Codex" },
      NOW,
      "24h",
    );
    expect(singleLegacy?.usage.reduce((s, r) => s + r.requests, 0)).toBe(143);
    expect(singleLegacy?.unresolvedLegacyMachines).toBeUndefined();
  });

  test("two truly distinct legacy hosts with equal sshHost, homeDirectory, account, and counts (50 each) total 100 (never heuristically merged)", () => {
    const legacyA: Machine = {
      id: "legacy-a",
      name: "dev-box-a",
      online: true,
      lastSeen: "",
      sshHost: "shared.local",
      homeDirectory: "/home/dev",
      runtimes: [codexRuntime()],
      usage: fullHoursUsage(50, 50_000, 5_000, USE_LIVE), // no `sources`
    };
    const legacyB: Machine = {
      id: "legacy-b",
      name: "dev-box-b",
      online: true,
      lastSeen: "",
      sshHost: "shared.local",
      homeDirectory: "/home/dev",
      runtimes: [codexRuntime()],
      usage: fullHoursUsage(50, 50_000, 5_000, USE_LIVE), // identical sshHost/home/account/counts, no `sources`
    };

    const report = usageHistory([legacyA, legacyB], { machineId: null, runtime: "Codex" }, NOW, "7d");
    expect(report).not.toBeNull();
    expect(report!.usage.reduce((s, r) => s + r.requests, 0)).toBe(100);
    expect(report!.unresolvedLegacyMachines).toBeUndefined();
  });

  test("two verified same-source reports reconcile ONLY overlapping buckets and preserve uncovered valid history (Dec12=100, Dec13=30 vs Dec13=30, Dec14=10 -> 140)", () => {
    const from = shiftUsageDay(DAY, 1 - USAGE_DAYS);
    const makeDay = (day: string, requests: number) => ({
      day,
      runtime: "codex" as const,
      account: USE_LIVE,
      input: requests * 1000,
      output: requests * 100,
      costUsd: requests * 0.01,
      requests,
      unpriced: 0,
    });
    const writerOld: Machine = {
      id: "mini-old-daemon",
      name: "Mini Old",
      online: false,
      lastSeen: "1d ago",
      runtimes: [codexRuntime()],
      usage: {
        v: 1,
        sources: { codex: SRC_MINI },
        accounts: [{ id: USE_LIVE, runtime: "codex", windows: [] }],
        history: {
          at: NOW - 86_400_000,
          from,
          through: "2026-12-13",
          foldedAccounts: false,
          days: [makeDay("2026-12-12", 100), makeDay("2026-12-13", 30)],
        },
      },
    };
    const writerNew: Machine = {
      id: "mini-new-daemon",
      name: "Mini New",
      online: true,
      lastSeen: "",
      runtimes: [codexRuntime()],
      usage: {
        v: 1,
        sources: { codex: SRC_MINI },
        accounts: [{ id: USE_LIVE, runtime: "codex", windows: [] }],
        history: {
          at: NOW,
          from: "2026-12-13",
          through: "2026-12-14",
          foldedAccounts: false,
          days: [makeDay("2026-12-13", 30), makeDay("2026-12-14", 10)],
        },
      },
    };

    const report = usageHistory([writerOld, writerNew], { machineId: null, runtime: "Codex" }, NOW, "7d");
    expect(report).not.toBeNull();
    const byDay = new Map(report!.usage.map(r => [r.day, r.requests]));
    expect(byDay.get("2026-12-12")).toBe(100);
    expect(byDay.get("2026-12-13")).toBe(30);
    expect(byDay.get("2026-12-14")).toBe(10);
    expect(report!.usage.reduce((s, r) => s + r.requests, 0)).toBe(140);
    // Unified source coverage combines Dec08..Dec13 and Dec13..Dec14 -> fresh & non-partial!
    expect(report!.stale).toBe(false);
    expect(report!.partial).toBe(false);
  });

  test("same physical log source and same covered hourly bucket: newer complete snapshot correcting 200 -> 100 beats older inflated snapshot, while incomplete newer snapshot falls back to complete report", () => {
    const olderAt = NOW - 5 * 60_000;
    const newerAt = NOW;
    const olderInflated: Machine = {
      id: "mini-older",
      name: "Mini Older",
      online: true,
      lastSeen: "",
      runtimes: [codexRuntime()],
      usage: fullHoursUsage(200, 2_000_000, 20_000, USE_LIVE, { source: SRC_MINI, at: olderAt }),
    };
    const newerCorrected: Machine = {
      id: "mini-newer",
      name: "Mini Newer",
      online: true,
      lastSeen: "",
      runtimes: [codexRuntime()],
      usage: fullHoursUsage(100, 1_000_000, 10_000, USE_LIVE, { source: SRC_MINI, at: newerAt }),
    };

    // Order-independent: newer complete authoritative report (100) MUST beat older inflated snapshot (200).
    for (const pair of [[olderInflated, newerCorrected], [newerCorrected, olderInflated]]) {
      const report = usageHistory(pair, { machineId: null, runtime: "Codex" }, NOW, "24h");
      expect(report).not.toBeNull();
      expect(report!.usage.reduce((s, r) => s + r.requests, 0)).toBe(100);
      expect(report!.usage.reduce((s, r) => s + r.inputTokens, 0)).toBe(1_000_000);
      expect(report!.lastScanAt).toBe(newerAt);
      expect(report!.stale).toBe(false);
      expect(report!.partial).toBe(false);
    }

    // Newer report marked `hoursIncomplete: true` MUST NOT override an older fresh complete covering report.
    const newerIncomplete: Machine = {
      ...newerCorrected,
      id: "mini-newer-incomplete",
      usage: {
        ...fullHoursUsage(40, 400_000, 4_000, USE_LIVE, { source: SRC_MINI, at: newerAt }),
        extended: {
          ...fullHoursUsage(40, 400_000, 4_000, USE_LIVE, { source: SRC_MINI, at: newerAt }).extended!,
          hoursIncomplete: true,
        },
      },
    };
    const fallbackReport = usageHistory([olderInflated, newerIncomplete], { machineId: null, runtime: "Codex" }, NOW, "24h");
    expect(fallbackReport).not.toBeNull();
    expect(fallbackReport!.usage.reduce((s, r) => s + r.requests, 0)).toBe(200);

    // When both snapshots are stale (> USAGE_STALE_MS) with complete hourly spans, newer still corrects older (200 -> 100).
    const staleOld: Machine = {
      ...olderInflated,
      id: "mini-stale-old",
      usage: fullHoursUsage(200, 2_000_000, 20_000, USE_LIVE, { source: SRC_MINI, at: NOW - 3 * 3_600_000 }),
    };
    const staleNew: Machine = {
      ...newerCorrected,
      id: "mini-stale-new",
      usage: fullHoursUsage(100, 1_000_000, 10_000, USE_LIVE, { source: SRC_MINI, at: NOW - 2 * 3_600_000 }),
    };
    const staleReport = usageHistory([staleOld, staleNew], { machineId: null, runtime: "Codex" }, NOW, "24h");
    expect(staleReport).not.toBeNull();
    expect(staleReport!.usage.reduce((s, r) => s + r.requests, 0)).toBe(100);
  });

  test("genuinely different physical log sources sharing the same Codex account keep distinct usage (summed) but ONE shared quota window", () => {
    const dirA: Machine = {
      id: "mini-profile-a",
      name: "Mini Profile A",
      online: true,
      lastSeen: "",
      sshHost: "demo-Mac-mini.local",
      homeDirectory: "/Users/qa2",
      runtimes: [codexRuntime()],
      usage: fullHoursUsage(120, 1_200_000, 12_000, USE_LIVE, { source: SRC_MINI }),
    };
    const dirB: Machine = {
      id: "mini-profile-b",
      name: "Mini Profile B",
      online: true,
      lastSeen: "",
      sshHost: "demo-Mac-mini.local",
      homeDirectory: "/Users/qa2",
      runtimes: [codexRuntime()],
      usage: fullHoursUsage(80, 800_000, 8_000, USE_LIVE, { source: SRC_MINI_ALT }),
    };

    // Usage history preserves BOTH distinct physical sources: 120 + 80 = 200 requests.
    const hist = usageHistory([dirA, dirB], { machineId: null, runtime: "Codex" }, NOW, "24h");
    expect(hist?.usage.reduce((s, r) => s + r.requests, 0)).toBe(200);

    // Live quota collapses into ONE shared quota window across all 3 quota surfaces!
    const popover = buildPopoverQuotaView([dirA, dirB], "connected", NOW);
    expect(popover.sections).toHaveLength(1);
    expect(popover.sections[0]!.groups).toHaveLength(1);
    expect(popover.sections[0]!.groups[0]!.windows[0]!.percentText).toBe("58%");

    const mq = usageQuota([dirA, dirB], "connected", { machineId: null, runtime: null }, NOW);
    const desktop = quotaGroups(mq, ["Codex"], canonicalAccountNumbers([dirA, dirB], { now: NOW, tab: "limits" }));
    expect(desktop).toHaveLength(1);
    expect(desktop[0]!.accounts).toBe(1);
    expect(desktop[0]!.shared).toBe(true);
    expect(desktop[0]!.windows[0]!.bars).toHaveLength(1);

    const mobile = limitsView(mq, "connected", NOW, undefined, canonicalAccountNumbers([dirA, dirB], { now: NOW, tab: "limits" }));
    expect(mobile.sections).toHaveLength(1);
    expect(mobile.sections[0]!.title).toBe("Codex · 2 台机器共用");
    expect(mobile.sections[0]!.blocks[0]!.rows).toHaveLength(1);
  });
});

describe("canonical account facet across Status, Limits, and History", () => {
  test("unifies shared Codex accounts, hides empty 30d alias, preserves real older 90d identity, and keeps consistent numbering across all scopes", () => {
    const oldDay = shiftUsageDay(DAY, -60); // inside 90d, outside 30d!
    const mbp: Machine = {
      id: "mbp",
      name: "MacBook Pro",
      online: true,
      lastSeen: "",
      runtimes: [codexRuntime(), claudeRuntime()],
      usage: {
        ...fullHoursUsage(2734, 10_000_000, 100_000, USE_LIVE, {
          source: SRC_MBP,
          extraAccounts: [
            // Empty MacBook alias with ZERO rows in 30d and ZERO live windows!
            { id: USE_EMPTY, runtime: "codex", windows: [] },
            // Real older Codex identity with rows 60 days ago (alphabetically BEFORE USE_LIVE!).
            { id: USE_OLD, runtime: "codex", windows: [] },
            // Live Claude account to verify provider scoping!
            {
              id: USE_CLAUDE,
              runtime: "claude",
              windows: [{ window: "five_hour", remaining: 0.85, resetAt: RESET, observedAt: NOW, limited: false }],
            },
          ],
          extraDays: [
            { day: oldDay, runtime: "codex", account: USE_OLD, input: 50_000, output: 5_000, costUsd: 0.4, requests: 12, unpriced: 0 },
            { day: DAY, runtime: "claude", account: USE_CLAUDE, input: 10_000, output: 1_000, costUsd: 0.2, requests: 4, unpriced: 0 },
          ],
        }),
        sources: { codex: SRC_MBP, claude: "logsrc_dddddddddddddddddddddddddd" },
      },
    };
    const mini: Machine = {
      id: "mini",
      name: "demo-Mac-mini.local",
      online: true,
      lastSeen: "",
      runtimes: [codexRuntime()],
      usage: fullHoursUsage(143, 4_354_400, 15_600, USE_LIVE, { source: SRC_MINI }),
    };
    const machines = [mbp, mini];

    // 1. Canonical numbers: active live Codex account (`USE_LIVE`) is ALWAYS `账号 1`,
    //    real older 90d identity (`USE_OLD`, even though alphabetically smaller!) is `账号 2`,
    //    and empty MacBook alias (`USE_EMPTY`) is completely absent!
    const nums = canonicalAccountNumbers(machines, { now: NOW, range: "90d", runtime: "Codex" });
    expect(nums.get(USE_LIVE)?.n).toBe(1);
    expect(nums.get(USE_OLD)?.n).toBe(2);
    expect(nums.has(USE_EMPTY)).toBe(false);

    // 2. StatusBar popover: ONLY 1 Codex group (`USE_LIVE`), NEVER 4 options!
    const popover = buildPopoverQuotaView(machines, "connected", NOW);
    const codexSection = popover.sections.find(s => s.runtime === "Codex");
    expect(codexSection?.groups).toHaveLength(1);
    expect(codexSection?.groups[0]?.accountId).toBe(USE_LIVE);

    // 3. Usage -> Limits (Codex): ONLY `[USE_LIVE]`, labelled `账号 1`.
    const limitsCodex = usageAccounts(machines, { machineId: null, runtime: "Codex" }, { liveOnly: true, now: NOW, range: "30d" });
    expect(limitsCodex).toEqual([USE_LIVE]);
    expect(canonicalAccountLabels(machines, { now: NOW, runtime: "Codex", tab: "limits" }, limitsCodex)(USE_LIVE)).toBe("账号 1");

    // 4. Usage -> History 30d (Codex): ONLY `[USE_LIVE]` (empty alias AND 60d-old account excluded from 30d!).
    const hist30dCodex = usageAccounts(machines, { machineId: null, runtime: "Codex" }, { liveOnly: false, now: NOW, range: "30d" });
    expect(hist30dCodex).toEqual([USE_LIVE]);

    // 5. Usage -> History 90d (Codex): `[USE_LIVE, USE_OLD]` in canonical order (`账号 1` before `账号 2`)!
    const hist90dCodex = usageAccounts(machines, { machineId: null, runtime: "Codex" }, { liveOnly: false, now: NOW, range: "90d" });
    expect(hist90dCodex).toEqual([USE_LIVE, USE_OLD]);
    const label90d = canonicalAccountLabels(machines, { now: NOW, range: "90d", runtime: "Codex", tab: "cost" }, hist90dCodex);
    expect(hist90dCodex.map(label90d)).toEqual(["账号 1", "账号 2"]);

    // 6. Machine scope: selecting `mini` in 90d only shows `[USE_LIVE]` (since `USE_OLD` was only on `mbp`).
    const hist90dMini = usageAccounts(machines, { machineId: "mini", runtime: "Codex" }, { liveOnly: false, now: NOW, range: "90d" });
    expect(hist90dMini).toEqual([USE_LIVE]);

    // 7. Provider scope: selecting `Claude Code` in 90d only shows `[USE_CLAUDE]` (`账号 1`), no Codex accounts.
    const hist90dClaude = usageAccounts(machines, { machineId: null, runtime: "Claude Code" }, { liveOnly: false, now: NOW, range: "90d" });
    expect(hist90dClaude).toEqual([USE_CLAUDE]);
    expect(canonicalAccountLabels(machines, { now: NOW, range: "90d", runtime: "Claude Code", tab: "cost" }, hist90dClaude)(USE_CLAUDE)).toBe("账号 1");

    // 8. All Providers (`runtime: null`) in 30d prefixes runtime cleanly (`Codex · 账号 1`, `Claude Code · 账号 1`).
    const hist30dAll = usageAccounts(machines, { machineId: null, runtime: null }, { liveOnly: false, now: NOW, range: "30d" });
    const labelAll = canonicalAccountLabels(machines, { now: NOW, range: "30d", runtime: null, tab: "cost" }, hist30dAll);
    expect(hist30dAll.map(labelAll)).toEqual(["Claude Code · 账号 1", "Codex · 账号 1"]);
  });
});
