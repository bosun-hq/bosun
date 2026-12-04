// The Fish Charts card (#674): 24px radius, 20px padding, 12px gap, a 1px border on the card colour.
import type { JSX } from "nsh";
import { Text, View } from "nsh";
import { fishColor, fishText } from "./style";

export function FishCard(props: {
  testID?: string;
  title?: string;
  /** The caption right of the title (a range, a unit). */
  caption?: string;
  class?: string;
  style?: Record<string, unknown>;
  /** What the card's figures are (a native tooltip on the card). */
  tooltip?: string;
  children: JSX.Element;
}) {
  return (
    <View
      testID={props.testID}
      tooltip={props.tooltip}
      class={`gap-3 rounded-[24px] bg-card p-5 ${props.class ?? ""}`}
      style={{ borderWidth: 1, borderColor: fishColor("fish-card-border"), ...props.style }}
    >
      <If when={props.title}>
        <View class="flex-row flex-wrap items-baseline gap-x-3">
          <Text testID={props.testID ? `${props.testID}:title` : undefined} class="min-w-0 flex-1 text-title" style={fishText.title}>{props.title}</Text>
          <If when={props.caption}>
            <Text class="shrink-0 text-description" style={fishText.caption}>{props.caption}</Text>
          </If>
        </View>
      </If>
      {props.children}
    </View>
  );
}
