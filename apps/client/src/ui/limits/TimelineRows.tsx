// B and C5 in the timeline: the amber one-line limit notice (details fold out), the divider the
// continued reply follows, a real failure in red for contrast, and paused subtasks of one
// (machine, account, window) merged into one group with bulk actions and the waiting footer.
import { Text, View } from "nsh";
import {
  clockText,
  limitNoticeLine,
  type LimitDividerItem,
  type LimitGroupItem,
  type LimitNoticeItem,
  type LimitTimelineItem,
  resetText,
  runtimeShort,
  type RunFailureItem,
  waitingText,
  windowLabel,
  windowShort,
} from "../../data/limits";
import type { SubtaskItem, TimelineItem } from "../../data/types";
import { targetParts } from "../../data/subtask-target";
import type { Store } from "../../store";
import { Badge } from "../kit";
import { RuntimeLogo } from "../RuntimeLogo";
import { ReassignTrigger } from "./Picker";
import { LimitIcon, limitInk, SmallButton } from "./parts";

const LIMIT_KINDS = new Set(["limit_notice", "limit_divider", "run_failure", "limit_group"]);

export const isLimitItem = (i: TimelineItem): i is LimitTimelineItem => LIMIT_KINDS.has(i.kind);

function as<K extends LimitTimelineItem["kind"]>(item: TimelineItem, kind: K) {
  return item.kind === kind ? (item as Extract<LimitTimelineItem, { kind: K }>) : null;
}

function DetailRow(props: { label: string; value: string; mono?: boolean }) {
  return (
    <View class="flex-row items-start gap-2">
      <Text class="w-[84px] text-[13px] text-description">{props.label}</Text>
      <Text class={props.mono ? "flex-1 select-text font-mono text-xs leading-5 text-subtitle" : "flex-1 text-[13px] text-body"}>{props.value}</Text>
    </View>
  );
}

function Notice(props: { item: () => LimitNoticeItem; store: Store }) {
  const s = props.store;
  const l = s.limits;
  const n = () => props.item();
  const account = () => l.account(n().failure.account);
  // The run that hit the limit ran on the runtime recorded where it began, not the thread's current one.
  const ran = () => account()?.runtime ?? s.runLabelOf(n().id).runtime ?? "运行时";
  const rt = () => runtimeShort(ran());
  const machineId = () => n().machineId ?? s.summary()?.location.machineId ?? "";
  const open = () => l.openNotices().has(n().id);
  const text = () => {
    const live = s.selectedId() ? l.snapshot().threads[s.selectedId()!] : undefined;
    return limitNoticeLine(n(), ran(), live, l.now());
  };
  const affected = () => {
    const a = l.affected(s.selectedId() ?? "", n().failure.account);
    const parts = [a.here > 0 ? `本线程 ${a.here} 个子任务` : "", a.others > 0 ? `其他线程 ${a.others} 个` : ""].filter(Boolean);
    return parts.join(" · ") || "只有这个线程";
  };
  return (
    <View class="gap-2">
      <View testID={`limit-notice:${n().id}`} class="flex-row items-center gap-2.5 rounded-[10px] bg-warning-bg px-3 py-2">
        <LimitIcon name="gauge" color={limitInk.warningFg} />
        <Text class="flex-1 text-[13px] text-subtitle">{text()}</Text>
        <View
          role="button"
          testID={`notice-details:${n().id}`}
          accessibilityLabel={open() ? "收起详情" : "详情"}
          accessibilityState={{ expanded: open() }}
          onPress={() => l.toggleNotice(n().id)}
          class="rounded px-1 hover:bg-fill-weak focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Text class="text-xs text-description">{open() ? "收起" : "详情"}</Text>
        </View>
      </View>
      <If when={open()}>
        <View testID={`notice-body:${n().id}`} class="gap-2 rounded-[14px] border border-hairline bg-surface px-4 py-3.5 shadow-xs">
          <If when={account()}>
            {(a) => <DetailRow label="账号" value={[rt(), a().label, a().plan].filter(Boolean).join(" · ")} />}
          </If>
          <DetailRow label="机器" value={s.machineLabel(machineId())} />
          <DetailRow
            label="哪个上限"
            value={`${windowLabel(n().failure.window)} · ${n().failure.resetAt === null ? "重置时间未知" : `${resetText(n().failure.resetAt, l.now())} 重置`}`}
          />
          <DetailRow label="同时受影响" value={affected()} />
          <If when={n().failure.raw}>{(raw) => <DetailRow label="原始信息" value={raw()} mono />}</If>
        </View>
      </If>
    </View>
  );
}

