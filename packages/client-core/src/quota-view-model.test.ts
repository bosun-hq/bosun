import { describe, expect, test } from "bun:test";
import { shiftUsageDay, USAGE_STALE_MS, type RuntimeQuotaGroup, type RuntimeSummary } from "@bosun/identity";
import { ProtocolError } from "@bosun/protocol";
import {
  buildPopoverQuotaView,
  compactSpan,
  DesktopBridgeDataSource,
  extractRuntimeQuotaGroups,
  formatLimitReset,
  formatResetShort,
  isLowRemaining,
  LOW_REMAINING,
  parseNativeUsageQuotaGroups,
  quotaEmptyText,
  quotaFailures,
  quotaObservationDigest,
  resetIn,
  runtimeCatalogs,
  runtimeRemaining,
  shortWindowLabel,
  statusDensity,
  statusReadings,
  statusSlots,
  threadContext,
  reportedThreadUsage,
  type Machine,
  type StatusAccount,
} from "./index.ts";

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

const baseMachine = (over: Partial<Machine> = {}): Machine => ({
  id: "m1",
  name: "Mac mini",
  os: "macOS",
  online: true,
  lastSeen: "刚刚",
  lastSeenAt: NOW,
  projects: [],
  runtimes: [],
  ...over,
});

const agyGroups = (at = NOW): RuntimeQuotaGroup[] => [
  {
    key: "gemini",
    label: "Gemini 模型",
    windows: [
      // Out of order (weekly before five_hour) to verify consistent five_hour-first sorting.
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

describe("quota-view-model thresholds and formatting (origin/main parity)", () => {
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

  test("shortWindowLabel, formatResetShort, compactSpan, resetIn and formatLimitReset produce crisp compact labels", () => {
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

    expect(compactSpan(40_000)).toBe("40s");
    expect(compactSpan(12 * MIN)).toBe("12m");
    expect(compactSpan(2 * HOUR + 48 * MIN)).toBe("2h48m");
    expect(compactSpan(2 * HOUR)).toBe("2h");
    expect(compactSpan(4 * DAY + 6 * HOUR)).toBe("4d6h");
    expect(compactSpan(4 * DAY)).toBe("4d");

    expect(resetIn(null, NOW)).toBe("重置时间未知");
    expect(resetIn(NOW, NOW)).toBe("待更新");
    expect(resetIn(NOW + 30_000, NOW)).toBe("1m");
    expect(resetIn(NOW + 2 * HOUR + 10 * MIN, NOW)).toBe("2h10m");

    const fmt = formatLimitReset(NOW + 3 * HOUR + 24 * MIN, NOW, { timeZone: "UTC" });
    expect(fmt.countdown).toBe("3 小时 24 分钟后重置");
    expect(fmt.date).not.toBeNull();
  });

  test("statusDensity and statusSlots clamp cleanly across desktop widths", () => {
    expect(statusDensity(1160)).toBe("full");
    expect(statusDensity(960)).toBe("full");
    expect(statusDensity(720)).toBe("medium");
    expect(statusDensity(680)).toBe("numbers");
    expect(statusSlots(960)).toBe(3);
    expect(statusSlots(720)).toBe(2);
    expect(statusSlots(680)).toBe(1);
    expect(statusSlots(680, { system: 260, readings: [160, 150, 150], more: 36 })).toBe(1);
    expect(statusSlots(480, { system: 320, readings: [140, 140], more: 36 })).toBe(0);
  });
});

describe("extractRuntimeQuotaGroups and buildPopoverQuotaView", () => {
  test("priority 1..4: quotaGroups > usage.accounts > limits > percentage-only nativeUsage (never tokens/次)", () => {
    const rtWithGroups = baseRuntime("agy", {
      quotaGroups: agyGroups(),
      limits: [{ window: "five_hour", remaining: 0.5, resetAt: NOW + HOUR, observedAt: NOW, limited: false }],
      nativeUsage: [
        { label: "Gemini Models · weekly 剩余", value: 11, unit: "%", at: NOW, resetAt: NOW + HOUR },
        { label: "今日输入", value: 144_000, unit: "tokens", at: NOW },
      ],
    });
    const groups1 = extractRuntimeQuotaGroups(baseMachine(), rtWithGroups, NOW);
    expect(groups1).toHaveLength(2);
    expect(groups1[0]!.label).toBe("Gemini 模型");
    expect(groups1[0]!.windows.map(w => [w.window, w.percentText, w.resetShortText])).toEqual([
      ["five_hour", "100%", "未开始"],
      ["weekly", "22%", "19h14m 重置"],
    ]);
    expect(groups1[1]!.label).toBe("Claude & GPT 模型");
    expect(groups1[1]!.windows.map(w => [w.window, w.percentText, w.resetShortText])).toEqual([
      ["five_hour", "97%", "3h24m 重置"],
      ["weekly", "68%", "6d15h 重置"],
    ]);

    const parsedNative = parseNativeUsageQuotaGroups([
      { label: "5h 剩余", value: 75, unit: "%", at: NOW, resetAt: NOW + 2 * HOUR },
      { label: "今日输入", value: 50_000, unit: "tokens", at: NOW },
      { label: "今日请求", value: 12, unit: "次", at: NOW },
    ], NOW);
    expect(parsedNative).toHaveLength(1);
    expect(parsedNative[0]!.windows).toHaveLength(1);
    expect(parsedNative[0]!.windows[0]!.window).toBe("five_hour");
    expect(parsedNative[0]!.windows[0]!.remaining).toBeCloseTo(0.75);
  });

  test("buildPopoverQuotaView sorts urgent runtimes first, hides non-V1/disabled/offline runtimes, and deduplicates ghost missing rows", () => {
    const host = baseMachine({
      id: "m1",
      name: "MacBook Pro",
      disabledRuntimes: ["agy"],
      runtimes: [
        baseRuntime("claude", {
          limits: [
            { window: "weekly", remaining: 0.74, resetAt: NOW + 4 * DAY, observedAt: NOW - MIN, limited: false },
            { window: "five_hour", remaining: 0.68, resetAt: NOW + 2 * HOUR, observedAt: NOW - MIN, limited: false },
          ],
        }),
        baseRuntime("codex", {
          limits: [
            { window: "five_hour", remaining: 0.12, resetAt: NOW + HOUR, observedAt: NOW - MIN, limited: false },
            { window: "weekly", remaining: 0.54, resetAt: NOW + 5 * DAY, observedAt: NOW - MIN, limited: false },
          ],
        }),
        baseRuntime("agy", {
          quotaGroups: agyGroups(),
        }),
        baseRuntime("cursor", {
          limits: [{ window: "five_hour", remaining: 0.05, resetAt: NOW + HOUR, observedAt: NOW, limited: false }],
        }),
      ],
    });

    const view = buildPopoverQuotaView([host], "connected", NOW);
    expect(view.sharedMachineName).toBe("MacBook Pro");
    expect(view.multiMachine).toBe(false);
    // Codex (12% <= 15%) sorts ahead of Claude (68%); disabled Antigravity and hidden Cursor excluded.
    expect(view.sections.map(s => s.runtime)).toEqual(["Codex", "Claude Code"]);
    // Every group sorts five_hour before weekly.
    expect(view.sections[1]!.groups[0]!.windows.map(w => w.window)).toEqual(["five_hour", "weekly"]);
  });

  test("distinct accounts stay separate with canonical numbering, unknown identity stays separate, offline excluded, staleNote honest", () => {
    const resetAt = NOW + 5 * DAY;
    const staleAt = NOW - USAGE_STALE_MS - HOUR;
    const mk = (
      id: string,
      name: string,
      accountId: string | null,
      opts: { online?: boolean; observedAt?: number; remaining?: number | null } = {},
    ): Machine =>
      baseMachine({
        id,
        name,
        online: opts.online ?? true,
        runtimes: [
          baseRuntime("codex", {
            ...(accountId === null && {
              limits: [{ window: "weekly", remaining: opts.remaining ?? 0.58, resetAt, observedAt: opts.observedAt ?? NOW, limited: false }],
            }),
          }),
        ],
        ...(accountId !== null && {
          usage: {
            v: 1,
            accounts: [
              {
                id: accountId,
                runtime: "codex",
                windows: [{ window: "weekly", remaining: opts.remaining ?? 0.58, resetAt, observedAt: opts.observedAt ?? NOW, limited: false }],
              },
            ],
          },
        }),
      });

    const distinct = buildPopoverQuotaView(
      [mk("m1", "MacBook Pro", "use_aaa"), mk("m2", "Mac mini", "use_bbb")],
      "connected",
      NOW,
    );
    expect(distinct.multiMachine).toBe(true);
    expect(distinct.sharedMachineName).toBeNull();
    expect(distinct.sections[0]!.groups.map(g => [g.label, g.windows[0]!.percentText])).toEqual([
      ["账号 1", "58%"],
      ["账号 2", "58%"],
    ]);

    const mixedUnknown = buildPopoverQuotaView(
      [mk("m1", "MacBook Pro", "use_aaa"), mk("m2", "Legacy Box", null)],
      "connected",
      NOW,
    );
    expect(mixedUnknown.sections[0]!.groups).toHaveLength(2);

    const withOffline = buildPopoverQuotaView(
      [mk("m1", "MacBook Pro", "use_aaa"), mk("m2", "Offline Mini", "use_bbb", { online: false })],
      "connected",
      NOW,
    );
    expect(withOffline.sections[0]!.groups).toHaveLength(1);
    expect(withOffline.sharedMachineName).toBe("MacBook Pro");

    const stale = buildPopoverQuotaView(
      [mk("m1", "MacBook Pro", "use_aaa", { observedAt: staleAt })],
      "connected",
      NOW,
    );
    expect(stale.sections[0]!.groups[0]!.staleNote).toMatch(/^更新于 /);

    // Deterministic tie-breaking regardless of machine order.
    const a = mk("m1", "Host A", "use_aaa", { remaining: 0.6, observedAt: NOW });
    const b = mk("m2", "Host B", "use_aaa", { remaining: 0.58, observedAt: NOW });
    expect(buildPopoverQuotaView([a, b], "connected", NOW).sections[0]!.groups[0]!.windows[0]!.percentText).toBe("58%");
    expect(buildPopoverQuotaView([b, a], "connected", NOW).sections[0]!.groups[0]!.windows[0]!.percentText).toBe("58%");
  });

  test("statusReadings, runtimeRemaining, fallback scheduledContinues, and quotaObservationDigest work cohesively", () => {
    const host = baseMachine({
      id: "m1",
      name: "Mac mini",
      runtimes: [
        baseRuntime("agy", { quotaGroups: agyGroups() }),
        baseRuntime("claude", { limits: [] }), // logged_in with no figures -> still yields "—" route to Retry
      ],
    });

    expect(runtimeRemaining(host, "Antigravity", NOW)).toBe(0.22);
    expect(runtimeRemaining(host, "Claude Code", NOW)).toBeNull();

    const readings = statusReadings([host], [], NOW);
    expect(readings.rows.find(r => r.runtime === "Antigravity")).toMatchObject({
      runtime: "Antigravity",
      value: "22%",
      period: "19h14m",
    });
    expect(readings.rows.find(r => r.runtime === "Claude Code")).toMatchObject({
      runtime: "Claude Code",
      value: "—",
      period: "",
    });

    const fallbackAccounts: StatusAccount[] = [
      {
        account: "acc_1",
        runtime: "Claude Code",
        label: "当前账号",
        machines: ["m1"],
        billing: "window",
        windows: [{ window: "five_hour", used: 1, resetAt: NOW + 2 * HOUR, observedAt: NOW, lengthMin: 300 }],
        limited: { window: "five_hour", resetAt: NOW + 2 * HOUR },
        updatedAt: NOW,
        scheduledContinues: [{ threadId: "thr_auto_1", title: "恢复部署测试", resumeAt: NOW + 2 * HOUR }],
      },
    ];
    const viewWithContinue = buildPopoverQuotaView([host], "connected", NOW, { accounts: fallbackAccounts });
    const claudeSec = viewWithContinue.sections.find(s => s.runtime === "Claude Code")!;
    expect(claudeSec.groups[0]!.limited).toBe(true);
    expect(claudeSec.groups[0]!.scheduledContinues?.[0]?.threadId).toBe("thr_auto_1");

    const d1 = quotaObservationDigest([host], NOW);
    expect(d1).toContain("m1:agy:g:gemini:five_hour");
    expect(d1).toContain("m1:agy:g:gemini:weekly");
  });
});

describe("DesktopBridgeDataSource honest quota projection (no invented five_hour or resetAt)", () => {
  const emptyUsage = { totalTokens: 0, totalCostUsd: 0, activeSessions: 0, daily: [], byRuntime: [], quotas: [] };

  test("legacy scalar remainingFraction falls back to window:'unknown' with resetAt:null and real lastSeenMs (never five_hour or +1h)", () => {
    const lastSeenMs = NOW - 2 * MIN;
    const bridge = new DesktopBridgeDataSource(
      { baseUrl: "http://127.0.0.1:41234", token: "tok_q1", client: "bosun-desktop" },
      {
        state: {
          connectionState: { kind: "connected" },
          authState: { kind: "local_only" },
          machines: [
            {
              id: "dev_mac",
              name: "MacBook Pro",
              platform: "macOS",
              online: true,
              isLocal: true,
              lastSeenMs,
              runtimes: [
                {
                  id: "claude",
                  displayName: "Claude Code",
                  installed: true,
                  enabled: true,
                  loggedIn: true,
                  healthy: true,
                  version: "2.1.48",
                  remainingFraction: 0.64,
                  limited: false,
                },
              ],
            },
          ],
          projects: [],
          threads: [],
          attention: [],
          subtasks: [],
          usage: emptyUsage,
        },
        threadDetails: {},
      },
    );

    const machines = bridge.machines();
    const limit = machines[0]!.runtimes[0]!.limits[0]!;
    expect(limit.window).toBe("unknown");
    expect(limit.remaining).toBeCloseTo(0.64);
    expect(limit.resetAt).toBeNull();
    expect(limit.observedAt).toBe(lastSeenMs);
    expect(limit.limited).toBe(false);

    const view = buildPopoverQuotaView(machines, "connected", NOW);
    expect(view.sharedMachineName).toBe("MacBook Pro");
    const row = view.sections[0]!.groups[0]!.windows[0]!;
    expect(row.window).toBe("unknown");
    expect(row.shortLabel).toBe("当前");
    expect(row.percentText).toBe("64%");
    expect(row.resetShortText).toBe("");
    expect(row.resetFullText).toBe("");
  });

  test("stale (>15m) or missing lastSeenMs on legacy scalar DesktopBridge falls back honestly to missing instead of inventing fresh time", () => {
    const staleLastSeen = NOW - 30 * MIN;
    const bridge = new DesktopBridgeDataSource(
      { baseUrl: "http://127.0.0.1:41234", token: "tok_q2", client: "bosun-desktop" },
      {
        state: {
          connectionState: { kind: "connected" },
          authState: { kind: "local_only" },
          machines: [
            {
              id: "dev_mac",
              name: "MacBook Pro",
              platform: "macOS",
              online: true,
              isLocal: true,
              lastSeenMs: staleLastSeen,
              runtimes: [
                {
                  id: "claude",
                  displayName: "Claude Code",
                  installed: true,
                  enabled: true,
                  loggedIn: true,
                  healthy: true,
                  remainingFraction: 0.64,
                  limited: false,
                },
              ],
            },
          ],
          projects: [],
          threads: [],
          attention: [],
          subtasks: [],
          usage: emptyUsage,
        },
        threadDetails: {},
      },
    );

    const view = buildPopoverQuotaView(bridge.machines(), "connected", NOW);
    expect(view.sections).toHaveLength(1);
    expect(view.sections[0]!.groups[0]!.windows).toHaveLength(0);
    expect(view.sections[0]!.groups[0]!.emptyState).toBe("missing");
  });

  test("real structured limits & quotaGroups on DesktopBridge are preserved verbatim, and global quotas never leak across multiple machines", () => {
    const bridge = new DesktopBridgeDataSource(
      { baseUrl: "http://127.0.0.1:41234", token: "tok_q3", client: "bosun-desktop" },
      {
        state: {
          connectionState: { kind: "connected" },
          authState: { kind: "signed_in", account_id: "acc_1", device_id: "dev_client" },
          machines: [
            {
              id: "dev_mac",
              name: "MacBook Pro",
              platform: "macOS",
              online: true,
              isLocal: true,
              lastSeenMs: NOW - MIN,
              runtimes: [
                {
                  id: "claude",
                  displayName: "Claude Code",
                  installed: true,
                  enabled: true,
                  loggedIn: true,
                  healthy: true,
                  limits: [
                    { window: "five_hour", remaining: 0.82, resetAt: NOW + 2 * HOUR, observedAt: NOW - MIN, limited: false },
                    { window: "weekly", remaining: 0.55, resetAt: NOW + 4 * DAY, observedAt: NOW - MIN, limited: false },
                  ],
                },
                {
                  id: "agy",
                  displayName: "Antigravity",
                  installed: true,
                  enabled: true,
                  loggedIn: true,
                  healthy: true,
                  quotaGroups: agyGroups(NOW - MIN),
                },
              ],
            },
            {
              id: "dev_gpu",
              name: "gpu-box-01",
              platform: "Linux",
              online: true,
              isLocal: false,
              lastSeenMs: NOW - MIN,
              runtimes: [
                {
                  id: "codex",
                  displayName: "Codex",
                  installed: true,
                  enabled: true,
                  loggedIn: true,
                  healthy: true,
                  // No limits and no remainingFraction: must NOT inherit global usage.quotas in multi-machine mode!
                },
              ],
            },
          ],
          projects: [],
          threads: [],
          attention: [],
          subtasks: [],
          usage: {
            ...emptyUsage,
            quotas: [{ id: "q_global", runtime: "codex", label: "5h", remainingFraction: 0.91, lowRemainingWarning: false }],
          },
        },
        threadDetails: {},
      },
    );

    const machines = bridge.machines();
    const claudeLimits = machines[0]!.runtimes.find(r => r.id === "claude")!.limits;
    expect(claudeLimits.map(l => [l.window, l.remaining, l.resetAt])).toEqual([
      ["five_hour", 0.82, NOW + 2 * HOUR],
      ["weekly", 0.55, NOW + 4 * DAY],
    ]);
    const agy = machines[0]!.runtimes.find(r => r.id === "agy")!;
    expect(agy.quotaGroups).toHaveLength(2);
    expect(agy.quotaGroups![0]!.windows.find(w => w.window === "five_hour")?.notStarted).toBe(true);

    // Multi-machine safety: dev_gpu codex did NOT receive global quota 0.91.
    const gpuCodex = machines[1]!.runtimes.find(r => r.id === "codex")!;
    expect(gpuCodex.limits).toEqual([]);
  });

  test("DesktopBridgeDataSource.refreshUsage throws ProtocolError('disconnected') offline and propagates HTTP failures", async () => {
    const offlineBridge = new DesktopBridgeDataSource(
      { baseUrl: "http://127.0.0.1:41234", token: "tok_q4", client: "bosun-desktop" },
      {
        state: {
          connectionState: { kind: "disconnected" },
          authState: { kind: "signed_in", account_id: "acc_1", device_id: "dev_c" },
          machines: [],
          projects: [],
          threads: [],
          attention: [],
          subtasks: [],
          usage: emptyUsage,
        },
        threadDetails: {},
      },
    );
    const err = await offlineBridge.refreshUsage().then(() => null, e => e);
    expect(err).toBeInstanceOf(ProtocolError);
    expect((err as ProtocolError).code).toBe("disconnected");

    const failingBridge = new DesktopBridgeDataSource(
      { baseUrl: "http://127.0.0.1:41234", token: "tok_q5", client: "bosun-desktop" },
      {
        state: {
          connectionState: { kind: "connected" },
          authState: { kind: "local_only" },
          machines: [],
          projects: [],
          threads: [],
          attention: [],
          subtasks: [],
          usage: emptyUsage,
        },
        threadDetails: {},
      },
      {
        fetchImpl: async () => new Response("error", { status: 503 }),
      },
    );
    const err503 = await failingBridge.refreshUsage().then(() => null, e => e);
    expect(err503).toBeInstanceOf(ProtocolError);
  });
});

describe("quota of a live machine", () => {
  const limits = [
    { window: "five_hour" as const, remaining: 0.9, resetAt: NOW - MIN, observedAt: NOW - 2 * MIN, limited: false },
    { window: "weekly" as const, remaining: 0.3, resetAt: NOW + DAY, observedAt: NOW - MIN, limited: false },
  ];

  test("the model menu shows the tightest window that still runs, and counts groups", () => {
    const pct = (over: Partial<RuntimeSummary>, id: RuntimeSummary["id"] = "codex") => {
      const [catalog] = runtimeCatalogs(baseMachine({ runtimes: [baseRuntime(id, over)] }), NOW);
      return [catalog?.remainingPct, catalog?.limited];
    };
    expect(pct({ limits })).toEqual([30, undefined]);
    expect(pct({ limits: limits.slice(0, 1) })).toEqual([null, undefined]);
    expect(pct({ quotaGroups: agyGroups() }, "agy")).toEqual([22, undefined]);
    // One group of models at its limit leaves the other usable.
    const [gemini, other] = agyGroups();
    const full = (group: RuntimeQuotaGroup) => ({ ...group, windows: group.windows.map(w => ({ ...w, limited: true })) });
    expect(pct({ quotaGroups: [full(gemini!), other!] }, "agy")).toEqual([68, undefined]);
    expect(pct({ quotaGroups: [full(gemini!), full(other!)] }, "agy")).toEqual([0, true]);
  });

  test("a runtime that nobody allowed to read asks for that, and is not missing its numbers", () => {
    const usageConsent = { decided: false, allowedRuntimes: [], revision: 0 };
    const machine = baseMachine({ runtimes: [baseRuntime("codex", { contextUsage: { used: 50, size: 100, at: NOW } })], usageConsent });
    expect(buildPopoverQuotaView([machine], "connected", NOW).sections).toEqual([]);
    expect(statusReadings([machine], [], NOW).rows.map(row => row.value)).toEqual(["待允许"]);
    // The context used is not a share of the quota.
    const allowed = { ...machine, usageConsent: { decided: true, allowedRuntimes: ["codex" as const], revision: 1 } };
    expect(statusReadings([allowed], [], NOW).rows.map(row => row.value)).toEqual(["—"]);
  });

  test("a thread's context comes from its machine, and is unknown until its agent says", () => {
    const contextUsages = [{ threadId: "thr_1", used: 48_000, size: 258_400, at: NOW }];
    const machine = baseMachine({ runtimes: [baseRuntime("codex", { contextUsages })] });
    const thread = (id: string) => ({ summary: { id } }) as Parameters<typeof threadContext>[0];
    expect(threadContext(thread("thr_1"), machine)).toMatchObject({ used: 48_000, size: 258_400 });
    expect(threadContext(thread("thr_2"), machine)).toBeNull();
  });
});

describe("a quota that could not be read again", () => {
  const failed = { reason: "network", at: NOW - 1 } as const;
  const agy = (over: Partial<RuntimeSummary>) => baseMachine({ runtimes: [baseRuntime("agy", over)] });

  test("keeps the last numbers, marked as cached with their time and the reason", () => {
    const machine = agy({ quotaGroups: agyGroups(NOW - 5 * MIN), quotaError: failed });
    const groups = buildPopoverQuotaView([machine], "connected", NOW).sections[0]!.groups;
    expect(groups.flatMap(group => group.windows.map(w => [w.percentText, w.stale]))).toEqual([["100%", true], ["22%", true], ["97%", true], ["68%", true]]);
    expect(groups[0]!.staleNote).toMatch(/^缓存数据，更新于 .+ · 刷新失败：网络连接失败$/);
    expect(quotaFailures([machine], NOW)).toEqual([{ text: expect.stringMatching(/^“Mac mini”的 Antigravity 额度刷新失败：网络连接失败。显示的是 .+ 的缓存数据。Bosun 会自动重试，也可以点刷新。$/), cached: true }]);
    expect(quotaFailures([machine], NOW, "Codex")).toEqual([]);
    expect(statusReadings([machine], [], NOW).rows[0]).toMatchObject({ period: "上次" });
  });

  test("says when a refresh is possible again, until then", () => {
    const machine = agy({ quotaGroups: agyGroups(NOW - 5 * MIN), quotaError: { ...failed, retryAt: NOW + MIN } });
    const said = (now: number) => [
      quotaFailures([machine], now)[0]!.text, buildPopoverQuotaView([machine], "connected", now).sections[0]!.groups[0]!.staleNote,
    ];
    for (const text of said(NOW)) expect(text).toMatch(/刚刚已刷新，.*\d\d:\d\d 后可再试。?$/);
    for (const text of said(NOW + MIN)) expect(text).not.toContain("刚刚已刷新");
  });

  test("a newer number is not cached", () => {
    const machine = agy({ quotaGroups: agyGroups(NOW), quotaError: failed });
    expect(buildPopoverQuotaView([machine], "connected", NOW).sections[0]!.groups.some(group => group.staleNote || group.quotaError)).toBe(false);
  });

  test("without numbers it says why, and shows no zero", () => {
    const machine = agy({ quotaError: { reason: "timeout", at: NOW } });
    expect(quotaFailures([machine], NOW)).toEqual([{ text: "“Mac mini”的 Antigravity 额度刷新失败：读取超时。Bosun 会自动重试，也可以点刷新。", cached: false }]);
    expect(buildPopoverQuotaView([machine], "connected", NOW).sections.flatMap(section => section.groups.flatMap(group => group.windows))).toEqual([]);
  });

  test("every reason names a way on", () => {
    const text = (reason: NonNullable<RuntimeSummary["quotaError"]>["reason"]) => quotaFailures([agy({ quotaError: { reason, at: NOW } })], NOW)[0]!.text;
    expect(text("stopped")).toContain("Antigravity 更新到其他版本后会重新读取");
    expect(text("failed")).toContain("请在这台机器的终端里确认 Antigravity 能正常使用");
    expect(text("unreadable")).toContain("请更新 Bosun");
    expect(text("outdated")).toContain("更新后才能读取");
    expect(text("rate_limited")).toContain("自动重试");
  });

  test("an agent that Bosun stopped or that cannot run is not just missing", () => {
    const text = (over: Partial<RuntimeSummary>) => quotaFailures([agy(over)], NOW).map(failure => failure.text);
    expect(text({ buildState: "quarantined" })).toEqual([expect.stringMatching(/^没有 Antigravity 的额度：.*已停用这个版本/)]);
    expect(text({ buildState: "quarantined", quotaError: failed })[0]).toContain("已停用这个版本");
    expect(text({ healthy: false })[0]).toContain("现在不能使用");
    expect(text({ healthy: false, quotaError: failed })[0]).toContain("网络连接失败");
    expect(text({})).toEqual([]);
  });

  test("a missing sign-in is named, and a machine that is offline says nothing", () => {
    const machine = agy({ login: "logged_out" });
    expect(quotaFailures([machine], NOW)).toEqual([{ text: "“Mac mini”的 Antigravity 未登录，请在这台机器上重新登录。", cached: false }]);
    expect(quotaFailures([{ ...machine, online: false }], NOW)).toEqual([]);
  });

  test("an empty quota page names an offline machine and an agent that was not found", () => {
    const machine = agy({});
    expect(quotaEmptyText([{ ...machine, online: false }])).toBe("暂无额度数据：“Mac mini” 离线，上线后才能读取。");
    // A machine that may be online is not called offline.
    expect(quotaEmptyText([{ ...machine, online: false, presenceUnknown: true }])).toBe("暂无额度数据。");
    expect(quotaEmptyText([{ ...machine, online: false }, { ...machine, presenceUnknown: true }])).toBe("暂无额度数据。");
    expect(quotaEmptyText([machine], "Codex")).toBe("暂无额度数据：“Mac mini” 上没有找到 Codex。");
    expect(quotaEmptyText([{ ...machine, runtimes: [] }])).toBe("暂无额度数据：“Mac mini” 上没有找到可以读取额度的 agent。");
    expect(quotaEmptyText([machine])).toBe("暂无额度数据。");
    expect(quotaEmptyText([])).toBe("暂无额度数据。");
  });

  test("the desktop app passes the reason on, and marks only the numbers from before it", () => {
    const usageAt = (quotaGroups?: unknown[]) => new DesktopBridgeDataSource(
      { baseUrl: "http://127.0.0.1:41234", token: "tok_q9", client: "bosun-desktop" },
      {
        state: {
          connectionState: { kind: "connected" },
          authState: { kind: "local_only" },
          machines: [{
            id: "dev_mac", name: "Mac mini", platform: "macOS", online: true, isLocal: true, lastSeenMs: Date.now(),
            runtimes: [{
              id: "agy", displayName: "Antigravity", installed: true, enabled: true, loggedIn: true, healthy: true,
              quotaError: { reason: "network", at: Date.now() - MIN },
              quotaGroups,
            }],
          }],
          projects: [], threads: [], attention: [], subtasks: [],
          usage: {
            totalTokens: 0, totalCostUsd: 0, activeSessions: 0, daily: [], byRuntime: [],
            quotas: [{ runtime: "agy", window: "weekly", remainingFraction: 0.97 }],
          },
        },
        threadDetails: {},
      } as unknown as ConstructorParameters<typeof DesktopBridgeDataSource>[1],
    ).usage({ range: "30d", machineId: null, runtime: null });
    const usage = usageAt();
    expect(usage.limitNotes).toEqual([expect.stringContaining("额度刷新失败：网络连接失败")]);
    expect(usage.limits.map(limit => [limit.remainingPct, limit.cached])).toEqual([[97, true]]);
    const group = (observedAt: number) => [{ key: "gemini", windows: [{ window: "weekly", remaining: 0.97, resetAt: null, observedAt, limited: false }] }];
    expect(usageAt(group(Date.now() - 2 * MIN)).limits[0]!.cached).toBe(true);
    expect(usageAt(group(Date.now())).limits[0]!.cached).toBeUndefined();
  });

  test("a missing quota says why, from the machine's words", () => {
    const text = (over: Partial<RuntimeSummary>) =>
      buildPopoverQuotaView([agy(over)], "connected", NOW).sections[0]!.groups[0]!.emptyReason;
    expect(text({ quotaError: { reason: "outdated", at: NOW } })).toContain("版本太旧");
    expect(text({ quotaError: { reason: "timeout", at: NOW } })).toContain("读取超时");
    expect(text({ quotaNone: true })).toBe("当前登录方式没有套餐额度");
    expect(text({})).toBeUndefined();
  });

  test("the desktop app shows the same usage and context as the web, and can turn the reading off", async () => {
    const at = Date.now();
    const day = new Date(at).toISOString().slice(0, 10);
    const actions: Record<string, unknown>[] = [];
    const bridge = new DesktopBridgeDataSource(
      { baseUrl: "http://127.0.0.1:41234", token: "tok_q10", client: "bosun-desktop" },
      {
        state: {
          connectionState: { kind: "connected" }, authState: { kind: "local_only" },
          machines: [{
            id: "dev_mac", name: "Mac mini", platform: "macOS", online: true, isLocal: true, lastSeenMs: at,
            reported: { machineSettings: { daemonVersion: "0.1.0", registeredProjects: 0, labelRevision: 1, usageConsent: { decided: true, allowedRuntimes: ["claude", "codex", "agy"], revision: 3 } } },
            usage: {
              v: 1, accounts: [],
              history: { at, from: shiftUsageDay(day, -13), through: day, foldedAccounts: false, days: [
                { day, runtime: "codex", account: null, input: 100, output: 20, requests: 1, unpriced: 0, costUsd: 0.5 },
              ] },
            },
            runtimes: [{
              id: "codex", displayName: "Codex", installed: true, enabled: true, loggedIn: true, healthy: true,
              limits: [{ window: "five_hour", remaining: 0.4, resetAt: at + 60 * MIN, observedAt: at, limited: false }],
              reportedUsage: {
                turnUsage: [{ thread: "", day, at, input: 7, output: 3, cached: 0 }],
                contextUsages: [{ threadId: "thr_1", used: 10, size: 100, at }],
                threadUsages: [
                  { threadId: "thr_1", at, total: { input: 14_000, output: 1_000, cached: 9_000, costUsd: 0.42 }, turn: { input: 900, output: 100, cached: 0, costUsd: null } },
                  { threadId: "thr_2", at, total: { input: -1 } },
                ],
              },
            }],
          }],
          projects: [], threads: [], attention: [], subtasks: [],
          usage: { totalTokens: 0, totalCostUsd: 0, activeSessions: 0, daily: [], byRuntime: [], quotas: [] },
        },
        threadDetails: {},
      } as unknown as ConstructorParameters<typeof DesktopBridgeDataSource>[1],
      { fetchImpl: async (_url, init) => {
        actions.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ ok: true, outcome: { kind: "ok" } }), { status: 200 });
      } },
    );
    const usage = bridge.usage({ range: "7d", machineId: "dev_mac", runtime: null });
    expect([usage.totalTokens, usage.totalCostUsd]).toEqual([120, 0.5]);
    expect(usage.limits).toMatchObject([{ machineId: "dev_mac", remainingPct: 40, resetAt: at + 60 * MIN }]);
    const machine = bridge.machines()[0]!;
    expect(machine.runtimes[0]!.turnUsage).toMatchObject([{ input: 7, output: 3 }]);
    expect(threadContext({ summary: { id: "thr_1" } } as Parameters<typeof threadContext>[0], machine)).toMatchObject({ used: 10, size: 100 });
    expect(reportedThreadUsage("thr_1", machine)).toEqual({
      last: { input: 900, output: 100, cachedInput: 0 },
      total: { input: 14_000, output: 1_000, cachedInput: 9_000, costUsd: 0.42 },
    });
    expect(reportedThreadUsage("thr_2", machine)).toBeNull();

    await bridge.allowUsage("dev_mac", ["codex"], false);
    expect(actions.at(-1)).toMatchObject({
      kind: "changeMachine",
      machineId: "dev_mac",
      command: { op: "machine_usage_consent_set", allowedRuntimes: ["claude", "agy"], ifRevision: 3 },
    });
  });
});
