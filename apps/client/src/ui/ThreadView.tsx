// Main area: a 48pt top bar merged with the window's title bar (hidden title bar, T3 style), the
// timeline and the composer. The timeline starts below the bar; nothing scrolls under it.
import { watchPending } from "./hold-anchor";
import { QueuedBubbles } from "./QueuedBubbles";
import { cleanup, effect, keymap, List, type ListRef, Scroll, signal, Text, untracked, View } from "nsh";
import { matchesTimelineItem } from "../data/limits";
import { runtimeDetails, runtimeHealth, runtimeNames, runtimePrivacy, runtimeQuota } from "../data/runtime-labels";
import { ChromeBar } from "./WindowChrome";
import { UsageBar } from "./usage/UsageBar";
export { WindowNav } from "./WindowChrome";
import { importedAt, importedTimeLabel, importLabels, importSource, isImported, type T3ImportReport } from "../data/t3";
import { skippedReasons } from "./settings/ImportPage";
import type { Store, View as Page } from "../store";
import { threadDisplayTitle } from "../data/threadTitle";
import { projectLabel } from "../projects/label";
import type { ApprovalItem, QuestionItem } from "../data/types";
import { ApprovalBatchBar } from "./cards/ApprovalBatchBar";
import { ApprovalReviewBar } from "./cards/ApprovalReviewModal";
import { pickOption, questionLocked, submitQuestion } from "./cards/QuestionCard";
import { Composer, DraftRecovery } from "./Composer";
import { ForkLines } from "./ForkSheet";
import { DetailsPanel } from "./DetailsPanel";
import { IncomingTasks } from "./IncomingTasks";
import { PromptNav } from "./PromptNav";
import { QuietRun } from "./QuietRun";
import { RunProgress } from "./RunProgress";

import { DETAILS_INSET, DETAILS_WIDTH, detailsMaxHeight } from "../data/detailsLayout";
export { DETAILS_WIDTH };
import { Badge, Button, Dot, Icon, ink, seriesColor } from "./kit";
import { createLoadPhase, SkeletonRows } from "./loadState";
import { measured } from "./measure";
import { ThreadFind } from "./Search";
import { hasThreadMenuActions, ThreadMenu } from "./ThreadMenu";
import { PreviewSources, ReferencePreview } from "./References";
import { TimelineRow } from "./Timeline";
import { bindShortcut } from "./shortcuts";
import { detailsHoldsEscape } from "../data/shortcuts";
import { useWaitingFocus } from "./waitingWalk";
import { CONTINUE_UNAVAILABLE_TEXT, CONTINUE_UNAVAILABLE_TITLE } from "../data/attach-workspace";
import { MissingWorktreeBar } from "./AttachWorkspace";

export const inspectorOpen = (store: Store) =>
  !isImported(store.summary()) && !store.diffReview() && store.split.detailsOpen();

/** The details popover: a floating card over the thread panel, as tall as its content up to the panel's
 * height. Esc closes it. While it overlays the content (the thread column cannot fit beside it, see
 * data/detailsLayout) the area above the composer is dimmed with the dialogs' overlay token and a press outside the
 * card closes it; the card stops above the composer dock, so the composer's controls stay visible and usable.
 * Beside the column nothing is behind it but the reserved margin, so there is no scrim. It is mounted inside the
 * box that holds the thread panel, so it sits 12pt from the panel's own top and right edge: with the right panel
 * docked it stays on the thread panel, and it stops above the panel's bottom edge (above the bottom terminal too,
 * which is a sibling below that box). `area` is the height of that box. The card is the outermost layer Esc closes: while
 * the find bar or ⌘K's overlay is open, Esc is theirs (Desktop.tsx) and the card keeps no binding. */
