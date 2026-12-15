// For UsageDetails.test.tsx: the production usage page on the board fixture with the sidebar open and
// one machine renamed to a long name, plus a button that prints where the 明细 table and the machine-name
// and cost cells of its rows are. No native `bosun/*` module, so it runs headless.
import { host, mount, signal, Text, View } from "nsh";
import { FakeProjectSource } from "./fixtures/projects";
import { AppShell } from "../src/AppShell";
import { FakeDataSource } from "./fixtures/fake";
import { usageBoardMachines } from "./fixtures/usageBoardFixtures";
import { createStore } from "../src/store";
import { frameOf } from "../src/ui/measure";

const LONG_NAME = "示例 MacBook Pro 14 英寸（办公室工作站，长期在线，专用于构建与评审）";

class BoardSource extends FakeDataSource {
  probeFailed = !!host.params.probe;
  override async machines(): Promise<import("../src/data/types").Machine[]> {
    const machines = usageBoardMachines(await super.machines(), this.limits.now());
    if (this.probeFailed) return machines.map(m => m.id === "mbp" ? { ...m, online: true,
      runtimes: m.runtimes?.map(row => row.id === "codex" ? { ...row, login: "unknown" as const, loginProbeFailed: true as const } : row) } : m);
    return machines.map(machine => {
      const history = host.params.history;
      const { usage: _usage, ...withoutUsage } = machine;
      const initial = history === "idle" ? withoutUsage : machine;
      if (machine.id === "mac-mini" && history === "idle") return { ...initial, online: true, usageImport: "idle" as const };
      if (machine.id !== "mbp") return initial;
      const usageImport = history === "complete" ? "complete" : history === "idle" ? "idle" : undefined;
      return { ...initial, name: LONG_NAME, ...(usageImport && { online: true, usageImport }) };
    });
  }
}

mount(() => {
  const source = new BoardSource();
  source.setConnection("connected");
  if (source.probeFailed) Object.assign(source, { commandActions: { async refreshRuntimes(machine: string) {
    if (machine !== "mbp") throw new Error("unexpected machine");
    source.probeFailed = false;
  } } });
  if (host.params.history) Object.assign(source, { commandActions: { async importUsageHistory(machine: string) {
    if (machine !== "mbp") throw new Error("unexpected machine");
    const machines = await source.machines();
    source.machines = async () => machines.map(m => m.id === machine ? { ...m, usageImport: "running" as const } : m);
  } } });
  const store = createStore(source);
  store.view.set("usage");
  store.sidebarOpen.set(true);
  void store.load();
  const out = signal("");
  const measure = async () => {
    const names = ["usage-detail:table", ...store.machines().flatMap(m => [`usage-detail:name:${m.id}`, `usage-detail:cost:${m.id}`])];
    const frames = await Promise.all(names.map(async name => [name, await frameOf(name)] as const));
    out.set(frames.map(([name, f]) => f ? `${name}=${Math.round(f.x)},${Math.round(f.y)},${Math.round(f.width)},${Math.round(f.height)}` : `${name}=none`).join(" "));
  };
  return (
    <View class="flex-1">
      <AppShell store={store} projectSource={new FakeProjectSource()} />
      <View class="absolute bottom-1 left-1 flex-row gap-2">
        <View role="button" testID="probe-measure" onPress={() => void measure()} class="bg-surface px-1">
          <Text class="text-[10px]">measure</Text>
        </View>
        <Text testID="probe-out" class="text-[10px]">{out()}</Text>
      </View>
    </View>
  );
});
