// The 任务 view: every task this client can verify, one row each, in three groups (待处理, 执行中, 已结束). The rows are
// data/task-board's cards; nothing here decides a state. A row opens its parent thread at the task's card (or the inbox, for a
// request whose parent thread is not here).
// A row's actions (停止 / 取消 / 重新打开, 重试, the decisions on a card that waits for you) are ./TaskActions, shared with the
// 编排图, which shows the same cards as a picture of who dispatched what (./OrchestrationMap). 列表 / 编排图 is the header's
// switch (`store.taskView`, kept for the window).
import { computed, effect, Scroll, signal, Text, token, untracked, View } from "nsh";
import { asGroup } from "./a11y";
import { currentIncomingTask, incomingReviewKey, type IncomingTaskEntry, type TaskDecision } from "../data/incoming-tasks";
import { incomingProfileView } from "../data/native-profiles";
import type { Project } from "../data/projects";
import { pastClockText } from "../data/reset-time";
import { runtimeNames } from "../data/runtime-registry";
import { ENDED_PAGE, nextTaskBoardChange, taskBoard, type TaskBoard as Board, type TaskCard, type TaskDot } from "../data/task-board";
import { taskResultNote } from "../data/task-result-delivery";
import { projectLabel } from "../projects/label";
import { decisionGuard } from "./decisionGuard";
import { useIncomingClock } from "./IncomingTasks";
import { formatOfferExpiry, isPendingOffer, offerMetaLine, offerNotes } from "./incomingTasksModel";
import type { Store } from "../store";
import { Badge, Button, Dot, Icon } from "./kit";
import { createLoadPhase, SkeletonRows } from "./loadState";
import { RuntimeLogo } from "./RuntimeLogo";
import { bindShortcut } from "./shortcuts";
import { OrchestrationMapView, TaskViewSwitch } from "./OrchestrationMap";
import { openTaskCard, TaskActions, taskRowId } from "./TaskActions";
import { orchestratableMachines, TaskOrchestrator } from "./TaskOrchestrator";

const DOT_CLASS: Readonly<Record<TaskDot, string>> = {
  attention: "bg-warning",
  progress: "bg-info-fg",
  ok: "bg-success",
  failed: "bg-danger",
  idle: "bg-description",
  ended: "bg-fill-strong",
};

/** A clock for the view: relative words and inbox deadlines move on without a record changing. */
function useClock(ms = 30_000) {
  const now = signal(Date.now());
  effect(() => {
    const timer = setInterval(() => now.set(Date.now()), ms);
    return () => clearInterval(timer);
  });
  return now;
}

/** The board for this store at `now`: verified summaries, the inbox and the machine directory. */
export function storeTaskBoard(store: Store, now: number): Board {
  return taskBoard({ threads: store.threads(), incoming: store.incomingTasks?.entries() ?? [], machines: store.machines(), now });
}

/** The board, recomputed when its records change and again when its next deadline passes (a waiting inbox request expires),
 * by one timer set for that moment, never a polling one. `now` is read on every recompute; a reactive `now` also recomputes it. */
export function useStoreTaskBoard(store: Store, now: () => number = Date.now): () => Board {
  const deadline = signal(0);
  const board = computed(() => {
    deadline();
    return storeTaskBoard(store, now());
  });
  effect(() => {
    const at = now();
    const next = nextTaskBoardChange(board(), at);
    if (next === null) return;
    const timer = setTimeout(() => deadline.update((n) => n + 1), Math.min(Math.max(0, next - at), 2_147_483_647));
    return () => clearTimeout(timer);
  });
  return board;
}

/** A stable test and accessibility handle for a row. */
const rowId = taskRowId;