export function DetailsPopover(props: { store: Store; area: () => number }) {
  const s = props.store;
  const panelH = signal(0);
  const overlay = () => s.detailsCard.mode() === "overlay";
  effect(() => {
    if (!detailsHoldsEscape({ search: s.searchOpen(), find: s.findOpen() })) return;
    return bindShortcut("dismiss", s.detailsCard.hide);
  });
  const available = () => detailsMaxHeight({ area: props.area(), mode: s.detailsCard.mode(), composerDock: s.detailsCard.composerDock() });
  return (
    <>
      <If when={overlay()}>
        {/* The card is on top of this; two pieces so that a press has somewhere to land beside it. */}
        <View class="absolute inset-x-0 top-0 flex-row overflow-hidden rounded-t-[24px]" style={{ bottom: s.detailsCard.composerDock() }}>
          <View testID="details-scrim" role="button" accessibilityLabel="关闭线程详情" onPress={s.detailsCard.hide}
            class="flex-1 bg-overlay" />
          <View testID="details-scrim-side" role="button" accessibilityLabel="关闭线程详情" onPress={s.detailsCard.hide}
            class="bg-overlay" style={{ width: DETAILS_WIDTH + DETAILS_INSET }} />
        </View>
      </If>
      <View
        testID="details-column"
        ref={measured("details-column")}
        class="absolute right-3 top-3 overflow-hidden rounded-2xl border border-hairline bg-surface shadow-md"
        style={{
          width: DETAILS_WIDTH,
          height: Math.min(panelH(), available()),
        }}
      >
        <DetailsPanel store={s} onContentHeight={(h) => panelH.set(h)} />
      </View>
    </>
  );
}

const pageTitle: Record<Page, string> = {
  thread: "", import: "导入 T3 历史", usage: "用量", machines: "机器与设备", tasks: "任务", new: "新线程",
};

/** The breadcrumb of the open thread: its project and its title. A thread that is still being
 * created, or has no title yet, is named by its first message, else the placeholder; an id is never
 * shown. Both are empty for a thread that has not loaded at all. */
export function threadCrumb(s: Store): { project: string | null; title: string } {
  const summary = s.summary();
  if (!summary) return { project: null, title: "" };
  return {
    project: projectLabel(summary.location, s.registeredProjects()) || "无项目",
    // The store's summary already names an untitled thread by its first prompt.
    title: threadDisplayTitle({ title: summary.title, id: summary.id, firstPrompt: s.firstMessage()?.text }),
  };
}

/** The breadcrumb: `项目 / 线程` on a thread, `项目 / 新线程` on the home page (无项目 until one is
 * chosen), the page's own name elsewhere. Nothing shows for a thread that has not loaded yet. */
export function TopBar(props: { store: Store; project?: () => string | null }) {
  const s = props.store;
  const crumb = () => s.screen() === "thread" ? threadCrumb(s).project : s.screen() === "new" ? props.project?.() ?? "无项目" : null;
  const title = () => s.screen() === "thread" ? threadCrumb(s).title : pageTitle[s.screen()];
  const titleMenuSummary = () => {
    if (s.screen() !== "thread" || s.firstMessage()) return null;
    const summary = s.summary();
    return summary && hasThreadMenuActions(s, summary.id, !!summary.archived) ? summary : null;
  };
  return <If when={s.screen() === "usage"} else={<ChromeBar store={s}>
    <If when={crumb()}>{(name) => <>
      <Icon name="folder" size={14} />
      <Text testID="breadcrumb-project" class="shrink truncate text-sm text-description">{name()}</Text>
      <Text class="text-sm text-helper">/</Text>
    </>}</If>
    <If
      when={titleMenuSummary()}
      else={
        <Text testID={s.screen() === "thread" ? "thread-title" : "page-title"} class="shrink truncate text-sm font-semibold text-title">
          {title()}
        </Text>
      }
    >
      {(summary) => (
        <ThreadMenu
          store={s}
          id={summary().id}
          archived={!!summary().archived}
          name={title() || "线程"}
          variant="title"
          idPrefix="thread-title-menu"
        />
      )}
    </If>
  </ChromeBar>}><UsageBar store={s} /></If>;
}

