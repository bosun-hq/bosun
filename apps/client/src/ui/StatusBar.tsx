import { cleanup, computed, effect, type JSX, platform, Scroll, signal, Storage, Text, token, View, windowSize } from "nsh";
import { Popover, Switch } from "nsh/base";
import { bindKeepAwake, KEEP_AWAKE_KEY } from "../keepAwake";
import { formatLimitReset } from "../data/limitReset";
import { statusBarQuotaFallback, type QuotaRefreshState } from "../data/loading-copy";
import { resetText } from "../data/reset-time";
import { runtimeByLabel, runtimeShort, runtimeMark } from "../data/runtime-registry";
import { DRAWER_BREAKPOINT } from "../data/split";
import {
  ageText, limitedRowText, lowRemaining, offlineFor, offlineNote, quotaRowLabel, quotaStaleLine, quotaState, quotaUpdatedText,
  quotaWindowRow, runningOn, statusDensity, statusReadings, statusSlots, type StatusAccount, type StatusReading, type StatusTask, type StatusWindow,
} from "../data/status";
import type { ConnectionState, Runtime } from "../data/types";
import { type Store, waitingLabel } from "../store";
import { Dot, Icon, ink, seriesColor } from "./kit";
import { SmallButton } from "./limits/parts";
import { measured } from "./measure";

export { KEEP_AWAKE_KEY };
const statusLabel: Record<ConnectionState, string> = {
  connected: "端到端加密",
  connecting: "正在连接",
  reconnecting: "中继重新连接中",
  needs_recovery: "需要恢复同步",
  offline: "中继离线",
};
const waitingText = { ...waitingLabel, permission: "允许", reply: "回复" };
// Desktop-Statusbar 2, 连接问题: the relay chip names the state in red; the first connection attempt is not a problem yet.
const relayChip: Partial<Record<ConnectionState, string>> = {
  reconnecting: "中继断开 · 重连中",
  needs_recovery: "需要恢复同步",
  offline: "中继断开",
};
// The relay row of the connection popover already says 中继, so only the state.
const relayState: Record<ConnectionState, string> = {
  connected: "端到端加密", connecting: "正在连接", reconnecting: "重新连接中", needs_recovery: "需要恢复同步", offline: "离线",
};

function StatusText(props: { children: string; tone?: "normal" | "warning" | "muted" | "danger"; testID?: string; class?: string }) {
  return (
    <Text
      testID={props.testID}
      class={`text-[11px] leading-4 tabular-nums ${props.tone === "warning" ? "font-medium text-warning-fg" : props.tone === "danger" ? "font-medium text-danger" : props.tone === "muted" ? "text-helper" : "text-subtitle"} ${props.class ?? "shrink-0 whitespace-nowrap"}`}
    >
      {props.children}
    </Text>
  );
}

const clampPct = (value: number): `${number}%` => `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%`;

function windowName(w: StatusWindow) {
  if (w.lengthMin === 300 || w.window === "five_hour") return "5 小时";
  if (w.lengthMin === 10080 || w.window === "weekly") return "每周";
  return w.window === "primary" ? "主窗口" : w.window === "secondary" ? "次窗口" : "用量";
}

