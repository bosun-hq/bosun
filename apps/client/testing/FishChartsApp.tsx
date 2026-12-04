// The Fish Charts primitives (#674) on synthetic numbers, for tests and screenshots only (never mounted by the
// app): a line with its area and the previous period, a sparkline, grouped bars, a stacked bar with a hatched
// forecast column and a ninth series folded into Other.
import { mount, Scroll, View } from "nsh";
import { BarChart, type BarRow } from "../src/ui/charts/fish/BarChart";
import { FishCard } from "../src/ui/charts/fish/Card";
import { LineChart } from "../src/ui/charts/fish/LineChart";
import { foldToOther, tokenOf } from "../src/ui/charts/fish/palette";
import { compactNumber, fullNumber } from "../src/ui/charts/fish/scale";

const days = Array.from({ length: 30 }, (_, i) => `11/${i + 1}`);
const wave = (i: number, seed: number) => Math.round(1200 + 900 * Math.sin(i / 3 + seed) + 15 * i * (seed + 1));
const current = days.map((_, i) => wave(i, 0));
const previous = days.map((_, i) => wave(i, 1.3) - 200);

const names = ["Claude Code", "Codex", "DSH", "Gemini", "OpenCode", "Aider", "Goose", "Amp", "Cline", "Zed"];
const raw = names.map((label, s) => ({ key: label, label, values: days.slice(0, 14).map((_, i) => Math.max(0, Math.round((names.length - s) * 40 * (1 + Math.sin(i / 2 + s))))) }));
const folded = foldToOther(raw, "其他");
const stacked = folded.map((s, i) => ({ key: s.key, label: s.label, token: tokenOf(i, folded.length) }));
const stackedRows: BarRow[] = days.slice(0, 14).map((d, i) => ({ key: d, label: d, title: `${d}`, values: folded.map((s) => s.values[i] ?? 0), forecast: i >= 12 }));

const grouped = [
  { key: "now", label: "本周", token: tokenOf(0, 2) },
  { key: "before", label: "上周", token: tokenOf(1, 2) },
];
const groupedRows: BarRow[] = ["一", "二", "三", "四", "五", "六", "日"].map((d, i) => ({ key: d, label: d, title: `周${d}`, values: [wave(i, 0), wave(i, 2)], }));

mount(() => (
  <Scroll testID="fish-scroll" class="flex-1 bg-background" contentClass="gap-4 p-6">
    <FishCard title="折线与面积" caption="本期与上期" testID="fish-line">
      <LineChart
        testID="fish-line-chart"
        labels={() => days}
        series={() => [{ key: "now", label: "本期", token: "fish-single", values: current }]}
        previous={() => previous}
        previousLabel="上期"
        area
        tickLabel={compactNumber}
        valueText={(v) => fullNumber(v)}
        summary={() => "折线图"}
        rowTestID={(i) => `fish-line-col:${i}`}
      />
    </FishCard>
    <View class="flex-row gap-4">
      <FishCard title="迷你图" class="w-[260px]">
        <LineChart
          testID="fish-spark"
          small
          height={56}
          labels={() => days.slice(0, 12)}
          series={() => [{ key: "now", label: "耗时", token: "fish-1", values: current.slice(0, 12) }]}
          area
          tickLabel={compactNumber}
          valueText={(v) => fullNumber(v)}
          summary={() => "迷你图"}
        />
      </FishCard>
      <FishCard title="分组柱" class="min-w-0 flex-1">
        <BarChart
          testID="fish-grouped"
          mode="grouped"
          height={140}
          rows={() => groupedRows}
          series={() => grouped}
          tickLabel={compactNumber}
          valueText={(v) => fullNumber(v)}
          summary={() => "分组柱"}
        />
      </FishCard>
    </View>
    <FishCard title="堆叠柱、预测与其他" caption="九个系列，第八个之后并入其他">
      <BarChart
        testID="fish-stacked"
        rows={() => stackedRows}
        series={() => stacked}
        tickLabel={compactNumber}
        valueText={(v) => fullNumber(v)}
        summary={() => "堆叠柱"}
        rowTestID={(i) => `fish-stacked-col:${i}`}
      />
    </FishCard>
  </Scroll>
));