export function TaskBoard(props: { store: Store; now?: () => number }) {
  const s = props.store;
  const clock = props.now ? undefined : useClock();
  const incomingClock = useIncomingClock(s.incomingTasks, props.now ?? Date.now);
  // The clocks move relative words and inbox deadlines; the time itself is read fresh so recomputes are never late.
  const now = () => props.now?.() ?? (clock!(), incomingClock(), Date.now());
  // Keep 任务 routed to the exact same authorized incoming-request controls as Machines & Services, never blocked by stale focus.
  s.clearIncomingFocus();
  effect(() => {
    if (s.view() !== "tasks" || s.chatSettingsOpen()) return;
    const staleFocus = s.incomingFocus();
    return untracked(() => {
      if (staleFocus) s.clearIncomingFocus();
      s.incomingTasks?.refresh();
      return s.enterIncomingSurface();
    });
  });
  const board = useStoreTaskBoard(s, now);
  bindShortcut("task-view", () => s.taskView.update((view) => view === "map" ? "list" : "map"));
  const orchestratorOpen = signal(false);
  const loadedProjects = signal<readonly Project[]>([]);
  effect(() => {
    const source = s.source.projectSource;
    if (!source) return;
    const load = () => { void source.projects().then(loadedProjects.set).catch(() => loadedProjects.set([])); };
    load();
    return source.subscribeProjects?.(load);
  });
  const allProjects = () => s.registeredProjects().length > 0 ? s.registeredProjects() : loadedProjects();
  const total = () => board().pending.length + board().active.length + board().ended.length;
  const loading = createLoadPhase(() => !s.threadsLoaded() && s.threadsLoading() && total() === 0);
  const showAllEnded = signal(false);
  const ended = () => showAllEnded() ? board().ended : board().ended.slice(0, ENDED_PAGE);
  const offline = () => s.connection() !== "connected";
  const canOrchestrate = () => !s.source.readOnly && !offline() && orchestratableMachines(s.machines(), allProjects()).length > 0;
  const pendingIncoming = computed(() => {
    const inbox = s.incomingTasks;
    if (!inbox) return [] as IncomingTaskEntry[];
    const at = now();
    return inbox.entries()
      .filter((entry) => isPendingOffer(entry, at))
      .sort((a, b) => a.request.expiresAt - b.request.expiresAt);
  });
  const lead = () => {
    const b = board();
    return `${b.pending.length} 个待处理，${b.active.length} 个执行中，${b.ended.length} 个已结束。`;
  };
  return (
    <View class="min-h-0 flex-1">
      <If when={s.taskView() === "map"} else={
      <View testID="task-board" class="flex-1">
        <Scroll {...asGroup} testID="task-board-scroll" accessibilityLabel="任务" class="flex-1" contentClass="items-center px-6 pb-16 pt-10">
          <View class="w-full max-w-[760px] gap-6">
            <View class="gap-1">
              <View class="flex-row items-center gap-3">
                <Text class="min-w-0 flex-1 text-2xl font-medium text-title">任务</Text>
                <Button
                  testID="task-board-orchestrate"
                  label="编排任务"
                  variant="primary"
                  leading={<Icon name="plus" size={14} color={token("primary-foreground")} />}
                  disabled={!canOrchestrate()}
                  onPress={() => orchestratorOpen.set(true)}
                />
                <TaskViewSwitch store={s} />
              </View>
              <If when={total() > 0}>
                <Text testID="task-board-lead" class="text-sm leading-[22px] text-description">{lead()}</Text>
              </If>
            </View>
            <If when={offline()}>
              <Text testID="task-board-offline" class="text-sm text-description">已离线。显示的是上次同步的任务，重新连接后更新。</Text>
            </If>
            <If when={s.source.readOnly}>
              <Text testID="task-board-readonly" class="text-sm text-description">当前为只读，任务只能查看。</Text>
            </If>
            <If when={pendingIncoming().length > 0 && s.incomingTasks}>
              <IncomingBanner entries={pendingIncoming} store={s} now={now} offline={offline} />
            </If>
            <If when={loading() !== "idle"} else={
              <If when={total() > 0} else={
                <View testID="task-board-empty" class="items-center px-4 py-12">
                  <Text class="text-center text-sm text-description">还没有跨机器任务。</Text>
                </View>
              }>
                <Group testID="task-group-pending" title="待处理" cards={board().pending} store={s} now={now} />
                <Group testID="task-group-active" title="执行中" cards={board().active} store={s} now={now} />
                <Group testID="task-group-ended" title="已结束" cards={ended()} count={board().ended.length} store={s} now={now}>
                  <If when={!showAllEnded() && board().ended.length > ENDED_PAGE}>
                    <View class="items-start px-2 pt-2">
                      <Button testID="task-group-ended-more" label={`显示更多（还有 ${board().ended.length - ENDED_PAGE} 个）`} variant="tertiary" compact onPress={() => showAllEnded.set(true)} />
                    </View>
                  </If>
                </Group>
              </If>
            }>
              <SkeletonRows testID="task-board-loading" label="正在读取任务" slow={loading() === "slow"} slowText="仍在读取任务…" rows={4} />
            </If>
          </View>
        </Scroll>
      </View>
      }>
        <OrchestrationMapView
          store={s}
          now={now}
          board={board}
          loading={loading}
          offline={offline}
          canOrchestrate={canOrchestrate}
          onOrchestrate={() => orchestratorOpen.set(true)}
        />
      </If>
      <If when={orchestratorOpen()}>
        {() => <TaskOrchestrator store={s} projects={allProjects} close={() => orchestratorOpen.set(false)} />}
      </If>
    </View>
  );
}

