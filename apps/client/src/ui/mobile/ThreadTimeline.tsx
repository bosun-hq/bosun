// The conversation of Mobile-Thread: the store's display items in a List that opens at the end, follows what is
// streaming in, and loads older pages when the top comes into view (the store's own paging, as the desktop's). Rows are the
// desktop's `TimelineRow` in its phone form; a kind with a phone card draws as it (`mobileCard`).
import { effect, List, type ListRef, signal, Text, View } from "nsh";
import { messageTimeParts } from "../../data/reset-time";
import type { AssistantItem, UserItem } from "../../data/types";
import type { Store } from "../../store";
import { watchPending } from "../hold-anchor";
import { copyMessageMarkdown, TimelineRow } from "../Timeline";
import { createLoadPhase, SkeletonRows } from "../loadState";
import { measured, measuredAs } from "../measure";
import { mobileCard, type MobileCardOptions } from "./cards/registry";
import { ChoiceSheet, type Choice } from "./ChoiceSheet";
import { FORK_COPY } from "../../data/thread-fork";
import { PillButton } from "./kit";
import { coverWhile, type MobileNav } from "./nav";

export function ThreadTimeline(props: { store: Store; nav?: MobileNav; cards?: MobileCardOptions; onList?: (ref: ListRef | undefined) => void;
  /** Where the list is scrolled (pt from the top of its content), as it scrolls. 0 as a list is made and while there is none, until
   * the new list reports where it is (it opens at the end); an older list's last events never reach it. */
  onScrollOffset: (offset: number) => void }) {
  const s = props.store;
  // A pending approval card in view stays where it is when rows above it change without anyone pressing (ui/hold-anchor.ts).
  watchPending(s);
  // Which list is the current one: a list reports only while it is (a view may be torn down without telling its ref, so it cannot say it left).
  let current = 0;
  const menuItem = signal<UserItem | AssistantItem | null>(null);
  const menuChoices = (): Choice[] => {
    const item = menuItem();
    if (!item) return [];
    const time = messageTimeParts(item.ts);
    const out: Choice[] = [];
    if (item.md.length > 0) out.push({ id: "copy", label: "复制", ...(time && { detail: time.full }) });
    if (!s.readOnly() && item.md.trim().length > 0 && !(item.kind === "user" && item.failed)) {
      out.push({ id: "quote", label: "引用到输入框" });
    }
    if (item.kind === "user" && item.failed && s.canRetryMessage(item.id)) {
      out.push({ id: "retry", label: "重试" });
    }
    const forkable = s.forkKind(item.id);
    if (forkable) out.push({ id: "fork", label: FORK_COPY.fork });
    if (forkable === "message") out.push({ id: "restart", label: FORK_COPY.restart });
    return out;
  };
  const menuOpen = () => menuItem() !== null && menuChoices().length > 0;
  if (props.nav) coverWhile(props.nav, menuOpen);
  const chooseMenuAction = (id: string | null) => {
    const item = menuItem();
    if (!item || !id) return;
    if (id === "copy") copyMessageMarkdown(item.id, item.md);
    else if (id === "quote") s.quoteMessageItem(item);
    else if (id === "retry") void s.retryFailedMessage(item.id);
    else if (id === "fork") void s.openFork(item.id, false);
    else if (id === "restart") void s.openFork(item.id, true);
  };
  const openPhase = createLoadPhase(
    () => Boolean(s.selectedId() && s.loadedId() !== s.selectedId() && !s.timelineError() && !s.summary()?.historyUnavailable),
    () => s.selectedId(),
  );
  effect(() => { if (!s.loadedId() || s.summary()?.historyUnavailable) { current++; menuItem.set(null); props.onScrollOffset(0); } });
  return (
    <View testID="thread-timeline" ref={measured("thread:timeline")} class="min-h-0 flex-1">
      <If when={openPhase() !== "idle"}>
        <View class="px-5 py-4">
          <SkeletonRows
            testID="thread-loading"
            rows={3}
            label="正在读取对话…"
            slow={openPhase() === "slow"}
            slowText="正在等待同步线程记录，已超过 10 秒…"
          />
        </View>
      </If>
      <Each of={s.loadedId() && !s.summary()?.historyUnavailable ? [s.timelineKey()] : []} key={(key) => key}>
        {() => {
          const mine = ++current;
          props.onScrollOffset(0);
          return (
            <List
              ref={(ref) => { s.timeline.ref = ref; props.onList?.(ref); }}
              onScroll={(event) => { s.noteScroll(); if (mine === current) props.onScrollOffset(event.offset.y); }}
              testID="timeline"
              keyboardShouldPersistTaps="handled"
              each={s.displayItems()}
              keyExtractor={(item) => item.id}
              estimatedItemSize={96}
              alignment="bottom"
              initialScrollAtEnd
              maintainVisibleContentPosition={{ autoscrollToBottomThreshold: 40 }}
              onScrollDragStart={s.noteUserScroll}
              onViewableItemsChange={({ viewableItems }) => {
                const indices = viewableItems.map((row) => row.index).filter((index): index is number => typeof index === "number");
                if (!indices.length) return;
                const first = Math.min(...indices);
                const last = Math.max(...indices);
                s.viewport.set({ first, last });
                if (s.paging() || s.timelineError()) return;
                if (s.hasOlder() && first < 6) void s.page("older");
                else if (s.hasNewer() && last >= s.displayItems().length - 6) void s.page("newer");
              }}
              style={{ flex: 1 }}
              contentStyle={{ paddingTop: 8, paddingBottom: 12 }}
            >
              {(item) => {
                // The list may hand a row it is taking away a missing item for a moment: the row keeps reading the last one it had.
                let last: ReturnType<typeof item> | undefined;
                const held = () => { const now = item(); if (now) last = now; return last as ReturnType<typeof item>; };
                // A card the phone draws from its own registry is a row too: it is registered like `TimelineRow`'s, so it can be held in place.
                const place = measuredAs(() => `timeline-row:${held()?.id ?? ""}`);
                const card = mobileCard(s, held(), props.cards);
                // It has the gutter and the gap a plain `TimelineRow` row gets on the phone (px-5; py-1 around a card), so adjacent cards do not touch
                // each other or the screen edge; a plain row is drawn by `TimelineRow` itself and gets no second padding here.
                return card ? <View ref={place} class="px-5 py-1">{card}</View> : <TimelineRow item={held} store={s} phone onMessageMenu={(msg) => menuItem.set(msg)} />;
              }}
            </List>
          );
        }}
      </Each>
      <If when={s.hasNewer()}>
        <View class="absolute inset-x-0 bottom-2 items-center">
          <PillButton testID="jump-latest" label="回到最新消息" disabled={s.paging()} onPress={() => {
            const id = s.loadedId();
            if (id) void s.select(id);
          }} />
        </View>
      </If>
      <ChoiceSheet
        variant="card"
        testID="message-actions-sheet"
        open={menuOpen()}
        title="消息操作"
        choices={menuChoices()}
        selected={null}
        onSelect={chooseMenuAction}
        onClose={() => menuItem.set(null)}
      />
    </View>
  );
}

