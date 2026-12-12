import { shiftUsageDay, USAGE_DAYS, USAGE_HOUR_MS, type UsageSummary } from "@bosun/identity";
import { host, mount, platform, View } from "nsh";
import { AppShell } from "../src/AppShell";
import { MobileShell } from "../src/ui/mobile/MobileShell";
import { FakeDataSource } from "./fixtures/fake";
import type { Machine } from "../src/data/types";
import { createStore } from "../src/store";
import { Seg } from "../src/ui/usage/UsageBar";

const USAGE_ACCOUNT_A = "use_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const USAGE_ACCOUNT_B = "use_bbbbbbbbbbbbbbbbbbbbbbbbbb";

function historyFixture(fastExtraUsd = 0.5): UsageSummary {
  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  return {
    v: 1,
    accounts: [
      { id: USAGE_ACCOUNT_A, runtime: "codex", windows: [
        { window: "five_hour", remaining: 0.75, resetAt: now + 60_000, observedAt: now, limited: false },
      ] },
      { id: USAGE_ACCOUNT_B, runtime: "codex", windows: [
        { window: "five_hour", remaining: 0.25, resetAt: now + 60_000, observedAt: now, limited: false },
      ] },
    ],
    history: { at: now, from: shiftUsageDay(day, 1 - USAGE_DAYS), through: day, foldedAccounts: false, days: [
      { day, runtime: "codex", account: USAGE_ACCOUNT_A, input: 100, output: 25, costUsd: 2, requests: 2, unpriced: 0, fastExtraUsd },
      { day, runtime: "codex", account: USAGE_ACCOUNT_B, input: 200, output: 75, costUsd: 3.5, requests: 3, unpriced: 1 },
    ] },
    modelBreakdown: {
      days: [
        { day, runtime: "codex", account: USAGE_ACCOUNT_B, model: "gpt-5.5", input: 200, output: 75, cacheRead: 15, cacheWrite: 0 },
        { day, runtime: "codex", account: USAGE_ACCOUNT_A, model: "gpt-6.2-sol", input: 100, output: 25, cacheRead: 40, cacheWrite: 0 },
      ],
      hours: [],
    },
  };
}

class UsageFixtureSource extends FakeDataSource {
  override async threads() { return []; }