function QuotaLine(props: { reading: StatusReading; width: number }) {
  const row = () => props.reading;
  const mark = () => runtimeMark(row().runtime);
  const tone = () => lowRemaining(row()) ? "warning" : row().stale ? "muted" : "normal";
  const description = () => [runtimeShort(row().runtime), row().limited ? "已达上限" : row().remaining != null ? "剩余" : row().description,
    row().limited && row().remaining == null ? "" : row().value, row().period].filter(Boolean).join(" ");
  return (
    <View testID={`quota:${row().runtime}`} ref={measured(`desk:quota:${row().runtime}`)}
      class="h-5 shrink-0 flex-row items-center gap-1.5" accessible accessibilityLabel={description()} tooltip={description()}>
      <View class="shrink-0"><Icon name={mark().icon} size={13} color={token(mark().color)} /></View>
      <If when={props.width >= 360}><StatusText>{runtimeShort(row().runtime)}</StatusText></If>
      <If when={row().remaining != null && props.width >= 360}>
        <View ref={measured(`desk:quota-track:${row().runtime}`)} testID={`quota-meter:${row().runtime}`} class="h-1 w-[38px] shrink-0 overflow-hidden rounded-full bg-fill">
          <View ref={measured(`desk:quota-fill:${row().runtime}`)}
            class={`h-full rounded-full ${row().stale ? "bg-fill-strong" : lowRemaining(row()) ? "bg-warning" : seriesColor(row().runtime)}`}
            style={{ width: clampPct(row().remaining!) }} />
        </View>
      </If>
      <StatusText tone={tone()}>{row().limited && row().remaining == null ? "已达上限" : row().value}</StatusText>
      <If when={row().period && props.width >= 440}>
        <StatusText tone="muted" testID={`quota-reset:${row().runtime}`}>{row().period}</StatusText>
      </If>
    </View>
  );
}

function StatusPopup(props: { open: boolean; setOpen: (value: boolean) => void; trigger: JSX.Element; children: JSX.Element; align: "start" | "end"; wide?: boolean }) {
  return (
    <Popover
      open={props.open}
      onOpenChange={({ open }) => props.setOpen(open)}
      placement="top"
      align={props.align}
      offset={5}
      popupStyle={{ width: Math.min(props.wide ? 376 : 328, windowSize().width - 24) }}
      popupClass="rounded-xl border border-hairline bg-popover shadow-md"
      trigger={props.trigger}
    >
      {props.children}
    </Popover>
  );
}

// A share nobody reported leaves the track empty: no fill is drawn, so it cannot read as 0% or 100%.
const Meter = (props: { used: number | null; runtime: Runtime; width: string }) => (
  <View class={`h-1 ${props.width} shrink-0 overflow-hidden rounded-full bg-fill-strong`}>
    <If when={props.used !== null}>
      <View class={`h-full rounded-full ${props.used! >= 0.85 ? "bg-warning" : seriesColor(props.runtime)}`}
        style={{ width: clampPct(1 - props.used!) }} />
    </If>
  </View>
);

