// The bound action of a mediated runtime's approval (Antigravity, DSH), exactly as data/exact-display.ts lays it out: the card's
// own rows first, then each titled group (调用输入, 位置, 其他字段 …) with every field under its full path. Each value is its
// literal (a quoted string, a bare number, true, false, null, [] or {}); escapes are drawn in the warning colour and quotes and
// non-string values in the helper colour, to help reading. A `\n` is followed by a visual line break, which is not part of the
// spoken text. Values wrap inside the card, never cut.
import { Text, View } from "nsh";
import { spansText, type ExactRow, type ExactSection, type ExactSpan } from "../../data/exact-display";

/** An escape in the warning colour, a quote or non-string value in the helper colour, literal text and breaks in the row's own. */
const spanClass = (mark: ExactSpan["mark"]) => mark === "escape" ? "text-warning-fg" : mark === "value" ? "text-helper" : "";

function Spans(props: { spans: () => ExactSpan[]; class: string; testID?: string }) {
  return (
    <Text testID={props.testID} class={props.class}>
      <Each of={props.spans()} key="index">
        {(span) => <Text class={spanClass(span().mark)}>{span().text}</Text>}
      </Each>
    </Text>
  );
}

function Row(props: { row: () => ExactRow; own: boolean; mobile?: boolean }) {
  const size = props.mobile ? "text-[13px] leading-[18px]" : "text-xs leading-5";
  const speech = () => `${spansText(props.row().label)}：${spansText(props.row().value)}`;
  return (
    <If when={props.own} else={
      <View accessible accessibilityLabel={speech()} class="gap-0.5">
        <Spans spans={() => props.row().label} class={`select-text font-mono ${size} text-description`} />
        <Spans spans={() => props.row().value} class={`select-text font-mono ${size} text-title`} />
      </View>
    }>
      <View accessible accessibilityLabel={speech()} class="flex-row gap-3.5">
        <Text class={`${props.mobile ? "w-14" : "min-w-14"} shrink-0 text-[13px] text-description`}>{spansText(props.row().label)}</Text>
        <Spans spans={() => props.row().value} class={`min-w-0 flex-1 select-text font-mono ${size} text-title`} />
      </View>
    </If>
  );
}

/** The sections of an exact view, in one box on the card. */
export function ExactRows(props: { testID?: string; sections: () => ExactSection[]; mobile?: boolean }) {
  return (
    <View testID={props.testID} class="gap-2.5 rounded-[10px] bg-fill-weak px-3 py-2.5">
      <Each of={props.sections()} key="index">
        {(section) => (
          <View class="gap-1.5">
            <If when={section().title}>
              <Text class="text-xs font-semibold text-subtitle">{section().title}</Text>
            </If>
            <Each of={section().rows} key="index">
              {(row) => <Row row={row} own={!section().title} mobile={props.mobile} />}
            </Each>
          </View>
        )}
      </Each>
    </View>
  );
}