/** Why the timeline cannot show: a read that failed (retry when nothing is loaded), or a sync that needs recovery. */
export function TimelineNotices(props: { store: Store }) {
  const s = props.store;
  return (
    <>
      <If when={s.metadataRecoveryRequired()}>
        <Text testID="metadata-recovery" class="px-5 py-2 text-[13px] text-warning-fg">
          此线程的元数据同步需要恢复。已验证的本地记录仍可查看。
        </Text>
      </If>
      <If when={s.timelineError()}>
        <View class="flex-row items-center gap-3 px-5" style={{ minHeight: 44 }}>
          <Text testID="timeline-error" class="flex-1 text-[15px] text-body">{s.timelineError()}</Text>
          <If when={!s.loadedId() && s.selectedId()}>
            <PillButton testID="timeline-retry" label="重试" onPress={() => void s.select(s.selectedId()!)} />
          </If>
        </View>
      </If>
      <If when={s.summary()?.writerRevoked}>
        <View class="gap-1 px-5 py-2">
          <Text testID="thread-writer-revoked" class="text-[13px] leading-[18px] text-description">
            写入机器已移除。旧内容不会重新加密，已移除的设备仍保留它解密过的内容。
          </Text>
          <If when={s.summary()?.historyUnavailable}>
            <Text class="text-[13px] text-description">无法验证已缓存的历史。</Text>
          </If>
        </View>
      </If>
    </>
  );
}
