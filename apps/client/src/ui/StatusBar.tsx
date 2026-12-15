import { cleanup, computed, createAnimatedValue, effect, type JSX, lifecycle, platform, reduceMotion, Scroll, signal, Storage, Text, View, windowSize } from "nsh";
import { Popover, Switch, Tooltip } from "nsh/base";
import { bindKeepAwake, KEEP_AWAKE_KEY } from "../keepAwake";
import { formatLimitReset } from "../data/limitReset";
import { statusBarQuotaFallback } from "../data/loading-copy";
import {
  buildPopoverQuotaView,
  type NormalizedQuotaGroup,
  type NormalizedQuotaWindow,
  type PopoverQuotaView,
} from "../data/quota-view-model";
import { resetText } from "../data/reset-time";
import { runtimeByLabel, runtimeShort } from "../data/runtime-registry";
import { DRAWER_BREAKPOINT } from "../data/split";
import {
  ageText, lowRemaining, offlineFor, offlineNote, quotaRowLabel, quotaUpdatedText,
  runningOn, runtimeAccounts, statusDensity, statusReadings, statusSlots, type StatusAccount, type StatusReading, type StatusTask, type StatusWindow,
} from "../data/status";
import { backgroundText, subagentText } from "../data/progress";
import { subtaskStateText } from "../data/subtask-copy";
import type { ConnectionState, MachineId, Runtime, ToolKind } from "../data/types";
import { type Store, waitingLabel } from "../store";
import { Dot, Icon, IconButton, ink, seriesColor, switchPosition } from "./kit";
import { glidingHighlight } from "./glidingHighlight";
import { SmallButton } from "./limits/parts";
import { animateTo, EASE, MOTION, opacityTransition, popupMotion, tooltipWarmGroup } from "./motion";
import { measured } from "./measure";
import { RuntimeLogo } from "./RuntimeLogo";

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

/** One timer and one visible tip for the whole strip. Keep click and Escape
 * dismissal native, including while moving between the two trigger groups. */
function statusTips(blocked: () => boolean, layout: () => string) {
  const warm = tooltipWarmGroup();
  const active = signal<string | null>(null);
  let hovered: string | undefined;
  // Width, folded readings or a panel can replace a trigger without mouseleave.
  effect(() => {
    layout();
    blocked();
    if (hovered) warm.leave(hovered);
    hovered = undefined;
    active.set(null);
  });
  return (id: string, content: () => string) => {
    const show = () => { if (platform.desktop && !blocked()) active.set(id); };
    const hide = () => {
      if (hovered === id) hovered = undefined;
      warm.leave(id);
      if (active() === id) active.set(null);
    };
    cleanup(hide);
    return {
      onMouseEnter: () => {
        if (blocked()) return;
        hovered = id;
        warm.enter(id, show);
      },
      // A press-down handler makes each nested tip the native click target.
      // Cancel the pending hint without claiming the enclosing popover's press.
      onMouseLeave: hide, onTouchStart: hide,
      onFocus: show, onBlur: hide,
      tooltip: <Tooltip delay={Infinity} placement="top" offset={6}
        open={active() === id && !blocked()}
        onOpenChange={event => { if (!event.open) hide(); }}
        class="max-w-[300px] rounded-lg border border-hairline bg-popover px-2.5 py-1.5 shadow-md"
        style={{ ...opacityTransition(MOTION.quick), transitionProperty: "opacity, transform" }}
        startingStyle={reduceMotion() ? undefined : { opacity: 0, transform: [{ translateY: 3 }] }}>
        <Text testID={`status-tip:${id}`} class="text-xs leading-[18px] tabular-nums text-body">{content()}</Text>
      </Tooltip>,
    };
  };
}