// Desktop-Statusbar 3, 额度: one block per runtime, one row per account and window: the bar, the share, the window and
// its time to reset. The machine and account name stands once at the first row of the account.
function AccountRows(props: { account: StatusAccount; label: string; now: number; openTask: (id: string) => void; refresh?: QuotaRefreshState; onRetry?: () => void }) {
  const a = () => props.account;
  const state = () => quotaState(a());
  const figures = () => a().billing !== "metered" && a().windows.length > 0;
  const Label = (p: { text?: string }) => <Text class="w-[112px] shrink-0 truncate text-xs tabular-nums text-body">{p.text ?? ""}</Text>;
  return (
    <View testID={`quota-account:${a().account}`} class="gap-1.5">
      {/* The last figures are drawn even when they are old (the age line says so); without figures, show loading/error/unavailable wording + retry. */}
      <If when={figures()} else={
        <If when={state() === "unknown"} else={
          <If when={a().billing === "metered"}>
            <View class="min-h-5 flex-row items-center gap-2">
              <Label text={props.label} />
              <View class="flex-1 items-end"><StatusText>{`今天 ${a().spentToday}`}</StatusText></View>
            </View>
          </If>
        }>
          <View class="min-h-5 flex-row flex-wrap items-center gap-2">
            <Label text={props.label} />
            <StatusText tone={props.refresh?.error ? "danger" : "muted"} class="min-w-0 flex-1">
              {statusBarQuotaFallback(props.refresh, { now: props.now })}
            </StatusText>
            <If when={!props.refresh?.loading && props.onRetry}>
              <SmallButton testID={`quota-retry:${a().account}`} label="重试" variant="secondary" onPress={props.onRetry!} />
            </If>
          </View>
        </If>
      }>
        <Each of={a().windows} key={(w) => w.window}>
          {(w, index) => (
            <View>
              <View class="min-h-5 flex-row items-center gap-2">
                <Label text={index() === 0 ? props.label : ""} />
                <Meter used={w().used} runtime={a().runtime} width="w-12" />
                <View class="w-10 shrink-0 items-end">
                  <StatusText tone={w().used === null ? "muted" : w().used! >= 0.85 ? "warning" : "normal"} testID={w().used === null ? `quota-unknown:${a().account}:${w().window}` : undefined}>{quotaWindowRow(w(), windowName(w()), props.now).percent}</StatusText>
                </View>
                <StatusText tone="muted" class="min-w-0 flex-1">{quotaWindowRow(w(), windowName(w()), props.now).reset}</StatusText>
              </View>
              {/* The row has no room left for a date beside the countdown: it stands under it, past the label column. */}
              <If when={formatLimitReset(w().resetAt, props.now).date}>
                {(date) => (
                  <View testID={`quota-reset-date:${a().account}:${w().window}`} class="flex-row gap-2">
                    <View class="w-[112px] shrink-0" />
                    <StatusText tone="muted">{date()}</StatusText>
                  </View>
                )}
              </If>
            </View>
          )}
        </Each>
      </If>
      <If when={quotaStaleLine(a(), props.now)}>
        {(text) => <View testID={`quota-stale:${a().account}`} class="flex-row gap-2"><View class="w-[112px] shrink-0" /><StatusText tone="muted" class="min-w-0 flex-1">{text()}</StatusText></View>}
      </If>
      <If when={state() === "limited"}>
        <View class="flex-row gap-2"><View class="w-[112px] shrink-0" /><StatusText tone="warning" class="min-w-0 flex-1">{limitedRowText(a(), props.now)}</StatusText></View>
      </If>
      <Each of={a().scheduledContinues ?? []} key={(entry) => entry.threadId}>
        {(entry) => (
          <View role="button" onPress={() => props.openTask(entry().threadId)} class="flex-row gap-2 rounded-md py-0.5 active:bg-fill">
            <View class="w-[112px] shrink-0" />
            <Text class="min-w-0 flex-1 truncate text-xs text-info-fg">{`${resetText(entry().resumeAt, props.now)} 自动继续 · ${entry().title}`}</Text>
          </View>
        )}
      </Each>
    </View>
  );
}

function QuotaDetail(props: { store: Store; now: number; usageData: ReturnType<typeof statusReadings>; openTask: (id: string) => void; usage: () => void }) {
  const name = (id: string) => props.store.machineLabel(id);
  const retry = () => props.store.connection() === "connected" ? () => void props.store.refreshQuota({ manual: true }) : undefined;
  return (
    <View testID="quota-details" class="gap-3 p-3">
      <View class="flex-row items-center justify-between">
        <Text class="text-sm font-medium text-title">已启用运行时用量</Text>
        <StatusText tone="muted">剩余额度</StatusText>
      </View>
      <Scroll style={{ maxHeight: Math.min(440, windowSize().height - 160) }} contentClass="gap-4">
        <Each of={props.usageData.rows} key={r => r.runtime}>{row => {
          const accounts = () => props.usageData.accounts.filter(a => a.runtime === row().runtime);
          const updated = () => Math.max(row().at, ...accounts().map(a => a.updatedAt ?? 0));
          return (
            <View testID={`quota-block:${row().runtime}`} class="gap-2.5">
              <View class="flex-row items-center gap-2">
                <Text class="min-w-0 flex-1 truncate text-[13px] font-medium text-title">{runtimeByLabel(row().runtime)?.usage.title ?? runtimeShort(row().runtime)}</Text>
                <StatusText tone="muted">{quotaUpdatedText(updated() || null, props.now)}</StatusText>
              </View>
              <If when={row().machine}>
                {machine => <View class="min-h-5 flex-row items-center gap-2">
                  <Text class="min-w-0 flex-1 truncate text-xs text-body">{[name(machine()), row().description].filter(Boolean).join(" · ")}</Text>
                  <If when={row().value !== "—"} else={<>
                    <StatusText tone="muted">{statusBarQuotaFallback(props.store.quotaRefresh(), { now: props.now })}</StatusText>
                    <If when={!props.store.quotaRefresh().loading && retry()}>
                      <SmallButton testID={`quota-retry:${row().runtime}`} label="重试" variant="secondary" onPress={() => retry()?.()} />
                    </If>
                  </>}>
                    <StatusText tone={lowRemaining(row()) ? "warning" : "normal"}>{row().value}</StatusText>
                    <StatusText tone="muted">{row().period}</StatusText>
                  </If>
                </View>}
              </If>
              <Each of={accounts()} key={a => a.account}>
                {a => <AccountRows account={a()} label={quotaRowLabel(a(), name)} now={props.now} openTask={props.openTask}
                  refresh={props.store.quotaRefresh()} onRetry={retry()} />}
              </Each>
            </View>
          );
        }}</Each>
      </Scroll>
      <View class="flex-row items-center justify-between gap-2 border-t border-hairline pt-2.5">
        <Text class="min-w-0 flex-1 text-xs text-description">未启用或未登录的运行时已隐藏</Text>
        <SmallButton testID="quota-usage" label="打开用量页 →" variant="secondary" onPress={props.usage} />
      </View>
    </View>
  );
}

