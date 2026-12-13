// Mobile-Home: the thread list. A large header with the machines' status line, search and compose, two filter
// pills, then the threads in three groups: what needs you and what is recent, 运行中, 已结束.
// It reads only the thread summaries; a row never shows message content.
import { computed, Scroll, signal, Text, token, View } from "nsh";
import { Input } from "nsh/base";
import type { ThreadSummary } from "../../data/types";
import { installedRuntimes } from "../../models";
import { advertisesScratch } from "../../projects/scratch";
import { Dot, Icon } from "../kit";
import { RuntimeLogo } from "../RuntimeLogo";
import { ChoiceSheet } from "./ChoiceSheet";
import type { MobileEnv } from "./env";
import { ageLabel, machineIcon } from "./format";
import { IncomingEntryRow } from "./IncomingTasksScreen";
import { HeaderButton, LargeHeader, MIcon, PillButton, ProjectMark, StatePill, StatusLine, TOUCH } from "./kit";
import { createLoadPhase, SkeletonRows } from "../loadState";
import { topLevelThreads } from "../../data/thread-tree";
import { measured } from "../measure";
import { touch } from "./touch";
import {
  type SidebarStatusFilter, STATUS_FILTER_LABEL, taskDisplayTitle, type TaskStatus, threadTicket,
} from "../../data/sidebar-tasks";
import { filterThreads, machineStatus, noFilter, type ThreadFilter, threadSections, waitingBadge, waitingDetail } from "./threadListModel";
import { machineName } from "../../data/machine-name";
import { hasAccount } from "./settings/settingsModel";

type Section = "running" | "ended";

/** Keep the shell's approval sheet free to present incoming pairing requests. */
function FirstThread(props: { env: MobileEnv }) {
  const { store, picker, nav, settingsAccount } = props.env;
  const guide = computed(() => {
    if (store.connection() !== "connected" || store.discoveryPending()) return null;
    const machines = store.machines();
    if (!machines.length) return {
      title: "连接你的电脑",
      detail: "在电脑上打开 Bosun，前往「设置 › 账号与设备」登录同一账号。收到加入请求时，核对两台设备上的数字后再批准。",
      account: hasAccount(settingsAccount),
    };
    if (!picker || !store.canStartThread()) return null;
    const online = machines.filter(m => m.online && !m.presenceUnknown);
    if (!online.length) return null;
    const ready = online.some(m => {
      const runtimes = installedRuntimes(m);
      if (!runtimes.length) return false;
      return picker.projects().some(p => p.machineId === m.id && p.runtimes.some(r => runtimes.includes(r))) ||
        (picker.canAddDiscovered && picker.discovered().some(p => p.machineId === m.id)) ||
        (picker.scratchOffered() && advertisesScratch(m));
    });
    if (ready) return {
      title: "还没有线程",
      detail: "从手机发起任务，交给电脑运行。你可以在这里查看进度、回复消息和审批请求。",
      start: true,
    };
    if (!picker.loaded() || online.some(m => !m.runtimes)) return null;
    return {
      title: "还没有线程",
      detail: online.some(m => installedRuntimes(m).length)
        ? "在电脑上打开 Bosun，添加一个项目供手机使用。"
        : "在电脑上打开 Bosun 的「设置 › 运行时」，启用并登录一个 Agent。",
    };
  });
  return (
    <If when={guide()} else={<Text testID="thread-list-empty" class="py-10 text-center text-[15px] text-description">没有线程</Text>}>
      {hint => (
        <View testID="thread-list-empty" class="items-center gap-2 px-4 py-12">
          <Icon name="laptop" size={24} color={token("description")} />
          <Text role="header" class="text-center text-base font-medium leading-6 text-title">{hint().title}</Text>
          <Text class="max-w-[400px] text-center text-sm leading-5 text-description">{hint().detail}</Text>
          <If when={hint().account}>
            <View class="pt-2"><PillButton testID="first-thread-account" label="查看账号与设备" onPress={() => nav.push({ kind: "settings", page: "account" })} /></View>
          </If>
          <If when={hint().start}>
            <View class="pt-2"><PillButton testID="first-thread-start" variant="primary" label="新建线程" onPress={() => nav.push({ kind: "new" })} /></View>
          </If>
        </View>
      )}
    </If>
  );
}

