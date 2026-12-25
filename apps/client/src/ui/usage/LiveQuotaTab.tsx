// 限制 on live data (Usage-Limits board): per runtime, per window, one bar per reported account.
// Each window is a block on the panel: its name and the remaining share on the left, a labelled
// bar per account on the right, hairline dividers, no cards. A machine whose figures are missing says
// so in one line in the same rhythm.
import { computed, effect, signal, Text, View } from "nsh";
import { USAGE_STALE_MS } from "@bosun/identity";
import { pct, windowLabel } from "../../data/limits";
import { quotaGapMessage } from "../../data/loading-copy";
import { quotaFailures } from "../../data/quota-error";
import { resetText } from "../settings/machine-model";
import { quotaUpdatedText } from "../../data/status";
import { isLowRemaining } from "../../data/quota-view-model";
import { canonicalAccountNumbers } from "../../data/usage-history";
import { hasMissingLiveQuota, usageQuota } from "../../data/usage-quota";
import { leastRemaining, quotaGroups, type QuotaBarRow, type QuotaWindow } from "../../data/usage-quota-groups";
import { VISIBLE_RUNTIMES } from "../../data/runtime-registry";
import { usageQuotaRuntimes } from "../../models";
import type { Store } from "../../store";
import type { FishToken } from "../charts/fish/palette";
import { RuntimeLogo } from "../RuntimeLogo";
import { recheckRuntimes } from "../RuntimeRetry";
import { runtimeToken } from "../charts/fish/runtimes";
import { Button } from "../kit";
import { createLoadPhase, SkeletonBar, SkeletonRows } from "../loadState";
import { measured } from "../measure";
import { QuotaTrack } from "./QuotaTrack";
import { readingPriority, RuntimeUsageReadings, type runtimeReadingSections } from "./RuntimeUsageReadings";
import { notices, pace } from "./quotaPace";

const num = { fontVariant: ["tabular-nums"] as ["tabular-nums"] };

function QuotaBar(props: { row: QuotaBarRow; token: FishToken; now: () => number }) {
  const limit = () => props.row.limit;
  const balance = () => {
    const { remaining, limited } = limit();
    const left = remaining === null ? "剩余未知" : `剩余 ${pct(remaining)}`;
    return limited ? `已达上限 · ${left}` : left;
  };
  const reset = () => {
    if (limit().notStarted) return "未开始";
    const at = limit().resetAt;
    return at === null ? "重置时间未知" : resetText(at, props.now());
  };
  const low = () => isLowRemaining(limit().remaining, limit().limited);
  // The board has no observation line; one appears only when the figure is old or its age is unknown.
  const stale = () => limit().observedAt == null || props.now() - limit().observedAt! > USAGE_STALE_MS;
  const fillPct = () => Math.round(Math.max(0, Math.min(1, limit().remaining ?? 0)) * 100);
  const paceRatio = () => limit().notStarted ? null : pace(limit(), props.now());
  return (
    <View testID={props.row.key.startsWith("machine:") ? `quota-window:${props.row.window}` : `quota-account:${props.row.key}:${props.row.window}`} class="gap-2">
      <View class="flex-row flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <Text class="min-w-0 shrink text-[13px] text-subtitle" style={num}>{props.row.label}</Text>
        <Text class={`shrink-0 text-[13px] ${low() ? "font-semibold text-warning-fg" : "text-description"}`} style={num}>
          {`${balance()} · ${reset()}`}
        </Text>
      </View>
      <If when={limit().remaining !== null}>
        <View ref={measured(`desk:live-quota-track:${props.row.window}`)} role="progressbar" accessibilityLabel={`${windowLabel(limit().window)} · ${balance()}`} class="relative h-[7px]">
          <QuotaTrack id={props.row.window} warning={low()} token={props.token} percent={fillPct()} marker={paceRatio()} />
        </View>
      </If>
      <If when={stale()}><Text class="text-xs text-description">{quotaUpdatedText(limit().observedAt, props.now())}</Text></If>
    </View>
  );
}

