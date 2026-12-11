// The cards of a fork's three notices (docs/protocol.md, Thread fork), drawn only where the thread's own verified header
// proves them (data/thread-fork `forkCard`); anywhere else the notice is the plain card of its text.
import { Text, View } from "nsh";
import { FORK_COPY, type ForkNotice as Fork } from "../../data/thread-fork";
import type { NoticeItem } from "../../data/types";
import type { Store } from "../../store";
import { Button } from "../kit";

type Props<K extends Fork["code"]> = { item: () => NoticeItem; fork: () => Extract<Fork, { code: K }>; store: Store; phone?: boolean };

export function ForkedCard(props: Props<"thread_forked">) {
  const header = () => props.store.forkHeader();
  return (
    <View testID={`fork-card:${props.item().id}`} class="gap-1 rounded-xl bg-fill-weak px-3.5 py-2.5">
      <View class="flex-row flex-wrap items-center gap-2">
        <Text class="min-w-0 shrink text-[13px] font-semibold leading-5 text-title">{header()?.title ?? props.item().title}</Text>
        <If when={header()}>{(shown) => <Text class="shrink-0 text-xs text-description">{shown().chip}</Text>}</If>
      </View>
      <Text class="text-[13px] leading-5 text-subtitle">原线程的对话保持完整，仍可查看。</Text>
      <If when={props.fork().changesNotCopied}><Text class="text-[13px] leading-5 text-warning-fg">{FORK_COPY.uncommitted}</Text></If>
      <If when={header()?.open}>
        {(open) => <View class="self-start"><Button testID="fork-origin" label="查看原消息" variant="tertiary" compact onPress={open()} /></View>}
      </If>
    </View>
  );
}

/** The person's one choice about an unprovable delivery, bound to the attempt the writer published. */
export function ForkUncertainCard(props: Props<"fork_seed_uncertain">) {
  const s = props.store;
  const attempt = () => props.fork().attempt;
  const settled = () => s.forkSettled().has(attempt());
  const press = () => s.forkSettling();
  const busy = () => press()?.attempt === attempt() && !!press()?.busy;
  const error = () => press()?.attempt === attempt() ? press()?.error : undefined;
  const settle = (choice: "resend" | "without") => void s.settleFork(props.fork().item, attempt(), choice);
  return (
    <View testID={`fork-uncertain:${props.item().id}`} class="gap-2 rounded-xl bg-warning-bg px-3.5 py-2.5">
      <Text class="text-[13px] font-semibold leading-5 text-title">{FORK_COPY.uncertain}</Text>
      <If when={!settled() && s.canSettleFork()}>
        <View class="gap-1">
          <View class="self-start"><Button testID="fork-resend" label={FORK_COPY.resend} disabled={busy()} onPress={() => settle("resend")} /></View>
          <Text class="text-xs leading-[18px] text-subtitle">{FORK_COPY.resendNote}</Text>
        </View>
        <View class="gap-1">
          <View class="self-start"><Button testID="fork-without" label={FORK_COPY.without} disabled={busy()} onPress={() => settle("without")} /></View>
          <Text class="text-xs leading-[18px] text-subtitle">{FORK_COPY.withoutNote}</Text>
        </View>
      </If>
      <If when={error()}>{(text) => <Text class="text-xs text-danger">{text()}</Text>}</If>
    </View>
  );
}