// Desktop-Statusbar 3, 运行中 / 等你: one line per task, waiting first, running after a hairline; the whole row jumps.
function TaskList(props: { store: Store; now: number; open: (task: StatusTask) => void }) {
  const snapshot = props.store.status;
  const Row = (p: { task: StatusTask }) => (
    <View
      role="button"
      testID={`status-task:${p.task.itemId ?? p.task.threadId}`}
      onPress={() => props.open(p.task)}
      class="min-h-8 flex-row items-center gap-2 rounded-lg px-2 py-1 active:bg-fill"
    >
      <View class="shrink-0"><Dot color={seriesColor(p.task.runtime)} size={7} /></View>
      <Text ref={measured(`desk:task-title:${p.task.itemId ?? p.task.threadId}`)} class="min-w-0 flex-1 truncate text-xs text-title">{p.task.title}</Text>
      <View ref={measured(`desk:task-meta:${p.task.itemId ?? p.task.threadId}`)} class="min-w-0 max-w-[44%] shrink">
        <StatusText tone="muted" class="truncate">
          {p.task.waitingFor
            ? `${waitingText[p.task.waitingFor]} · ${ageText(p.task.since, props.now)}`
            : `${props.store.machineLabel(p.task.machineId)} ${ageText(p.task.since, props.now)}`}
        </StatusText>
      </View>
    </View>
  );
  return (
    <View ref={measured("desk:status-tasks")} testID="status-tasks" class="p-1.5">
      <If when={snapshot().waiting.length + snapshot().running.length === 0}>
        <Text class="px-2 py-2 text-xs text-description">没有运行中或等你处理的任务</Text>
      </If>
      <Scroll class="max-h-[360px]">
        <Each of={snapshot().waiting} key={(task) => task.itemId ?? task.threadId}>{(task) => <Row task={task()} />}</Each>
        <If when={snapshot().waiting.length > 0 && snapshot().running.length > 0}><View class="mx-2 my-1 h-px bg-hairline" /></If>
        <Each of={snapshot().running} key={(task) => task.itemId ?? task.threadId}>{(task) => <Row task={task()} />}</Each>
      </Scroll>
    </View>
  );
}

