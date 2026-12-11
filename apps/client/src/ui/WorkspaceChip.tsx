// The open thread's workspace on the desktop (Part A of the workspace design): a chip in the composer's meta row
// (`⎇ bosun/thr_… · 新工作树` with its state, 📌, size and +N), a popover with the details and actions, the same block in the
// details panel, and the confirmations of 立即清理 and 丢弃…. Every action is the existing `workspace_action`, sent to the
// thread's writer, which owns the workspace.
import { cleanup, signal, Text, View } from "nsh";
import { Popover } from "nsh/base";
import type { WorkspaceView } from "@bosun/protocol";
import type { ThreadSummary } from "../data/types";
import {
  ACTION_LABEL, chipBadges, CLEAN_CONFIRM, cleanAtText, discardConfirmText, discardValidity, workspaceChip, type WorkspaceChip as Chip,
} from "../data/workspace-chip";
import { indexedSharers, SHARING_LIMITS, sharersLine } from "../data/workspace-sharing";
import { SHOW_ATTACHED_LABEL } from "../data/attach-workspace";
import type { Store } from "../store";
import { Badge, Button, Icon, ink } from "./kit";
import { DangerButton, Modal } from "./settings/AccountPage";
import { createWorkspaceActions, type WorkspaceActions, type WorkspaceConfirm } from "./workspaceActions";

const discardOf = (open: WorkspaceConfirm) => open.action === "discard" ? open : null;

/** The chip model of a summary, with its sharers from the store's index. */
export function chipOf(store: Store, summary: ThreadSummary | null | undefined, now = Date.now()): Chip | null {
  if (!summary) return null;
  return workspaceChip(summary, indexedSharers(summary, store.workspaceSharing()), now, summary.attachment && {
    owner: ownerOf(store, summary), unreachable: store.unreachableWorktree(summary.id),
  });
}

/** The thread that owns an attached thread's managed worktree, if this device knows it. */
function ownerOf(store: Store, summary: ThreadSummary): ThreadSummary | undefined {
  const owner = summary.attachment?.owner;
  return owner ? store.threads().find(thread => thread.id === owner && thread.location.machineId === summary.location.machineId) : undefined;
}

/** The actions of one thread's workspace: its writer and the item as the store has it now. */
export function threadWorkspaceActions(store: Store, summary: () => ThreadSummary | null | undefined): WorkspaceActions {
  return createWorkspaceActions(store, () => {
    const thread = summary();
    // An attached thread's pin and unpin go to the same writer, for the owner's workspace.
    const target = thread?.attachment ? ownerOf(store, thread) : thread;
    return thread && target ? { machineId: thread.location.machineId, item: target.workspace } : null;
  });
}

/** The composer's chip: opens the popover. Only for a thread with a known directory. */
export function WorkspaceChip(props: { store: Store }) {
  const s = props.store;
  const open = signal(false);
  const summary = () => s.summary();
  const chip = () => chipOf(s, summary());
  const actions = threadWorkspaceActions(s, summary);
  return (
    <If when={chip()}>
      {(c) => (
        <>
          <Popover open={open()} onOpenChange={({ open: next }) => { if (!actions.confirming()) open.set(next); }} placement="top" align="start"
            trigger={
              <View testID="workspace-chip" role="button" accessibilityLabel={[`工作区：${c().text}`, ...chipBadges(c()), sharersLine(c().sharers)].filter(Boolean).join("，")}
                tooltip={c().sharers > 0 ? SHARING_LIMITS : undefined}
                class="min-w-0 max-w-full shrink flex-row items-center gap-1.5 rounded-full px-1 hover:bg-fill-weak active:bg-fill">
                <View class="shrink-0"><Icon name="branch" size={13} color={ink.description} /></View>
                <Text class="min-w-0 shrink truncate text-xs text-description">{c().text}</Text>
                <Each of={chipBadges(c())}>{(badge) => (
                  <Text class={badge() === c().stateLabel && c().stateTone === "warning"
                    ? "shrink-0 text-xs text-warning-fg" : "shrink-0 text-xs text-helper"}>{badge()}</Text>
                )}</Each>
              </View>
            }
            popupClass="w-[320px] gap-2 rounded-2xl border border-hairline bg-popover p-3 shadow-lg">
            <WorkspaceDetails store={s} summary={summary} actions={actions} onOpenThread={() => open.set(false)} />
          </Popover>
          <WorkspaceAccessRetry store={s} />
          <WorkspaceConfirmDialogs actions={actions} />
        </>
      )}
    </If>
  );
}