export function TimelineViewport(props: {
  store: Store;
  setRef: (ref: ListRef | undefined) => void;
  onLayout: () => void;
  secondary?: boolean;
  covered?: () => boolean;
  nativeApprovals?: { parent: Store; card: string } | undefined;
}) {
  const s = props.store;
  // "下一个等你处理的事项" asked for this thread's waiting card: scroll to it and focus it.
  useWaitingFocus(s);
  const items = () => {
    const approvals = props.nativeApprovals;
    return approvals
      ? [...s.displayItems(), ...approvals.parent.subagentItems(approvals.card).filter(item => item.kind === "approval")]
      : s.displayItems();
  };
  const rowStore = (item: ReturnType<typeof s.displayItems>[number]) =>
    props.nativeApprovals && item.kind === "approval" && item.subagent === props.nativeApprovals.card
      ? props.nativeApprovals.parent
      : s;
  let list: ListRef | undefined;
  // A pending approval card in view stays where it is when rows above it change without anyone pressing (ui/hold-anchor.ts).
  watchPending(s);
  const matchIndex = () => {
    const hit = s.match();
    return hit ? s.displayItems().findIndex((item) => matchesTimelineItem(item, hit.itemId)) : -1;
  };
  const initialIndex = untracked(matchIndex);
  effect(() => {
    if (!s.match()) return;
    // Paging can change the projected indexes before the List has measured the rows.
    const frame = requestAnimationFrame(() => {
      const index = matchIndex();
      if (index >= 0) list?.scrollToIndex({ index, animated: false, viewPosition: 0.5 });
    });
    return () => cancelAnimationFrame(frame);
  });

  return (
    <List
      ref={(r) => { list = r; props.setRef(r); }}
      testID={props.secondary ? "split-timeline" : "timeline"}
      onLayout={props.onLayout}
      each={items()}
      footer={() => <QueuedBubbles store={s} />}
      keyExtractor={(item) => item.id}
      estimatedItemSize={props.secondary ? 110 : 120}
      alignment={props.secondary ? "top" : "bottom"}
      initialScrollAtEnd={initialIndex < 0}
      initialScrollIndex={initialIndex < 0 ? undefined : initialIndex}
      maintainVisibleContentPosition={{ autoscrollToBottomThreshold: 40 }}
      onWheel={s.noteUserScroll}
      onScroll={s.noteScroll}
      onScrollDragStart={s.noteUserScroll}
      onViewableItemsChange={({ viewableItems }) => {
        const indices = viewableItems.map((row) => row.index).filter((index): index is number => typeof index === "number");
        if (!indices.length) return;
        const first = Math.min(...indices);
        const last = Math.max(...indices);
        s.viewport.set({ first, last });
        if (s.paging() || s.timelineError()) return;
        if (s.hasOlder() && first < 6) void s.page("older");
        else if (s.hasNewer() && last >= s.displayItems().length - 6) void s.page("newer");
      }}
      style={{ flex: 1 }}
      contentStyle={{
        paddingTop: props.secondary ? 10 : 16,
        paddingBottom: props.secondary ? 8 : 12,
      }}
    >
      {(item) => <TimelineRow item={item} store={rowStore(item())} compact={props.secondary} covered={props.covered} />}
    </List>
  );
}

export function TimelinePaging(props: { store: Store; latest: () => void }) {
  const s = props.store;
  return (
    <If when={s.hasOlder() || s.hasNewer()}>
      <View class="flex-row justify-center gap-2 pb-1">
        <If when={s.hasOlder()}>
          <Button testID="load-older" label="更早的消息" compact disabled={s.paging()} onPress={() => void s.page("older")} />
        </If>
        <If when={s.hasNewer()}>
          <Button testID="load-newer" label="更新的消息" compact disabled={s.paging()} onPress={() => void s.page("newer")} />
          <Button testID="jump-latest" label="回到最新消息" compact onPress={props.latest} />
        </If>
      </View>
    </If>
  );
}

