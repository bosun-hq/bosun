// The subagents one parent run started together, as one row at the first sibling's place (after Orca's
// roster row): "启动了 3 个子智能体 · 2 个运行中 +1 个失败 · 0:42 · 12k tokens" while any child runs,
// "运行了 3 个子智能体 · 全部完成 · 2:21" after. Closed until the reader opens it, because a turn can start many
// and the reply matters more; opened it lists the children as the board's cards (their approvals,
// questions and plans are answered in them), the ones that need the user first. A group with a child
// waiting on the user is open while it waits, even when the reader had closed it (docs/protocol.md: a pending
// request is always on its subagent's card), and stays open after it is answered. The open state is the
// store's card state for the group, so it survives the row being recycled.
import { computed, effect, signal, Text, untracked, View } from "nsh";
import { formatElapsed } from "../data/subagent";
import { sortSubagents, summarizeSubagents } from "../data/subagentGroup";
import type { SubagentGroupItem, SubagentItem } from "../data/types";
import type { Store } from "../store";
import { Clock } from "./Clock";
import { Badge, Icon, ink, seriesInk } from "./kit";
import { measured } from "./measure";
import { SubagentCard, subagentWaits, subagentWhere, waitingBadge } from "./SubagentCard";

export function SubagentGroup(props: { item: () => SubagentGroupItem; store: Store; covered?: () => boolean }) {
  const { store } = props;
  const id = () => props.item().id;
  const children = computed((): SubagentItem[] => props.item().members.flatMap(member => store.subagent(member) ?? []));
  const summary = computed(() => summarizeSubagents(children()));
  // The decided approval of the call that spawned a child, when the fold took it from between the siblings.
  const receiptOf = (child: SubagentItem) => {
    const approval = store.spawnApproval(child);
    return approval && props.item().receipts.includes(approval.id) ? approval : undefined;
  };
  // What waits for the user, by child: an unknown child counts, only a settled one does not.
  const waits = computed(() => new Map(children().flatMap(child => {
    const kind = subagentWaits(store, child);
    return kind ? [[child.id, kind] as const] : [];
  })));
  // The kind of request that waits in any child: an approval first.
  const waiting = computed(() => {
    const kinds = [...waits().values()];
    return kinds.find(kind => kind === "approval") ?? kinds.find(kind => kind === "question") ?? kinds.find(kind => kind === "plan");
  });
  const pill = () => waitingBadge(waiting());
  const chosen = () => store.card<boolean | undefined>(id(), "open", undefined) === true;
  // A request that waits on the user is on its card, so a waiting child forces the group open, including one
  // that starts waiting after the reader closed it; and it stays open after the request is answered (the card
  // does not vanish under the pointer). Closing it is the reader's choice once nothing waits.
  const open = () => waiting() !== undefined || chosen();
  effect(() => {
    if (waiting() !== undefined && !chosen()) store.setCard(id(), { open: true });
  });
  // The children keep their order while the group is open, so a card does not jump when its state changes (right
  // after an approval); it is sorted when the group opens, a child joins, or a child starts waiting.
  const order = signal<readonly string[]>([]);
  let seenWaiting = new Set<string>();
  effect(() => {
    const list = children();
    const waitingNow = waits();
    const isOpen = open();
    untracked(() => {
      if (!isOpen) {
        order.set([]);
        seenWaiting = new Set();
        return;
      }
      const held = order();
      const fresh = [...waitingNow.keys()].some(child => !seenWaiting.has(child));
      if (held.length === 0 || fresh || list.some(child => !held.includes(child.id))) {
        order.set(sortSubagents(list, child => waitingNow.has(child.id)).map(child => child.id));
      }
      seenWaiting = new Set(waitingNow.keys());
    });
  });
  const sorted = () => {
    const byId = new Map(children().map(child => [child.id, child]));
    const held = order();
    return [...held.flatMap(member => byId.get(member) ?? []), ...children().filter(child => !held.includes(child.id))];
  };
  const adverse = () => summary().alert !== null || summary().state === "failed";
  // A child whose transcript is on the right says so here while the group is closed.
  const linked = () => {
    const tab = store.split.activeSubagent();
    return tab ? children().find(child => child.id === tab.item) : undefined;
  };
  const ring = () => waiting() === "approval" ? "border-warning-border" : waiting() ? "border-info-border"
    : adverse() ? "border-danger-border" : "border-hairline";
  const toggle = () => store.setCard(id(), { open: !chosen() });
  const label = () => [summary().headline, summary().verdict, summary().alert, pill()?.label].filter(Boolean).join("，");

  return (
    <View testID={`subagent-group:${id()}`} class="gap-2">
      <View
        ref={measured(`p5:sg-toggle:${id()}`)}
        role="button"
        testID={`subagent-group-toggle:${id()}`}
        accessibilityLabel={label()}
        accessibilityState={{ expanded: open() }}
        onPress={waiting() === undefined ? toggle : undefined}
        class={`h-11 flex-row items-center gap-2.5 overflow-hidden rounded-2xl border bg-surface px-4 shadow-xs active:bg-fill-weak ${ring()}`}
      >
        <View class="shrink-0"><Icon name="users" size={14} color={ink.description} /></View>
        <Text class="shrink-0 text-sm font-medium text-title">{summary().headline}</Text>
        <View class="min-w-0 flex-1 flex-row items-center gap-1.5 overflow-hidden">
          <Text testID={`subagent-group-verdict:${id()}`} class="min-w-0 shrink truncate text-[13px] text-description">{summary().verdict}</Text>
          <If when={summary().alert}>
            {(alert) => <Text testID={`subagent-group-alert:${id()}`} class="min-w-0 shrink truncate text-[13px] text-danger">{alert()}</Text>}
          </If>
          <If when={summary().clockStartedAt !== null}>
            <Text class="shrink-0 text-[13px] text-description">·</Text>
            <Clock
              testID={`subagent-group-clock:${id()}`}
              running={() => summary().working > 0}
              read={(now) => {
                const { clockStartedAt, working, settledAt } = summary();
                const end = working > 0 ? now : settledAt;
                return clockStartedAt === null || end === null ? undefined : formatElapsed(end - clockStartedAt);
              }}
            />
          </If>
          <If when={summary().tokens}>
            {(tokens) => (
              <>
                <Text class="shrink-0 text-[13px] text-description">·</Text>
                <Text ref={measured(`p5:sg-tokens:${id()}`)} testID={`subagent-group-tokens:${id()}`} class="shrink-0 text-[13px] text-description">{tokens()}</Text>
              </>
            )}
          </If>
        </View>
        <If when={pill()}>
          {(waits) => <Badge testID={`subagent-group-state:${id()}`} text={waits().label} tone={waits().tone} />}
        </If>
        <If when={open() ? undefined : linked()}>
          {(child) => (
            <View class="shrink-0" testID={`subagent-group-linked:${id()}`} accessibilityLabel={`右栏当前会话：${child().title}`}>
              <Icon name="panelRight" size={14} color={seriesInk(subagentWhere(store, child()).runtime)} />
            </View>
          )}
        </If>
        <View class="shrink-0"><Icon name={open() ? "chevronDown" : "chevronRight"} size={14} color={ink.description} /></View>
      </View>
      {/* Mounted only while open: a closed group costs one row. */}
      <If when={open()}>
        <View testID={`subagent-group-children:${id()}`} class="gap-2 border-l-2 border-hairline pl-3">
          <Each of={sorted()} key={(child) => child.id}>
            {(child) => <SubagentCard item={child} store={store} receipt={() => receiptOf(child())} covered={props.covered} />}
          </Each>
        </View>
      </If>
    </View>
  );
}
