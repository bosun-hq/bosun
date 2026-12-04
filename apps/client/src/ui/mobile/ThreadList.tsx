// Mobile-Home: the thread list. A large header with the machines' status line, search and compose, two filter
// pills, then the threads in three groups: what needs you and what is recent, 运行中, 已结束.
// It reads only the thread summaries; a row never shows message content.
import { computed, Scroll, signal, Text, token, View } from "nsh";
import { Input } from "nsh/base";
import type { ThreadSummary } from "../../data/types";
import { Dot, Icon, seriesColor } from "../kit";
import { ChoiceSheet } from "./ChoiceSheet";
import type { MobileEnv } from "./env";
import { ageLabel, machineIcon } from "./format";
import { IncomingEntryRow } from "./IncomingTasksScreen";
import { HeaderButton, LargeHeader, MIcon, PillButton, ProjectMark, StatePill, StatusLine, TOUCH } from "./kit";
import { createLoadPhase, SkeletonRows } from "../loadState";
import { topLevelThreads } from "../../data/thread-tree";
import { measured } from "../measure";
import { touch } from "./touch";
import { filterThreads, machineStatus, noFilter, type ThreadFilter, threadSections, waitingBadge, waitingDetail } from "./threadListModel";
import { machineName } from "../../data/machine-name";

type Section = "running" | "ended";

export function ThreadList(props: { env: MobileEnv }) {
  const { env } = props;
  const { store, nav, now, picker } = env;
  const filter = signal<ThreadFilter>(noFilter);
  const searching = signal(false);
  const picking = signal<"machine" | "project" | null>(null);
  const folded = signal<ReadonlySet<Section>>(new Set());
  const machineLabel = (id: string) => store.machineLabel(id);
  const visible = computed(() => filterThreads(store.threads(), filter(), machineLabel));
  const sections = computed(() => threadSections(visible(), now()));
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
          <Input testID="thread-query" accessibilityLabel="搜索线程" placeholder="线程、项目或机器" autoFocus autoCorrect={false}
            class="h-11 min-w-0 flex-1 text-[17px] text-body" value={filter().query} onChange={({ value }) => filter.update((f) => ({ ...f, query: value }))} />
        </View>
      </If>
      <View class="min-w-0 flex-row items-center gap-2 px-5">
        <ThreadFilterPill testID="filter-machine" label={filter().machineId ? machineLabel(filter().machineId!) : "所有机器"} active={!!filter().machineId}
          keepWhole={!filter().machineId && !!filter().project}
          onPress={() => picking.set("machine")} />
        <ThreadFilterPill testID="filter-project" label={filter().project ?? "所有项目"} active={!!filter().project}
          keepWhole={!filter().project && !!filter().machineId}
          onPress={() => picking.set("project")} />
      </View>
      <Scroll testID="thread-rows" class="min-h-0 flex-1" contentClass="px-5 pb-6">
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
          <Text testID="thread-list-empty" class="py-10 text-center text-[15px] text-description">
            {store.threads().length === 0 ? "没有线程" : "没有符合条件的线程"}
          </Text>
        </If>
      </Scroll>
      <ChoiceSheet open={picking() !== null}
        title={picking() === "machine" ? "机器" : "项目"}
        choices={picking() === "machine" ? machineChoices() : projectChoices()}
        selected={picking() === "machine" ? filter().machineId : filter().project}
        onSelect={(id) => filter.update((f) => picking() === "machine" ? { ...f, machineId: id } : { ...f, project: id })}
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
  const machine = () => store.machine(t().location.machineId);
  return (
    <View ref={touch(`thread:${id}`)} role="button" testID={`thread:${id}`} accessibilityLabel={t().title} onPress={onPress}
      class="flex-row gap-3 border-b border-hairline py-3 active:bg-fill-weak" style={{ minHeight: TOUCH }}>
      <View class="shrink-0"><ProjectMark name={t().location.project || "无项目"} /></View>
      <View class="min-w-0 flex-1 gap-1">
        <View class="flex-row items-center gap-2">
          <Text class="min-w-0 flex-1 truncate text-[17px] font-semibold leading-[22px] text-title">{t().title}</Text>
          <If when={badge()} else={<RowStatus thread={t()} now={now()} />}>{(text) => <View class="shrink-0"><StatePill testID={`status:${id}`} text={text()} tone="warning" /></View>}</If>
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
          <View class="shrink-0"><Dot color={seriesColor(t().location.runtime)} size={8} label={t().location.runtime} /></View>
        </View>
      </View>
    </View>
  );
}

/** Right of the title when nothing waits: ✓ 完成 for a new result, 运行中 with a green dot, else the age. */
function RowStatus(props: { thread: ThreadSummary; now: number }) {
  return (
    <>
      <If when={props.thread.badge === "new_result"}>
        <View class="shrink-0 flex-row items-center gap-1">
          <View class="shrink-0"><Icon name="check" size={13} color={token("description")} /></View>
          <Text class="text-[15px] text-description">完成</Text>
        </View>
      </If>
      <If when={props.thread.badge === "running"}>
        <View class="shrink-0 flex-row items-center gap-1.5">
          <View class="shrink-0"><Dot color="bg-success" size={6} /></View>
          <Text class="text-[15px] text-subtitle">运行中</Text>
        </View>
      </If>
      <If when={props.thread.badge === null}>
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
  return (
    <View ref={touch(`thread:${id}`)} role="button" testID={`thread:${id}`} accessibilityLabel={t().title} onPress={onPress}
      class="flex-row items-center gap-3 active:bg-fill-weak" style={{ height: 48 }}>
      <View class="shrink-0"><ProjectMark name={t().location.project || "无项目"} muted /></View>
      <Text class="min-w-0 flex-1 truncate text-[17px] text-subtitle">{t().title}</Text>
      <Text class="shrink-0 text-[15px] text-helper">{ageLabel(t().updatedAt, now())}</Text>
    </View>
  );
}
