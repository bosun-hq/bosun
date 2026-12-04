// The native request of an approval or a question, as it was written: one text a line (leading spaces kept, so the
// indentation JSON.stringify wrote is there), so assistive technology reads it item by item instead of as one long block. The
// lines share one selection, so a drag across them and a copy still give the request. A request of more than RAW_LINE_LIMIT lines
// shows the first of them and says how many are left, with 复制全部 for the whole text.
import { Clipboard, Text, View } from "nsh";
import { asGroup, rawLines } from "./a11y";

export const RAW_LINE_LIMIT = 400;

export function RawLines(props: { raw: string; name: string; textClass: string; testID?: string }) {
  const lines = () => rawLines(props.raw);
  const left = () => Math.max(0, lines().length - RAW_LINE_LIMIT);
  return (
    <View {...asGroup} selectable testID={props.testID} accessibilityLabel={props.name}>
      <Each of={lines().slice(0, RAW_LINE_LIMIT).map((text, index) => ({ text, index }))} key={(line) => line.index}>
        {(line) => <Text class={props.textClass}>{line().text || " "}</Text>}
      </Each>
      <If when={left() > 0}>
        <View role="button" testID={props.testID && `${props.testID}:copy`} accessibilityLabel={`还有 ${left()} 行，复制全部`}
          onPress={() => void Clipboard.writeText(props.raw)} class="self-start active:opacity-60">
          <Text class={`${props.textClass} underline`}>{`还有 ${left()} 行，复制全部`}</Text>
        </View>
      </If>
    </View>
  );
}
