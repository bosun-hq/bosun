// Code and diffs, drawn natively from themed tokens. bosund computes the
// diff tokens with Berth's stack (@pierre/highlights + @pierre/diffs, BOS-511). File previews
// derive their spans locally. Visual rules follow Berth's diff view (web/src/components/code-diff-impl.tsx):
// removed lines red-tinted, added green-tinted, changed words in a stronger tint, a green bar or
// a dashed red bar in the gutter, 13pt code in 22pt lines. Richer rendering is BOS-512.
import { colorScheme, Scroll, Text, token, View } from "nsh";
import { diffSpans } from "../data/diffs";
import { asGroup } from "./a11y";
import { SNIPPET_HEADER } from "../data/live-diff-notes";
import { diffEditorLine } from "../editorTargets";
import type { CodeSpan, DiffLine, TokenizedDiff } from "../data/types";

export const DIFF_LINE_HEIGHT = 22;
const codeText = "font-mono text-[13px] leading-[22px]";

/** Code blocks in Markdown (language header, wrap, copy, syntax colours) live in ./CodeBlock.tsx; the old name stays for the call sites. */
export { CodeBlock as PlainCodeBlock } from "./CodeBlock";

// Berth/Pierre 1.6.1 uses Lab mixes for lines (12% light / 20% dark) and gutters (9% / 15%).
const lineClass: Record<DiffLine["type"], string> = {
  context: "",
  add: "bg-diff-add",
  del: "bg-diff-del",
};
const gutterClass: Record<DiffLine["type"], string> = {
  context: "",
  add: "bg-diff-add-gutter",
  del: "bg-diff-del-gutter",
};
const numberClass: Record<DiffLine["type"], string> = {
  context: "text-diff-gutter",
  add: "text-diff-add-fg",
  del: "text-diff-del-fg",
};
const barClass: Record<DiffLine["type"], string> = {
  context: "border-transparent",
  add: "border-diff-add-bar",
  del: "border-dashed border-diff-del-bar",
};

export function CodeText(props: { spans: CodeSpan[]; type?: DiffLine["type"]; nowrap?: boolean }) {
  const emphasis = () => {
    if (props.type === "add") return token("diff-add-emphasis");
    if (props.type === "del") return token("diff-del-emphasis");
  };
  const label = () => {
    const plain = props.spans.map((span) => span.text).join("");
    if (props.type === "add") return `新增：${plain}`;
    if (props.type === "del") return `删除：${plain}`;
    return plain;
  };
  return (
    <Text accessibilityLabel={label()} class={`min-w-0 flex-1 pr-3 ${codeText} text-code-fg${props.nowrap ? " truncate" : ""}`}>
      <Each of={props.spans} key="index">
        {(span) => (
          <Text style={{
            color: colorScheme() === "dark" ? span().darkColor : span().color,
            backgroundColor: span().emphasis ? emphasis() : undefined,
            fontStyle: span().italic ? "italic" : "normal",
            fontWeight: span().bold ? "bold" : "normal",
          }}>
            {span().text}
          </Text>
        )}
      </Each>
    </Text>
  );
}

export function DiffCodeLine(props: {
  line: () => DiffLine;
  side?: "old" | "new";
  selected?: (side: "old" | "new") => boolean;
  onSelect?: (side: "old" | "new", extend: boolean) => void;
  onOpen?: () => void;
  testID?: string;
  /** False where the numbers are not the file's own lines (a snippet's): the gutter then holds only the sign. */
  numbers?: boolean;
  /** A `+` or `−` in the gutter, so the change reads without the tint. */
  sign?: boolean;
  /** The sign after the numbers (the PR panel's 代码 board) instead of before them. */
  signAfter?: boolean;
  /** One line a row, clipped (the PR panel's 代码 board), instead of wrapping. */
  nowrap?: boolean;
}) {
  const type = () => props.line().type;
  const numbers = () => props.numbers !== false;
  const signCell = () => (
    <View accessible={type() === "add" || type() === "del"} class="w-4 items-center" accessibilityLabel={type() === "add" ? "新增" : type() === "del" ? "删除" : undefined}>
      <Text class={`${codeText} ${numberClass[type()]}`}>{type() === "add" ? "+" : type() === "del" ? "−" : " "}</Text>
    </View>
  );
  return (
    // NSH 0.6.1 can measure a single text line below its declared leading.
    <View style={{ minHeight: DIFF_LINE_HEIGHT }} class={`min-w-0 flex-1 flex-row ${lineClass[type()]}`}>
      <View class={`w-0 shrink-0 border-l-4 ${gutterClass[type()]} ${barClass[type()]}`} />
      <View
        class={`shrink-0 flex-row ${gutterClass[type()]}`}
        role={props.onOpen ? "button" : undefined}
        accessible={!!props.onOpen}
        testID={props.testID}
        accessibilityLabel={props.onOpen ? "在编辑器中打开此行" : undefined}
        onPress={props.onOpen}
      >
        <If when={props.sign && !props.signAfter}>{signCell()}</If>
        <Each of={numbers() ? (props.side ? [props.side] : (["old", "new"] as const)) : []} key={(side) => side}>
          {(side) => {
            const number = () => side() === "old" ? props.line().oldLine : props.line().newLine;
            return (
              <View accessible={number() !== undefined} role={props.onSelect && number() !== undefined ? "button" : undefined}
                testID={props.onSelect && number() !== undefined ? `diff-line:${side()}:${number()}` : undefined}
                accessibilityLabel={number() !== undefined ? `${side() === "old" ? "旧" : "新"}行 ${number()}` : undefined}
                class="w-9 pr-2" classList={{ "bg-fill-strong": !!props.selected?.(side()) }}
                onPress={props.onSelect && number() !== undefined ? (event) => props.onSelect?.(side(), event.modifiers.shift) : undefined}>
                <Text class={`text-right ${codeText} ${numberClass[type()]}`}>{String(number() ?? "")}</Text>
              </View>
            );
          }}
        </Each>
        <If when={props.sign && props.signAfter}>{signCell()}</If>
      </View>
      <CodeText spans={diffSpans(props.line())} type={type()} nowrap={props.nowrap} />
    </View>
  );
}

