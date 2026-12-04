// Mobile-Usage 限制: per runtime a card of windows. Each window has its remaining share as a headline, a 6pt bar with the
// even-pace tick (one bar per account when several accounts report the window, the one in amber under 15%) and when it
// resets. Reads what the machines reported, the same as the desktop's LiveQuotaTab; a figure nobody reported is not drawn.
import { computed, effect, Text, View } from "nsh";
import { hasMissingLiveQuota, usageQuota } from "../../data/usage-quota";
import { runtimeColor } from "../charts/fish/color";
import { SkeletonRows } from "../loadState";
import { measured } from "../measure";
import type { MobileEnv } from "./env";
import { Divider, Group, PillButton } from "./kit";
import { type Headline, type LimitBlock, type LimitRow, limitsView, type RuntimeSection } from "./usageLimitsModel";

const num = { fontVariant: ["tabular-nums"] as ["tabular-nums"] };

/** The 6pt bar of a window or an account: the share left, and where an even pace would be. */
function Bar(props: { row: LimitRow; color: string; testID: string; label: string }) {
  const r = () => props.row;
  const fillPct = () => Math.max(0, Math.min(1, r().remaining ?? 0)) * 100;
  return (
    <View ref={measured(`row:bar:${props.testID}`)} role="progressbar" testID={props.testID} accessibilityLabel={`${props.label} ${r().value === "未知" || r().value === "已达上限" ? r().value : `剩余 ${r().value}`}`}
      class="relative h-1.5 rounded-[3px] bg-fill">
      <If when={r().remaining !== null}>
        <View class="h-1.5 rounded-[3px]" style={{ backgroundColor: props.color, width: `${Math.round(fillPct())}%` }} />
      </If>
      <If when={r().pace}>
        {(pace) => {
          const p = Math.max(0, Math.min(1, pace()));
          const offset = p >= 0.99 ? -2 : p > 0.01 ? -1 : 0;
          return <View ref={measured(`row:bar:${props.testID}:pace`)} testID={`${props.testID}:pace`} class="absolute h-3 w-0.5 rounded-[1px] bg-title"
            style={{ left: `${Math.round(p * 100)}%`, marginLeft: offset, top: -3 }} />;
        }}
      </If>
    </View>
  );
}

function HeadlineText(props: { headline: Headline; testID: string }) {
  const h = () => props.headline;
  return (
    <View testID={h().low ? `${props.testID}:low` : props.testID} class="shrink-0 flex-row items-baseline gap-1.5">
      <Text class="font-semibold" classList={{
        "text-xl leading-6": h().kind === "remaining", "text-[17px] leading-6": h().kind !== "remaining",
        "text-title": h().kind === "remaining" && !h().low, "text-warning-fg": h().low, "text-description": h().kind === "unknown",
      }} style={num}>{h().text}</Text>
      <If when={h().kind === "remaining"}><Text class="text-[13px] text-description">剩余</Text></If>
    </View>
  );
}

function BlockView(props: { runtime: string; block: LimitBlock }) {
  const b = () => props.block;
  const color = runtimeColor(props.runtime);
  const id = (suffix = "") => `limit:${props.runtime}:${b().key}${suffix}`;
  return (
    <View testID={id()} class="gap-2 px-3.5 py-3">
      <View class="flex-row items-baseline gap-2">
        <Text class="min-w-0 flex-1 text-[15px] font-semibold leading-5 text-title">{b().label}</Text>
        <HeadlineText headline={b().headline} testID={id(":headline")} />
      </View>
      <If when={b().rows.length === 1}>
        <Bar row={b().rows[0]!} color={color} testID={id(":bar")} label={b().label} />
      </If>
      <If when={b().rows.length > 1}>
        <View class="gap-2">
          <Each of={b().rows} key={(r) => r.entry}>
            {(r) => (
              <View testID={id(`:${r().entry}`)} class="flex-row items-center gap-2">
                <Text class="shrink-0 truncate text-[13px] text-subtitle" style={{ width: r().entry.startsWith("a:") ? 52 : 96 }}>{r().label}</Text>
                <View class="min-w-0 flex-1">
                  <Bar row={r()} color={color} testID={id(`:${r().entry}:bar`)} label={`${b().label} ${r().label}`} />
                </View>
                <View testID={id(`:${r().entry}:value${r().low ? ":low" : ""}`)} class="min-w-9 shrink-0 items-end">
                  <Text class="text-[13px]" classList={{ "font-semibold text-warning-fg": r().low, "text-subtitle": !r().low }} style={num}>{r().value}</Text>
                </View>
              </View>
            )}
          </Each>
        </View>
      </If>
      <If when={b().reset}>
        {(line) => <View testID={id(":reset")}><Text class="text-[13px] leading-[18px] text-description">{line()}</Text></View>}
      </If>
    </View>
  );
}