/** `right` is the store of the subtask tab beside the thread: its approvals join the batch bar. */
export function ThreadView(props: { store: Store; right?: Store; splitDocked?: boolean; reserve?: number; composerCovered?: () => boolean; timelineCovered?: () => boolean }) {
  const s = props.store;
  let list: ListRef | undefined;
  const height = signal(0);
  const width = signal(0);
  const openPhase = createLoadPhase(
    () => Boolean(s.selectedId() && s.loadedId() !== s.selectedId() && !s.timelineError() && !s.summary()?.historyUnavailable),
    () => s.selectedId(),
  );
  const revealRequestedItem = () => {
    const request = s.revealRequest();
    if (!request || s.selectedId() !== request.threadId || !s.settled()) return;
    requestAnimationFrame(() => {
      if (!list || s.revealRequest() !== request || s.selectedId() !== request.threadId || !s.settled()) return;
      s.reveal(request.itemId);
      s.revealRequest.set(null);
    });
  };
  effect(revealRequestedItem);
  // Number keys and ⏎ answer the newest waiting question while no text field has the focus.
  const question = () =>
    s.readOnly() ? undefined : s.items().findLast((i): i is QuestionItem => i.kind === "question" && i.state === "waiting" && !i.subagent);
  // An approval card that has the keyboard focus binds its own ⏎ S A ⌫ Esc (ApprovalCard); hover decides nothing. While
  // one is focused ⏎ goes to it, so this later-bound handler cannot send it to a question instead.
  const focusedApproval = () => s.readOnly() ? undefined : s.items().find((i): i is ApprovalItem =>
    i.kind === "approval" && i.state === "pending" && !i.subagent && s.card<boolean>(i.id, "focused", false));
  effect(() => {
    if (s.chatSettingsOpen()) return;
    const numberedOptions = Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => [String(n), () => {
      const q = question();
      if (q) pickOption(s, q, n);
    }]));
    return keymap.bind({
      ...numberedOptions,
      enter: () => {
        // A focused approval card has its own ⏎ (or a focused button of it presses itself): never a question's.
        if (focusedApproval()) return;
        const q = question();
        if (q && !questionLocked(q.id)) submitQuestion(s, q);
      },
    }, { when: "notEditing" });
  });
  const total = signal({ width: 0, height: 0 });
  // The composer dock's height bounds an overlaid details card; nothing is reserved while there is no dock.
  effect(() => { if (s.readOnly()) s.detailsCard.composerDock.set(0); });
  cleanup(() => s.detailsCard.composerDock.set(0));
  const latest = () => {
    if (s.hasNewer()) {
      const id = s.loadedId();
      if (id) void s.select(id);
    } else list?.scrollToEnd({ animated: true });
  };
  return (
    // `reserve` is the margin the open details card floats over: the thread column is centred in the rest (#603).
    <View class="relative flex-1" style={{ paddingRight: props.reserve ?? 0 }} onLayout={(e) => total.set(e.bounds.size)}>
      <If when={s.findOpen()}><ThreadFind store={s} /></If>
      <If when={s.metadataRecoveryRequired()}>
        <Text testID="metadata-recovery" class="px-6 py-2 text-sm text-warning-fg">
          此线程的元数据同步需要恢复。已验证的本地记录仍可查看。
        </Text>
      </If>
      <If when={s.timelineError()}>
        <View class="flex-row items-center gap-2 px-4 py-1">
          <Text class="text-sm text-body">{s.timelineError()}</Text>
          <If when={!s.loadedId() && s.selectedId()}>
            <Button label="重试" compact onPress={() => void s.select(s.selectedId()!)} />
          </If>
        </View>
      </If>
      <If when={s.summary()?.writerRevoked}>
        <Text testID="thread-writer-revoked" class="px-4 py-2 text-sm text-description">
          写入机器已移除。旧内容不会重新加密，已移除的设备仍保留它解密过的内容。
        </Text>
        <If when={s.summary()?.historyUnavailable}>
          <Text class="px-4 text-sm text-description">无法验证已缓存的历史。</Text>
        </If>
      </If>
      <View class="flex-1" onLayout={(e) => { height.set(e.bounds.size.height); width.set(e.bounds.size.width); }}>
        <If when={openPhase() !== "idle"}>
          <View class="w-full max-w-[808px] self-center px-6 py-4">
            <SkeletonRows
              testID="thread-loading"
              rows={3}
              label="正在读取对话…"
              slow={openPhase() === "slow"}
              slowText="正在等待同步线程记录，已超过 10 秒…"
            />
          </View>
        </If>
        <Each of={s.loadedId() && !s.summary()?.historyUnavailable ? [s.timelineKey()] : []} key={(key) => key}>
          {() => <TimelineViewport store={s} covered={props.timelineCovered} onLayout={revealRequestedItem} setRef={(ref) => {
            list = ref;
            s.timeline.ref = ref;
          }} />}
        </Each>
        <PromptNav store={s} list={() => list} height={height} width={width} />
      </View>
      <TimelinePaging store={s} latest={latest} />
      <View>
        <PreviewSources store={s} />
        <ReferencePreview store={s} />
      </View>
      <If when={s.readOnlyChild()}>
        <RunProgress store={s} />
        <QuietRun store={s} />
        <Text class="mx-4 py-2 text-xs text-description">只读子会话 · 在原聊天的子任务卡片回复</Text>
      </If>
      <If when={s.readOnly()} else={
        <View testID="composer-dock" ref={measured("composer-dock")} class="pb-4 pt-1" onLayout={(e) => s.detailsCard.composerDock.set(e.bounds.size.height)}>
          <RunProgress store={s} />
          <QuietRun store={s} />
          <ForkLines store={s} />
          <If when={s.summary()?.continuedFrom}>
            {(source) => (
              <View class="w-full max-w-[808px] flex-row items-center gap-2 self-center px-6 pb-2">
                <Badge testID="continued-from-import" tone="info" text={(() => {
                  const origin = importSource(s.threads().find((thread) => thread.id === source().threadId));
                  const label = origin ? importLabels[origin] : "导入";
                  return source().method === "native" ? `已续接 ${label} 原生会话` : `已从 ${label} 交接上下文`;
                })()} />
                <Button label="查看原始历史" variant="tertiary" compact onPress={() => void s.select(source().threadId)} />
              </View>
            )}
          </If>
          <ApprovalReviewBar store={s} right={props.right} compact={props.splitDocked && total().width < 450} />
          <ApprovalBatchBar store={s} right={props.right} compact={props.splitDocked && total().width < 450} />
          <If when={s.summary()?.attachment?.state === "missing"}
            else={<Composer store={s} compact={props.splitDocked && total().width < 450} onSent={latest} covered={props.composerCovered} />}>
            <MissingWorktreeBar store={s} />
          </If>
        </View>
      }>
        <If when={s.unresolvedDrafts().length > 0}><DraftRecovery store={s} /></If>
        <If when={isImported(s.summary()) && s.settled()}>
          <ImportedHistoryBar store={s} />
        </If>
      </If>
    </View>
  );
}

