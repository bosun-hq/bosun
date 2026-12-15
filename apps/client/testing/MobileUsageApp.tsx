// The iPhone shell on usage fixtures (Mobile-Usage). `variant=` picks what the machines report:
//   board    two Claude accounts and one Codex account shared by three machines (the board's numbers, Usage-Limits.png)
//   active   live-style: no account ids, each machine reports only its active account's windows
//   states   a machine that is logged out, one with no figures, one offline, one without an inventory
//   limited  one Codex account at its limit
//   none     no machine at all
// `fixture-report` (one point, out of the layout) makes the machines report new figures; the page shows them only after its
// refresh button re-reads the source.
// The usage-limit store reads its own clock, as in LiveUsageApp: there is no demo snapshot behind the page.
import { host, mount, View } from "nsh";
import type { RuntimeSummary } from "@bosun/identity";
import type { Machine } from "../src/data/types";
import { localDay } from "../src/data/usageModel";
import { readChatSettings } from "../src/data/chatSettings";
import { createStore } from "../src/store";
import { MobileShell } from "../src/ui/mobile/MobileShell";
import { FakeDataSource } from "./fixtures/fake";
import { FakeProjectSource } from "./fixtures/projects";
import { usageBoardMachines } from "./fixtures/usageBoardFixtures";
import { TouchProbe } from "./touchProbe";

const claude = (limits: RuntimeSummary["limits"], login: RuntimeSummary["login"] = "logged_in"): RuntimeSummary =>
  ({ id: "claude", version: null, login, accountCount: login === "logged_in" ? 1 : 0, limits });
const codex = (limits: RuntimeSummary["limits"]): RuntimeSummary => ({ id: "codex", version: null, login: "logged_in", accountCount: 1, limits });

class Source extends FakeDataSource {
  bumped = false;
  override async machines(): Promise<Machine[]> {
    const online = (await super.machines()).map((m) => ({ ...m, online: true }));
    const now = this.limits.now();
    const variant = host.params.variant ?? "board";
    const minute = 60_000;
    switch (variant) {
      case "probe": return [{ ...online[0]!, runtimes: [claude([]), this.bumped
        ? codex([{ window: "weekly", remaining: 0.87, resetAt: now + 60 * minute, observedAt: now, limited: false }])
        : { ...codex([]), login: "unknown", accountCount: null, loginProbeFailed: true }] },
        { ...online[1]!, runtimes: [claude([])] }];
      case "history": return usageBoardMachines(online, now).map(machine => ({
        ...machine, runtimes: machine.runtimes?.map(rt => rt.id === "codex" ? { ...rt, login: "logged_out", limits: [] } : rt),
      }));
      case "negative": {
        const day = localDay(now);
        const usage = usageBoardMachines(online, now)[0]!.usage!;
        const row = { day, account: null, runtime: "claude" as const, input: 500000, output: 0 };
        return [{ ...online[0]!, runtimes: [claude([])], usage: {
          v: 1, accounts: [], history: { ...usage.history!, days: [{ ...row, requests: 1, unpriced: 0, costUsd: 2.5 }] },
          modelBreakdown: { days: [{ ...row, model: "claude-opus-5-5", cacheRead: 0, cacheWrite: 500000 }], hours: [] },
        } }];
      }
      case "priority": return [{ ...online[0]!, runtimes: [
        claude([{ window: "five_hour", remaining: 1 - 0.85, resetAt: null, observedAt: now, limited: false }]),
        { ...codex([]), id: "agy", profiles: ["agy_native_default"], limits: [
          { window: "weekly", remaining: 0.05, resetAt: null, observedAt: now, limited: false }] },
        codex([{ window: "weekly", remaining: null, resetAt: null, observedAt: now, limited: true }]),
      ] }];
      case "native": return [{ ...online[0]!, machineSettings: {
        daemonVersion: "test", registeredProjects: 0, labelRevision: 0, runtimePreferences: { revision: 1, disabled: ["opencode"] },
      }, runtimes: [
        { ...codex([]), id: "agy", profiles: ["agy_native_default"], nativeUsage: [{ label: "Gemini Models · 5h 剩余", unit: "%", value: 26, at: now, resetAt: now + 90 * minute }],
          contextUsage: { used: 12300, size: 200000, at: now } },
        { ...codex([]), id: "opencode", nativeUsage: [{ label: "不可见", unit: "tokens", value: 900, at: now }] },
      ] }];
      case "mixed": return [{ ...online[0]!, machineSettings: {
        daemonVersion: "test", registeredProjects: 0, labelRevision: 0,
        usageSources: [{ id: "relay", host: "relay.example", runtime: "all", values: { balance: 42.8, used: 17.2 } }],
      }, runtimes: [
        claude([{ window: "five_hour", remaining: 0.68, resetAt: now + 134 * minute, observedAt: now, limited: false }]),
        codex([{ window: "weekly", remaining: 0.15, resetAt: now + 8_000 * minute, observedAt: now, limited: false }]),
        { ...codex([]), id: "agy", profiles: ["agy_native_default"], nativeUsage: [
          { label: "Gemini · weekly 剩余", unit: "%", value: 27, at: now, resetAt: now + 1_500 * minute },
          { label: "今日输入", unit: "tokens", value: 72513, at: now },
          { label: "今日输出", unit: "tokens", value: 18401, at: now }] },
        { ...codex([]), id: "opencode", profiles: ["opencode_native_default"], nativeUsage: [
          { label: "隐藏运行时计数", unit: "tokens", value: 9876, at: now }] },
      ] }];
      case "none": return [];
      case "active": return online.slice(0, 2).map((m, i) => ({ ...m, runtimes: [
        claude([{ window: "five_hour", remaining: i === 0 ? (this.bumped ? 0.8 : 0.12) : 0.64, resetAt: now + (i === 0 ? 95 : 200) * minute, observedAt: now, limited: false }]),
      ] }));
      case "states": return [
        { ...online[0]!, runtimes: [claude([], "logged_out"), codex([])] },
        { ...online[1]!, online: false },
        { ...online[2]!, runtimes: null },
      ];
      case "limited": return [{ ...online[0]!, runtimes: [codex([{ window: "weekly", remaining: null, resetAt: now + 26 * 60 * minute, observedAt: now, limited: true }])] }];
      default: return usageBoardMachines(online, now);
    }
  }
}

mount(() => {
  const source = new Source({ limits: { start: Date.now() } });
  if (host.params.variant === "probe") Object.assign(source, { commandActions: {
    async refreshRuntimes(id: string) { if (id === "mac-mini") source.bumped = true; },
  } });
  source.limits.snapshot = () => ({ accounts: [], threads: {}, attempts: {}, bindings: {} });
  source.setConnection(host.params.offline ? "reconnecting" : "connected");
  if (host.params.chart) void source.chatSettings.writeDevice(readChatSettings({ usageChartStyle: host.params.chart }, null).device);
  const store = createStore(source, undefined, undefined, source.chatSettings);
  void store.load();
  return (
    <>
      <MobileShell store={store} projectSource={new FakeProjectSource()} />
      <TouchProbe />
      <View testID="fixture-report" class="absolute left-0 top-0" style={{ width: 1, height: 1 }} onPress={() => { source.bumped = true; }} />
    </>
  );
});
