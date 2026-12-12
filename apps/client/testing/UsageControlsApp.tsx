// Fixture for UsageControls.test.tsx: the real app shell on a live-style source (no demo history), two
// machines that reported 14 days of usage with two runtimes and three accounts. The page reads only
// the machines the store holds, so a later report (the fixture's "report more" button) reaches it only
// when the refresh control re-reads the source.
import { shiftUsageDay, USAGE_DAYS, type UsageSummary } from "@bosun/identity";
import { host, mount, signal, Text, View } from "nsh";
import { AppShell } from "../src/AppShell";
import { FakeDataSource } from "./fixtures/fake";
import type { Machine } from "../src/data/types";
import { localDay } from "../src/data/usageModel";
import { createStore } from "../src/store";
import { RuntimeContext } from "../src/ui/DetailsPanel";
import { Seg } from "../src/ui/usage/UsageBar";

const A = "use_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const B = "use_bbbbbbbbbbbbbbbbbbbbbbbbbb";
const C = "use_cccccccccccccccccccccccccc";

type Row = { runtime: "claude" | "codex"; account: string; input: number; output: number; cost: number };

function summary(extra: number, accounts: { id: string; runtime: "claude" | "codex" }[], rows: (i: number) => Row[]): UsageSummary {
  const now = Date.now();
  const through = localDay(now);
  const from = shiftUsageDay(through, 1 - USAGE_DAYS);
  const days = Array.from({ length: USAGE_DAYS }, (_, i) => ({ day: shiftUsageDay(from, i), i })).flatMap(({ day, i }) =>
    rows(i).map(r => ({
      day, runtime: r.runtime, account: r.account, input: r.input + (i === USAGE_DAYS - 1 ? extra : 0),
      output: r.output, costUsd: r.cost, requests: 2, unpriced: 0,
    })));
  return {
    v: 1,
    accounts: accounts.map(({ id, runtime }) => ({ id, runtime, windows: [
      { window: "five_hour" as const, remaining: 0.6, resetAt: now + 2 * 3_600_000, observedAt: now, limited: false },
    ] })),
    history: { at: now, from, through, foldedAccounts: false, days },
  };
}

const miniUsage = (extra: number) => summary(extra, [{ id: A, runtime: "claude" }, { id: B, runtime: "codex" }], i => [
  { runtime: "claude", account: A, input: 1_000_000 * (i + 1), output: 10_000, cost: 3 * (i + 1) },
  { runtime: "codex", account: B, input: 400_000 * (i + 1), output: 5_000, cost: i + 1 },
]);
const peerUsage = () => summary(0, [{ id: C, runtime: "claude" }], i => [
  { runtime: "claude", account: C, input: 200_000 * (i + 1), output: 2_000, cost: 0.5 * (i + 1) },
]);

class Source extends FakeDataSource {
  extra = 0;
  override async threads() { return []; }
  override async machines(): Promise<Machine[]> {
    return [
      { id: "mini", name: "Fixture Mini", online: true, lastSeen: "", runtimes: [{
        id: "agy", version: null, login: "logged_in", profiles: ["agy_native_default"], accountCount: null, limits: [],
        nativeUsage: [{ label: "Gemini Models · weekly 剩余", value: 26, unit: "%", at: Date.now(), resetAt: Date.now() + 2 * 86400000 },
          { label: "今日输入", value: 72513, unit: "tokens", at: Date.now() }],
        turnUsage: ["", "fixture-thread"].map(thread => ({
          day: new Date().toISOString().slice(0, 10), at: Date.now(), thread, input: 1987, output: 10, cached: 20,
        })),
        contextUsage: { threadId: "fixture-thread", used: 12300, size: 200000, at: Date.now() },
        contextUsages: [{ threadId: "previous", used: 20000, size: 200000, at: Date.now() - 1000 }],
      }], machineSettings: { daemonVersion: "test", registeredProjects: 0, labelRevision: 0,
        usageSources: [{ id: "example", host: "meter.example", runtime: "all",
          values: { used: 5000, limit: 20000, balance: 11234, tokens: 4002 }, error: "最近刷新失败" }],
      }, usage: miniUsage(this.extra) },
      { id: "peer", name: "Fixture Peer", online: true, lastSeen: "", runtimes: [], usage: peerUsage() },
    ];
  }
}

mount(() => {
  const source = new Source({ connectDelayMs: 3_600_000, limits: { start: Date.now() } });
  source.limits.snapshot = () => ({ accounts: [], threads: {}, attempts: {}, bindings: {} });
  source.setConnection("connected");
  const store = createStore(source);
  void store.load();
  if (host.params.context) {
    const selection = signal("mini");
    return <View class="flex-1 bg-surface">
      <RuntimeContext threadId={selection() === "fresh" || selection() === "previous" ? selection() : "fixture-thread"} machine={store.machine(selection() === "peer" ? "peer" : "mini")}
        runtime={selection() === "other" ? "Codex" : "Antigravity"} now={Date.now()} />
      <Each of={["mini", "peer", "other", "fresh", "previous"]}>{id =>
        <View testID={id()} onPress={() => selection.set(id())}><Text>{id()}</Text></View>
      }</Each>
    </View>;
  }
  return (
    <View class="flex-1">
      <Seg testID="fixture-report-more" label="Report more" on={false} onPress={() => { source.extra += 500_000_000; }} />
      <AppShell store={store} />
    </View>
  );
});
