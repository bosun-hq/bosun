import { computed, signal, Text, View } from "nsh";
import { splitPrevious } from "../data/detailsRows";
import { nodeOfThread, rootOf } from "../data/orchestration-map";
import { runningRelationships, threadRelationships, type RelationshipRow } from "../data/threadRelationships";
import type { SubtaskState } from "../data/types";
import type { Store } from "../store";
import { Badge, Icon, IconButton, ink } from "./kit";
import { RuntimeLogo } from "./RuntimeLogo";
import { subtaskLook } from "./SubtaskCard";

const labels: Record<Exclude<RelationshipRow["kind"], "previous">, string> = {
  native: "子智能体",
  remote: "远程子任务",
};

function stateLook(state: string) {
  return Object.hasOwn(subtaskLook, state) ? subtaskLook[state as SubtaskState] : { label: state, tone: "neutral" as const };
}

export function ThreadRelationships(props: { store: Store; onReveal?: ((item: string) => void) | undefined }) {
  const store = props.store;
  // A writable source that does not verify child sessions keeps its subtask cards itself: rows built from
  // those cards carry no relationship kind, and a card opens as a tab of its own.
  const localCards = () => !store.source.readOnly && !store.source.readOnlySubtasks && !parent()?.childRelationships;
  const parent = computed(() => {
    const summary = store.summary();
    return store.settled() && summary?.id === store.loadedId() && summary.id === store.selectedId() ? summary : null;
  });
  const rows = computed(() => {
    const thread = parent();
    return thread ? threadRelationships(thread, store.relationships(), store.threads()) : [];
  });
  const running = computed(() => runningRelationships(rows()));
  // A thread that belongs to an orchestration (a root that dispatched tasks, or a verified child of one) opens it in the 编排图.
  const mapInput = computed(() => ({ threads: store.threads(), incoming: store.incomingTasks?.entries() ?? [], machines: store.machines(), now: Date.now() }));
  const mapRoot = computed(() => {
    const thread = parent();
    return thread ? rootOf(mapInput(), thread.id) : null;
  });
  // The thread's earlier agent sessions are one row, `之前的智能体 2`, that opens the list (Desktop-Thread, Desktop-Panels).
  const split = computed(() => splitPrevious(rows()));
  // Open for the thread it was opened on only: another thread's list starts closed.
  const earlierOpenFor = signal<string | null>(null);
  const earlierOpen = () => earlierOpenFor() !== null && earlierOpenFor() === parent()?.id;
  const subtitle = (row: RelationshipRow) => {
    const kind = localCards() || row.kind === "previous" ? "" : labels[row.kind];
    return [kind, store.machineLabel(row.machine), row.runtime, row.detail].filter(Boolean).join(" · ");
  };
  const childDestination = (row: RelationshipRow) => row.kind === "remote" &&
    store.source.readOnlySubtasks && store.source.resolveSubtaskThread ? row.openThread : undefined;
  const localDestination = (row: RelationshipRow) => localCards() ? row.revealItem : undefined;
  // A native subagent whose card is loaded: its transcript opens on the right. A row without one has nothing to press.
  const subagent = (row: RelationshipRow) => row.subagentItem && store.subagent(row.subagentItem) ? row.subagentItem : undefined;
  // Where the right panel is not available (the phone's sheet) the card is revealed in the thread instead.
  const openSubagent = (row: RelationshipRow) => {
    const item = subagent(row);
    if (!item) return;
    if (props.onReveal) props.onReveal(item);
    else store.openSubagent(item);
  };

  return (
    <If when={parent()}>
      <View testID="thread-relationships" class="mx-3.5 gap-1 border-t border-hairline py-3">
        <View class="flex-row items-center gap-2 pb-1">
          <Text class="min-w-0 flex-1 text-xs text-description">{running() ? `会话关系 · ${running()} 个运行中` : "会话关系"}</Text>
          <If when={mapRoot()}>
            {(root) => (
              <View role="button" testID="open-orchestration-map" accessibilityLabel="在编排图中查看"
                onPress={() => { const thread = parent(); if (thread) store.openOrchestrationMap(root(), nodeOfThread(mapInput(), thread.id)); }}
                class="shrink-0 rounded-md px-1.5 py-0.5 hover:bg-fill-weak active:bg-fill">
                <Text class="text-xs text-subtitle">在编排图中查看</Text>
              </View>
            )}
          </If>
        </View>
        <If when={rows().length === 0}>
          <Text class="text-[13px] text-helper">没有子任务</Text>
        </If>
        <Each of={split().rows} key={(row) => row.id}>
          {(row) => (
            <View testID={`child:${row().id}`} class="min-h-10 flex-row items-center gap-3 rounded-lg"
              role={subagent(row()) ? "button" : undefined}
              onPress={subagent(row()) ? () => openSubagent(row()) : undefined}
              classList={{ "active:bg-fill-weak": !!subagent(row()) }}>
              <RuntimeLogo runtime={row().runtime || row().title} size={14} />
              <View class="min-w-0 flex-1">
                <Text class="truncate text-sm text-title">{row().title}</Text>
                <Text class="truncate text-xs text-description">{subtitle(row())}</Text>
              </View>
              <If when={row().state}>
                {(state) => <View class="shrink-0"><Badge text={stateLook(state()).label} tone={stateLook(state()).tone} /></View>}
              </If>
              <If when={childDestination(row()) || row().revealItem || subagent(row())}>
                <View class="shrink-0">
                  <IconButton
                    testID={`open-child:${row().id}`}
                    icon="chevronRight"
                    label={subagent(row()) || childDestination(row()) || localDestination(row()) ? `打开子会话：${row().title}` : `查看子任务卡片：${row().title}`}
                    size={24}
                    onPress={() => {
                      const thread = parent();
                      const current = rows().find(({ id }) => id === row().id);
                      if (!thread || !current) return;
                      if (subagent(current)) {
                        openSubagent(current);
                        return;
                      }
                      const child = childDestination(current) ?? localDestination(current);
                      if (child) void store.openSubtaskTab(thread.id, current.id, child);
                      else if (current.revealItem) (props.onReveal ?? store.reveal)(current.revealItem);
                    }}
                  />
                </View>
              </If>
            </View>
          )}
        </Each>
        <If when={split().previous.length > 0}>
          <View role="button" testID="previous-agents" accessibilityLabel={`之前的智能体 ${split().previous.length}`}
            accessibilityState={{ expanded: earlierOpen() }} onPress={() => earlierOpenFor.set(earlierOpen() ? null : parent()?.id ?? null)}
            class="min-h-10 flex-row items-center gap-3 rounded-lg active:bg-fill-weak">
            <Text class="min-w-0 flex-1 truncate text-sm text-title">之前的智能体</Text>
            <Text class="shrink-0 text-sm tabular-nums text-description">{String(split().previous.length)}</Text>
            <View class="shrink-0"><Icon name={earlierOpen() ? "chevronDown" : "chevronRight"} size={14} color={ink.description} /></View>
          </View>
          <If when={earlierOpen()}>
            <View testID="previous-agent-list">
              <Each of={split().previous} key={(row) => row.id}>
                {(row) => (
                  <View class="min-h-10 flex-row items-center gap-3 pl-3">
                    <RuntimeLogo runtime={row().title} size={14} />
                    <View class="min-w-0 flex-1">
                      <Text class="truncate text-sm text-title">{row().title}</Text>
                      <Text class="truncate text-xs text-description">{subtitle(row())}</Text>
                    </View>
                  </View>
                )}
              </Each>
            </View>
          </If>
        </If>
      </View>
    </If>
  );
}