/** Live strip at the top of 任务 when remote incoming offers await approval (always one-shot, never remembers policy). */
function IncomingBanner(props: { entries: () => IncomingTaskEntry[]; store: Store; now: () => number; offline: () => boolean }) {
  const s = props.store;
  return (
    <View testID="task-board-incoming-banner" class="overflow-hidden rounded-2xl border border-warning-border bg-surface shadow-xs">
      <View class="flex-row items-center justify-between gap-2 border-b border-hairline bg-warning-bg/35 px-4 py-2.5">
        <View class="min-w-0 flex-1 flex-row items-center gap-2">
          <Dot color="bg-warning" size={7} />
          <Text class="text-[13px] font-medium text-title">待接单请求</Text>
          <Badge testID="task-board-incoming-count" text={String(props.entries().length)} tone="warning" />
        </View>
        <Button
          testID="task-board-incoming-settings"
          label="接单设置"
          variant="tertiary"
          compact
          onPress={() => s.openSettingsSection("machines", props.entries()[0]?.request.target)}
        />
      </View>
      <Each of={props.entries()} key={(entry) => incomingReviewKey(entry.request)}>
        {(entry, index) => (
          <IncomingBannerRow entry={entry} first={index() === 0} store={s} now={props.now} offline={props.offline} />
        )}
      </Each>
    </View>
  );
}