function QuotaLine(props: {
  reading: StatusReading; width: number; tip: ReturnType<typeof statusTips>;
  onWidth: (row: StatusReading, width: number) => void;
  accounts: StatusAccount[]; view: PopoverQuotaView; store: Store; now: number;
}) {
  const row = () => props.reading;
  // Text changes need not fire onLayout (e.g. tabular digits). Keep the
  // measurement associated with the live label even if its width is unchanged.
  const intrinsic = signal(0);
  effect(() => { if (intrinsic()) props.onWidth(row(), intrinsic()); });
  const tone = () => row().limited ? "danger" : lowRemaining(row()) ? "warning" : row().stale ? "muted" : "normal";
  const description = () => [runtimeShort(row().runtime), row().limited ? "已达上限" : row().remaining != null ? "剩余" : row().description,
    row().limited && row().remaining == null ? "" : row().value, row().period].filter(Boolean).join(" ");
  const tip = props.tip(row().runtime, () => {
    const reading = row();
    const lines = [description()];
    const section = props.view.sections.find(s => s.runtime === reading.runtime);
    if (section && section.groups.some(g => g.windows.length > 0)) {
      if (props.view.sharedMachineName) lines.push(props.view.sharedMachineName);
      for (const group of section.groups) {
        const heading = props.view.multiMachine
          ? [group.machineName, group.label].filter(Boolean).join(" · ")
          : group.label ?? "";
        for (const w of group.windows) {
          const prefix = [heading, w.shortLabel].filter(Boolean).join(" · ");
          const tail = w.notStarted ? "未开始" : w.resetFullText;
          lines.push([`${prefix} ${w.percentText}`, tail].filter(Boolean).join(" · "));
        }
      }
    } else if (reading.machine) {
      const host = props.store.usageConsent.machinesForUsage().find(m => m.id === reading.machine);
      const rt = host?.runtimes?.find(candidate => candidate.id === runtimeByLabel(reading.runtime)?.id);
      const sample = rt?.nativeUsage?.find(item => item.at === reading.at && item.label === reading.description);
      lines.push([props.store.machineLabel(reading.machine), sample?.label].filter(Boolean).join(" · "));
      const date = formatLimitReset(sample?.resetAt, props.now).date;
      if (date) lines.push(`${date} 重置`);
    } else {
      const account = runtimeAccounts(props.accounts).find(a => a.runtime === reading.runtime);
      if (account) {
        lines.push(quotaRowLabel(account, props.store.machineLabel));
        for (const window of account.windows) {
          const date = formatLimitReset(window.resetAt, props.now).date;
          if (date) lines.push(`${windowName(window)} · ${date} 重置`);
        }
      }
    }
    if (reading.stale) lines.push(quotaUpdatedText(reading.at || null, props.now));
    return lines.filter(Boolean).join("\n");
  });
  return (
    <View {...tip} testID={`quota:${row().runtime}`} ref={measured(`desk:quota:${row().runtime}`)}
      onLayout={({ bounds }) => intrinsic.set(bounds.size.width)}
      class="h-5 shrink-0 flex-row items-center gap-1.5" accessible accessibilityLabel={description()}>
      <View class="shrink-0">
        <RuntimeLogo runtime={row().runtime} size={13} testID={`quota-logo:${row().runtime}`} />
      </View>
      <If when={props.width >= 360}><StatusText>{runtimeShort(row().runtime)}</StatusText></If>
      <If when={row().remaining != null && props.width >= 360}>
        <View ref={measured(`desk:quota-track:${row().runtime}`)} testID={`quota-meter:${row().runtime}`} class="h-1 w-[38px] shrink-0 overflow-hidden rounded-full bg-fill">
          <View ref={measured(`desk:quota-fill:${row().runtime}`)}
            class={`h-full rounded-full ${row().stale ? "bg-fill-strong" : row().limited ? "bg-danger" : lowRemaining(row()) ? "bg-warning" : seriesColor(row().runtime)}`}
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

function StatusPopup(props: { open: boolean; setOpen: (value: boolean) => void; trigger: JSX.Element; children: JSX.Element; align: "start" | "end"; wide?: boolean; navigating?: boolean }) {
  const motion = computed(() => popupMotion("top", props.align));
  return (
    <Popover
      open={props.open}
      onOpenChange={({ open }) => props.setOpen(open)}
      placement="top"
      align={props.align}
      offset={5}
      popupStyle={{ width: Math.min(props.wide ? 356 : 328, windowSize().width - 24), ...motion().style }}
      popupStartingStyle={motion().start} popupEndingStyle={props.navigating ? undefined : motion().end}
      popupClass="rounded-xl border border-hairline bg-popover shadow-md"
      trigger={props.trigger}
    >
      {props.children}
    </Popover>
  );
}

function quotaBarColor(window: NormalizedQuotaWindow, brandColor: string): string {
  if (window.limited) return "bg-danger";
  if (window.low) return "bg-warning";
  if (window.stale) return "bg-helper";
  return brandColor;
}

function quotaPercentClass(window: NormalizedQuotaWindow): string {
  if (window.limited) return "text-danger";
  if (window.low) return "text-warning-fg";
  if (window.remaining === null || window.stale) return "text-helper";
  return "text-title";
}

function QuotaWindowRow(props: {
  runtime: Runtime;
  groupKey: string;
  window: NormalizedQuotaWindow;
  brandColor: string;
}) {
  const w = () => props.window;
  const label = () => `${w().shortLabel} 剩余 ${w().percentText}${w().resetFullText ? `，${w().resetFullText}` : ""}`;
  return (
    <View
      testID={`quota-window-row:${props.runtime}:${props.groupKey}:${w().window}`}
      class="min-h-[22px] flex-row items-center gap-2.5"
      accessible
      accessibilityLabel={label()}
      tooltip={w().resetFullText || undefined}
    >
      <Text class="w-[42px] shrink-0 text-xs leading-4 text-subtitle">{w().shortLabel}</Text>
      <View class="h-[6px] flex-1 overflow-hidden rounded-full bg-fill">
        <If when={w().remaining !== null}>
          <View
            testID={`quota-bar-fill:${props.runtime}:${props.groupKey}:${w().window}`}
            class={`h-full rounded-full ${quotaBarColor(w(), props.brandColor)}`}
            style={{ width: clampPct(w().remaining!) }}
          />
        </If>
      </View>
      <Text
        testID={w().remaining === null ? `quota-unknown:${props.groupKey}:${w().window}` : undefined}
        class={`w-[38px] shrink-0 text-right text-xs font-medium leading-4 tabular-nums ${quotaPercentClass(w())}`}
      >
        {w().percentText}
      </Text>
      <Text
        testID={`quota-window-reset:${props.runtime}:${props.groupKey}:${w().window}`}
        class={`w-[84px] shrink-0 text-right text-[11.5px] leading-4 tabular-nums ${w().notStarted ? "text-helper" : "text-description"}`}
      >
        {w().resetShortText}
      </Text>
    </View>
  );
}

function QuotaGroupBlock(props: {
  runtime: Runtime;
  brandColor: string;
  group: NormalizedQuotaGroup;
  multiMachine: boolean;
  now: number;
  store: Store;
  checking: string | null;
  onRetry?: () => void;
  onRecheck: (machineId: string) => void;
  openTask: (id: string) => void;
}) {
  const g = () => props.group;
  const heading = () => props.multiMachine
    ? [g().machineName, g().label].filter(Boolean).join(" · ")
    : g().label ?? "";
  return (
    <View testID={g().accountId ? `quota-account:${g().accountId}` : `quota-group:${props.runtime}:${g().key}`} class="gap-1.5">
      <If when={heading()}>
        {text => <Text class="text-[11.5px] font-medium leading-4 text-subtitle">{text()}</Text>}
      </If>
      <If when={g().windows.length > 0} else={
        <If when={g().emptyState}>
          {kind => (
            <View class="min-h-[22px] flex-row flex-wrap items-center gap-2">
              <StatusText
                tone={kind() === "missing" && props.store.quotaRefresh().error ? "danger" : "muted"}
                class="min-w-0 flex-1"
              >
                {kind() === "recheck_login"
                  ? props.checking === g().machineId ? "正在重新检测…" : "暂时无法确认登录状态"
                  : statusBarQuotaFallback(props.store.quotaRefresh(), { now: props.now })}
              </StatusText>
              <If when={!props.checking && !props.store.quotaRefresh().loading && props.onRetry}>
                <SmallButton
                  testID={g().accountId ? `quota-retry:${g().accountId}` : `quota-retry:${props.runtime}`}
                  label="重试"
                  variant="secondary"
                  onPress={() => kind() === "recheck_login" && g().machineId ? props.onRecheck(g().machineId!) : props.onRetry?.()}
                />
              </If>
            </View>
          )}
        </If>
      }>
        <View class="gap-1">
          <Each of={g().windows} key={w => w.window}>
            {w => <QuotaWindowRow runtime={props.runtime} groupKey={g().key} window={w()} brandColor={props.brandColor} />}
          </Each>
        </View>
      </If>
      <If when={g().staleNote}>
        {text => <StatusText testID={g().accountId ? `quota-stale:${g().accountId}` : undefined} tone="muted">{text()}</StatusText>}
      </If>
      <If when={g().limited ? g().limitedNote : undefined}>
        {text => <StatusText tone="danger" class="min-w-0">{text()}</StatusText>}
      </If>
      <Each of={g().scheduledContinues ?? []} key={entry => entry.threadId}>
        {entry => (
          <View role="button" onPress={() => props.openTask(entry().threadId)} class="flex-row gap-2 rounded-md py-0.5 active:bg-fill">
            <Text class="min-w-0 flex-1 truncate text-xs text-info-fg">{`${resetText(entry().resumeAt, props.now)} 自动继续 · ${entry().title}`}</Text>
          </View>
        )}
      </Each>
    </View>
  );
}

function QuotaDetail(props: { store: Store; now: number; view: PopoverQuotaView; openTask: (id: string) => void; usage: () => void }) {
  const retry = () => props.store.connection() === "connected" ? () => void props.store.refreshQuota({ manual: true }) : undefined;
  const checking = signal<string | null>(null);
  const recheck = async (id: string) => {
    if (checking() || props.store.connection() !== "connected") return;
    checking.set(id);
    try {
      await props.store.source.commandActions?.refreshRuntimes?.(id);
      await props.store.reloadMachines();
      await props.store.refreshQuota({ manual: true, machineId: id });
    } catch {
      // Leave the empty row available for a later retry without restoring the old account.
    } finally { checking.set(null); }
  };
  return (
    <View ref={measured("desk:quota-details")} testID="quota-details" class="gap-3 p-3.5">
      <View class="gap-1">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-sm font-semibold text-title">运行时用量</Text>
          <View class="flex-row items-center gap-1">
            <StatusText tone="muted">剩余额度</StatusText>
            <IconButton
              testID="quota-popover-refresh"
              icon="refresh"
              label="刷新额度"
              quiet
              size={24}
              busy={props.store.quotaRefresh().loading}
              disabled={props.store.connection() !== "connected"}
              onPress={() => void props.store.refreshQuota({ manual: true })}
            />
          </View>
        </View>
        <If when={props.view.sharedMachineName}>
          {name => <Text ref={measured("desk:quota-machine")} testID="quota-machine" class="text-xs leading-4 text-description">{name()}</Text>}
        </If>
      </View>
      <Scroll testID="quota-scroll" style={{ maxHeight: Math.max(64, Math.min(440, windowSize().height - 176)) }} contentClass="gap-3">
        <If when={props.view.sections.length === 0}>
          <Text class="py-1 text-xs text-description">
            {props.store.connection() === "connected" ? "暂无可用运行时额度" : "未连接中继，恢复连接后自动获取额度"}
          </Text>
        </If>
        <Each of={props.view.sections} key={s => s.runtime}>{(section, index) => {
          return (
            <View
              testID={`quota-block:${section().runtime}`}
              class="gap-2"
              classList={{ "border-t border-hairline pt-3": index() > 0 }}
            >
              <View class="flex-row items-center gap-2">
                <View class="shrink-0">
                  <RuntimeLogo runtime={section().runtime} size={16} testID={`quota-heading-logo:${section().runtime}`} />
                </View>
                <Text class="min-w-0 flex-1 text-[13px] font-semibold text-title">{section().title}</Text>
                <If when={section().updatedAt}>
                  {at => <StatusText tone="muted">{quotaUpdatedText(at(), props.now)}</StatusText>}
                </If>
              </View>
              <View class="gap-2.5">
                <Each of={section().groups} key={g => g.key}>
                  {group => (
                    <QuotaGroupBlock
                      runtime={section().runtime}
                      brandColor={section().brandColor}
                      group={group()}
                      multiMachine={props.view.multiMachine}
                      now={props.now}
                      store={props.store}
                      checking={checking()}
                      onRetry={retry()}
                      onRecheck={id => void recheck(id)}
                      openTask={props.openTask}
                    />
                  )}
                </Each>
              </View>
            </View>
          );
        }}</Each>
      </Scroll>
      <View class="flex-row items-center justify-between gap-2 border-t border-hairline pt-2.5">
        <Text class="min-w-0 flex-1 text-xs text-description">仅显示主力运行时</Text>
        <SmallButton testID="quota-usage" label="打开用量页 →" variant="secondary" onPress={props.usage} />
      </View>
    </View>
  );
}

// Tool summaries, descriptions and even step titles can include input arguments.
// Keep the background surface on the verified operation kind and aggregate progress.
const operation: Record<ToolKind, string> = {
  read: "正在读取文件", search: "正在搜索", list: "正在查看目录", shell: "正在运行命令",
  edit: "正在编辑文件", web: "正在访问网页", mcp: "正在调用工具", agent: "正在委派任务",
  todo: "正在更新任务清单", step: "正在执行操作", other: "正在使用工具",
};

function taskStep(store: Store, task: StatusTask) {
  if (task.waitingFor) return `等你${waitingText[task.waitingFor]}`;
  if (!task.itemId && task.threadId === store.loadedId() && task.threadId === store.selectedId()) {
    const last = store.items().at(-1);
    if (last?.kind === "assistant" && last.streaming) return "正在回复";
    if (last?.kind === "tools" || last?.kind === "worklog") {
      const calls = last.kind === "tools" ? last.calls : last.calls ?? (last.call ? [last.call] : []);
      const call = calls.find(item => !item.thought && item.status === "running");
      if (call) return operation[call.kind ?? "other"];
    }
    const run = store.runProgress();
    const progress = run && (backgroundText(run.background) || subagentText(run.subagents));
    if (progress) return progress;
  }
  if (task.parentThreadId && task.subtaskItemId) {
    const parent = store.threads().find(t => t.id === task.parentThreadId);
    const child = parent?.subtasks.find(item => item.id === task.subtaskItemId);
    if (child) return `${runtimeShort(task.runtime)} · ${subtaskStateText(child)}`;
  }
  return `${runtimeShort(task.runtime)} 运行中`;
}

function TaskList(props: { store: Store; now: number; open: (task: StatusTask) => void }) {
  const highlight = glidingHighlight();
  const snapshot = props.store.status;
  const pulse = createAnimatedValue(1);
  const pulsing = computed(() => snapshot().waiting.length > 0 && !reduceMotion() && lifecycle() === "active");
  effect(() => {
    if (!pulsing()) return;
    void pulse.keyframes([1, 0.52, 1], { duration: 1400, iterations: "infinite", easing: EASE.inOut });
    return () => pulse.set(1);
  });
  const Row = (p: { task: StatusTask }) => {
    const hover = highlight.item();
    const id = p.task.itemId ?? p.task.threadId;
    const step = computed(() => taskStep(props.store, p.task));
    const opacity = createAnimatedValue(1);
    let previous = step();
    effect(() => {
      const text = step();
      if (text === previous) return;
      previous = text;
      opacity.set(0);
      void animateTo(opacity, 1, MOTION.quick);
    });
    return (
      <View {...hover} role="button" ref={measured(`desk:task-row:${id}`)} testID={`status-task:${id}`}
        onPress={() => props.open(p.task)}
        class="min-h-12 flex-row items-center gap-2 rounded-lg px-2 py-1.5 active:bg-fill">
        <View class="w-2 shrink-0 items-center" style={{ opacity: p.task.waitingFor ? pulse : 1 }}>
          <Dot color={p.task.waitingFor ? "bg-warning" : seriesColor(p.task.runtime)} size={6} />
        </View>
        <View class="min-w-0 flex-1">
          <View class="h-5 flex-row items-center gap-2">
            <Text ref={measured(`desk:task-title:${id}`)} class="min-w-0 flex-1 truncate text-xs font-medium text-title">{p.task.title}</Text>
            <View ref={measured(`desk:task-meta:${id}`)} class="max-w-[44%] min-w-0 shrink flex-row items-center gap-1">
              <StatusText tone="muted" class="min-w-0 shrink truncate">{props.store.machineLabel(p.task.machineId)}</StatusText>
              <StatusText tone="muted">{ageText(p.task.since, props.now)}</StatusText>
            </View>
          </View>
          <Text testID={`status-step:${id}`} style={{ opacity }} class="h-4 truncate text-[11px] leading-4 text-description">{step()}</Text>
        </View>
      </View>
    );
  };
  return (
    <View ref={measured("desk:status-tasks")} testID="status-tasks" class="p-1.5">
      <If when={snapshot().waiting.length + snapshot().running.length === 0}>
        <Text class="px-2 py-2 text-xs text-description">没有运行中或等你处理的任务</Text>
      </If>
      <Scroll class="max-h-[360px]" contentClass="relative" onMouseLeave={highlight.hide}>
        <View testID="status-task-highlight" class={highlight.class()} style={highlight.style()} />
        <Each of={snapshot().waiting} key={(task) => task.itemId ?? task.threadId}>{(task) => <Row task={task()} />}</Each>
        <If when={snapshot().waiting.length > 0 && snapshot().running.length > 0}><View class="mx-2 my-1 h-px bg-hairline" /></If>
        <Each of={snapshot().running} key={(task) => task.itemId ?? task.threadId}>{(task) => <Row task={task()} />}</Each>
      </Scroll>
    </View>
  );
}

// Desktop-Statusbar 3, 机器与连接: each machine with what it is running, the relay, the keep-awake switch.
function ConnectionDetail(props: { store: Store; now: number; awake: boolean; awakeStatus?: string; relayHost?: string; setAwake: (value: boolean) => void }) {
  const highlight = glidingHighlight();
  const translate = switchPosition(() => props.awake, 12);
  const connected = () => props.store.connection() === "connected";
  return (
    <View testID="connection-details" class="gap-1 p-3">
      <Scroll class="max-h-[260px]" contentClass="relative gap-1" onMouseLeave={highlight.hide}>
        <View testID="connection-highlight" class={highlight.class()} style={highlight.style()} />
        <Each of={props.store.machines()} key={(m) => m.id}>
          {(m) => {
            const running = () => runningOn(props.store.status().running, m().id);
            const hover = highlight.item();
            return (
              <View {...hover} testID={`connection-machine:${m().id}`} class="min-h-7 flex-row items-start gap-2 py-0.5">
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
          thumbClass="h-3 w-3 origin-left rounded-full bg-subtitle checked:bg-primary-foreground checked:origin-right transition-transform duration-100 motion-reduce:transition-none motion-reduce:active:scale-x-100 active:scale-x-[1.1111]"
          thumbStyle={{ translate }}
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
  // A route change owns the new page immediately. Don't leave a retiring
  // popover over its controls. Ordinary dismissal keeps the native exit.
  const navigating = signal(false);
  const navigate = () => { navigating.set(true); panel.set(null); };
  const togglePanel = (name: "quota" | "tasks" | "connection", open: boolean) => {
    if (open) navigating.set(false);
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
  // This memory lives only for this bar. Sign-out, removal and disable clear the affected rows.
  let lastLogins: ReadonlyMap<string, ReadonlySet<string>> | undefined;
  const usage = computed(() => {
    const readings = statusReadings(s.usageConsent.machinesForUsage(), status().accounts, now(), lastLogins);
    lastLogins = readings.logins;
    return readings;
  });
  const popoverView = computed(() => {
    const data = usage();
    const recheckMachines = new Map<Runtime, MachineId[]>();
    for (const row of data.rows) {
      const ids = data.details(row.runtime)
        .filter(g => g.readings.some(r => r.recheckLogin))
        .map(g => g.machine);
      if (ids.length) recheckMachines.set(row.runtime, ids);
    }
    return buildPopoverQuotaView(s.usageConsent.machinesForUsage(), s.connection(), now(), {
      accounts: data.accounts,
      recheckMachines,
      machineName: s.machineLabel,
    });
  });
  // Measure the unshrinkable controls, including wide host/offline labels and
  // the reconnecting chip. A hidden reading keeps its last intrinsic width
  // until its label changes, so folding it cannot start a layout feedback loop.
  const activityWidth = signal(0);
  const connectionWidth = signal(0);
  const moreWidth = signal(0);
  const measuredRows = signal(new Map<Runtime, { label: string; width: number }>());
  const readingLabel = (row: StatusReading) => JSON.stringify([
    row.value, row.limited, row.remaining != null, props.width >= 360, props.width >= 440 && row.period,
  ]);
  const onReadingWidth = (row: StatusReading, width: number) => {
    const label = readingLabel(row);
    measuredRows.update(rows => {
      const saved = rows.get(row.runtime);
      return saved?.label === label && saved.width === width ? rows : new Map(rows).set(row.runtime, { label, width });
    });
  };
  const slots = computed(() => statusSlots(props.width, {
    system: activityWidth() + 1 + 2 * 6 + connectionWidth(),
    more: moreWidth(),
    readings: usage().rows.map(row => {
      const saved = measuredRows().get(row.runtime);
      return saved?.label === readingLabel(row) ? saved.width : 0;
    }),
  }));
  const more = () => usage().rows.length - slots();
  const wide = () => props.width >= 1280;
  const online = () => s.machines().filter((machine) => machine.online).length;
  const openTask = (task: StatusTask) => {
    navigate();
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
  const layout = computed(() => JSON.stringify([props.width, s.connection(), slots(), usage().rows.map(row => row.runtime)]));
  const tip = statusTips(() => panel() !== null, layout);
  const moreTip = tip("more", () => usage().rows.slice(slots()).map(row => `${runtimeShort(row.runtime)} · ${row.value} ${row.period}`).join("\n"));
  const runningTip = tip("running", () => `运行中 ${status().running.length} · 查看运行与等待列表`);
  const waitingTip = tip("waiting", () => oldest() ? `等你处理 ${status().waiting.length} · ${oldest()!.title}` : "没有等你处理的任务");
  const machineTip = tip("machines", () => [unknown() ? `机器 ${counts()} 台，在线状态未知` : `机器在线 ${counts()}`, offline()].filter(Boolean).join("\n"));
  const relayTip = tip("relay", () => [statusLabel[s.connection()], props.relayHost].filter(Boolean).join("\n"));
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
          open={panel() === "quota"} navigating={navigating()}
          setOpen={(open) => togglePanel("quota", open)}
          align="start"
          wide
          trigger={
            <View ref={measured("desk:status-quota")} role="button" testID="status-quota" accessibilityLabel="查看运行时用量" class="h-7 min-w-0 shrink overflow-hidden flex-row items-center gap-2 rounded-md px-1 active:bg-fill">
              <Each of={usage().rows.slice(0, slots())} key={row => row.runtime}>{(row, index) => <>
                <If when={index() > 0}><View class="h-[11px] w-px shrink-0 bg-hairline" /></If>
                <QuotaLine reading={row()} width={props.width} onWidth={onReadingWidth} tip={tip} accounts={usage().accounts} view={popoverView()} store={s} now={now()} />
              </>}</Each>
              <If when={more() > 0}>
                <View {...moreTip} ref={measured("desk:status-quota-more")} testID="status-quota-more" onLayout={({ bounds }) => moreWidth.set(bounds.size.width)}
                  class="h-5 shrink-0 justify-center rounded-md bg-fill-weak px-1.5">
                  <StatusText>{`+${more()}`}</StatusText>
                </View>
              </If>
            </View>
          }
        >
          <QuotaDetail store={s} view={popoverView()} now={now()} openTask={(id) => { navigate(); s.openThreadTab(id) }}
            usage={() => { navigate(); s.showUsageLimits() }} />
        </StatusPopup>
      </If>
      <View class="min-w-0 flex-1" />
      <View ref={measured("desk:status-activity")} onLayout={({ bounds }) => activityWidth.set(bounds.size.width)} class="shrink-0 flex-row items-center gap-1">
        <StatusPopup
          open={panel() === "tasks"} navigating={navigating()}
          setOpen={(open) => togglePanel("tasks", open)}
          align="end"
          trigger={
            <View {...runningTip} role="button" testID="status-running" accessibilityLabel={`运行中 ${status().running.length}，查看运行与等待列表`}
              class="h-7 shrink-0 flex-row items-center gap-1 rounded-md px-1.5 active:bg-fill">
              <View class="shrink-0"><Icon name="spinner" size={12} color={ink.description} /></View>
              <StatusText>{`${status().running.length}${density() === "numbers" ? "" : " 运行中"}`}</StatusText>
            </View>
          }
        >
          <TaskList store={s} now={now()} open={openTask} />
        </StatusPopup>
        <View {...waitingTip}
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
            onLayout={({ bounds }) => connectionWidth.set(bounds.size.width)}
            class="h-7 shrink-0 flex-row items-center gap-2 rounded-md px-1 active:bg-fill">
            <View {...machineTip} testID="status-machines" class="shrink-0 flex-row items-center gap-1">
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
              <View {...relayTip} ref={measured("desk:status-relay")} testID="status-relay" class="shrink-0 flex-row items-center gap-1">
                <View class="shrink-0"><Icon name={relayIcon()} size={12} color={relay() ? ink.description : ink.warningFg} /></View>
                <If when={relay()}><Dot color="bg-success" size={5} /></If>
                <If when={!relay() && density() !== "numbers"}>
                  <StatusText tone="warning">{statusLabel[s.connection()]}</StatusText>
                </If>
              </View>
            }>
              {(text) => (
                <View {...relayTip} ref={measured("desk:status-relay")} testID="status-relay" class="h-5 shrink-0 flex-row items-center gap-1 rounded-md bg-danger-bg px-1.5">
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
