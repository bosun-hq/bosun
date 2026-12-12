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
      case "native": return [{ ...online[0]!, machineSettings: {
        daemonVersion: "test", registeredProjects: 0, labelRevision: 0, runtimePreferences: { revision: 1, disabled: ["opencode"] },
      }, runtimes: [
        { ...codex([]), id: "agy", nativeUsage: [{ label: "Gemini Models · 5h 剩余", unit: "%", value: 26, at: now, resetAt: now + 90 * minute }],
          contextUsage: { used: 12300, size: 200000, at: now } },
        { ...codex([]), id: "opencode", nativeUsage: [{ label: "不可见", unit: "tokens", value: 900, at: now }] },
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
  source.limits.snapshot = () => ({ accounts: [], threads: {}, attempts: {}, bindings: {} });
  source.setConnection(host.params.offline ? "reconnecting" : "connected");
  const store = createStore(source);
  void store.load();
  return (
    <>
      <MobileShell store={store} projectSource={new FakeProjectSource()} />
      <TouchProbe />
      <View testID="fixture-report" class="absolute left-0 top-0" style={{ width: 1, height: 1 }} onPress={() => { source.bumped = true; }} />
    </>
  );
});