const continueMessages = {
  ambiguous: "这条历史包含多个原生会话，未指定要继续哪一个。",
  unbound: "这条历史没有可用的原生会话绑定。",
  "missing-cwd": "缺少原生会话的工作目录。",
  unsupported: "此运行时暂不支持续接。",
  "session-unavailable": "原机器上的原生会话已找不到，可用历史消息交接上下文。",
  offline: "暂时无法连接原机器，请在恢复连接后重试。",
  failed: "打开会话失败，请重试。",
};

/** The bar of an imported, read-only thread, where the composer would be: where it came from, when
 * it was originally active, and, only while continuing it is possible, how to continue. A source
 * without a continue command, a connection or origin machine that is down, or an unusable header
 * leaves just the mark. A failed attempt says why. */
export function ImportedHistoryBar(props: { store: Store; onNewThread?: () => void }) {
  const s = props.store;
  const source = () => importSource(s.summary());
  const at = () => importedAt(s.summary());
  const origin = () => s.summary()?.imported?.data.machine;
  const reason = () => {
    const b = s.resumeBinding();
    return b && "reason" in b ? b.reason : undefined;
  };
  const available = () => {
    const id = origin();
    return !s.source.readOnly && !!s.source.continueImportedThread && !!id &&
      s.source.canContinueImportedThread?.(s.summary()) !== false &&
      s.connection() === "connected" && !!s.machine(id)?.online;
  };
  const error = s.continueError;
  const handoff = () => {
    const last = error();
    return !!reason() || last?.reason === "session-unavailable" ||
      last?.method === "context" || (last?.method === "native" && last.reason === "failed" && last.definitive === true);
  };
  const lasting = () => s.continueUnavailable();
  /** 新建线程 (and 关联已有工作树) in the project this history belongs to, on its machine. */
  const startNew = (attach: boolean) => {
    const project = s.summary()?.location.projectId;
    const id = origin();
    if (project && id) s.startThreadIn(id, project, attach);
    props.onNewThread?.();
  };
  return (
    <View testID="imported-history" class="w-full max-w-[808px] self-center gap-2 px-6 pb-4">
      <If when={lasting()}>
        <View testID="continue-unavailable" class="gap-1 rounded-2xl border border-hairline bg-surface px-4 py-2">
          <Text class="text-sm font-medium text-subtitle">{CONTINUE_UNAVAILABLE_TITLE}</Text>
          <Text class="text-xs leading-5 text-description">{CONTINUE_UNAVAILABLE_TEXT}</Text>
          <View class="flex-row flex-wrap gap-2 pt-1">
            <Button testID="continue-new-thread" label="新建线程" compact variant="primary" onPress={() => startNew(false)} />
            <If when={s.machine(origin() ?? "")?.workspaceAttach}>
              <Button testID="continue-attach" label="关联已有工作树" compact variant="secondary" onPress={() => startNew(true)} />
            </If>
            <Button testID="continue-retry" label="重试" compact variant="tertiary" disabled={s.continueBusy() || !available()}
              onPress={() => void s.retryContinue()} />
          </View>
        </View>
      </If>
      <View class="min-h-[52px] flex-row flex-wrap items-center gap-2 rounded-2xl border border-hairline bg-surface px-4 py-2">
        <Badge testID="import-source" text={source() ? importLabels[source()!] : "导入的历史"} tone="muted" />
        <If when={at()}>
          {(time) => <Text testID="import-time" class="text-xs text-description">{importedTimeLabel(time(), "long")}</Text>}
        </If>
        <View class="flex-1" />
        <If when={s.continueBusy()}>
          <Text class="text-xs text-description">正在打开会话…</Text>
        </If>
        <If when={available() && source() !== null && !lasting()}>
          <If when={!reason()}>
            <Button testID="resume-import" variant="primary" compact label="继续这个会话" disabled={s.continueBusy()} onPress={() => void s.continueImported("native")} />
          </If>
          <If when={handoff()}>
            <Button testID="handoff-import" variant={reason() ? "primary" : "secondary"} compact label="用历史继续" disabled={s.continueBusy()} onPress={() => void s.continueImported("context")} />
          </If>
        </If>
      </View>
      <If when={lasting() ? null : error()}>
        {(last) => <Text testID="resume-error" class="px-1 text-[13px] text-description">{continueMessages[last().reason]}</Text>}
      </If>
    </View>
  );
}

