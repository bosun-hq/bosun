// The Fish Charts legend (#674): 16px below the plot, wrapping on a 6px / 4px gap; an 8px dot and a 12px
// label in an item padded 2px 8px with an 8px radius. Hovering an item focuses its series (the others dim to
// 15%); a press hides or shows it, and a hidden item stays in the legend at 40%.
import { Text, View } from "nsh";
import { asGroup } from "../../a11y";
import { DIM } from "./geometry";
import type { FishToken } from "./palette";
import { fishColor, fishText } from "./style";

export type LegendItem = { key: string; label: string; token: FishToken };

export function Legend(props: {
  testID: string;
  items: () => LegendItem[];
  hidden: () => ReadonlySet<string>;
  focus: () => string | null;
  onFocus: (key: string | null) => void;
  onToggle: (key: string) => void;
}) {
  return (
    <View {...asGroup} testID={props.testID} accessibilityLabel="图例" class="flex-row flex-wrap" style={{ columnGap: 6, rowGap: 4 }} onMouseLeave={() => props.onFocus(null)}>
      <Each of={props.items()} key={(item) => item.key}>
        {(item) => (
          <View
            role="checkbox"
            testID={`${props.testID}:${item().key}`}
            accessibilityLabel={item().label}
            accessibilityState={{ checked: !props.hidden().has(item().key) }}
            onMouseEnter={() => props.onFocus(item().key)}
            onPress={() => props.onToggle(item().key)}
            class="max-w-full flex-row items-center gap-1.5 rounded-lg active:bg-fill-weak"
            hoverStyle={{ backgroundColor: fishColor("fish-hover") }}
            style={{ paddingHorizontal: 8, paddingVertical: 2, opacity: props.hidden().has(item().key) ? DIM.hiddenLegend : 1 }}
          >
            <View testID={`${props.testID}:${item().key}:dot`} class="shrink-0 rounded-full" style={{ width: 8, height: 8, backgroundColor: fishColor(item().token) }} />
            <Text class="min-w-0 shrink truncate text-subtitle" style={fishText.legend}>{item().label}</Text>
          </View>
        )}
      </Each>
    </View>
  );
}
