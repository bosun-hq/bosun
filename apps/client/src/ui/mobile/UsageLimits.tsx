// Quotas are live observations. Keep missing readings distinct from zero, and show
// depleted or low windows before healthy ones across all machines and providers.
import { computed, effect, signal, Text, token, View } from "nsh";
import { canonicalAccountNumbers } from "../../data/usage-history";
import { quotaFailures } from "../../data/quota-error";
import { hasMissingLiveQuota, usageQuota } from "../../data/usage-quota";
import { runtimeColor } from "../charts/fish/color";
import { RuntimeLogo } from "../RuntimeLogo";
import { SkeletonRows } from "../loadState";
import { measured } from "../measure";
import type { MobileEnv } from "./env";
import { PillButton } from "./kit";
import { quotaPriority } from "../../data/usage-quota-groups";
import { lowLine, lowReading, readingPriority, runtimeReadingSections } from "../usage/RuntimeUsageReadings";
import { usageQuotaRuntimes } from "../../models";
import { recheckRuntimes } from "../RuntimeRetry";
import { type Headline, type LimitBlock, type LimitRow, limitsView } from "./usageLimitsModel";

const num = { fontVariant: ["tabular-nums"] as ["tabular-nums"] };

/** The 7pt bar of a window or an account: the share left, and where an even pace would be. */
function Bar(props: { row: Pick<LimitRow, "value" | "remaining" | "pace" | "low">; color: string; testID: string; label: string }) {
  const r = () => props.row;
  const fillPct = () => Math.max(0, Math.min(1, r().remaining ?? 0)) * 100;
  return (
    <View ref={measured(`row:bar:${props.testID}`)} role="progressbar" testID={props.testID} accessibilityLabel={`${props.label} ${r().value === "未知" || r().value === "已达上限" ? r().value : `剩余 ${r().value}`}`}
      class="relative h-[7px] rounded-[3.5px] bg-fill">
      <If when={r().remaining !== null}>
        <View class="h-[7px] rounded-[3.5px]" style={{ backgroundColor: r().low ? token("warning") : props.color, width: `${Math.round(fillPct())}%` }} />
      </If>
      <If when={r().pace !== null}>
        <View ref={measured(`row:bar:${props.testID}:pace`)} testID={`${props.testID}:pace`} class="absolute h-[13px] w-0.5 rounded-[1px] bg-title"
          style={{ left: `${Math.round((r().pace ?? 0) * 100)}%`, marginLeft: (r().pace ?? 0) >= 0.99 ? -2 : (r().pace ?? 0) > 0.01 ? -1 : 0, top: -3 }} />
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

function BlockView(props: { runtime: string; title: string; block: LimitBlock }) {
  const b = () => props.block;
  const color = () => runtimeColor(props.runtime);
  const id = (suffix = "") => `limit:${props.runtime}:${b().key}${suffix}`;
  return (
    <View testID={id()} class="gap-2 border-b border-hairline py-[13px]">
      <View class="flex-row items-center gap-1.5">
        <RuntimeLogo runtime={props.runtime} size={16} testID={id(":logo")} />
        <Text role="header" class="min-w-0 flex-1 text-sm font-medium leading-5 text-title" style={num}>{`${props.title} · ${b().label}`}</Text>
        <HeadlineText headline={b().headline} testID={id(":headline")} />
      </View>
      <If when={b().rows.length === 1}>
        <Bar row={b().rows[0]!} color={color()} testID={id(":bar")} label={b().label} />
      </If>
      <If when={b().rows.length > 1}>
        <View class="gap-2">
          <Each of={b().rows} key={(r) => r.entry}>
            {(r) => (
              <View testID={id(`:${r().entry}`)} class="flex-row items-center gap-2">
                <Text class="shrink-0 text-[13px] text-subtitle" style={{ width: r().entry.startsWith("a:") ? 52 : 96 }}>{r().label}</Text>
                <View class="min-w-0 flex-1">
                  <Bar row={r()} color={color()} testID={id(`:${r().entry}:bar`)} label={`${b().label} ${r().label}`} />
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
        {(line) => <View testID={id(":reset")}><Text class="text-xs leading-4 text-description" style={num}>{line()}</Text></View>}
      </If>
    </View>
  );
}

/** A machine that cannot say (offline, not logged in, loading/error): full machine name stacked above its reason so neither crushes the other. */
function SilentRow(props: { name: string; text: string; testID: string; error?: boolean; retryLabel?: string; onRetry?: () => void }) {
  return (
    <View ref={measured(`row:silent:${props.testID}`)} testID={props.testID} class="min-h-11 flex-row items-center gap-2 border-b border-hairline py-2.5">
      <View class="min-w-0 flex-1 justify-center gap-0.5">
        <Text ref={measured(`row:silent:${props.testID}:name`)} class="text-[15px] text-title">{props.name}</Text>
        <Text ref={measured(`row:silent:${props.testID}:text`)} class={`text-[13px] ${props.error ? "text-danger" : "text-description"}`}>{props.text}</Text>
      </View>
      <If when={props.onRetry}>
        <View class="shrink-0">
          <PillButton testID={`${props.testID}:retry`} label={props.retryLabel ?? "重试"} onPress={props.onRetry!} />
        </View>
      </If>
    </View>
  );
}

type Reading = ReturnType<ReturnType<typeof runtimeReadingSections>>[number]["blocks"][number];

/** Native percentages, token counters and relay balances use the same report parsing
 * as the desktop. Only the layout changes: the label and headline share one row. */
function ReportedLimit(props: { runtime: string; block: Reading; id: string }) {
  const b = () => props.block;
  const color = () => runtimeColor(props.runtime);
  const quota = () => b().lines.find(line => line.remaining);
  const balance = () => b().unit === "余额";
  return (
    <View testID={props.id} class="gap-2 border-b border-hairline py-[13px]">
      <View class="flex-row items-start gap-1.5">
        <If when={props.runtime !== "所有运行时"}>
          <View class="mt-0.5 shrink-0"><RuntimeLogo runtime={props.runtime} size={16} /></View>
        </If>
        <View class="min-w-0 flex-1 gap-0.5">
          <Text role="header" class="text-sm font-medium leading-5 text-title" style={num}>
            {balance() ? b().title : [props.runtime, b().caption].filter(Boolean).join(" · ")}
          </Text>
          <If when={b().title && !balance()}><Text class="text-xs text-description" style={num}>{b().title}</Text></If>
        </View>
        <If when={b().headline}>
          <View class="shrink-0 flex-row items-baseline gap-1.5">
            <Text class={`text-xl leading-6 font-semibold ${lowReading(b()) ? "text-warning-fg" : "text-title"}`} style={num}>{b().headline}</Text>
            <Text class="text-[13px] text-description">{b().unit}</Text>
          </View>
        </If>
      </View>
      <If when={quota()}>{line =>
        <Bar row={{ value: b().headline ?? line().value, low: lowReading(b()), remaining: (line().percent ?? 0) / 100, pace: line().marker ?? null }}
          color={color()} label={line().label} testID={`${props.id}:bar`} />
      }</If>
      <Each of={b().lines}>{line =>
        <View class="gap-1.5">
          <View class="flex-row items-center justify-between gap-2">
            <If when={!line().remaining || balance()}><Text class="min-w-0 flex-1 text-xs text-subtitle">{line().label}</Text></If>
            <Text class={`min-w-0 shrink text-xs ${lowLine(line()) ? "font-semibold text-warning-fg" : "text-description"}`} style={num}>{line().value}</Text>
          </View>
          <If when={!line().remaining && line().percent !== undefined}>
            <View role="progressbar" accessibilityLabel={`${line().label} ${line().value}`} class="h-[7px] rounded-[3.5px] bg-fill">
              <View class="h-[7px] rounded-[3.5px]" style={{ width: `${Math.max(0, Math.min(100, line().percent ?? 0))}%`,
                backgroundColor: lowReading(b()) ? token("warning") : color() }} />
            </View>
          </If>
        </View>
      }</Each>
      <If when={b().updated}><Text class="text-xs text-description" style={num}>{b().updated}</Text></If>
      <If when={b().error}><Text class="text-xs text-danger">{b().error}</Text></If>
    </View>
  );
}

export function UsageLimits(props: { env: MobileEnv }) {
  const { store } = props.env;
  const limits = store.limits;
  const active = computed(() => store.usageConsent.machinesForUsage().map(m =>
    m.runtimes ? { ...m, runtimes: usageQuotaRuntimes(m, store.verifiedLogins()) } : m));
  const rechecking = signal<ReadonlySet<string>>(new Set());
  const recheckFailed = signal<ReadonlySet<string>>(new Set());
  const recheckMachine = async (machineId: string) => {
    if (!store.usageConsent.canReadUsage() || !machineId || store.connection() !== "connected" || rechecking().has(machineId) ||
      !active().some(machine => machine.id === machineId && machine.runtimes?.length)) return;
    recheckFailed.update(prev => { const next = new Set(prev); next.delete(machineId); return next; });
    rechecking.update(prev => new Set([...prev, machineId]));
    try {
      await recheckRuntimes(store, machineId);
    } catch {
      recheckFailed.update(prev => new Set([...prev, machineId]));
    } finally {
      rechecking.update(prev => { const next = new Set(prev); next.delete(machineId); return next; });
    }
  };
  let autoTriggered = false;
  effect(() => {
    if (store.connection() !== "connected" || !store.usageConsent.canReadUsage()) {
      autoTriggered = false;
      return;
    }
    if (!autoTriggered && hasMissingLiveQuota(active(), limits.source.now())) {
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
  const numbers = computed(() => canonicalAccountNumbers(store.usageConsent.machinesForUsage(), {
    now: now(),
    range: limits.usageRange(),
    machineId: limits.usageMachine(),
    tab: "limits",
  }));
  const view = computed(() => limitsView(
    usageQuota(active(), store.connection(), { machineId: limits.usageMachine(), runtime: limits.usageRuntime(), account: limits.usageAccount() }, now()),
    store.connection(), now(), refresh(), numbers(),
  ));
  const readings = runtimeReadingSections(store);
  const rows = computed(() => [
    ...view().sections.flatMap(s => s.blocks.map(block => ({
      key: `${s.runtime}:${block.key}`, runtime: s.runtime, title: s.title, block, reading: null,
      priority: Math.min(...block.rows.map(quotaPriority)),
    }))),
    ...readings().flatMap(s => s.blocks.map((reading, i) => ({
      key: `usage-readings:${s.runtime}:${i}`, runtime: s.runtime, title: s.runtime, block: null, reading,
      priority: readingPriority(reading),
    }))),
  ].sort((a, b) => a.priority - b.priority));
  const paced = () => view().paced || readings().some(s => s.blocks.some(b => b.lines.some(line => line.marker != null)));
  const retry = () => {
    if (!store.usageConsent.canReadUsage() || store.connection() !== "connected" || refresh().loading) return;
    limits.refreshUsage();
    void store.refreshQuota({ manual: true });
  };
  const showSkeleton = () => refresh().loading && (refresh().phase === "loading" || refresh().phase === "slow")
    && !readings().length && view().sections.every((s) => s.blocks.length === 0);
  const failures = () => quotaFailures(
    store.usageConsent.machinesForUsage().filter(machine => !limits.usageMachine() || machine.id === limits.usageMachine()),
    now(), limits.usageRuntime()).map(failure => failure.text);
  return (
    <View testID="usage-limits" class="gap-0.5">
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
      <If when={paced()}>
        <View testID="usage-pace-note" class="flex-row items-center gap-1.5 pb-1">
          <View class="h-3 w-0.5 rounded-[1px] bg-title" />
          <Text class="min-w-0 flex-1 text-xs leading-4 text-description">竖线是按时间均匀使用时此刻应剩余的位置。</Text>
        </View>
      </If>
      <Each of={failures()} key={note => note}>{note => <Text testID="quota-failure" class="text-xs leading-4 text-description">{note()}</Text>}</Each>
      <Each of={rows()} key={r => r.key}>{r => <>
        <If when={r().block}>{block => <BlockView runtime={r().runtime} title={r().title} block={block()} />}</If>
        <If when={r().reading}>{reading => <ReportedLimit runtime={r().runtime} block={reading()} id={r().key} />}</If>
      </>}</Each>
      <Each of={view().sections} key={s => s.runtime}>{s =>
        <Each of={s().silent} key={row => row.machineId ?? row.machine}>{row => {
          const loginUnknown = () => row().state === "login_unknown" && !!row().machineId;
          const busy = () => loginUnknown() && rechecking().has(row().machineId!);
          const failed = () => loginUnknown() && recheckFailed().has(row().machineId!);
          return (
            <SilentRow
              testID={`limit-silent:${s().runtime}:${row().machine}`}
              name={`${s().runtime} · ${row().machine}`}
              text={busy() ? "正在检测登录状态…" : failed() ? "检测失败，请重试" : row().text}
              error={failed() || row().error}
              retryLabel={loginUnknown() ? (busy() ? "检测中…" : "重新检测") : "重试"}
              onRetry={loginUnknown()
                ? (store.connection() === "connected" && !busy() ? () => void recheckMachine(row().machineId!) : undefined)
                : (row().retryable && store.connection() === "connected" && !refresh().loading ? retry : undefined)}
            />
          );
        }}</Each>
      }</Each>
      <If when={view().machines.length > 0}>
        <View testID="usage-limits-machines">
          <Each of={view().machines} key={m => m.id}>{m =>
            <SilentRow testID={`limit-machine:${m().id}`} name={m().name} text={m().text} />
          }</Each>
        </View>
      </If>
    </View>
  );
}
