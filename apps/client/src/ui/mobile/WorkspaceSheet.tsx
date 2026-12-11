// The phone's 工作区 sheet (Part A of the workspace design), opened from the strip at the top of the 文件 sheet: where the open
// thread works (its worktree, the checkout or a scratch directory), the item's state, deadline, size and blockers, the other
// synced threads in the same directory, and the actions as full-width rows. 立即清理 and 丢弃 confirm in a card sheet, shown
// in place of this one and returning to it with the answer.
import { cleanup, signal, Text, token, View } from "nsh";
import type { ThreadSummary } from "../../data/types";
import {
  ACTION_LABEL, CLEAN_CONFIRM, cleanAtText, discardConfirmText, discardValidity, type WorkspaceChip,
} from "../../data/workspace-chip";
import { indexedSharers, SHARING_LIMITS, sharersLine } from "../../data/workspace-sharing";
import type { Store } from "../../store";
import { Icon } from "../kit";
import { chipOf, threadWorkspaceActions } from "../WorkspaceChip";
import { ChoiceSheet } from "./ChoiceSheet";
import { StatePill, TOUCH } from "./kit";
import { ActionRow, SheetFrame } from "./settings/parts";
import { touch } from "./touch";

/** `⎇ bosun/thr_… · 新工作树 · 活跃`: the strip's text. */
export function stripText(chip: WorkspaceChip): string {
  return [chip.branch || "", chip.kindLabel, chip.stateLabel ?? ""].filter(Boolean).join(" · ");
}

/** The strip at the top of the 文件 sheet: one row that opens the 工作区 sheet. */
export function WorkspaceStrip(props: { store: Store; onOpen: () => void }) {
  const s = props.store;
  return (
    <If when={chipOf(s, s.summary())}>
      {(chip) => (
        <View ref={touch("workspace-strip")} role="button" testID="workspace-strip" accessibilityLabel={`工作区：${[stripText(chip()), sharersLine(chip().sharers)].filter(Boolean).join("，")}`}
          onPress={props.onOpen} class="mx-5 mb-2 flex-row items-center gap-2 rounded-xl bg-fill-weak px-3 active:bg-fill" style={{ minHeight: TOUCH }}>
          <View class="shrink-0"><Icon name="branch" size={14} color={token("subtitle")} /></View>
          <Text class="min-w-0 flex-1 truncate text-[15px] text-title">{stripText(chip())}</Text>
          <If when={chip().sharers > 0}><Text class="shrink-0 text-[13px] text-description">{`+${chip().sharers} 本机已同步`}</Text></If>
          <View class="shrink-0"><Icon name="chevronRight" size={14} color={token("helper")} /></View>
        </View>
      )}
    </If>
  );
}

