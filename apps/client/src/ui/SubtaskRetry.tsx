// 重试 on a subtask card and on its 任务 view row (§8.8 "User retry"), and the one confirmation it opens. The control exists only
// where `store.subtaskRetry` offers it (data/subtask-retry); a press opens the confirmation and nothing is signed until the person
// confirms there. The confirmation is mounted once for the window (`SubtaskRetryDialog`), so it outlives a card that scrolls away,
// and it says only what the validated offer says. After a confirmed retry the card changes when the writer's verified record does.
import { signal, Text, View } from "nsh";
import type { SubtaskCardRef } from "../data/subtask-retry";
import { RETRY_PROGRESS } from "../data/subtask-retry";
import { AWAITING_APPROVAL_NO_CARD, AWAITING_APPROVAL_OPEN } from "../data/native-profiles";
import type { ThreadId } from "../data/types";
import type { Store } from "../store";
import { imeComposing } from "./ime";
import { Button } from "./kit";
import { Bullets, Modal } from "./settings/AccountPage";
import { SUBTASK_PROFILE_MEANING } from "../data/native-profiles";

/** The 重试 pill with its `used/limit`, the one line that says why it waits, and what the last confirmed retry did. */
export function SubtaskRetryControl(props: {
  store: Store;
  /** The parent thread whose task card this is; null where the card takes no command. */
  parent: () => ThreadId | null;
  subtask: () => SubtaskCardRef;
  compact?: boolean;
}) {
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
    <If when={control() || press()}>
      <View class="gap-1">
        <If when={shown()}>
          {(c) => (
            <View class="flex-row items-center gap-2">
              <Button testID={`task-retry:${id()}`} label={held() ? RETRY_PROGRESS : c().label} variant="secondary" compact={props.compact}
                disabled={held() || c().disabled !== undefined} onPress={open} />
              <Text testID={`task-retry-count:${id()}`} class="text-xs text-description" style={{ fontVariant: ["tabular-nums"] }}>
                {`已重试 ${c().count}`}
              </Text>
            </View>
          )}
        </If>
        <If when={!held() ? shown()?.disabled : undefined}>
          {(reason) => <Text testID={`task-retry-wait:${id()}`} class="text-xs text-description">{reason()}</Text>}
        </If>
        <If when={press()?.phase === "failed" ? press()?.message : undefined}>
          {(message) => <Text testID={`task-retry-error:${id()}`} class="text-xs text-danger">{message()}</Text>}
        </If>
      </View>
    </If>
  );
}

/** 查看审批 on a DSH subtask that waits for the person's approval of its execution profile in its parent thread. */
export function SubtaskApprovalLink(props: {
  store: Store;
  parent: () => ThreadId | null;
  subtask: () => { id: string; task?: string | undefined; attempt?: string | undefined; awaitingApproval?: true | undefined };
  compact?: boolean;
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
      <View class="gap-1">
        <View class="flex-row">
          <Button testID={`task-approval-open:${props.subtask().id}`} label={AWAITING_APPROVAL_OPEN} variant="secondary" compact={props.compact}
            onPress={() => void open()} />
        </View>
        <If when={missing()}>
          <Text testID={`task-approval-missing:${props.subtask().id}`} class="text-xs text-description">{AWAITING_APPROVAL_NO_CARD}</Text>
        </If>
      </View>
    </If>
  );
}

/** The one retry confirmation of the window. */
export function SubtaskRetryDialog(props: { store: Store }) {
  const s = props.store;
  return <If when={s.taskRetryRequest()}>{(request) => <Each of={[JSON.stringify(request())]} key={(k) => k}>{() => <RetryDialog store={s} />}</Each>}</If>;
}

function RetryDialog(props: { store: Store }) {
  const s = props.store;
  const expanded = signal(false);
  const baseShown = signal(false);
  const close = () => s.taskRetryRequest.set(null);
  // The Return or click that ends an input method's composition is not a decision.
  const confirm = () => { if (!imeComposing()) void s.confirmSubtaskRetry(); };
  const view = () => s.taskRetryConfirmation();
  const ready = () => { const current = view(); return current?.kind === "ready" ? current.confirmation : undefined; };
  return (
    <Modal id="subtask-retry-dialog" title={ready()?.title ?? "重试这个子任务？"} close={close} height={720} constrainHeight>
      <If when={ready()} else={
        <View class="gap-3.5">
          <Text testID="subtask-retry-changed" class="text-sm leading-[22px] text-subtitle">
            任务已经变化（有了新的尝试、新的重试内容，或已经不能重试），这次什么都没有发出。看过卡片现在的内容再决定。
          </Text>
          <View class="mt-1.5 flex-row justify-end gap-2">
            <Button testID="subtask-retry-cancel" label="关闭" variant="tertiary" onPress={close} />
          </View>
        </View>
      }>
        {(c) => (
          <View class="gap-3.5">
            <Bullets lines={c().lines} />
            <If when={c().base}>
              {(base) => (
                <View class="gap-1.5">
                  <View class="flex-row">
                    <Button testID="subtask-retry-base-expand" label={baseShown() ? "收起 ID" : "显示完整 ID"} variant="tertiary" compact
                      onPress={() => baseShown.update((open) => !open)} />
                  </View>
                  <If when={baseShown()}>
                    <View class="rounded-lg bg-fill-weak px-3 py-2" selectable>
                      <Text testID="subtask-retry-base" class="text-[13px] leading-[19px] text-body">{base()}</Text>
                    </View>
                  </If>
                </View>
              )}
            </If>
            <If when={c().statement}>
              {(statement) => (
                <View testID="subtask-retry-profile" class="gap-1.5">
                  <Text class="text-xs font-medium leading-4 text-subtitle">{SUBTASK_PROFILE_MEANING}</Text>
                  <Bullets lines={statement()} />
                </View>
              )}
            </If>
            <View testID="subtask-retry-warnings" class="gap-1">
              <Each of={c().warnings}>{(line) => <Text class="text-sm leading-[22px] text-warning-fg">{line()}</Text>}</Each>
            </View>
            <View class="gap-1.5">
              <Text class="text-xs font-medium leading-4 text-subtitle">{c().textLabel}</Text>
              <View class="rounded-lg bg-fill-weak px-3 py-2" selectable>
                <Text testID="subtask-retry-text" class="text-[13px] leading-[19px] text-body">{expanded() ? c().text : c().preview}</Text>
              </View>
              <If when={c().truncated}>
                <View class="flex-row">
                  <Button testID="subtask-retry-expand" label={expanded() ? "收起" : "展开全文"} variant="tertiary" compact
                    onPress={() => expanded.update((open) => !open)} />
                </View>
              </If>
            </View>
            <View class="mt-1.5 flex-row justify-end gap-2">
              <Button testID="subtask-retry-cancel" label={c().cancel} variant="tertiary" onPress={close} />
              <Button testID="subtask-retry-confirm" label={c().confirm} variant="primary" onPress={confirm} />
            </View>
          </View>
        )}
      </If>
    </Modal>
  );
}
