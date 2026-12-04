// D1: a thread row's usage-limit mark in the sidebar. A paused thread: an amber gauge and its reset
// (or continue) time; a thread whose subtasks paused: "N 暂停". Amber, never a red dot.
import { Text, View } from "nsh";
import type { ThreadSummary } from "../../data/types";
import type { Store } from "../../store";
import { LimitIcon, limitInk } from "./parts";

export function ThreadLimitIndicator(props: { thread: () => ThreadSummary; store: Store }) {
  const mark = () => props.store.limits.sidebarIndicator(props.thread());
  return (
    <If when={mark()}>
      {(m) => (
        <View accessible testID={`limit-mark:${props.thread().id}`} accessibilityLabel={m().label} class="shrink-0 flex-row items-center gap-1">
          <If when={m().kind === "limit"} else={<Text class="text-xs text-warning-fg">{m().kind === "paused" ? `${(m() as { count: number }).count} 暂停` : ""}</Text>}>
            <LimitIcon name="gauge" size={14} color={limitInk.warningFg} />
            <Text class="text-xs text-warning-fg">{m().kind === "limit" ? (m() as { text: string }).text : ""}</Text>
          </If>
        </View>
      )}
    </If>
  );
}