export function ThreadList(props: { env: MobileEnv }) {
  const { env } = props;
  const { store, nav, now, picker } = env;
  const filter = signal<ThreadFilter>(noFilter);
  const searching = signal(false);
  const picking = signal<"machine" | "project" | "status" | null>(null);
  const folded = signal<ReadonlySet<Section>>(new Set());
  const machineLabel = (id: string) => store.machineLabel(id);
  const visible = computed(() => filterThreads(store.threads(), filter(), machineLabel, store.taskStatusOf));
  const sections = computed(() => threadSections(visible(), now(), store.taskStatusOf));
  const status = computed(() => machineStatus(store.machines()));
  const offline = () => store.connection() === "offline";
  const listPhase = createLoadPhase(() => !store.threadsLoaded() && store.threadsLoading() && store.threads().length === 0);
  const toggle = (section: Section) => folded.update((set) => {
    const next = new Set(set);
    if (!next.delete(section)) next.add(section);
    return next;
  });
  const open = (t: ThreadSummary) => {
    void store.select(t.id);
    nav.push({ kind: "thread", id: t.id });
  };
  const projects = computed(() => [...new Set(topLevelThreads(store.threads().filter((t) => !t.archived && !t.relationshipHeader?.codexChild)).map((t) => t.location.project).filter(Boolean))].sort());
  const machineChoices = computed(() => [
    { id: null, label: "所有机器" },
    ...store.machines().map((m) => ({ id: m.id, label: m.name, detail: m.online ? "在线" : "离线" })),
  ]);
  const projectChoices = computed(() => [{ id: null, label: "所有项目" }, ...projects().map((name) => ({ id: name, label: name }))]);
  const statusChoices: readonly { id: SidebarStatusFilter | null; label: string }[] = [
    { id: null, label: "所有状态" },
    { id: "attention", label: STATUS_FILTER_LABEL.attention },
    { id: "running", label: STATUS_FILTER_LABEL.running },
    { id: "todo", label: STATUS_FILTER_LABEL.todo },
  ];
  const activeStatus = () => (filter().status && filter().status !== "all") ? filter().status! : null;
  const filtered = () => searching() || !!filter().query || !!filter().machineId || !!filter().project || !!activeStatus();
  const trailing = <>
    <HeaderButton icon="search" label="搜索" testID="thread-search" onPress={() => searching.update((on) => !on)} />
    {picker && <HeaderButton icon="compose" label="新线程" testID="new-thread" onPress={() => nav.push({ kind: "new" })} />}
  </>;
  const renderRow = (t: () => ThreadSummary) => <ThreadRow env={env} thread={t()} onPress={() => open(t())} />;
  return (
    <View testID="thread-list" class="min-h-0 flex-1">
      <LargeHeader title="线程"
        status={offline() ? <StatusLine testID="thread-list-offline" text="离线" dot="bg-fill-strong" />
          : status() ? <StatusLine testID="machine-status" text={status()!.text} dot={status()!.online ? "bg-success" : "bg-fill-strong"} /> : undefined}
        trailing={trailing} />
      <If when={searching()}>
        <View class="mx-5 flex-row items-center gap-1.5 rounded-[10px] bg-fill px-2.5">
          <View class="shrink-0"><Icon name="search" size={16} color={token("description")} /></View>
          <Input testID="thread-query" accessibilityLabel="搜索线程" placeholder="ticket、线程、分支或机器" autoFocus autoCorrect={false}
            class="h-11 min-w-0 flex-1 text-[17px] text-body" value={filter().query} onChange={({ value }) => filter.update((f) => ({ ...f, query: value }))} />
        </View>
      </If>
      <View class="min-w-0 flex-row items-center gap-2 px-5">
        <ThreadFilterPill testID="filter-machine" label={filter().machineId ? machineLabel(filter().machineId!) : "所有机器"} active={!!filter().machineId}
          keepWhole={!filter().machineId && (!!filter().project || !!activeStatus())}
          onPress={() => picking.set("machine")} />
        <ThreadFilterPill testID="filter-project" label={filter().project ?? "所有项目"} active={!!filter().project}
          keepWhole={!filter().project && (!!filter().machineId || !!activeStatus())}
          onPress={() => picking.set("project")} />
        <ThreadFilterPill testID="filter-status" label={activeStatus() ? STATUS_FILTER_LABEL[activeStatus()!] : "状态"} active={!!activeStatus()}
          keepWhole={!activeStatus()}
          onPress={() => picking.set("status")} />
      </View>
      <Scroll testID="thread-rows" keyboardShouldPersistTaps="handled" class="min-h-0 flex-1" contentClass="px-5 pb-6">
        <IncomingEntryRow env={env} testID="incoming-tasks-entry" />
        <Each of={sections().recent} key={(t) => t.id}>{renderRow}</Each>
        <If when={sections().running.length > 0}>
          <SectionHeader testID="section:running" label="运行中" count={sections().running.length} folded={folded().has("running")} onPress={() => toggle("running")} />
          <If when={!folded().has("running")}>
            <Each of={sections().running} key={(t) => t.id}>{renderRow}</Each>
          </If>
        </If>
        <If when={sections().ended.length > 0}>
          <SectionHeader testID="section:ended" label="已结束" folded={folded().has("ended")} onPress={() => toggle("ended")} />
          <If when={!folded().has("ended")}>
            <Each of={sections().ended} key={(t) => t.id}>{(t) => <EndedRow env={env} thread={t()} onPress={() => open(t())} />}</Each>
          </If>
        </If>
        <If when={listPhase() !== "idle"}>
          <SkeletonRows
            testID="thread-list-loading"
            rows={4}
            label="正在读取线程…"
            slow={listPhase() === "slow"}
            slowText="正在等待同步线程列表，已超过 10 秒…"
            class="py-4"
          />
        </If>
        <If when={store.threadsError() && store.threads().length === 0}>
          {(err) => (
            <View testID="thread-list-error" class="items-center gap-3 py-8">
              <Text class="text-center text-[15px] text-danger">{err()}</Text>
              <PillButton testID="thread-list-retry" label="重试" onPress={() => void store.load()} />
            </View>
          )}
        </If>
        <If when={visible().length === 0 && !store.threadsError() && (store.threadsLoaded() || !store.threadsLoading())}>
          <If when={store.threadsLoaded() && !store.threads().length && !filtered()} else={
            <Text testID="thread-list-empty" class="py-10 text-center text-[15px] text-description">
              {store.threads().length || filtered() ? "没有符合条件的线程" : "没有线程"}
            </Text>
          }>
            <FirstThread env={env} />
          </If>
        </If>
      </Scroll>
      <ChoiceSheet open={picking() !== null}
        title={picking() === "machine" ? "机器" : picking() === "project" ? "项目" : "状态"}
        choices={picking() === "machine" ? machineChoices() : picking() === "project" ? projectChoices() : statusChoices}
        selected={picking() === "machine" ? filter().machineId : picking() === "project" ? filter().project : activeStatus()}
        onSelect={(id) => filter.update((f) => picking() === "machine"
          ? { ...f, machineId: id }
          : picking() === "project"
          ? { ...f, project: id }
          : { ...f, status: (id as SidebarStatusFilter | null) ?? "all" })}
        onClose={() => picking.set(null)} />
    </View>
  );
}