/** One window of the runtime: its name and the mean remaining share on the left, a bar per account on the right. */
function WindowBlock(props: { block: QuotaWindow; token: FishToken; now: () => number; first: boolean }) {
  const windowKind = () => props.block.window ?? (props.block.key as Parameters<typeof windowLabel>[0]);
  const label = () => {
    const base = windowLabel(windowKind());
    return props.block.groupLabel ? `${props.block.groupLabel} · ${base}` : base;
  };
  return (
    <View class="flex-row flex-wrap gap-x-8 gap-y-4 py-5" classList={{ "border-t border-hairline": !props.first }}>
      <View class="w-[200px] max-w-full shrink-0 gap-0.5">
        <Text class="text-sm font-semibold text-title" style={num}>{label()}</Text>
        <If when={props.block.remaining !== null}>
          <View class="flex-row items-baseline gap-1.5">
            <Text class={`text-[30px] font-semibold leading-9 ${isLowRemaining(props.block.remaining, props.block.limited) ? "text-warning-fg" : "text-title"}`} style={num}>{pct(props.block.remaining ?? 0)}</Text>
            <Text class="text-xs text-description">剩余</Text>
          </View>
        </If>
        <If when={props.block.limited}><Text testID={`quota-limited:${props.block.key}`} class="text-xs font-semibold text-warning-fg">有账号已达上限</Text></If>
      </View>
      <View class="min-w-[240px] flex-1 justify-center gap-3.5">
        <Each of={props.block.bars} key={(r) => `${r.key}:${r.window}`}>
          {(r) => <QuotaBar row={r()} token={props.token} now={props.now} />}
        </Each>
      </View>
    </View>
  );
}

