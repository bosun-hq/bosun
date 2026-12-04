// A native subagent's transcript in the right panel (Desktop-Split): the breadcrumb
// `来自 <parent> › machine · path · model`, the 任务说明 block of what the parent told it, then its own
// items as the thread draws them. Read-only: the subagent takes no messages, so there is no composer.
// The rows come from the parent thread's store, so its approvals decide through the same path as in
// the thread and new items follow in live while the list is at its end.
import { List } from "nsh";
import type { Store } from "../store";
import { SplitBreadcrumb } from "./SplitBreadcrumb";
import { TimelineRow } from "./Timeline";

export function SubagentSession(props: { store: Store; item: () => string }) {
  const s = props.store;
  const card = () => s.subagent(props.item());
  const detail = () => {
    const summary = s.summary();
    if (!summary) return "";
    const { machineId, path } = summary.location;
    // The model the subagent ran with, else the one in force where its card began: never the thread's current model (a 换 agent since).
    return [s.machineLabel(machineId), path, card()?.model || s.runLabelOf(props.item()).model].filter(Boolean).join(" · ");
  };
  return (
    <>
      <SplitBreadcrumb parent={s.summary()?.title} detail={detail()} />
      <Each of={[props.item()]} key={(item) => item}>
        {() => (
          <List
            testID="subagent-timeline"
            each={s.subagentRows(props.item())}
            keyExtractor={(item) => item.id}
            estimatedItemSize={110}
            alignment="top"
            initialScrollAtEnd
            maintainVisibleContentPosition={{ autoscrollToBottomThreshold: 40 }}
            style={{ flex: 1 }}
            contentStyle={{ paddingTop: 10, paddingBottom: 8 }}
          >
            {(item) => <TimelineRow item={item} store={s} compact />}
          </List>
        )}
      </Each>
    </>
  );
}