  override async machines(): Promise<Machine[]> {
    const now = Date.now();
    if (host.params.apiKey) {
      const { accounts, history } = historyFixture();
      const hourThrough = Math.floor(now / USAGE_HOUR_MS) * USAGE_HOUR_MS;
      const hourFrom = hourThrough - 23 * USAGE_HOUR_MS;
      const rolling = host.params.apiKey === "rollover";
      return [{
        id: "mini", name: "Fixture Mini", online: true, lastSeen: "",
        runtimes: [
          { id: "codex", version: null, login: "unknown", accountCount: null, healthy: true, apiKeyAuth: true, limits: [] },
          { id: "claude", version: null, login: "logged_in", accountCount: 1, limits: [
            { window: "five_hour", remaining: 0.96, resetAt: null, observedAt: now, limited: false },
          ] },
        ],
        usage: {
          v: 1, accounts,
          ...((host.params.apiKey === "history" || rolling) && history && { history }),
          ...(rolling && history && { extended: {
            from: history.from, days: history.days, hourFrom, hourThrough,
            hours: history.days.map(({ day: _, ...bucket }) => ({ ...bucket, hour: hourFrom })),
          } }),
        },
      }];
    }
    if (host.params.warnings) return [{
      id: "mini", name: "Fixture Mini", online: true, lastSeen: "",
      machineSettings: { daemonVersion: "test", registeredProjects: 0, labelRevision: 1, usageSources: [
        { id: "relay", host: "relay.example", runtime: "all", at: now, values: { balance: 42.8, used: 17.2, limit: 20 } },
      ] },
      runtimes: [
        { id: "claude", version: null, login: "logged_in", accountCount: 1, limits: [
          { window: "five_hour", remaining: 0.86, resetAt: null, observedAt: now, limited: false },
          { window: "weekly", remaining: null, resetAt: null, observedAt: now, limited: true },
        ] },
        { id: "codex", version: null, login: "logged_in", accountCount: 1, limits: [
          { window: "weekly", remaining: 0.15, resetAt: null, observedAt: now, limited: false },
        ] },
        { id: "agy", version: null, login: "logged_in", accountCount: null, profiles: ["agy_native_default"], limits: [],
          nativeUsage: [{ label: "Gemini · weekly 剩余", value: 4, unit: "%", at: now }] },
      ],
    }];
    const unavailable = {
      version: null, accountCount: 0,
      limits: [{ window: "weekly" as const, remaining: 0.09, resetAt: now + 60_000, limited: false }],
      nativeUsage: [{ label: "不可见的读数", unit: "tokens" as const, value: 9876, at: now }],
    };
    return [
      { id: "mini", name: "Fixture Mini", online: true, lastSeen: "", runtimes: [
        { id: "codex", version: null, login: "logged_in", accountCount: 2, limits: [
          { window: "five_hour", remaining: 0.75, resetAt: now + 60_000, limited: false },
          { window: "weekly", remaining: null, resetAt: null, observedAt: now, limited: true },
          { window: "secondary", remaining: 0.12, resetAt: now - 1, limited: false },
        ] },
        { ...unavailable, id: "claude", login: "logged_out" },
        { ...unavailable, id: "opencode", login: "logged_in", profiles: ["opencode_native_default"], healthy: false },
        { ...unavailable, id: "agy", login: "logged_in", healthy: true, profiles: [] },
        { id: "dsh", version: null, login: "unknown", accountCount: null, limits: [] },
      ] },
      { id: "peer", name: "Fixture Peer", online: false, lastSeen: "", runtimes: [
        { id: "codex", version: null, login: "logged_in", accountCount: 1, limits: [
          { window: "five_hour", remaining: 0.91, resetAt: now + 60_000, limited: false },
        ] },
      ] },
      { id: "pending", name: "Fixture Pending", online: true, lastSeen: "", runtimes: null },
    ];
  }
}

mount(() => {
  const source = new UsageFixtureSource({ connectDelayMs: 3_600_000, limits: { start: Date.now() } });
  // A live source can read discovery but still has no usage-history snapshot.
  source.limits.snapshot = () => ({ accounts: [], threads: {}, attempts: {}, bindings: {} });
  source.setConnection("connected");
  const store = createStore(source);
  if (platform.os === "ios") {
    store.sidebarOpen.set(false);
  }
  if (host.params.apiKey === "rollover") store.limits.usageRange.set("24h");
  void store.load();
  if (platform.os === "ios" && host.params.apiKey) return <MobileShell store={store} />;
  return (
    <View class="flex-1">
      <If when={host.params.apiKey === "rollover"}>
        <Seg testID="fixture-next-hour" label="Next hour" on={false} onPress={() => source.limits.advance(USAGE_HOUR_MS)} />
      </If>
      <Seg testID="fixture-disconnect" label="Disconnect" on={false} onPress={() => source.setConnection("reconnecting")} />
      <Seg testID="fixture-usage-history" label="Sync usage" on={false} onPress={() => {
        const usage = historyFixture();
        store.machines.update(machines => machines.map(machine =>
          machine.id === "mini" ? { ...machine, usage } : machine));
      }} />
      <Seg testID="fixture-usage-fast-zero" label="Sync usage, fast premium zero" on={false} onPress={() => {
        const usage = historyFixture(0);
        store.machines.update(machines => machines.map(machine =>
          machine.id === "mini" ? { ...machine, usage } : machine));
      }} />
      <Seg testID="fixture-sign-out" label="Sign out" on={false} onPress={() =>
        store.machines.update(machines => machines.map(machine => machine.id === "mini" ? {
          ...machine, runtimes: machine.runtimes?.map(rt => ({ ...rt, login: "logged_out" as const })),
        } : machine))} />
      <Seg testID="fixture-remove-machine" label="Remove machine" on={false}
        onPress={() => store.machines.update(machines => machines.filter(machine => machine.id !== "mini"))} />
      <AppShell store={store} />
    </View>
  );
});