/** The rows of a unified diff. Line numbers are left out of a snippet's (they count the excerpt, not the file) and of the board's compact form (`sign`: the sign and the bar only; the panel beside the thread has the numbers). */
function DiffRows(props: { diff: () => TokenizedDiff; testID?: string; sign?: boolean; onOpen?: (line?: number) => void }) {
  // The snippet note explains numbers this block does not draw; what else the header says (no newline at the end) stays.
  const header = () => (props.diff().header ?? "").split(" · ").filter(part => part && !(props.diff().snippet && part === SNIPPET_HEADER)).join(" · ");
  return (
    <View class="py-1.5">
      <If when={header()}>
        {(h) => <Text class={`px-2.5 ${codeText} text-description`}>{h()}</Text>}
      </If>
      <Each of={props.diff().lines} key="index">
        {(line, index) => (
          <DiffCodeLine
            line={line}
            numbers={!props.diff().snippet && !props.sign}
            sign={props.sign || !!props.diff().snippet}
            testID={props.testID && `${props.testID}:line:${index()}`}
            onOpen={props.onOpen ? () => props.onOpen?.(props.diff().snippet ? undefined : diffEditorLine(props.diff().lines, index())) : undefined}
          />
        )}
      </Each>
    </View>
  );
}

/** A unified diff from tokens: a header row (file, +added −removed, where it comes from), then lines. `bare` is the lines
 * alone, for a card that has its own header; `maxHeight` puts them in a scrolling box the keyboard can focus. */
export function DiffBlock(props: {
  diff: () => TokenizedDiff;
  note?: string;
  testID?: string;
  onOpen?: (line?: number) => void;
  bare?: boolean;
  maxHeight?: number;
}) {
  const count = (type: DiffLine["type"]) => props.diff().lines.filter((l) => l.type === type).length;
  return (
    <View {...asGroup} accessibilityLabel={`${props.diff().file ?? "文件改动"} 差异`} testID={props.testID} selectable class="overflow-hidden rounded-[10px] border border-hairline bg-surface">
      <If when={!props.bare}>
        <View class="min-h-[34px] flex-row items-center gap-2 bg-fill-weak px-2.5 py-1.5">
          <View role={props.onOpen ? "button" : undefined} testID={props.testID && `${props.testID}:file`} onPress={props.onOpen ? () => props.onOpen?.() : undefined}
            class="min-w-0 flex-1">
            <Text class="font-mono text-xs leading-4 text-title">{props.diff().file ?? "diff"}</Text>
          </View>
          <Text class="shrink-0 font-mono text-xs text-success-fg">{`+${count("add")}`}</Text>
          <Text class="shrink-0 font-mono text-xs text-danger">{`−${count("del")}`}</Text>
          <If when={props.note}>{(n) => <Text class="shrink-0 text-xs text-description">{n()}</Text>}</If>
        </View>
      </If>
      <If when={props.maxHeight} else={<DiffRows diff={props.diff} testID={props.testID} sign={props.bare} onOpen={props.onOpen} />}>
        {(max) => (
          <Scroll {...asGroup} testID={props.testID && `${props.testID}:scroll`} focusable accessibilityLabel={`${props.diff().file ?? ""} 的差异`}
            style={{ maxHeight: max() }}>
            <DiffRows diff={props.diff} testID={props.testID} sign={props.bare} onOpen={props.onOpen} />
          </Scroll>
        )}
      </If>
    </View>
  );
}