function ThreadFilterPill(props: { label: string; onPress: () => void; testID: string; active: boolean; keepWhole?: boolean }) {
  const { testID, onPress } = props;
  return (
    <View ref={touch(testID)} role="button" testID={testID} accessibilityLabel={props.label} onPress={onPress}
      class="max-w-full justify-center" classList={{ "shrink-0": !!props.keepWhole, "min-w-[80px] shrink": !props.keepWhole }} style={{ minHeight: TOUCH, minWidth: props.keepWhole ? TOUCH : undefined }}>
      <View class="h-[34px] max-w-full flex-row items-center gap-1 rounded-full pl-3.5 pr-3"
        classList={{ "bg-fill": !props.active, "bg-primary": !!props.active }}>
        <Text class="min-w-0 shrink truncate text-[15px]" classList={{ "text-body": !props.active, "text-primary-foreground": !!props.active }}>{props.label}</Text>
        <View class="shrink-0"><Icon name="chevronDown" size={14} color={props.active ? token("primary-foreground") : token("subtitle")} /></View>
      </View>
    </View>
  );
}

function SectionHeader(props: { label: string; count?: number; folded: boolean; onPress: () => void; testID: string }) {
  const { testID, label, onPress } = props;
  return (
    <View ref={touch(testID)} role="button" testID={testID} accessibilityLabel={label} accessibilityState={{ expanded: !props.folded }}
      onPress={onPress} class="mt-2 flex-row items-center gap-3" style={{ height: TOUCH }}>
      <Text class="shrink-0 text-[15px] font-semibold text-subtitle">{label}</Text>
      <If when={props.count !== undefined}><Text class="shrink-0 text-[15px] text-description">{String(props.count)}</Text></If>
      <View class="h-px flex-1 bg-hairline" />
      <View class="shrink-0"><MIcon name={props.folded ? "chevronDown" : "chevronUp"} size={14} color={token("description")} /></View>
    </View>
  );
}

