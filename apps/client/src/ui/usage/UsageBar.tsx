// The usage page's part of the window's one top bar (Usage-Cost / Usage-Limits boards): the
// breadcrumb 用量 / 所有机器 / 所有运行时 on the left; on the right the range (费用 and token only),
// the view switch, refresh and close. When the bar's width (the window less the open sidebar) cannot
// hold both, the range and the view switch move to a row of their own under the bar, in the page.
import { segmentGlide, segmentLabel, segmentRail, segmentShadow, segmentThumb } from "../segments";
import { computed, context, effect, platform, type JSX, Scroll, Text, View, windowSize } from "nsh";
import { asGroup } from "../a11y";
import { Menu, MenuItem } from "nsh/base";
import { canonicalAccountLabels, usageAccounts, usageBarRuntimes } from "../../data/usage-history";
import { USAGE_RANGES } from "../../data/usageModel";
import type { Store } from "../../store";
import { ChromeBar } from "../WindowChrome";
import { Icon, IconButton, ink } from "../kit";
import { RuntimeLogo } from "../RuntimeLogo";
import { SIDEBAR_WIDTH } from "../Sidebar";
import { measured } from "../measure";
import { availableWidth, toolbarLayout } from "./toolbarLayout";

/** Narrow panels include desktop windows with the sidebar open. */
export const usageCompact = (store: Store) => usageMainWidth(store) < 880;

/** The main column's width: the window less the sidebar when it is open beside the content. */
export const usageMainWidth = (store: Store) =>
  availableWidth(windowSize().width, store.sidebarOpen(), platform.desktop, SIDEBAR_WIDTH);

/** The switches leave the top bar when its filters and its actions would not fit side by side. */
export const usageStacked = (store: Store) => toolbarLayout(usageMainWidth(store), store.sidebarOpen()) === "stacked";

const Rail = context<ReturnType<typeof segmentGlide> | undefined>(undefined);

/** One segment of a segmented control (the shell is `fill-weak`, the selected item a raised thumb). */
export function Seg(props: { label: string; on: boolean; onPress: () => void; testID: string }) {
  const glide = Rail();
  const binding = glide?.item(() => props.on) ?? {};
  return (
    <View
      {...binding}
      role="radio"
      testID={props.testID}
      accessibilityLabel={props.label}
      accessibilityState={{ checked: props.on, selected: props.on }}
      onPress={props.onPress}
      class={`h-7 shrink-0 justify-center px-2.5 ${segmentThumb(!glide && props.on)}`}
      style={segmentShadow(!glide && props.on)}
    >
      <Text class={`text-[13px] tabular-nums ${segmentLabel(props.on)}`}>{props.label}</Text>
    </View>
  );
}

export function SegGroup(props: { label: string; children: JSX.Element }) {
  const glide = segmentGlide();
  return <View role="radiogroup" accessibilityLabel={props.label} class={`h-8 shrink-0 ${segmentRail}`}>
    <View class={glide.thumbClass} style={glide.style()} />
    <Rail.Provider value={glide}>{props.children}</Rail.Provider>
  </View>;
}

function FilterMenu(props: {
  testID: string;
  showRuntime?: boolean;
  all: string;
  value: () => string | null;
  options: () => { id: string; label: string }[];
  onChange: (id: string | null) => void;
}) {
  // A collapsed "All" filter needs no account ranking or history traversal.
  const label = computed(() => {
    const selected = props.value();
    return selected === null ? props.all : props.options().find(o => o.id === selected)?.label ?? props.all;
  });
  const item = "min-h-8 flex-row items-center gap-2 rounded-lg px-2.5 py-1 active:bg-fill-weak";
  return (
    <Menu
      placement="bottom"
      align="start"
      offset={4}
      popupClass="min-w-[180px] max-w-[280px] rounded-xl border border-hairline bg-popover p-1 shadow-md"
      trigger={
        <View role="button" testID={props.testID} accessibilityLabel={`筛选：${label()}`} desktop={{ windowDrag: false }} class="h-7 min-w-0 max-w-[180px] shrink flex-row items-center gap-1 rounded-full px-2.5 active:bg-fill-weak">
          <If when={props.showRuntime && props.value() && label() !== props.all}><RuntimeLogo runtime={label()} size={14} /></If>
          <Text class="min-w-0 shrink truncate text-[13px] font-semibold text-title">{label()}</Text>
          <View class="shrink-0"><Icon name="chevronDown" size={12} color={ink.subtitle} /></View>
        </View>
      }
    >
      <Scroll class="max-h-[320px]">
        <MenuItem testID={`${props.testID}:all`} role="menuitemradio" checked={props.value() === null} onSelect={() => props.onChange(null)} class={item}>
          <Text class="min-w-0 flex-1 truncate text-[13px] text-body">{props.all}</Text>
        </MenuItem>
        <Each of={props.options()} key={(o) => o.id}>
          {(o) => (
            <MenuItem testID={`${props.testID}:${o().id}`} role="menuitemradio" checked={props.value() === o().id} onSelect={() => props.onChange(o().id)} class={item}>
              <If when={props.showRuntime}><RuntimeLogo runtime={o().label} size={14} /></If>
              <Text class="min-w-0 flex-1 truncate text-[13px] text-body">{o().label}</Text>
            </MenuItem>
          )}
        </Each>
      </Scroll>
    </Menu>
  );
}