function Page(props: { testID: string; title: string; lead: string; children?: import("nsh").JSX.Element }) {
  return (
    <Scroll testID={props.testID} class="flex-1" contentClass="items-center px-6 pb-6 pt-16">
      <View class="w-full max-w-[640px] gap-4 rounded-3xl border border-hairline bg-surface p-8 shadow-xs">
        <View class="gap-1">
          <Text class="text-2xl font-medium text-title">{props.title}</Text>
          <Text class="text-sm leading-[22px] text-description">{props.lead}</Text>
        </View>
        {props.children}
      </View>
    </Scroll>
  );
}

function ImportReport(props: { report: T3ImportReport; name: string }) {
  const r = () => props.report;
  return (
    <View class="gap-2 rounded-2xl border border-hairline p-4">
      <View class="flex-row items-center justify-between gap-2">
        <Text class="text-sm font-medium text-title">{props.name}</Text>
        <Badge text={`T3 数据结构 v${r().schemaVersion}`} tone="muted" />
      </View>
      <Text class="text-[13px] text-body">{`项目 ${r().projects.total} 个 · 新增 ${r().projects.new} · 更新 ${r().projects.changed}`}</Text>
      <Text class="text-[13px] text-body">{`线程 ${r().threads.total} 个 · 新增 ${r().threads.new} · 更新 ${r().threads.changed} · 未变更 ${r().threads.unchanged}`}</Text>
      <Text class="text-[13px] text-body">{`条目 ${r().items.mapped} / ${r().items.total} 个已导入`}</Text>
      <If when={r().threads.deletedSkipped > 0 || Object.keys(r().items.skipped).length > 0 || Object.keys(r().items.unknown).length > 0}>
        <View class="gap-1 border-t border-hairline pt-2">
          <Text class="text-xs font-medium text-subtitle">跳过的内容</Text>
          <If when={r().threads.deletedSkipped > 0}>
            <Text class="text-xs text-description">{`${r().threads.deletedSkipped} 个线程 · 已在 T3 删除`}</Text>
          </If>
          <Each of={Object.entries(r().items.skipped)} key={(entry) => entry[0]}>
            {(entry) => <Text class="text-xs text-description">{`${entry()[1]} 条 ${entry()[0]} · ${skippedReasons[entry()[0]] ?? "导入器跳过此类型"}`}</Text>}
          </Each>
          <Each of={Object.entries(r().items.unknown)} key={(entry) => entry[0]}>
            {(entry) => <Text class="text-xs text-description">{`${entry()[1]} 条 ${entry()[0]} · 导入器无法识别此类型`}</Text>}
          </Each>
        </View>
      </If>
    </View>
  );
}