function ThreadRow(props: { env: MobileEnv; thread: ThreadSummary; onPress: () => void }) {
  const { store, now } = props.env;
  const { onPress } = props;
  const id = props.thread.id;
  const t = () => props.thread;
  const badge = () => waitingBadge(t());
  const ticket = () => threadTicket(t());
  const taskStatus = () => store.taskStatusOf(t());
  const machine = () => store.machine(t().location.machineId);
  return (
    <View ref={touch(`thread:${id}`)} role="button" testID={`thread:${id}`} accessibilityLabel={t().title} onPress={onPress}
      class="flex-row gap-3 border-b border-hairline py-3 active:bg-fill-weak" style={{ minHeight: TOUCH }}>
      <View class="shrink-0"><ProjectMark name={t().location.project || "无项目"} /></View>
      <View class="min-w-0 flex-1 gap-1">
        <View class="flex-row items-center gap-2">
          <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
            <If when={ticket()}>
              {(key) => (
                <View testID={`mobile-ticket:${id}`} class="max-w-[100px] shrink-0 rounded bg-fill px-1.5 py-0.5">
                  <Text class="truncate font-mono text-xs font-medium text-subtitle">{key()}</Text>
                </View>
              )}
            </If>
            <Text class="min-w-0 flex-1 truncate text-[17px] font-semibold leading-[22px] text-title">{taskDisplayTitle(t().title, ticket())}</Text>
          </View>
          <If when={badge()} else={<RowStatus thread={t()} taskStatus={taskStatus()} now={now()} />}>{(text) => <View class="shrink-0"><StatePill testID={`status:${id}`} text={text()} tone="warning" /></View>}</If>
        </View>
        <View class="flex-row items-center gap-2">
          <If when={badge()} else={
            <View ref={measured(`row:thread-machine-line:${id}`)} class="min-w-0 flex-1 flex-row items-center gap-1.5">
              <View class="shrink-0"><Icon name={machineIcon(machine())} size={14} color={token("description")} /></View>
              <Text ref={measured(`row:thread-machine:${id}`)} class="min-w-0 shrink truncate text-[15px] leading-5 text-description">{machineName(machine(), t().location.machineId)}</Text>
            </View>
          }>
            <Text class="min-w-0 flex-1 truncate text-[15px] leading-5 text-description">{waitingDetail(t())}</Text>
          </If>
          <View class="shrink-0"><RuntimeLogo runtime={t().location.runtime} size={16} label={t().location.runtime} /></View>
        </View>
      </View>
    </View>
  );
}

/** Right of the title when nothing waits: ✓ 完成 for a new result, 待验收 / 待做 for task states, 运行中 with a green dot, else the age. */
function RowStatus(props: { thread: ThreadSummary; taskStatus: TaskStatus; now: number }) {
  return (
    <>
      <If when={props.thread.badge === "new_result"}>
        <View class="shrink-0 flex-row items-center gap-1">
          <View class="shrink-0"><Icon name="check" size={13} color={token("description")} /></View>
          <Text class="text-[15px] text-description">完成</Text>
        </View>
      </If>
      <If when={props.thread.badge === "running" || (props.thread.badge === null && props.taskStatus === "running")}>
        <View class="shrink-0 flex-row items-center gap-1.5">
          <View class="shrink-0"><Dot color="bg-success" size={6} /></View>
          <Text class="text-[15px] text-subtitle">运行中</Text>
        </View>
      </If>
      <If when={props.thread.badge === null && props.taskStatus === "review"}>
        <Text class="shrink-0 text-[15px] text-info-fg">待验收</Text>
      </If>
      <If when={props.thread.badge === null && props.taskStatus === "todo"}>
        <Text class="shrink-0 text-[15px] text-description">待做</Text>
      </If>
      <If when={props.thread.badge === null && props.taskStatus !== "review" && props.taskStatus !== "todo" && props.taskStatus !== "running"}>
        <Text class="shrink-0 text-[15px] text-helper">{ageLabel(props.thread.updatedAt, props.now)}</Text>
      </If>
    </>
  );
}

function EndedRow(props: { env: MobileEnv; thread: ThreadSummary; onPress: () => void }) {
  const { now } = props.env;
  const { onPress } = props;
  const id = props.thread.id;
  const t = () => props.thread;
  const ticket = () => threadTicket(t());
  return (
    <View ref={touch(`thread:${id}`)} role="button" testID={`thread:${id}`} accessibilityLabel={t().title} onPress={onPress}
      class="flex-row items-center gap-3 active:bg-fill-weak" style={{ height: 48 }}>
      <View class="shrink-0"><ProjectMark name={t().location.project || "无项目"} muted /></View>
      <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
        <If when={ticket()}>
          {(key) => (
            <View testID={`mobile-ticket:${id}`} class="max-w-[100px] shrink-0 rounded bg-fill px-1.5 py-0.5">
              <Text class="truncate font-mono text-xs text-description">{key()}</Text>
            </View>
          )}
        </If>
        <Text class="min-w-0 flex-1 truncate text-[17px] text-subtitle">{taskDisplayTitle(t().title, ticket())}</Text>
      </View>
      <Text class="shrink-0 text-[15px] text-helper">{ageLabel(t().updatedAt, now())}</Text>
    </View>
  );
}