function IncomingBannerRow(props: { entry: () => IncomingTaskEntry; first: boolean; store: Store; now: () => number; offline: () => boolean }) {
  const s = props.store;
  const inbox = s.incomingTasks!;
  const request = props.entry().request;
  const id = `${request.target}:${request.attempt}`;
  const current = computed(() => currentIncomingTask(inbox.entries(), request, props.now()));
  const ready = computed(() => !!current() && inbox.availability(request).ready);
  const status = () => inbox.status(request);
  const sendingPhase = createLoadPhase(() => status() === "sending");
  // Scope the guard key to this surface so banner and pending-list controls never clobber each other's layout memory.
  const decide = decisionGuard({ key: () => `task-banner|${incomingReviewKey(request)}|${!!current()}|${ready()}` });
  const disabled = () => decide.locked() || !ready();
  const press = (decision: TaskDecision) =>
    decide.press(decision, () => { if (ready()) void inbox.decide(request, decision, false); }, decision === "decline" ? { narrow: true } : undefined);
  const acceptPress = press("accept");
  const declinePress = press("decline");
  const source = () => s.machineLabel(request.source);
  const target = () => s.machineLabel(request.target);
  const runtimeLabel = runtimeNames[request.runtime] ?? "";
  const meta = () => offerMetaLine(request, {
    projectName: projectLabel({ machineId: request.target, project: request.project, path: "" }, s.registeredProjects()),
    runtimeName: runtimeLabel || undefined,
    target: s.machine(request.target),
    resolved: false,
    pending: true,
    now: props.now(),
  });
  const profile = () => request.profile !== undefined
    ? incomingProfileView({ source: source(), target: target(), profile: request.profile })
    : undefined;
  const notes = () => {
    const active = current();
    return active ? offerNotes({
      id: `banner:${id}`,
      entry: active,
      pending: true,
      ready: ready(),
      status: status(),
      slowSending: sendingPhase() === "slow",
      readOnly: s.source.readOnly === true,
      online: s.connection() === "connected" && s.source.connection() === "connected",
      focusValid: true,
      targetName: target(),
      now: props.now(),
      machines: s.machines(),
    }) : [];
  };
  return (
    <View testID={`task-board-incoming-item:${id}`} class="gap-2 px-4 py-3" classList={{ "border-t border-hairline": !props.first }}>
      <View class="min-w-0 flex-row items-center gap-2">
        <If when={runtimeLabel}>
          <RuntimeLogo runtime={runtimeLabel} size={14} />
        </If>
        <Text class="min-w-0 flex-1 truncate text-sm font-medium text-title">{request.textPreview}</Text>
        <View class="shrink-0 rounded-full bg-fill-weak px-2 py-0.5">
          <Text class="text-[11px] font-medium text-subtitle">{`${source()} → ${target()}`}</Text>
        </View>
      </View>
      <View class="min-w-0 flex-row items-center gap-2">
        <Text class="min-w-0 flex-1 truncate text-xs text-description">{meta()}</Text>
        <Text class="shrink-0 text-xs text-description" style={{ fontVariant: ["tabular-nums"] }}>
          {`剩余 ${formatOfferExpiry(request.expiresAt, props.now())}`}
        </Text>
      </View>
      <If when={profile()}>
        {(view) => (
          <View class="gap-1">
            <Text class="text-xs font-medium text-title">{view().title}</Text>
            <Each of={view().statement}>{(line) => <Text class="text-xs leading-4 text-description">{`· ${line()}`}</Text>}</Each>
            <Text class="text-xs leading-4 text-subtitle">{view().footer}</Text>
          </View>
        )}
      </If>
      <If when={!s.source.readOnly && !props.offline()}>
        <View ref={decide.rowRef} onLayout={decide.onLayout} class="flex-row items-center gap-2">
          <Button
            testID={`task-board-incoming-accept:${id}`}
            label={profile()?.accept ?? "接单"}
            variant="primary"
            compact
            disabled={disabled()}
            press={acceptPress}
          />
          <Button
            testID={`task-board-incoming-decline:${id}`}
            label={profile()?.decline ?? "拒绝"}
            variant="secondary"
            compact
            disabled={disabled()}
            press={declinePress}
          />
        </View>
      </If>
      <Each of={notes()} key={(note) => note.testID}>
        {(note) => <Text testID={note().testID} class={note().tone === "warning" ? "text-xs text-warning-fg" : "text-xs text-description"}>{note().text}</Text>}
      </Each>
    </View>
  );
}

function Group(props: { testID: string; title: string; cards: readonly TaskCard[]; count?: number; store: Store; now: () => number; children?: import("nsh").JSX.Element }) {
  const count = () => props.count ?? props.cards.length;
  return (
    <View testID={props.testID} class="gap-2">
      <View class="flex-row items-baseline gap-2 px-2">
        <Text class="text-[13px] font-medium text-subtitle">{props.title}</Text>
        <Text testID={`${props.testID}-count`} class="text-xs font-medium text-description" style={{ fontVariant: ["tabular-nums"] }}>{String(count())}</Text>
      </View>
      <If when={count() > 0} else={
        <Text testID={`${props.testID}-empty`} class="px-2 text-sm text-description">没有任务。</Text>
      }>
        <View class="overflow-hidden rounded-2xl border border-hairline bg-surface shadow-xs">
          <Each of={props.cards} key={(card) => card.key}>
            {(card, index) => <Row card={card} first={index() === 0} store={props.store} now={props.now} />}
          </Each>
        </View>
      </If>
      {props.children}
    </View>
  );
}

