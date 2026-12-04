// What a ToolSearch approval looks up: the tool names (one a line) or the search words, whole, wrapped, and the one line that
// says finding a tool is not running it. Data: data/tool-search.ts.
import { Text, View } from "nsh";
import { TOOL_SEARCH_NOTE } from "../../data/tool-search";
import type { ApprovalItem } from "../../data/types";
import { asGroup } from "../a11y";

export function ToolSearchLines(props: { item: () => ApprovalItem; mobile?: boolean }) {
  const size = props.mobile ? "text-[13px]" : "text-xs";
  return (
    <View class="gap-1.5">
      <View {...asGroup} accessibilityLabel={props.item().toolSearch?.select ? "要加载的工具" : "查找的内容"} class="gap-1 rounded-[10px] bg-fill-weak px-3 py-2.5">
        <Each of={(props.item().toolSearch?.names ?? []).map((text, index) => ({ text, index }))} key={(name) => name.index}>
          {(name) => <Text class={`select-text font-mono ${size} leading-5 text-title`}>{name().text}</Text>}
        </Each>
        <If when={props.item().toolSearch?.maxResults !== undefined}>
          <Text class={`${size} text-description`}>{`最多 ${props.item().toolSearch!.maxResults} 个结果`}</Text>
        </If>
      </View>
      <Text testID={`tool-search-note:${props.item().id}`} class={`${props.mobile ? "text-[13px]" : "text-xs"} text-description`}>
        {[TOOL_SEARCH_NOTE, props.item().toolSearch?.note].filter(Boolean).join(" ")}
      </Text>
    </View>
  );
}