export function LiveQuotaTab(props: { store: Store; account: () => string | null; sections?: ReturnType<typeof runtimeReadingSections> }) {
  const store = props.store;
  const sections = props.sections ?? (() => []);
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
  // Opening the Usage limits view triggers a live quota probe only when an online logged-in runtime lacks current quota.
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
  // The store's clock ticks while this tab is open. Also take the current time when a report
  // arrives between ticks, so a just-observed window can be shown immediately.
  const now = () => {
    limits.now();
    return limits.source.now();
  };
  const machines = computed(() => usageQuota(active(), store.connection(), {
    machineId: limits.usageMachine(),
    runtime: limits.usageRuntime(),
    account: props.account(),
  }, now()));
  const numbers = computed(() => canonicalAccountNumbers(store.usageConsent.machinesForUsage(), {
    now: now(),
    range: limits.usageRange(),
    machineId: limits.usageMachine(),
    tab: "limits",
  }));
  const groups = computed(() => quotaGroups(machines(), VISIBLE_RUNTIMES.map(row => row.label), numbers()));
  // Split mixed sections by severity so healthy windows never displace another source's warning.
  const rows = computed(() => {
    const tier = (remaining: number) => remaining < 0 ? 0 : remaining !== Infinity && isLowRemaining(remaining) ? 1 : 2;
    const live = groups().flatMap(group => [0, 1, 2].flatMap(level => {
      const windows = group.windows.filter(window => tier(leastRemaining(window)) === level);
      const gaps = level === 2 ? group.gaps : [];
      return windows.length || gaps.length ? [{
        key: `live:${group.runtime}:${level}`, priority: leastRemaining(windows[0]),
        live: { ...group, windows, gaps }, section: null,
      }] : [];
    }));
    const reported = sections().flatMap(section => [1, 2].flatMap(level => {
      const blocks = section.blocks.filter(block => tier(readingPriority(block)) === level)
        .sort((a, b) => readingPriority(a) - readingPriority(b));
      return blocks.length ? [{
        key: `reported:${section.runtime}:${level}`, priority: readingPriority(blocks[0]!),
        section: { ...section, blocks }, live: null,
      }] : [];
    }));
    return [...live, ...reported].sort((a, b) => a.priority - b.priority);
  });
  const paced = () => sections().some(s => s.blocks.some(b => b.lines.some(line => line.marker != null))) ||
    groups().some(group => group.windows.some(row => row.bars.some(bar => !bar.limit.notStarted && pace(bar.limit, now()) !== null)));
  const line = "text-sm text-description";
  const unreachable = () => machines().filter(machine => machine.state !== "reported");
  const refresh = () => store.quotaRefresh();
  const discoveryPhase = createLoadPhase(() => store.discoveryPending() && machines().some(m => m.state === "inventory_unknown"));
  const showQuotaSkeleton = () => refresh().loading && (refresh().phase === "loading" || refresh().phase === "slow");
  const failures = () => quotaFailures(
    store.usageConsent.machinesForUsage().filter(machine => !limits.usageMachine() || machine.id === limits.usageMachine()), now(), limits.usageRuntime()).map(failure => failure.text);
  const retryQuota = () => {
    if (!store.usageConsent.canReadUsage()) return;
    limits.refreshUsage();
    void store.refreshQuota({ manual: true });
  };
  return (
    <View testID="usage-limits" class="gap-8">
      <If when={paced()}>
        <View class="flex-row items-center gap-2">
          <View class="h-3.5 w-0.5 shrink-0 rounded-[1px] bg-title" />
          <Text class="min-w-0 flex-1 text-sm text-description">竖线表示按时间均匀使用时，此刻应剩余的位置。条在竖线右边说明用得比节奏慢。</Text>
        </View>
      </If>
      <If when={showQuotaSkeleton() && !sections().length && groups().every(g => g.windows.length === 0)}>
        <SkeletonRows
          testID="quota-loading"
          rows={3}
          label="正在获取额度…"
          slow={refresh().phase === "slow"}
          slowText="正在等待机器返回额度，已超过 10 秒…"
        />
      </If>
      <Each of={failures()} key={note => note}>{note => <Text testID="quota-failure" class="text-sm text-description">{note()}</Text>}</Each>
      <Each of={rows()} key={row => row.key}>{row => <>
        <If when={row().section}>{section => <RuntimeUsageReadings sections={() => [section()]} quota />}</If>
        <If when={row().live}>{group => (
          <View testID={`quota-runtime:${group().runtime}`} class="gap-1">
            <View class="flex-row flex-wrap items-center gap-2">
              <RuntimeLogo runtime={group().runtime} size={16} testID={`usage-quota-logo:${group().runtime}`} />
              <Text class="text-[14.5px] font-semibold leading-5 text-title">{group().runtime}</Text>
              <If when={group().accounts > 0}>
                <Text class="text-[13px] text-description" style={num}>
                  {group().shared ? `${group().machines.length} 台机器共用 ${group().accounts} 个账号` : `${group().accounts} 个账号`}
                </Text>
              </If>
            </View>
            <Each of={group().windows} key={row => row.key}>
              {(row, index) => <WindowBlock block={row()} token={runtimeToken(group().runtime)} now={now} first={index() === 0} />}
            </Each>
            <Each of={group().gaps} key={entry => entry.machineId ?? entry.machine}>
              {entry => {
                const loginUnknown = () => entry().state === "login_unknown";
                const targetId = () => entry().machineId ?? "";
                const busy = () => loginUnknown() && !!targetId() && rechecking().has(targetId());
                const failed = () => loginUnknown() && !!targetId() && recheckFailed().has(targetId());
                const gap = () => quotaGapMessage(entry().state, loginUnknown() ? undefined : refresh(), now());
                return (
                  <View testID={`quota-gap:${group().runtime}:${entry().machine}`} class="flex-row flex-wrap items-center gap-2 px-1 py-2">
                    <Text class={line}>{entry().machine}</Text>
                    <If when={!loginUnknown() && gap().loading && showQuotaSkeleton()}>
                      <SkeletonBar testID={`quota-gap-skeleton:${group().runtime}:${entry().machine}`} width={96} height={8} />
                    </If>
                    <Text class={(failed() || (!loginUnknown() && gap().retryable && refresh().error)) ? "text-sm text-danger" : line}>
                      {busy() ? "正在检测登录状态…" : failed() ? "检测失败，请重试" : gap().text}
                    </Text>
                    <If when={loginUnknown() && store.connection() === "connected" && !!targetId()}>
                      <Button
                        testID={`quota-recheck:${group().runtime}:${targetId()}`}
                        label={busy() ? "检测中…" : "重新检测"}
                        compact
                        variant="secondary"
                        disabled={busy()}
                        onPress={() => void recheckMachine(targetId())}
                      />
                    </If>
                    <If when={!loginUnknown() && gap().retryable && store.connection() === "connected"}>
                      <Button
                        testID={`quota-retry:${group().runtime}:${entry().machine}`}
                        label="重试"
                        compact
                        variant="secondary"
                        disabled={refresh().loading}
                        onPress={retryQuota}
                      />
                    </If>
                  </View>
                );
              }}
            </Each>
          </View>
        )}</If>
      </>}</Each>
      <Each of={unreachable()} key={machine => machine.id}>
        {machine => (
          <View testID={`quota-machine:${machine().id}`} class="flex-row flex-wrap items-center gap-2">
            <Text class="text-[14.5px] font-semibold leading-5 text-title">{machine().name}</Text>
            <Text class={line}>
              {machine().state === "inventory_unknown" && discoveryPhase() !== "idle"
                ? discoveryPhase() === "slow" ? "正在等待机器同步运行时清单，已超过 10 秒…" : "正在读取运行时清单…"
                : notices[machine().state]}
            </Text>
          </View>
        )}
      </Each>
      <If when={machines().length === 0}>
        <Text class="text-sm text-description">
          {store.connection() === "connected" ? "尚无可查看的机器" : "未连接，当前额度不可用"}
        </Text>
      </If>
    </View>
  );
}
