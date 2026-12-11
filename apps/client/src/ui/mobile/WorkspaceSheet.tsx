import { cleanup, effect, safeArea, Scroll, signal, Text, token, View, type ViewRef } from "nsh";
import { Sheet } from "nsh/base";
import type { ThreadSummary } from "../../data/types";
import {
  ACTION_LABEL, CLEAN_CONFIRM, cleanAtText, discardConfirmText, discardValidity, type WorkspaceChip,
} from "../../data/workspace-chip";
import { indexedSharers, SHARING_LIMITS, sharersLine } from "../../data/workspace-sharing";
import { SHOW_ATTACHED_LABEL } from "../../data/attach-workspace";
import type { Store } from "../../store";
import { Icon } from "../kit";
import { WorkspaceAccessRetry, chipOf, threadWorkspaceActions } from "../WorkspaceChip";
import { FilePanel } from "../FilePanel";
import { ChoiceRows, type Choice } from "./ChoiceSheet";
import { SheetHeader } from "./ThreadSheets";
import { StatePill, TOUCH } from "./kit";
import { ActionRow } from "./settings/parts";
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

export function ThreadFilesSheet(props: {
  store: Store;
  step: "files" | "workspace";
  onClose: () => void;
  onWorkspace: () => void;
  onBack?: () => void;
  onOpenThread: (id: string) => void;
}) {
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
  const files = () => props.step === "files";
  const title = () => files() ? "文件" : confirm()?.action === "clean_now" ? "立即清理工作树？" : discard() ? "丢弃工作树的改动？" : "工作区";
  const testID = () => files() ? "files-sheet" : confirm()?.action === "clean_now" ? "workspace-clean-sheet" : discard() ? "workspace-discard-sheet" : "workspace-sheet";
  const choices = (): Choice[] => [
    discard() ? {
      id: "confirm", label: validity()?.expired ? "等待机器刷新" : "丢弃", disabled: !!validity()?.expired,
      description: discardConfirmText(discard()!), note: validity()?.text,
    } : { id: "confirm", label: "立即清理", description: CLEAN_CONFIRM },
    { id: "cancel", label: "取消" },
  ];
  let heading: ViewRef | null = null;
  effect(() => { title(); heading?.focus?.(); });
  // UIKit needs one presentation across the files, workspace and confirmation steps.
  return (
    <Sheet open accessibilityLabel={title()} detents={["large"]} defaultDetent="large" closeOnSwipe
      popupClass="rounded-t-[20px] bg-background" backdropClass="bg-overlay"
      onOpenChange={(event) => { if (!event.open) props.onClose(); }}>
      <View testID={testID()} class="min-h-0 flex-1" style={{ paddingBottom: files() ? 0 : Math.max(safeArea().bottom, 20) }}>
        <SheetHeader title={title()} closeID={files() ? "files-close" : confirm() ? "choice-close" : "workspace-sheet:close"}
          headingRef={(view) => { heading = view; }}
          onBack={!files() && !confirm() ? props.onBack : undefined}
          onClose={confirm() ? actions.cancel : props.onClose} />
        <If when={files()}>
          <WorkspaceStrip store={s} onOpen={props.onWorkspace} />
          <Each of={s.selectedId() ? [s.selectedId()!] : []} key={(id) => id}>
            {(id) => <FilePanel store={s} thread={id()} path={() => s.mobileFilesRequest()?.path} line={() => s.mobileFilesRequest()?.line} />}
          </Each>
        </If>
        <If when={!files() && !confirm()}>
          <Scroll class="min-h-0 shrink" contentClass="gap-3 px-5 pb-1">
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
                  <WorkspaceAccessRetry store={s} />
                  <If when={c().ownerTitle}>{(title) => <Text testID="workspace-sheet-owner" class="text-[13px] leading-[18px] text-description">{`来自「${title()}」`}</Text>}</If>
                  <If when={c().note}>{(note) => <Text testID="workspace-sheet-note" class="text-[15px] leading-[22px] text-subtitle">{note()}</Text>}</If>
                  <If when={c().attachedThreads}>
                    {(ids) => (
                      <View class="gap-1">
                        <Text class="text-[13px] leading-[18px] text-description">{SHOW_ATTACHED_LABEL}</Text>
                        <Each of={ids()} key={(id) => id}>{(id) => (
                          <View ref={touch(`workspace-sheet-attached:${id()}`)} role="link" testID={`workspace-sheet-attached:${id()}`}
                            accessibilityLabel={`打开 ${s.threads().find(t => t.id === id())?.title ?? "未同步的线程"}`} onPress={() => props.onOpenThread(id())}
                            class="justify-center border-b border-hairline active:bg-fill-weak" style={{ minHeight: TOUCH }}>
                            <Text class="truncate text-[15px] text-title">{s.threads().find(t => t.id === id())?.title ?? "未同步的线程"}</Text>
                          </View>
                        )}</Each>
                      </View>
                    )}
                  </If>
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
          </Scroll>
        </If>
        <If when={!files() && !!confirm()}>
          <Scroll class="min-h-0 shrink px-5">
            <View class="mb-3 overflow-hidden rounded-2xl border border-hairline bg-surface">
              <ChoiceRows choices={choices()} card selected={null}
                onSelect={(id) => { if (id === "confirm") actions.confirm(now()); else actions.cancel(); }} />
            </View>
          </Scroll>
        </If>
      </View>
    </Sheet>
  );
}
