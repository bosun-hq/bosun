// The production usage view over test-only machine summaries for board captures.
import { cleanup, host, keymap, mount, Storage, View } from "nsh";
import { rectsOf } from "../src/ui/measure";
import { shiftUsageDay } from "@bosun/identity";
import { memoryChatSettings } from "../src/data/chatSettings";
import { usageChartStyles } from "../src/data/usageChartStyle";
import { Seg } from "../src/ui/usage/UsageBar";
import { FakeProjectSource } from "./fixtures/projects";
import { AppShell } from "../src/AppShell";
import { FakeDataSource } from "./fixtures/fake";
import { usageBoardMachines } from "./fixtures/usageBoardFixtures";
import { createStore } from "../src/store";

class BoardSource extends FakeDataSource {
  override async machines() {
    const machines = usageBoardMachines(await super.machines(), this.limits.now());
    if (host.params.geometry) {
      const usage = machines[0]!.usage!;
      const extra = usage.extended!;
      for (const runtime of ["claude", "codex", "agy"] as const) {
        const counts = { account: null, runtime, input: 400_000_000, output: 1_000_000, requests: 2_100, unpriced: 8, costUsd: 135 };
        extra.hours.push({ ...counts, hour: extra.hourThrough });
        for (let i = 0; i < 90; i++) {
          // The oldest days are Codex only. The two later series disappear
          // completely if the chart keeps just the first 7 or 24 slots.
          if (runtime !== "codex" && i < 30) continue;
          const day = shiftUsageDay(extra.from, i);
          extra.days.push({ ...counts, day });
          if (runtime === "agy") for (let k = 0; k < 8; k++) usage.modelBreakdown!.days.push({
            day, runtime, account: null, input: counts.input / 8, output: counts.output / 8, cacheRead: 38_000_000, cacheWrite: 0,
            model: "gemini-3." + (i % 4) + "-test-" + k,
          });
        }
      }
    }
    return machines;
  }
}

mount(() => {
  if (host.params.geometry) {
    let measurement = 0;
    cleanup(keymap.bind("alt+m", () => {
      void rectsOf("lane:").then(frames => Storage.setItem("usage-geometry", JSON.stringify({ ...frames, measurement: ++measurement })));
    }));
  }
  const source = new BoardSource();
  source.setConnection("connected");
  const store = createStore(source, undefined, undefined, memoryChatSettings());
  store.view.set("usage");
  store.sidebarOpen.set(!!host.params.geometry);
  void store.load();
  const projectSource = new FakeProjectSource();
  if (!host.params.styles) return <AppShell store={store} projectSource={projectSource} />;
  return (
    <View class="flex-1">
      <View class="flex-row">
        <Each of={usageChartStyles}>{style =>
          <Seg testID={`fixture-style:${style().id}`} label={style().label}
            on={store.preferences.state().value.device.usageChartStyle === style().id}
            onPress={() => void store.preferences.actions?.setDevice({ usageChartStyle: style().id })} />
        }</Each>
      </View>
      <AppShell store={store} projectSource={projectSource} />
    </View>
  );
});
