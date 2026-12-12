// The run-progress pill above the composer (#379, after T3 Code): "运行中 1:59" ticking live, then
// the turn's subagents ("2 个运行中 · 3 个已完成") and, on desktop, its background tasks. Tapping it
// lists them. It is hidden while idle and whenever the source publishes no start time. Only names,
// states and durations are shown, never content.
import { Scroll, signal, Text, token, View } from "nsh";
import { Popover } from "nsh/base";
import { backgroundText, clockText, type ProgressItem, progressItemLabel, progressItemTime, subagentText } from "../data/progress";
import type { Store } from "../store";
import { DisclosureArrow, stepArrival, ThinkingDot } from "./cards/CardMotion";
import { opacityTransition } from "./motion";
import { Clock } from "./Clock";
import { Icon, ink } from "./kit";

function StateMark(props: { state: ProgressItem["state"] }) {
  return (
    <View class="w-4 shrink-0 items-center">
      <If when={props.state === "done"}>
        <Icon name="check" size={14} color={ink.successFg} />
      </If>
      <If when={props.state === "failed"}>
        <Icon name="x" size={14} color={ink.danger} />
      </If>
      <If when={props.state === "running"}><ThinkingDot /></If>
      <If when={props.state === "waiting"}>
        <View class="h-3 w-3 rounded-full border-[1.5px] border-warning-fg" />
      </If>
    </View>
  );
}

/** A row's time: live while it runs or waits, the recorded length once it ended; a state word where the
 * source published no start (or no end for a finished one), never a measured-to-now guess. */
function Row(props: { item: ProgressItem; onPress?: () => void }) {
  const time = () => progressItemTime(props.item);
  const arrival = stepArrival();
  return (
    <View
      style={arrival}
      role={props.onPress ? "button" : undefined}
      accessible
      testID={`progress-item:${props.item.id}`}
      accessibilityLabel={`${props.item.title}，${progressItemLabel(props.item)}`}
      onPress={props.onPress}
      focusVisibleStyle={props.onPress ? { outlineWidth: 2, outlineOffset: -1, outlineColor: token("ring") } : undefined}
      class="min-h-8 flex-row items-center gap-2 rounded-lg px-2"
      classList={{ "active:bg-fill-weak": !!props.onPress }}
    >
      <StateMark state={props.item.state} />
      <Text class="min-w-0 flex-1 truncate text-[13px] text-title">{props.item.title}</Text>
      <If when={time()} else={<Text class="shrink-0 text-xs text-description">{progressItemLabel(props.item)}</Text>}>
        <Clock
          class="text-xs tabular-nums text-description"
          running={() => time()?.live === true}
          read={(now) => {
            const t = time();
            return t ? clockText((t.live ? now : t.to) - t.from) : undefined;
          }}
        />
      </If>
    </View>
  );
}

function Pill(props: { store: Store }) {
  const s = props.store;
  const view = () => s.runProgress()!;
  const open = signal(false);
  const waiting = () => view().waiting || (s.summary()?.waiting.length ?? 0) > 0;
  const agents = () => subagentText(view().subagents);
  const background = () => backgroundText(view().background);
  const listed = () => view().subagents.length > 0 || view().background.length > 0;
  const both = () => view().subagents.length > 0 && view().background.length > 0;
  const openChild = (item: ProgressItem) => {
    const parent = s.selectedId();
    if (!item.childThreadId || !parent) return;
    open.set(false);
    void s.openSubtaskTab(parent, item.id, item.childThreadId);
  };

  const face = () => (
    <View
      role={listed() ? "button" : undefined}
      testID="run-progress"
      focusVisibleStyle={listed() ? { outlineWidth: 2, outlineOffset: 1, outlineColor: token("ring") } : undefined}
      class="h-8 max-w-full min-w-0 flex-row items-center gap-2 rounded-md px-2"
      classList={{ "active:bg-fill-weak": listed() }}
    >
      <If when={waiting()} else={<ThinkingDot />}>
        <View class="h-1.5 w-1.5 shrink-0 rounded-full bg-warning-fg" />
      </If>
      {/* The clock is a leaf (./Clock): only its digits redraw each second. */}
      <Clock
        testID="run-progress-clock"
        class="text-[13px] font-medium tabular-nums text-description"
        running={() => true}
        read={(now) => `${waiting() ? "等你处理" : "运行中"} ${clockText(now - view().startedAt)}`}
      />
      <If when={agents()}>
        {(text) => (
          <>
            <View class="h-4 w-px shrink-0 bg-hairline" />
            <View testID="run-progress-agents" class="min-w-0 shrink flex-row items-center gap-1">
              <View class="shrink-0"><Icon name="users" size={14} color={ink.description} /></View>
              <Text class="min-w-0 shrink truncate text-[13px] text-subtitle">{text()}</Text>
            </View>
          </>
        )}
      </If>
      <If when={background()}>
        {(text) => (
          <>
            <View class="h-4 w-px shrink-0 bg-hairline" />
            <View testID="run-progress-background" class="min-w-0 shrink flex-row items-center gap-1">
              <View class="shrink-0"><Icon name="terminal" size={14} color={ink.description} /></View>
              <Text class="min-w-0 shrink truncate text-[13px] text-subtitle">{text()}</Text>
            </View>
          </>
        )}
      </If>
      <If when={listed()}><DisclosureArrow open={open()} /></If>
    </View>
  );

  return (
    <View class="max-w-full items-center pb-2">
      <If when={listed()} else={face()}>
        <Popover
          open={open()}
          onOpenChange={(event) => open.set(event.open)}
          placement="top"
          align="center"
          offset={6}
          popupClass="w-[320px] max-w-full rounded-xl border border-hairline bg-popover p-2 shadow-md"
          popupStyle={opacityTransition(220)} popupStartingStyle={{ opacity: 0 }} popupEndingStyle={{ opacity: 0 }}
          trigger={face()}
        >
          <Scroll testID="run-progress-list" class="max-h-[360px]" contentClass="gap-0.5 border-l border-hairline">
            <If when={view().subagents.length > 0}>
              <If when={both()}><Text class="px-2 pt-1 text-xs font-medium text-description">子智能体</Text></If>
              <Each of={view().subagents} key={(i) => i.id}>
                {(item) => <Row item={item()} onPress={item().childThreadId ? () => openChild(item()) : undefined} />}
              </Each>
            </If>
            <If when={view().background.length > 0}>
              <If when={both()}><Text class="px-2 pt-2 text-xs font-medium text-description">后台任务</Text></If>
              <Each of={view().background} key={(i) => i.id}>
                {(item) => <Row item={item()} />}
              </Each>
            </If>
          </Scroll>
        </Popover>
      </If>
    </View>
  );
}

/** Above the composer; renders nothing while idle or without published progress. */
export function RunProgress(props: { store: Store }) {
  return (
    <If when={props.store.runProgress()}>
      <Pill store={props.store} />
    </If>
  );
}