export function ImportView(props: { store: Store }) {
  const s = props.store;
  return (
    <Page testID="import-view" title="导入 T3 历史" lead="在装有 T3 的机器上运行此命令，再回来查看导入结果。再次运行会处理新增或有变更的内容。">
      <View class="self-start rounded-lg bg-fill-weak px-3 py-2">
        <Text class="select-text font-mono text-xs text-body">bosun import t3</Text>
      </View>
      <If when={s.t3ReportState() !== "unavailable"}><View class="flex-row items-center justify-between gap-2">
        <Text class="text-sm font-medium text-title">导入结果</Text>
        <Button testID="refresh-t3-report" label="刷新" compact disabled={s.t3ReportState() === "loading"} onPress={() => void s.refreshT3Reports()} />
      </View></If>
      <If when={s.t3ReportState() === "loading"}>
        <Text class="text-sm text-description">正在读取导入结果…</Text>
      </If>
      <If when={s.t3ReportState() === "error"}>
        <Text class="text-sm text-warning-fg">无法读取导入结果，请刷新重试。</Text>
      </If>
      <If when={s.t3ReportState() === "ready" && s.t3Reports().length === 0}>
        <Text class="text-sm text-description">还没有导入结果。</Text>
      </If>
      <Each of={s.t3Reports()} key={(entry) => entry.machineId}>
        {(entry) => <ImportReport report={entry().report} name={s.machineLabel(entry().machineId)} />}
      </Each>
    </Page>
  );
}

export function MachinesView(props: { store: Store; onAddMachine?: () => void }) {
  const s = props.store;
  const count = (id: string) => s.threads().filter((t) => t.location.machineId === id).length;
  const now = signal(Date.now());
  effect(() => {
    const timer = setInterval(() => now.set(Date.now()), 30_000);
    return () => clearInterval(timer);
  });
  return (
    <Page
      testID="machines-view"
      title="机器与设备"
      lead={`${s.machines().length} 台机器，${s.machines().filter((m) => m.online).length} 台在线。线程跑在项目所在的机器上；离线机器的任务会在它上线后发送。`}
    >
      <If when={props.onAddMachine}>
        <View class="self-start">
          <Button testID="machines-add" label="添加机器" variant="primary" onPress={props.onAddMachine} />
        </View>
      </If>
      <If when={s.incomingTasks}>
        {(inbox) => <IncomingTasks store={s} inbox={inbox()} />}
      </If>
      <Each of={s.machines()} key={(m) => m.id}>
        {(m) => (
          <View class="border-b border-hairline">
            <View class="min-h-12 flex-row items-center gap-3">
              <Dot color={m().online ? "bg-success" : "bg-fill-strong"} size={8} />
              <View class="flex-1">
                <Text class="text-sm font-medium text-title">{m().name}</Text>
                <Text class="text-xs text-description">{`${m().os ? `${m().os} · ` : ""}${count(m().id)} 个线程`}</Text>
              </View>
              <Badge text={m().presenceUnknown ? "在线状态未知" :
                [m().online ? "在线" : "离线", m().lastSeen].filter(Boolean).join(" · ")} tone={m().online ? "success" : "muted"} />
            </View>
            <If when={m().runtimes !== undefined}>
              <View class="gap-2 pb-3 pl-5">
                <If when={m().runtimes?.length} else={
                  <Text class="text-xs text-description">
                    {m().runtimes === null ? "尚未收到运行时清单" : "未检测到已安装的运行时"}
                  </Text>
                }>
                  <Each of={m().runtimes ?? []} key={(runtime) => runtime.id}>
                    {(runtime) => (
                      <View class="gap-1">
                        <Text class="text-sm font-medium text-title">{runtimeNames[runtime().id]}</Text>
                        <Text class="text-xs text-description">{runtimeDetails(runtime())}</Text>
                        <Text class="text-xs text-description">{runtimeHealth(runtime())}</Text>
                        <Each of={runtimeQuota(runtime(), now())} key={(label) => label}>
                          {(label) => <Text class="text-xs text-description">{label()}</Text>}
                        </Each>
                        <Each of={runtimePrivacy(runtime())} key={(label) => label}>
                          {(label) => <Text class="text-xs text-description">{label()}</Text>}
                        </Each>
                      </View>
                    )}
                  </Each>
                </If>
              </View>
            </If>
          </View>
        )}
      </Each>
    </Page>
  );
}