/** Range and view switch. The range does not apply to 限制, so it leaves with it. */
export function UsageSwitches(props: { store: Store }) {
  const l = props.store.limits;
  return (
    <>
      <If when={l.usageTab() !== "limits"}>
        <SegGroup label="时间范围">
          <Each of={USAGE_RANGES} key={(r) => r.id}>
            {(r) => <Seg testID={`usage-range:${r().id}`} label={r().label} on={l.usageRange() === r().id} onPress={() => l.usageRange.set(r().id)} />}
          </Each>
        </SegGroup>
      </If>
      <SegGroup label="视图">
        <Seg testID="usage-tab:cost" label="费用" on={l.usageTab() === "cost"} onPress={() => l.usageTab.set("cost")} />
        <Seg testID="usage-tab:tokens" label="token" on={l.usageTab() === "tokens"} onPress={() => l.usageTab.set("tokens")} />
        <Seg testID="usage-tab:limits" label="限制" on={l.usageTab() === "limits"} onPress={() => l.usageTab.set("limits")} />
      </SegGroup>
    </>
  );
}

export function UsageBar(props: { store: Store }) {
  const s = props.store;
  const l = s.limits;
  const scope = () => ({ machineId: l.usageMachine(), runtime: l.usageRuntime() });
  const now = () => {
    l.usageStamp();
    l.now();
    return l.source.now();
  };
  const scopedMachines = () => l.usageTab() === "limits"
    ? s.usageConsent.machinesForUsage() : s.usageConsent.allMachinesForUsage();
  const machineOptions = () => {
    if (l.usageTab() === "limits") return s.machines().map((m) => ({ id: m.id, label: m.name }));
    return [
      ...s.machines().map((m) => ({ id: m.id, label: m.name })),
      ...s.inactiveMachines().map((entry) => ({
        id: entry.machine.id,
        label: `${entry.machine.name}（${entry.reason === "superseded" ? "已合并" : "已停用"}）`,
      })),
    ];
  };
  const accounts = computed(() => !s.usageConsent.canReadUsage() ? [] : usageAccounts(scopedMachines(), scope(), {
    liveOnly: l.usageTab() === "limits",
    now: now(),
    range: l.usageRange(),
  }));
  const accountOptions = computed(() => {
    const ids = accounts();
    const label = canonicalAccountLabels(scopedMachines(), {
      now: now(),
      range: l.usageRange(),
      ...scope(),
      tab: l.usageTab(),
    }, ids);
    return ids.map(id => ({ id, label: label(id) }));
  });
  const runtimes = computed(() => !s.usageConsent.canReadUsage() ? [] :
    usageBarRuntimes(scopedMachines(), l.usageMachine(), l.usageTab(), s.verifiedLogins()));
  effect(() => {
    const selected = l.usageRuntime();
    if (l.usageTab() === "limits" && selected && !runtimes().some(row => row.id === selected)) l.usageRuntime.set(null);
  });
  return (
    <ChromeBar
      store={s}
      actions={
        <>
          <If when={!usageStacked(s)}><View ref={measured("usage-switches")} class="shrink-0 flex-row items-center gap-2"><UsageSwitches store={s} /></View></If>
          <View class="shrink-0"><IconButton testID="usage-refresh" icon="refresh" label="刷新" toggle onPress={() => {
            if (!s.usageConsent.canReadUsage()) return;
            l.refreshUsage();
            void s.reloadMachines();
            void s.refreshQuota({ manual: true });
          }} /></View>
          <View class="shrink-0"><IconButton testID="usage-close" icon="x" label="关闭" toggle onPress={() => s.view.set("thread")} /></View>
        </>
      }
    >
      <Text testID="page-title" class="shrink-0 text-sm text-description">用量</Text>
      {/* The top bar drags the window; the filters sit outside the drag region or a press would start a drag
          instead of opening the menu. */}
      <View {...asGroup} ref={measured("usage-filters")} accessibilityLabel="筛选" desktop={{ windowDrag: false }} class="min-w-0 shrink flex-row items-center gap-2">
        <Text class="shrink-0 text-sm text-helper">/</Text>
        <FilterMenu
          testID="usage-machine"
          all="所有机器"
          value={l.usageMachine}
          options={machineOptions}
          onChange={(id) => l.usageMachine.set(id)}
        />
        <Text class="shrink-0 text-sm text-helper">/</Text>
        <FilterMenu
          testID="usage-runtime"
          showRuntime
          all="所有运行时"
          value={l.usageRuntime}
          options={runtimes}
          onChange={(id) => l.usageRuntime.set(id)}
        />
        <If when={accounts().length > 0}>
          <Text class="shrink-0 text-sm text-helper">/</Text>
          <FilterMenu testID="usage-account" all="所有账号" value={l.usageAccount}
            options={accountOptions}
            onChange={(id) => l.usageAccount.set(id)} />
        </If>
      </View>
    </ChromeBar>
  );
}