// Desktop-Statusbar 3, 机器与连接: each machine with what it is running, the relay, the keep-awake switch.
function ConnectionDetail(props: { store: Store; now: number; awake: boolean; awakeStatus?: string; relayHost?: string; setAwake: (value: boolean) => void }) {
  const connected = () => props.store.connection() === "connected";
  return (
    <View testID="connection-details" class="gap-1 p-3">
      <Scroll class="max-h-[260px]" contentClass="gap-1">
        <Each of={props.store.machines()} key={(m) => m.id}>
          {(m) => {
            const running = () => runningOn(props.store.status().running, m().id);
            return (
              <View testID={`connection-machine:${m().id}`} class="min-h-7 flex-row items-start gap-2 py-0.5">
                <View class="mt-1.5 shrink-0"><Dot color={m().online ? "bg-success" : "bg-fill-strong"} /></View>
                <Text class="min-w-0 flex-1 text-xs leading-4 text-body">{m().name}</Text>
                <StatusText tone={m().online && running() > 0 ? "normal" : "muted"} class="shrink-0">
                  {m().online ? (running() > 0 ? `${running()} 运行中` : "在线")
                    : m().presenceUnknown ? "状态未知"
                    : offlineFor(m(), props.now) ? `离线 ${offlineFor(m(), props.now)}` : m().lastSeen ? `离线 · ${m().lastSeen}` : "离线"}
                </StatusText>
              </View>
            );
          }}
        </Each>
      </Scroll>
      <View class="my-1 h-px bg-hairline" />
      <View testID="connection-relay" class="min-h-7 flex-row items-start gap-2 py-0.5">
        <View class="mt-0.5 shrink-0"><Icon name={connected() ? "lock" : "offline"} size={13} color={connected() ? ink.successFg : ink.warningFg} /></View>
        <View class="min-w-0 flex-1">
          <Text class="text-xs leading-4 text-body">中继</Text>
          <If when={props.relayHost}><Text testID="connection-relay-host" class="font-mono text-xs leading-4 text-description">{props.relayHost}</Text></If>
        </View>
        <StatusText tone={connected() ? "muted" : "warning"} class="shrink-0">{relayState[props.store.connection()]}</StatusText>
      </View>
      <If when={platform.os === "macos"}>
        <Switch
          testID="keep-awake"
          checked={props.awake}
          accessibilityLabel="这台机器有任务时不休眠"
          onChange={({ checked }) => props.setAwake(checked)}
          class="mt-1 min-h-8 flex-row-reverse items-center gap-2 border-t border-hairline pt-1.5"
          trackClass="h-4 w-7 shrink-0 justify-center rounded-full bg-fill-strong p-0.5 checked:bg-primary"
          thumbClass="h-3 w-3 rounded-full bg-surface checked:translate-x-3"
        >
          <View class="min-w-0 flex-1 gap-0.5">
            <Text class="text-xs text-body">这台机器有任务时不休眠</Text>
            <If when={props.awakeStatus}><Text class="text-xs text-description">{props.awakeStatus}</Text></If>
          </View>
        </Switch>
      </If>
    </View>
  );
}

