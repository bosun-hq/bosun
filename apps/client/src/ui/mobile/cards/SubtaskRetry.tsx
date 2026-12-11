// 重试 on the phone's subtask card (§8.8 "User retry"): the desktop card's control (../../SubtaskRetry) in the phone's 44pt pills,
// and its confirmation as a bottom sheet. Both read the same store entries (`store.subtaskRetry`, `store.taskRetryConfirmation`),
// so what is offered, what the confirmation says and what is signed cannot differ between the two.
import { signal, Text, View } from "nsh";
import { RETRY_PROGRESS, type SubtaskCardRef } from "../../../data/subtask-retry";
import { AWAITING_APPROVAL_NO_CARD, AWAITING_APPROVAL_OPEN } from "../../../data/native-profiles";
import type { ThreadId } from "../../../data/types";
import type { Store } from "../../../store";
import { imeComposing } from "../../ime";
import { PillButton } from "../kit";
import { Consequences, SheetFrame } from "../settings/parts";
import { Caption, CardButton } from "./kit";
import { SUBTASK_PROFILE_MEANING } from "../../../data/native-profiles";

export function MobileSubtaskRetry(props: { store: Store; parent: () => ThreadId | null; subtask: () => SubtaskCardRef }) {
  const s = props.store;
  const id = () => props.subtask().id;
  const control = () => { const parent = props.parent(); return parent ? s.subtaskRetry(parent, props.subtask()) : undefined; };
  const press = () => { const parent = props.parent(); return parent ? s.subtaskRetryPress(parent, props.subtask()) : undefined; };
  const held = () => press()?.phase === "busy" || press()?.phase === "applied";
  const shown = () => press()?.phase === "failed" && press()?.again === false ? undefined : control();
  const open = () => {
    const parent = props.parent();
    if (parent && !held()) s.requestSubtaskRetry(parent, props.subtask());
  };
  return (
    <>
      <If when={control() || press()}>
        <View class="gap-1.5">
          <If when={shown()}>
            {(c) => (
              <View class="flex-row items-center gap-3">
                <CardButton testID={`task-retry:${id()}`} label={held() ? RETRY_PROGRESS : c().label}
                  disabled={held() || c().disabled !== undefined} onPress={open} />
                <Text testID={`task-retry-count:${id()}`} class="text-[13px] text-description" style={{ fontVariant: ["tabular-nums"] }}>
                  {`已重试 ${c().count}`}
                </Text>
              </View>
            )}
          </If>
          <If when={!held() ? shown()?.disabled : undefined}>{(reason) => <Caption testID={`task-retry-wait:${id()}`}>{reason()}</Caption>}</If>
          <If when={press()?.phase === "failed" ? press()?.message : undefined}>
            {(message) => <Caption testID={`task-retry-error:${id()}`} tone="danger">{message()}</Caption>}
          </If>
        </View>
      </If>
    </>
  );
}

/** 查看审批 on the phone's card of a DSH subtask waiting for the person's approval of its execution profile. */
export function MobileSubtaskApprovalLink(props: {
  store: Store; parent: () => ThreadId | null;
  subtask: () => { id: string; task?: string | undefined; attempt?: string | undefined; awaitingApproval?: true | undefined };
}) {
  const missing = signal(false);
  const open = async () => {
    const parent = props.parent();
    const { task, attempt } = props.subtask();
    if (!parent || !task || !attempt) return;
    missing.set(!await props.store.openTaskApproval(parent, task, attempt));
  };
  return (
    <If when={props.subtask().awaitingApproval && props.parent()}>
      <View class="gap-1.5">
        <CardButton testID={`task-approval-open:${props.subtask().id}`} label={AWAITING_APPROVAL_OPEN} onPress={() => void open()} />
        <If when={missing()}><Caption testID={`task-approval-missing:${props.subtask().id}`}>{AWAITING_APPROVAL_NO_CARD}</Caption></If>
      </View>
    </If>
  );
}

export function MobileSubtaskRetrySheet(props: { store: Store }) {
  const s = props.store;
  const expanded = signal(false);
  const baseShown = signal(false);
  const close = () => s.taskRetryRequest.set(null);
  const confirm = () => { if (!imeComposing()) void s.confirmSubtaskRetry(); };
  const ready = () => { const current = s.taskRetryConfirmation(); return current?.kind === "ready" ? current.confirmation : undefined; };
  return (
    <SheetFrame open title={ready()?.title ?? "重试这个子任务？"} onClose={close} testID="subtask-retry-sheet">
      <If when={ready()} else={
        <View class="gap-3">
          <Text testID="subtask-retry-changed" class="text-[15px] leading-[22px] text-subtitle">
            任务已经变化（有了新的尝试、新的重试内容，或已经不能重试），这次什么都没有发出。看过卡片现在的内容再决定。
          </Text>
          <PillButton label="关闭" testID="subtask-retry-cancel" onPress={close} />
        </View>
      }>
        {(c) => (
          <View class="gap-3">
            <Consequences lines={c().lines} />
            <If when={c().base}>
              {(base) => (
                <View class="gap-1.5">
                  <CardButton testID="subtask-retry-base-expand" variant="plain" label={baseShown() ? "收起 ID" : "显示完整 ID"}
                    onPress={() => baseShown.update((open) => !open)} />
                  <If when={baseShown()}>
                    <View testID="subtask-retry-base" class="rounded-md bg-fill-weak p-2.5" selectable>
                      <Text class="text-[13px] leading-[18px] text-body">{base()}</Text>
                    </View>
                  </If>
                </View>
              )}
            </If>
            <If when={c().statement}>
              {(statement) => (
                <View testID="subtask-retry-profile" class="gap-1.5">
                  <Caption>{SUBTASK_PROFILE_MEANING}</Caption>
                  <Consequences lines={statement()} />
                </View>
              )}
            </If>
            <Each of={c().warnings}>{(line) => <Text class="text-[15px] leading-[22px] text-warning-fg">{line()}</Text>}</Each>
            <View class="gap-1.5">
              <Caption>{c().textLabel}</Caption>
              <View class="rounded-md bg-fill-weak p-2.5" selectable>
                <Text testID="subtask-retry-text" class="text-[13px] leading-[18px] text-body">{expanded() ? c().text : c().preview}</Text>
              </View>
              <If when={c().truncated}>
                <CardButton testID="subtask-retry-expand" variant="plain" label={expanded() ? "收起" : "展开全文"}
                  onPress={() => expanded.update((open) => !open)} />
              </If>
            </View>
            <View class="gap-2 pt-1">
              <PillButton label={c().confirm} testID="subtask-retry-confirm" variant="primary" onPress={confirm} />
              <PillButton label={c().cancel} testID="subtask-retry-cancel" onPress={close} />
            </View>
          </View>
        )}
      </If>
    </SheetFrame>
  );
}
