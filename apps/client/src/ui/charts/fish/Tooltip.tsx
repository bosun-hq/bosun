// The Fish Charts tooltip (#674): min width 148, radius 12, a 1px border and a double shadow; rows 12/22 with an 8px dot
// and right-aligned values; a divider above the total row. The plots place it (`tooltipPlacement`) and move it in 220ms.
import { Text, View } from "nsh";
import type { AnimatedValue } from "nsh";
import { TIP, tooltipHeight, tooltipWidth } from "./geometry";
import type { FishToken } from "./palette";
import { fishColor, fishText, tooltipShadow } from "./style";

export type TipRow = { key: string; label: string; value: string; token: FishToken };
export type TipModel = {
  title: string;
  /** The one value of a single-series chart, large. */
  main?: string;
  rows: TipRow[];
  total?: { label: string; value: string };
  note?: string;
};

/** The size a tooltip takes: its widest row and its rows. */
export function tipSizeOf(m: TipModel | null): { w: number; h: number } {
  if (!m) return { w: TIP.minWidth, h: 0 };
  const rows = m.rows.map((r) => ({ label: r.label, value: r.value }));
  if (m.total) rows.push(m.total);
  if (m.main) rows.push({ label: "", value: m.main });
  return { w: tooltipWidth(rows, m.title), h: tooltipHeight(m.rows.length + (m.note ? 1 : 0), !!m.total, !!m.main) };
}

export function TooltipView(props: { testID?: string; model: () => TipModel; width: number; x: AnimatedValue; y: AnimatedValue }) {
  const m = () => props.model();
  return (
    <View
      testID={props.testID}
      class="absolute rounded-[12px] bg-popover"
      style={{
        left: 0,
        top: 0,
        width: Math.min(300, props.width),
        maxWidth: 300,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderWidth: 1,
        borderColor: fishColor("fish-card-border"),
        boxShadow: tooltipShadow(),
        pointerEvents: "none",
        transform: [{ translateX: props.x }, { translateY: props.y }],
      }}
    >
      <View class="justify-center" style={{ height: TIP.row }}>
        <Text class="truncate text-description" style={fishText.tipRow}>{m().title}</Text>
      </View>
      <If when={m().main}>
        <View class="justify-center" style={{ height: 26 }}>
          <Text class="truncate text-title" style={fishText.tipMain}>{m().main}</Text>
        </View>
      </If>
      <Each of={m().rows} key={(r) => r.key}>
        {(r) => (
          <View class="flex-row items-center gap-2" style={{ height: TIP.row }}>
            <View class="shrink-0 rounded-full" style={{ width: 8, height: 8, backgroundColor: fishColor(r().token) }} />
            <Text class="min-w-0 flex-1 truncate text-subtitle" style={fishText.tipRow}>{r().label}</Text>
            <Text class="shrink-0 text-right text-title" style={fishText.tipValue}>{r().value}</Text>
          </View>
        )}
      </Each>
      <If when={m().note}>
        <View class="justify-center" style={{ height: TIP.row }}>
          <Text class="truncate text-description" style={fishText.tipRow}>{m().note}</Text>
        </View>
      </If>
      <If when={m().total}>
        {(t) => (
          <>
            <View class="bg-hairline" style={{ height: 1, marginVertical: 3 }} />
            <View class="flex-row items-center gap-2" style={{ height: TIP.row }}>
              <Text class="min-w-0 flex-1 truncate text-subtitle" style={fishText.tipRow}>{t().label}</Text>
              <Text class="shrink-0 text-right text-title" style={fishText.tipValue}>{t().value}</Text>
            </View>
          </>
        )}
      </If>
    </View>
  );
}