export function StatusBar(props: { store: Store; width: number; relayHost?: string; localDeviceId?: string }) {
  const s = props.store;
  const panel = signal<"quota" | "tasks" | "connection" | null>(null);
  const togglePanel = (name: "quota" | "tasks" | "connection", open: boolean) => {
    if (open || panel() === name) panel.set(open ? name : null);
  };
  const awake = signal(true);
  let awakeChanged = false;
  void Storage.getItem(KEEP_AWAKE_KEY).then((value) => {
    if (!awakeChanged && value === "false") awake.set(false);
  }).catch(() => {});
  const setAwake = (value: boolean) => {
    awakeChanged = true;
    awake.set(value);
    void Storage.setItem(KEEP_AWAKE_KEY, String(value)).catch(() => {});
  };
  const hasLocalRunning = () => {
    const running = s.status().running;
    if (running.length === 0) return false;
    return props.localDeviceId ? running.some((task) => task.machineId === props.localDeviceId) : true;
  };
  const keepAwake = bindKeepAwake(() => awake(), hasLocalRunning);
  const awakeStatus = () => keepAwake.failed() ? "无法启用防休眠" : keepAwake.active() ? "正在防止休眠" : undefined;
  const currentTime = () => s.source.limits?.now() ?? Date.now();
  const now = signal(currentTime());
  const timer = setInterval(() => now.set(currentTime()), 60_000);
  cleanup(() => clearInterval(timer));
  effect(() => {
    const refresh = s.quotaRefresh();
    const open = panel() === "quota";
    const t = currentTime();
    now.set(t);
    if (!open || refresh.nextRetryAt === null || refresh.nextRetryAt <= t) return;
    const countdown = setInterval(() => {
      const next = currentTime();
      now.set(next);
      if (refresh.nextRetryAt !== null && next >= refresh.nextRetryAt) clearInterval(countdown);
    }, 1_000);
    return () => clearInterval(countdown);
  });
  const density = () => statusDensity(props.width);
  const status = s.status;
  const usage = computed(() => statusReadings(s.machines(), status().accounts, now()));
  const slots = () => statusSlots(props.width);
  const more = () => usage().rows.length - slots();
  const wide = () => props.width >= 1280;
  const online = () => s.machines().filter((machine) => machine.online).length;
  const openTask = (task: StatusTask) => {
    panel.set(null);
    s.openThreadTab(task.threadId, task.itemId);
  };
  const jump = (task: StatusTask) => {
    panel.set(null);
    if (task.threadId === s.selectedId() && task.itemId) {
      if (props.width < DRAWER_BREAKPOINT && s.split.layout().open) s.split.hide();
      s.focusMainItem(task.itemId);
    } else {
      s.openThreadTab(task.threadId, task.itemId);
    }
  };
  const oldest = () => status().waiting[0];
  // While the relay is down presence is unknown, not offline: the bar then counts machines without claiming how many are online.
  const unknown = () => s.machines().some((machine) => machine.presenceUnknown);
  const counts = () => unknown() ? `${s.machines().length}` : `${online()}/${s.machines().length}`;
  const offline = () => offlineNote(s.machines(), now());
  const chip = () => relayChip[s.connection()];
  const relay = () => s.connection() === "connected";
  const relayIcon = () => {
    const state = s.connection();
    if (state === "connected") return "lock";
    if (state === "offline") return "offline";
    return state === "needs_recovery" ? "alert" : "spinner";
  };

  return (
    <View ref={measured("desk:statusbar")} testID="statusbar" class="h-8 shrink-0 flex-row overflow-hidden items-center justify-between gap-1.5 border-t border-hairline bg-background px-2.5">
      <If when={usage().rows.length > 0}>
        <StatusPopup
          open={panel() === "quota"}
          setOpen={(open) => togglePanel("quota", open)}
          align="start"
          wide
          trigger={
            <View ref={measured("desk:status-quota")} role="button" testID="status-quota" accessibilityLabel="查看运行时用量" class="h-7 shrink-0 flex-row items-center gap-2 rounded-md px-1 active:bg-fill">
              <Each of={usage().rows.slice(0, slots())} key={row => row.runtime}>{(row, index) => <>
                <If when={index() > 0}><View class="h-[11px] w-px shrink-0 bg-hairline" /></If>
                <QuotaLine reading={row()} width={props.width} />
              </>}</Each>
              <If when={more() > 0}>
                <View testID="status-quota-more" class="h-5 shrink-0 justify-center rounded-md bg-fill-weak px-1.5">
                  <StatusText>{`+${more()}`}</StatusText>
                </View>
              </If>
            </View>
          }
        >
          <QuotaDetail store={s} usageData={usage()} now={now()} openTask={(id) => { panel.set(null); s.openThreadTab(id) }}
            usage={() => { panel.set(null); s.showUsageLimits() }} />
        </StatusPopup>
      </If>
      <View class="min-w-0 flex-1" />
      <View class="shrink-0 flex-row items-center gap-1">
        <StatusPopup
          open={panel() === "tasks"}
          setOpen={(open) => togglePanel("tasks", open)}
          align="end"
          trigger={
            <View role="button" testID="status-running" accessibilityLabel={`运行中 ${status().running.length}，查看运行与等待列表`}
              class="h-7 shrink-0 flex-row items-center gap-1 rounded-md px-1.5 active:bg-fill">
              <View class="shrink-0"><Icon name="spinner" size={12} color={ink.description} /></View>
              <StatusText>{`${status().running.length}${density() === "numbers" ? "" : " 运行中"}`}</StatusText>
            </View>
          }
        >
          <TaskList store={s} now={now()} open={openTask} />
        </StatusPopup>
        <View
          role="button"
          testID="status-waiting"
          accessibilityLabel={`等你处理 ${status().waiting.length}，跳到最早一项`}
          onPress={() => { const task = oldest(); if (task) jump(task) }}
          class="h-7 shrink-0 flex-row items-center gap-1 rounded-md px-1.5 active:bg-fill"
        >
          <View class="shrink-0"><Dot color={oldest() ? "bg-warning" : "bg-fill-strong"} size={6} /></View>
          <StatusText tone={oldest() ? "warning" : "muted"}>{`${status().waiting.length}${density() === "numbers" ? "" : " 等你"}`}</StatusText>
        </View>
      </View>
      <View class="h-[11px] w-px shrink-0 bg-hairline" />
      <StatusPopup
        open={panel() === "connection"}
        setOpen={(open) => togglePanel("connection", open)}
        align="end"
        trigger={
          <View ref={measured("desk:status-connection")} role="button" testID="status-connection" accessibilityLabel={`${unknown() ? `机器 ${counts()} 台，在线状态未知` : `机器在线 ${counts()}`}，${statusLabel[s.connection()]}${props.relayHost ? `，中继 ${props.relayHost}` : ""}`}
            class="h-7 shrink-0 flex-row items-center gap-2 rounded-md px-1 active:bg-fill">
            <View testID="status-machines" class="shrink-0 flex-row items-center gap-1">
              <View class="shrink-0"><Icon name="monitor" size={13} color={unknown() || online() === s.machines().length ? ink.description : ink.warningFg} /></View>
              <StatusText tone={unknown() || online() === s.machines().length ? "normal" : "warning"} class="shrink-0">{`${counts()}${density() === "numbers" ? "" : " 台"}`}</StatusText>
              {/* Desktop-Statusbar 2, 连接问题: which machine is away and for how long. */}
              <If when={offline() && wide()}>
                <StatusText tone="warning" class="shrink-0">·</StatusText>
                <View class="max-w-[140px] shrink-0 overflow-hidden">
                  <StatusText testID="status-offline" tone="warning" class="truncate">{offline()!}</StatusText>
                </View>
              </If>
            </View>
            <If when={chip()} else={
              <View ref={measured("desk:status-relay")} testID="status-relay" class="shrink-0 flex-row items-center gap-1">
                <View class="shrink-0"><Icon name={relayIcon()} size={12} color={relay() ? ink.description : ink.warningFg} /></View>
                <If when={relay()}><Dot color="bg-success" size={5} /></If>
                <If when={!relay() && density() !== "numbers"}>
                  <StatusText tone="warning">{statusLabel[s.connection()]}</StatusText>
                </If>
              </View>
            }>
              {(text) => (
                <View ref={measured("desk:status-relay")} testID="status-relay" class="h-5 shrink-0 flex-row items-center gap-1 rounded-md bg-danger-bg px-1.5">
                  <View class="shrink-0"><Icon name={relayIcon()} size={12} color={ink.danger} /></View>
                  <If when={density() !== "numbers"}><StatusText tone="danger">{text()}</StatusText></If>
                </View>
              )}
            </If>
            <If when={props.relayHost && wide()}>
              <View class="max-w-[172px] shrink-0 overflow-hidden">
                <Text testID="status-relay-host" class="truncate text-[11px] tabular-nums text-description">{props.relayHost}</Text>
              </View>
            </If>
          </View>
        }
      >
        <ConnectionDetail store={s} now={now()} awake={awake()} awakeStatus={awakeStatus()} relayHost={props.relayHost} setAwake={setAwake} />
      </StatusPopup>
    </View>
  );
}