function Divider(props: { item: () => LimitDividerItem }) {
  return (
    <View testID={`limit-divider:${props.item().id}`} class="min-w-0 flex-row items-center gap-2.5">
      <View class="h-px min-w-4 flex-1 bg-hairline" />
      <Text class="min-w-0 shrink text-center text-xs leading-4 text-description">{`${clockText(props.item().at)} · ${props.item().text ?? "用量已重置，自动继续"}`}</Text>
      <View class="h-px min-w-4 flex-1 bg-hairline" />
    </View>
  );
}

function Failure(props: { item: () => RunFailureItem }) {
  return (
    <View testID={`run-failure:${props.item().id}`} class="flex-row items-center gap-2.5 rounded-[10px] bg-danger-bg px-3 py-2">
      <LimitIcon name="errorCircle" color={limitInk.danger} />
      <Text class="flex-1 text-[13px] text-danger">{`${clockText(props.item().at)} 运行失败 · ${props.item().text}`}</Text>
      <If when={props.item().retried} else={<SmallButton label="重试" variant="surface" />}>
        <Text class="text-xs text-description">已重试</Text>
      </If>
    </View>
  );
}

function Group(props: { item: () => LimitGroupItem; store: Store; onShowDetails?: (() => void) | undefined }) {
  const s = props.store;
  const l = s.limits;
  const thread = () => s.selectedId() ?? "";
  const g = () => props.item();
  const members = () => g().members.map((id) => l.subtaskItem(id)).filter((i): i is SubtaskItem => !!i);
  const first = () => l.attempt(g().members[0]!);
  const account = () => l.account(first()?.account);
  const rt = () => runtimeShort(account()?.runtime ?? "");
  const machine = () => s.machine(members()[0]?.machineId ?? "")?.name ?? "";
  const scheduled = (id: string) => !!l.attempt(id)?.autoResume;
  const allScheduled = () => g().members.every(scheduled);
  const subtasks = () => s.summary()?.subtasks ?? [];
  const counts = () => waitingText(subtasks().map((i) => i.state));
  const live = () => subtasks().filter((i) => i.state === "running" || i.state === "paused");
  // 停止全部 sends each running or paused member its own card's signed stop or cancel, under that card's gate: a member whose
  // command could not be sent is left out, and the label then counts only the members it covers. A refusal shows on that card.
  const parent = () => (s.loadedId() !== null && s.loadedId() === s.selectedId() ? s.loadedId() : null);
  const stoppable = () => {
    const p = parent();
    return p ? live().flatMap((i) => s.limitCancel(p, i) ?? []) : [];
  };
  const stopLabel = () => (stoppable().length === live().length ? "停止全部" : `停止其中 ${stoppable().length} 个`);
  return (
    <View testID={`limit-group:${g().key}`} class="overflow-hidden rounded-[14px] border border-hairline bg-surface shadow-xs">
      <View class="flex-row flex-wrap items-center gap-2.5 border-b border-warning-border bg-warning-bg px-4 py-3">
        <LimitIcon name="gauge" color={limitInk.warningFg} />
        <Text class="flex-1 text-[13px] text-subtitle">
          <Text class="font-semibold text-title">{`${g().members.length} 个子任务因 ${rt()} 用量暂停`}</Text>
          {` · ${machine()} · ${resetText(first()?.resetAt ?? null, l.now())} 重置`}
        </Text>
        <If
          when={allScheduled()}
          else={<SmallButton testID="group-resume" label="全部重置后继续" variant="primary" onPress={() => void l.resumeAll(thread(), g().members)} />}
        >
          <SmallButton testID="group-unschedule" label="全部取消自动继续" variant="secondary" onPress={() => void l.resumeAll(thread(), g().members, false)} />
        </If>
        <ReassignTrigger
          store={s}
          thread={thread()}
          targets={g().members.map((id) => ({ attempt: id }))}
          anchor={`group:${g().key}`}
          label="全部改派到…"
          testID="group-reassign"
          small="ghost"
        />
        <If when={g().members.some((id) => s.paused.offerOf(thread(), id))}>
          <SmallButton testID="group-reassign-signed" label="全部改派到…" variant="ghost"
            onPress={() => s.paused.openReassign(thread(), g().members)} />
        </If>
      </View>
      <View class="px-2 py-1.5">
        <Each of={members()} key={(m) => m.id}>
          {(m) => (
            <View
              testID={`group-row:${m().id}`}
              class="min-h-8 flex-row items-center gap-2 rounded-lg px-2 py-1.5"
              classList={{ "bg-fill-weak": s.match()?.itemId === m().id }}
            >
              <RuntimeLogo runtime={targetParts(m().target).runtime} size={14} />
              <Text class="flex-1 truncate text-[13px] text-body">{m().title}</Text>
              <If when={parent() ? s.limitCancelRefusal(parent()!, m()) : undefined}>
                {(f) => <Text testID={`group-error:${m().id}`} class="text-xs text-danger">{f()}</Text>}
              </If>
              <If
                when={scheduled(m().id)}
                else={<Badge testID={`group-state:${m().id}`} text="已暂停" tone="warning" />}
              >
                <Badge testID={`group-state:${m().id}`} text={`${resetText(l.attempt(m().id)?.resetAt ?? null, l.now())} 继续`} tone="info" />
              </If>
              <Text class="w-[52px] text-right text-[13px] text-description">{clockText(l.attempt(m().id)?.since ?? 0)}</Text>
            </View>
          )}
        </Each>
      </View>
      <View testID="waiting-footer" class="flex-row flex-wrap items-center gap-2.5 border-t border-hairline px-4 py-2.5">
        <LimitIcon name="clock" size={14} />
        <Text class="flex-1 text-[13px] text-subtitle">
          {`等待 ${counts().total} 个子任务 · ${counts().running} 个运行中 · `}
          <Text class="text-warning-fg">{`${counts().paused} 个因用量暂停`}</Text>
        </Text>
        <If when={props.onShowDetails}>
          <View role="button" testID="waiting-details" accessibilityLabel="详情" onPress={props.onShowDetails} class="rounded px-1 hover:bg-fill-weak focus-visible:ring-2 focus-visible:ring-ring">
            <Text class="text-xs text-description">详情</Text>
          </View>
        </If>
        <If when={stoppable().length > 0}>
          <SmallButton testID="stop-all" label={stopLabel()} onPress={() => void Promise.all(stoppable().map((c) => c.press()))} />
        </If>
      </View>
    </View>
  );
}

/** The limit rows of a timeline row (nothing for other kinds). */
export function LimitRow(props: { item: () => TimelineItem; store: Store; onShowDetails?: (() => void) | undefined }) {
  return (
    <>
      <If when={as(props.item(), "limit_notice")}>{(n) => <Notice item={n} store={props.store} />}</If>
      <If when={as(props.item(), "limit_divider")}>{(d) => <Divider item={d} />}</If>
      <If when={as(props.item(), "run_failure")}>{(f) => <Failure item={f} />}</If>
      <If when={as(props.item(), "limit_group")}>{(g) => <Group item={g} store={props.store} onShowDetails={props.onShowDetails} />}</If>
    </>
  );
}