/** Retry the root read without resending a message or opening a terminal. */
export function WorkspaceAccessRetry(props: { store: Store }) {
  const checking = signal(false);
  const retry = async () => {
    const thread = props.store.selectedId();
    if (!thread || checking()) return;
    checking.set(true);
    try {
      await props.store.source.listFiles(thread);
    } catch {
      // The access observer keeps the warning visible when the writer refuses again.
    } finally {
      checking.set(false);
    }
  };
  return (
    <If when={props.store.unreachableWorktree(props.store.selectedId() ?? "")}>
      <Button testID="workspace-retry" label="重试" compact variant="tertiary" disabled={checking()} onPress={retry} />
    </If>
  );
}

/** The details panel's block: the popover's content, without the popover. */
export function WorkspaceSection(props: { store: Store }) {
  const s = props.store;
  const summary = () => s.summary();
  const actions = threadWorkspaceActions(s, summary);
  return (
    <If when={!!chipOf(s, summary())}>
      <View testID="details-workspace" class="gap-1.5 pt-2">
        <WorkspaceDetails store={s} summary={summary} actions={actions} />
        <WorkspaceConfirmDialogs actions={actions} />
      </View>
    </If>
  );
}

/** Kind, branch, base, state, deadline, size, pinned, blockers, sharers and the actions. */
export function WorkspaceDetails(props: { store: Store; summary: () => ThreadSummary | null | undefined; actions: WorkspaceActions; onOpenThread?: () => void }) {
  const s = props.store;
  const now = signal(Date.now());
  const tick = setInterval(() => now.set(Date.now()), 30_000);
  cleanup(() => clearInterval(tick));
  const chip = () => chipOf(s, props.summary(), now());
  const others = () => { const t = props.summary(); return t ? indexedSharers(t, s.workspaceSharing()) : []; };
  return (
    <If when={chip()}>
      {(c) => (
        <View testID="workspace-details" class="gap-1.5">
          <View class="flex-row items-center gap-2">
            <View class="shrink-0"><Icon name="branch" size={14} color={ink.description} /></View>
            <Text class="min-w-0 flex-1 truncate text-sm font-medium text-title">{c().branch || c().kindLabel}</Text>
            <If when={c().stateLabel}>{(label) => <Badge testID="workspace-state" text={label()} tone={c().stateTone ?? "neutral"} />}</If>
          </View>
          <Text testID="workspace-facts" class="text-xs leading-5 text-description">
            {[c().kindLabel, c().baseCommit && `基于 ${c().baseCommit}`, cleanAtText(c(), now()), c().size && `占用 ${c().size}`,
              c().pinned && "已固定"].filter(Boolean).join(" · ")}
          </Text>
          <If when={c().ownerTitle}>{(title) => <Text testID="workspace-owner" class="text-xs leading-5 text-description">{`来自「${title()}」`}</Text>}</If>
          <If when={c().note}>{(note) => <Text testID="workspace-note" class="text-xs leading-5 text-subtitle">{note()}</Text>}</If>
          <If when={c().attachedThreads}>
            {(ids) => (
              <View class="gap-0.5">
                <Text testID="workspace-attached" class="text-xs leading-5 text-description">{SHOW_ATTACHED_LABEL}</Text>
                <Each of={ids()} key={(id) => id}>{(id) => (
                  <View testID={`workspace-attached:${id()}`} role="link" accessibilityLabel={`打开 ${s.threads().find(t => t.id === id())?.title ?? "未同步的线程"}`}
                    onPress={() => { props.onOpenThread?.(); void s.select(id()); }}
                    class="min-h-6 justify-center rounded-md px-1 hover:bg-fill-weak active:bg-fill">
                    <Text class="truncate text-xs text-title">{s.threads().find(t => t.id === id())?.title ?? "未同步的线程"}</Text>
                  </View>
                )}</Each>
              </View>
            )}
          </If>
          <Each of={c().blockers}>{(blocker) => (
            <View testID={`workspace-blocker:${blocker().code}`} class="flex-row items-start gap-2">
              <View class="mt-[3px] shrink-0"><Icon name="alert" size={12} color={ink.warningFg} /></View>
              <Text class="min-w-0 flex-1 text-xs leading-5 text-subtitle">{`${blocker().title}：${blocker().step}`}</Text>
            </View>
          )}</Each>
          <If when={sharersLine(c().sharers)}>
            {(line) => (
              <View class="gap-0.5">
                <Text testID="workspace-sharers" class="text-xs leading-5 text-description" tooltip={SHARING_LIMITS}>{line()}</Text>
                <Each of={others()} key={(t) => t.id}>{(thread) => (
                  <View testID={`workspace-sharer:${thread().id}`} role="link" accessibilityLabel={`打开 ${thread().title}`}
                    onPress={() => { props.onOpenThread?.(); void s.select(thread().id); }}
                    class="min-h-6 flex-row items-center gap-2 rounded-md px-1 hover:bg-fill-weak active:bg-fill">
                    <If when={thread().badge === "running" || thread().badge === "waiting_approval"}>
                      <View class="h-1.5 w-1.5 shrink-0 rounded-full bg-success" accessibilityLabel="运行中" />
                    </If>
                    <Text class="min-w-0 flex-1 truncate text-xs text-title">{thread().title}</Text>
                    <Text class="shrink-0 text-xs text-description">{s.machineLabel(thread().location.machineId)}</Text>
                  </View>
                )}</Each>
              </View>
            )}
          </If>
          <WorkspaceActionRow actions={props.actions} chip={c()} />
        </View>
      )}
    </If>
  );
}