/** A machine that cannot say (offline, not logged in, loading/error): full machine name stacked above its reason so neither crushes the other. */
function SilentRow(props: { name: string; text: string; testID: string; error?: boolean; onRetry?: () => void }) {
  return (
    <View ref={measured(`row:silent:${props.testID}`)} testID={props.testID} class="min-h-11 flex-row items-center gap-2 px-3.5 py-2.5">
      <View class="min-w-0 flex-1 justify-center gap-0.5">
        <Text ref={measured(`row:silent:${props.testID}:name`)} class="text-[15px] text-title">{props.name}</Text>
        <Text ref={measured(`row:silent:${props.testID}:text`)} class={`text-[13px] ${props.error ? "text-danger" : "text-description"}`}>{props.text}</Text>
      </View>
      <If when={props.onRetry}>
        <View class="shrink-0">
          <PillButton testID={`${props.testID}:retry`} label="重试" onPress={props.onRetry!} />
        </View>
      </If>
    </View>
  );
}

function SectionView(props: { section: RuntimeSection; onRetry?: () => void }) {
  const s = () => props.section;
  return (
    <View testID={`usage-runtime:${s().runtime}`} class="gap-1.5">
      <View class="flex-row items-center gap-1.5 px-1">
        <View class="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: runtimeColor(s().runtime) }} />
        <Text role="header" class="min-w-0 flex-1 text-[13px] font-medium leading-[18px] text-description">{s().title}</Text>
      </View>
      <Group>
        <Each of={s().blocks} key={(b) => b.key}>
          {(b, i) => (
            <>
              <If when={i() > 0}><Divider /></If>
              <BlockView runtime={s().runtime} block={b()} />
            </>
          )}
        </Each>
        <Each of={s().silent} key={(row) => row.machine}>
          {(row, i) => (
            <>
              <If when={s().blocks.length > 0 || i() > 0}><Divider /></If>
              <SilentRow
                testID={`limit-silent:${s().runtime}:${row().machine}`}
                name={row().machine}
                text={row().text}
                error={row().error}
                onRetry={row().retryable ? props.onRetry : undefined}
              />
            </>
          )}
        </Each>
      </Group>
    </View>
  );
}

export function UsageLimits(props: { env: MobileEnv }) {
  const { store } = props.env;
  const limits = store.limits;
  let autoTriggered = false;
  effect(() => {
    if (store.connection() !== "connected") {
      autoTriggered = false;
      return;
    }
    if (!autoTriggered && hasMissingLiveQuota(store.machines(), limits.source.now())) {
      autoTriggered = true;
      void store.refreshQuota();
    }
  });
  // The store's clock ticks while this tab is open; a report arriving between ticks reads the source's own time.
  const now = () => {
    limits.now();
    return limits.source.now();
  };
  const refresh = () => store.quotaRefresh();
  const view = computed(() => limitsView(
    usageQuota(store.machines(), store.connection(), { machineId: null, runtime: null, account: null }, now()),
    store.connection(), now(), refresh(),
  ));
  const retry = () => {
    if (store.connection() !== "connected" || refresh().loading) return;
    limits.refreshUsage();
    void store.refreshQuota({ manual: true });
  };
  const showSkeleton = () => refresh().loading && (refresh().phase === "loading" || refresh().phase === "slow")
    && view().sections.every((s) => s.blocks.length === 0);
  return (
    <View testID="usage-limits" class="gap-3.5">
      <If when={showSkeleton()}>
        <SkeletonRows
          testID="quota-loading"
          rows={3}
          label="正在获取额度…"
          slow={refresh().phase === "slow"}
          slowText="正在等待机器返回额度，已超过 10 秒…"
        />
      </If>
      <If when={view().empty}>
        {(text) => <Text testID="usage-limits-empty" class="py-10 text-center text-[15px] text-description">{text()}</Text>}
      </If>
      <Each of={view().sections} key={(s) => s.runtime}>
        {(s) => <SectionView section={s()} onRetry={store.connection() === "connected" && !refresh().loading ? retry : undefined} />}
      </Each>
      <If when={view().machines.length > 0}>
        <Group testID="usage-limits-machines">
          <Each of={view().machines} key={(m) => m.id}>
            {(m, i) => (
              <>
                <If when={i() > 0}><Divider /></If>
                <SilentRow testID={`limit-machine:${m().id}`} name={m().name} text={m().text} />
              </>
            )}
          </Each>
        </Group>
      </If>
      <If when={view().paced}>
        <Text testID="usage-pace-note" class="px-1 text-xs leading-4 text-description">竖线是按时间均匀使用时此刻应剩余的位置。</Text>
      </If>
    </View>
  );
}