export function WorkspaceSheet(props: { store: Store; open: boolean; onClose: () => void; onOpenThread: (id: string) => void }) {
  const s = props.store;
  const summary = (): ThreadSummary | null => s.summary();
  const actions = threadWorkspaceActions(s, summary);
  const now = signal(Date.now());
  const tick = setInterval(() => now.set(Date.now()), 1000);
  cleanup(() => clearInterval(tick));
  const chip = () => chipOf(s, summary(), now());
  const others = () => { const t = summary(); return t ? indexedSharers(t, s.workspaceSharing()) : []; };
  const confirm = () => actions.confirming();
  const discard = () => { const open = confirm(); return open?.action === "discard" ? open : null; };
  const validity = () => { const open = discard(); return open ? discardValidity(open.expiresAt, now()) : null; };
  return (
    <>
      <SheetFrame open={props.open && !confirm()} title="工作区" testID="workspace-sheet" onClose={props.onClose}>
        <If when={chip()} else={<Text class="text-[15px] text-description">这个线程没有可显示的工作区</Text>}>
          {(c) => (
            <View class="gap-3 pb-2">
              <View class="gap-1">
                <View class="flex-row items-center gap-2">
                  <View class="shrink-0"><Icon name="branch" size={16} color={token("subtitle")} /></View>
                  <Text class="min-w-0 flex-1 text-[17px] font-medium text-title">{c().branch || c().kindLabel}</Text>
                  <If when={c().stateLabel}>{(label) => <View class="shrink-0"><StatePill text={label()} tone={c().stateTone ?? "neutral"} /></View>}</If>
                </View>
                <Text testID="workspace-sheet-facts" class="text-[13px] leading-[18px] text-description">
                  {[c().kindLabel, c().baseCommit && `基于 ${c().baseCommit}`, cleanAtText(c(), now()), c().size && `占用 ${c().size}`,
                    c().pinned && "已固定"].filter(Boolean).join(" · ")}
                </Text>
              </View>
              <Each of={c().blockers}>{(blocker) => (
                <Text testID={`workspace-sheet-blocker:${blocker().code}`} class="text-[15px] leading-[22px] text-subtitle">{`${blocker().title}：${blocker().step}`}</Text>
              )}</Each>
              <If when={sharersLine(c().sharers)}>
                {(line) => (
                  <View class="gap-1">
                    <Text testID="workspace-sheet-sharers" class="text-[13px] leading-[18px] text-description">{line()}</Text>
                    <Text class="text-[13px] leading-[18px] text-helper">{SHARING_LIMITS}</Text>
                    <Each of={others()} key={(t) => t.id}>{(thread) => (
                      <View ref={touch(`workspace-sheet-sharer:${thread().id}`)} role="link" testID={`workspace-sheet-sharer:${thread().id}`}
                        accessibilityLabel={`打开 ${thread().title}`} onPress={() => props.onOpenThread(thread().id)}
                        class="flex-row items-center gap-2 border-b border-hairline active:bg-fill-weak" style={{ minHeight: TOUCH }}>
                        <Text class="min-w-0 flex-1 truncate text-[15px] text-title">{thread().title}</Text>
                        <Text class="shrink-0 text-[13px] text-description">{s.machineLabel(thread().location.machineId)}</Text>
                        <If when={thread().badge === "running" || thread().badge === "waiting_approval"}>
                          <View class="shrink-0"><StatePill text="运行中" tone="success" /></View>
                        </If>
                      </View>
                    )}</Each>
                  </View>
                )}
              </If>
              <If when={actions.available() && c().actions.length > 0}>
                <View>
                  <Each of={c().actions}>{(action) => (
                    <ActionRow testID={`workspace-sheet-action:${action()}`} label={ACTION_LABEL[action()]} danger={action() === "discard"}
                      onPress={() => { if (actions.busy() === null && !actions.checking()) actions.press(action()); }} />
                  )}</Each>
                </View>
              </If>
              <If when={actions.checking()}><Text testID="workspace-sheet-checking" class="text-[13px] text-description">正在确认结果…</Text></If>
              <If when={actions.message()}>
                {(m) => <Text testID="workspace-sheet-message" class={`text-[15px] leading-[22px] ${m().tone === "danger" ? "text-danger" : "text-description"}`}>{m().text}</Text>}
              </If>
            </View>
          )}
        </If>
      </SheetFrame>
      <ChoiceSheet variant="card" open={props.open && confirm()?.action === "clean_now"} title="立即清理工作树？" testID="workspace-clean-sheet" selected={null}
        choices={[{ id: "confirm", label: "立即清理", description: CLEAN_CONFIRM }, { id: "cancel", label: "取消" }]}
        onSelect={(id) => { if (id === "confirm") actions.confirm(); else actions.cancel(); }} onClose={actions.cancel} />
      <ChoiceSheet variant="card" open={props.open && !!discard()} title="丢弃工作树的改动？" testID="workspace-discard-sheet" selected={null}
        choices={[
          { id: "confirm", label: validity()?.expired ? "等待机器刷新" : "丢弃", disabled: !!validity()?.expired,
            description: discard() ? discardConfirmText(discard()!) : "", note: validity()?.text },
          { id: "cancel", label: "取消" },
        ]}
        onSelect={(id) => { if (id === "confirm") actions.confirm(now()); else actions.cancel(); }} onClose={actions.cancel} />
    </>
  );
}