function Row(props: { card: () => TaskCard; first: boolean; store: Store; now: () => number }) {
  const s = props.store;
  const card = props.card;
  const id = () => rowId(card());
  const machine = () => s.machineLabel(card().machineId);
  const sourceId = () => card().parent?.machineId ?? card().incoming?.source;
  const sourceMachine = () => {
    const src = sourceId();
    return src ? s.machineLabel(src) : "";
  };
  const routeText = () => {
    const src = sourceMachine();
    const dst = machine();
    return src && src !== dst ? `${src} → ${dst}` : dst;
  };
  const when = () => {
    const c = card();
    if (c.expiresAt !== undefined) return `剩余 ${formatOfferExpiry(c.expiresAt, props.now())}`;
    return c.updatedAt ? pastClockText(c.updatedAt, props.now()) : "";
  };
  const meta = () => [
    card().runtime,
    card().parent ? `来自 ${card().parent!.title}` : `来自 ${s.machineLabel(card().incoming?.source ?? "")}`,
  ].filter(Boolean).join(" · ");
  /** A row opens the task's card in its parent thread; a request without its parent here opens the inbox. */
  const open = () => openTaskCard(s, card());
  const label = () => [card().title, card().label, card().targetOffline ? `${machine()} 离线` : "", routeText(), meta(), when(),
    taskResultNote(card().resultDelivery)].filter(Boolean).join("，");
  return (
    <View testID={`task-row:${id()}`} class="gap-2 px-4 py-3" classList={{ "border-t border-hairline": !props.first }}>
      <View role="link" testID={`task-open:${id()}`} accessibilityLabel={label()} onPress={open}
        class="-mx-2 -my-1 gap-1 rounded-xl px-2 py-1 hover:bg-fill-weak active:bg-fill">
        <View class="min-w-0 flex-row items-center gap-2.5">
          <If when={card().runtime}>
            <View class="shrink-0">
              <RuntimeLogo testID={`task-runtime-logo:${id()}`} runtime={card().runtime} size={15} />
            </View>
          </If>
          <Text class="min-w-0 flex-1 truncate text-sm font-medium text-title">{card().title}</Text>
          <View testID={`task-status:${id()}`} class="shrink-0 flex-row items-center gap-2">
            <Dot color={DOT_CLASS[card().dot]} size={6} />
            <Text class="text-xs text-body">{card().label}</Text>
          </View>
        </View>
        <View class="min-w-0 flex-row items-center gap-2">
          <If when={routeText()}>
            <View testID={`task-route:${id()}`} class="shrink-0 rounded-full bg-fill-weak px-2 py-[1px]">
              <Text class="text-[11px] font-medium text-subtitle">{routeText()}</Text>
            </View>
          </If>
          <Text testID={`task-meta:${id()}`} class="min-w-0 flex-1 truncate text-xs text-description">{meta()}</Text>
          <If when={when()}>{(text) => <Text class="shrink-0 text-xs text-description" style={{ fontVariant: ["tabular-nums"] }}>{text()}</Text>}</If>
        </View>
        <If when={card().latest}>
          {(latest) => <Text testID={`task-latest:${id()}`} class="min-w-0 truncate text-[13px] text-subtitle">{latest()}</Text>}
        </If>
        <If when={taskResultNote(card().resultDelivery)}>
          {(note) => <Text testID={`task-result-note:${id()}`} class="min-w-0 text-xs text-description">{note()}</Text>}
        </If>
      </View>
      <TaskActions card={card} store={s} now={props.now} open={open} />
    </View>
  );
}
