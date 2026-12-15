// 状态与错误 (notice / error): a one-line note in the conversation; only actionable ones carry
// a button, and only while the app can do what it says (no dead controls): 取消排队 appears while
// the thread has queued messages to cancel.
import { Text, View } from "nsh";
import type { NoticeItem } from "../../data/types";
import type { Store } from "../../store";
import { Glyph } from "../glyphs";
import { Button, Icon, ink } from "../kit";
import { noticeIcon } from "./noticeIcon";
import { settledNoticeCopy } from "../../data/notice-codes";
import { forkCard } from "../../data/thread-fork";
import { ForkedCard, ForkUncertainCard } from "./ForkNotice";

const tone: Record<NoticeItem["tone"], { bg: string; ink: string }> = {
  danger: { bg: "bg-danger-bg", ink: ink.danger },
  warning: { bg: "bg-warning-bg", ink: ink.warningFg },
  neutral: { bg: "bg-fill-weak", ink: ink.subtitle },
  info: { bg: "bg-info-bg", ink: ink.infoFg },
};

function NoticeGlyph(props: { kind: NoticeItem["icon"]; color: string }) {
  const glyph = () => { const i = noticeIcon(props.kind); return "glyph" in i ? i.glyph : null; };
  const icon = () => { const i = noticeIcon(props.kind); return "icon" in i ? i.icon : null; };
  return (
    <>
      <If when={glyph()}>{(g) => <Glyph name={g()} size={16} color={props.color} />}</If>
      <If when={icon()}>{(n) => <Icon name={n()} size={16} color={props.color} />}</If>
    </>
  );
}

/** A notice that is progress, not trouble (`已请求停止`): one low-emphasis line in the 工作记录 line's type, no card and no fill.
 * Only a warning carries its small amber icon (the runtime-warning row's), so it is not mistaken for a tool run. */
function NoticeLine(props: { item: () => NoticeItem; phone?: boolean }) {
  return (
    <View testID={`notice-line:${props.item().id}`} class="min-w-0 flex-row items-center gap-1.5 self-start"
      classList={{ "min-h-8": !!props.phone, "min-h-6": !props.phone, "pl-[18px]": !props.phone && props.item().tone !== "warning" }}>
      <If when={props.item().tone === "warning"}><View class="shrink-0"><Icon name="alert" size={14} color={ink.warningFg} /></View></If>
      <Text class="min-w-0 shrink" classList={{ "text-[15px] text-subtitle": !!props.phone, "text-sm text-description": !props.phone }}>
        {props.item().title}
      </Text>
    </View>
  );
}

export function Notice(props: { item: () => NoticeItem; store: Store; phone?: boolean }) {
  // A fork notice gets its card only where this thread's header proves it; a settlement keeps its own text.
  const fork = () => forkCard(props.item().fork, props.store.forkOrigin());
  const forked = () => { const card = fork(); return card?.code === "thread_forked" ? card : undefined; };
  const uncertain = () => { const card = fork(); return card?.code === "fork_seed_uncertain" ? card : undefined; };
  const plain = () => (
    <If when={props.item().quiet} else={<NoticeCard item={props.item} store={props.store} />}>
      <NoticeLine item={props.item} phone={props.phone} />
    </If>
  );
  return (
    <If when={forked()} else={
      <If when={uncertain()} else={plain()}>
        {(card) => <ForkUncertainCard item={props.item} fork={card} store={props.store} phone={props.phone} />}
      </If>
    }>
      {(card) => <ForkedCard item={props.item} fork={card} store={props.store} phone={props.phone} />}
    </If>
  );
}

function NoticeCard(props: { item: () => NoticeItem; store: Store }) {
  const s = props.store;
  const t = () => tone[props.item().tone];
  const copy = () => settledNoticeCopy(props.item(), { activeRun: s.activeRun?.() ?? null, working: s.working() });
  // The queue belongs to the selected thread; a read-only view cannot change it.
  const action = () => {
    const a = props.item().action;
    return a && !s.readOnly() && s.queued().some(q => !q.taskResult) ? a : null;
  };
  const cancelQueued = async () => {
    // A subtask's result is not the user's to cancel; the writer refuses it.
    for (const q of s.queued()) if (!q.taskResult) await s.removeQueued(q.id);
  };
  return (
    <View testID={`notice:${props.item().id}`} class={`flex-row items-start gap-2.5 rounded-xl px-3.5 py-2.5 ${t().bg}`}>
      <View class="mt-0.5 shrink-0" classList={{ "animate-spin": props.item().icon === "spinner" }}>
        <NoticeGlyph kind={props.item().icon} color={t().ink} />
      </View>
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class="text-[13px] font-semibold leading-5 text-title">{copy().title}</Text>
        <If when={copy().body}>
          <Text class="text-[13px] leading-5 text-subtitle">{copy().body}</Text>
        </If>
      </View>
      <If when={action()}>
        {(a) => (
          <View class="shrink-0 self-center">
            <Button testID={`notice-action:${props.item().id}`} label={a().label} variant="tertiary" compact onPress={() => void cancelQueued()} />
          </View>
        )}
      </If>
    </View>
  );
}