function WorkspaceActionRow(props: { actions: WorkspaceActions; chip: Chip }) {
  const a = props.actions;
  return (
    <>
      <If when={a.available() && props.chip.actions.length > 0}>
        <View class="flex-row flex-wrap gap-1.5 pt-1">
          <Each of={props.chip.actions}>{(action) => (
            <Button testID={`workspace-action:${action()}`} label={ACTION_LABEL[action()]} compact
              variant={action() === "discard" ? "tertiary" : "secondary"} disabled={a.busy() !== null || a.checking()}
              onPress={() => a.press(action())} />
          )}</Each>
        </View>
      </If>
      <If when={a.checking()}><Text testID="workspace-checking" class="text-xs text-description">正在确认结果…</Text></If>
      <If when={a.message()}>
        {(m) => <Text testID="workspace-message" class={`text-xs leading-5 ${m().tone === "danger" ? "text-danger" : "text-description"}`}>{m().text}</Text>}
      </If>
    </>
  );
}

/** 立即清理 and 丢弃 ask first. A discard counts down its bind's validity and stops at 等待机器刷新. */
export function WorkspaceConfirmDialogs(props: { actions: WorkspaceActions }) {
  const a = props.actions;
  const now = signal(Date.now());
  const tick = setInterval(() => now.set(Date.now()), 1000);
  cleanup(() => clearInterval(tick));
  return (
    <If when={a.confirming()}>
      {(open) => (
        <If when={discardOf(open())} else={
          <Modal id="workspace-clean-confirm" title="立即清理工作树？" close={a.cancel} height={220}>
            <Text class="text-sm leading-[22px] text-body">{CLEAN_CONFIRM}</Text>
            <View class="mt-1.5 flex-row items-center justify-end gap-2">
              <Button testID="workspace-clean-cancel" label="取消" variant="tertiary" onPress={a.cancel} />
              <DangerButton id="workspace-clean-confirm-button" label="立即清理" onPress={() => a.confirm()} />
            </View>
          </Modal>
        }>
          {(discard) => {
            const validity = () => discardValidity(discard().expiresAt, now());
            return (
              <Modal id="workspace-discard-confirm" title="丢弃工作树的改动？" close={a.cancel} height={240}>
                <Text class="text-sm leading-[22px] text-body">{discardConfirmText(discard())}</Text>
                <Text testID="workspace-discard-validity" class="text-xs text-description">{validity().text}</Text>
                <View class="mt-1.5 flex-row items-center justify-end gap-2">
                  <Button testID="workspace-discard-cancel" label="取消" variant="tertiary" onPress={a.cancel} />
                  <DangerButton id="workspace-discard-confirm-button" label="丢弃" text={validity().expired ? "等待机器刷新" : "丢弃"}
                    busy={validity().expired} disabled={validity().expired} onPress={() => { if (!validity().expired) a.confirm(now()); }} />
                </View>
              </Modal>
            );
          }}
        </If>
      )}
    </If>
  );
}

/** Re-exported for the settings list, which builds rows from items it already has. */
export type { WorkspaceView };
