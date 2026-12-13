import { Text, token, View } from "nsh";
import { Icon } from "./kit";

/** A key in the footer hint line: a small key cap and what it does. */
export function PickerHint(props: { keys: string; label: string }) {
  return <View class="flex-row items-center gap-1.5">
    <View class="rounded-md bg-fill-weak px-1.5 py-0.5">
      {/* The mono font has no arrows, so a text "↑↓" falls back to a larger glyph than the letters beside it: draw them. */}
      <If when={props.keys === "↑↓"} else={<Text class="font-mono text-[11px] text-description">{props.keys}</Text>}>
        <View accessibilityLabel="上下箭头" class="h-4 flex-row items-center">
          <Icon name="arrowUp" size={10} color={token("description")} />
          <View style={{ rotate: "180deg" }}><Icon name="arrowUp" size={10} color={token("description")} /></View>
        </View>
      </If>
    </View>
    <Text class="text-xs text-description">{props.label}</Text>
  </View>;
}
