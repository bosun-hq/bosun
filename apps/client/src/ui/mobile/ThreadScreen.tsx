// Mobile-Thread: the conversation of one thread. A header (back, the title with the machine's presence line, 子任务 and 文件), the
// timeline, and the composer. Everything it shows is the store's: it selects the thread it is opened for and reads the same items,
// streaming text, queue and mode the desktop's thread view does.
import { effect, type ListRef, signal, Text, untracked, View } from "nsh";
import { isImported } from "../../data/t3";
import { projectLabel } from "../../projects/label";
import { threadDisplayTitle } from "../../data/threadTitle";
import { openPr } from "../PullRequests";
import { DraftRecovery, disabledThreadRuntime, DisabledRuntimeNotice } from "../Composer";
import { MediaLayer } from "../media/MediaLayer";
import { QuietRun } from "../QuietRun";
import { PreviewSources, ReferencePreview } from "../References";
import { ImportedHistoryBar, threadCrumb } from "../ThreadView";
import type { MobileEnv } from "./env";
import { HeaderButton, PillButton } from "./kit";
import { ApprovalReviewBar } from "../cards/ApprovalReviewModal";
import { createLoadPhase } from "../loadState";
import { MobileApprovalBatchBar } from "./cards/ApprovalBatchBar";
import { MobileComposer, QueuedRows } from "./MobileComposer";
import { MobileProfileLine } from "./ProfileSheet";
import { ForkLines } from "../ForkSheet";
import { coverWhile } from "./nav";
import { ThreadHeader } from "./ThreadHeader";
import { PullRequestSheet } from "./PullRequestSheet";
import { headerEdgeOffset, presence, threadBanner } from "./threadHeaderModel";
import { RelationshipsSheet, relationshipRows } from "./ThreadSheets";
import { ThreadFilesSheet } from "./WorkspaceSheet";
import { chipOf } from "../WorkspaceChip";
import { ThreadTimeline, TimelineNotices } from "./ThreadTimeline";
import { MissingWorktreeBar } from "../AttachWorkspace";

export function ThreadScreen(props: { env: MobileEnv; id: string }) {
  const { env, id } = props;
  const { store: s, nav, bottomInset } = env;
  const onBack = nav.pop;
  // The store shows one thread at a time: the page opened for a thread selects it, once, as it opens.
  untracked(() => { if (s.selectedId() !== id) void s.select(id); });
  let list: ListRef | undefined;
  // How far the timeline is scrolled: the header's bottom edge shows once content passes under it.
  const scrolled = signal(0);
  const sheet = signal<"relationships" | "files" | "pull-requests" | "workspace" | null>(null);
  // The page's own sheets cover the composer: its shortcuts must not send a draft nobody can see.
  coverWhile(nav, () => sheet() !== null);

  const summary = () => s.threads().find((thread) => thread.id === id);
  const open = () => s.selectedId() === id;
  const title = () => (open() ? threadCrumb(s).title : "") || threadDisplayTitle({ title: summary()?.title, id });
  const machine = () => {
    const mid = summary()?.location.machineId;
    return mid ? s.machine(mid) : null;
  };
  const line = () => {
    const location = summary()?.location;
    const chip = chipOf(s, summary());
    return location ? presence(machine(), location.machineId, projectLabel(location, s.registeredProjects()) || "无项目",
      chip && { branch: chip.branch, sharers: chip.sharers }) : null;
  };
  const banner = () => threadBanner({ connection: s.connection(), machine: machine(), readOnly: s.readOnly() });
  const reconnectPhase = createLoadPhase(() => banner()?.kind === "connecting");
  const canChangeMode = () => open() && !!s.modePicker()?.canChange;
  const hasChildren = () => open() && relationshipRows(s).length > 0;
  // The thread's tracked pull requests, where the source can read them from the machine: one opens its page, several list.
  const pullRequests = () => open() && s.loadedId() === id && s.source.githubPreviews ? s.details()?.pullRequests ?? [] : [];
  const showPullRequests = () => {
    const [only, ...rest] = pullRequests();
    if (only && !rest.length) openPr(s, only);
    else sheet.set("pull-requests");
  };
  const latest = () => list?.scrollToEnd({ animated: true });
  const closeSheet = () => sheet.set(null);
  const cards = {
    openThread: (tid: string) => { void s.select(tid); nav.push({ kind: "thread", id: tid }); },
    openIncomingTask: (item: Parameters<typeof s.focusIncomingTask>[0]) => { if (s.focusIncomingTask(item)) nav.push({ kind: "incoming" }); },
  };
  const trailing = <>
    <If when={hasChildren()}>
      <HeaderButton icon="branch" label="子任务" testID="thread-subtasks" onPress={() => sheet.set("relationships")} />
    </If>
    <If when={pullRequests().length > 0}>
      <HeaderButton icon="pullRequest" label="PR" testID="thread-prs" onPress={showPullRequests} />
    </If>
    <If when={s.canBrowseFiles()}>
      <HeaderButton icon="folder" label="文件" testID="thread-files" onPress={() => sheet.set("files")} />
    </If>
  </>;

  // A message or tool link asked to open a project file (optionally at a line): open the Files sheet directly there.
  effect(() => {
    const req = s.mobileFilesRequest();
    if (!req || !open() || !s.canBrowseFiles()) return;
    sheet.set("files");
  });

  // A card elsewhere in the app asked to show an item of this thread: scroll to it once the list is ready.
  effect(() => {
    const request = s.revealRequest();
    if (!request || s.selectedId() !== request.threadId || !s.settled()) return;
    const frame = requestAnimationFrame(() => {
      if (!list || s.revealRequest() !== request || s.selectedId() !== request.threadId || !s.settled()) return;
      s.reveal(request.itemId);
      s.revealRequest.set(null);
    });
    return () => cancelAnimationFrame(frame);
  });

  return (
    <View testID="thread-screen" class="relative min-h-0 flex-1">
      <ThreadHeader title={title()} presence={line()} scrollOffset={scrolled()} onBack={onBack} onTitle={canChangeMode() ? () => nav.present({ kind: "mode" }) : undefined}
        trailing={trailing} />
      <If when={banner()}>
        {(note) => (
          <View testID="thread-banner" class="flex-row items-center gap-3 px-5 py-1.5" style={{ minHeight: 36 }}>
            <Text class="min-w-0 flex-1 text-[13px] leading-[18px]" classList={{ "text-warning-fg": note().kind === "recovery", "text-description": note().kind !== "recovery" }}>
              {note().kind === "connecting" && reconnectPhase() === "slow" ? "正在等待中继重新连接，已超过 10 秒…" : note().text}
            </Text>
            <If when={note().kind === "recovery" && s.source.retryVerifiedHistory}>
              <View class="shrink-0">
                <PillButton testID="retry-verified-history" label="重新验证历史" onPress={() => void s.source.retryVerifiedHistory?.()} />
              </View>
            </If>
          </View>
        )}
      </If>
      <TimelineNotices store={s} />
      <ThreadTimeline store={s} nav={nav} cards={cards}
        onList={(ref) => { list = ref; }} onScrollOffset={(offset) => scrolled.set(headerEdgeOffset(offset))} />
      <PreviewSources store={s} />
      <ReferencePreview store={s} />
      <QuietRun store={s} phone />
      <ApprovalReviewBar store={s} mobile />
      <MobileApprovalBatchBar store={s} />
      <MobileProfileLine store={s} />
      <ForkLines store={s} phone />
      <If when={s.readOnly()} else={<If when={s.summary()?.attachment?.state === "missing"}
        else={<If when={!disabledThreadRuntime(s)} else={<DisabledRuntimeNotice store={s} />}><MobileComposer env={env} thread={id} onSent={latest} /></If>}>
        <View style={{ paddingBottom: Math.max(bottomInset(), 12) }}>
          <MissingWorktreeBar store={s} onNewThread={() => env.nav.push({ kind: "new" })} />
        </View>
      </If>}>
        <View testID="thread-readonly" class="pb-3" style={{ paddingBottom: Math.max(bottomInset(), 12) }}>
          <If when={s.queued().length > 0}>
            <View class="px-4 pt-1"><QueuedRows store={s} readOnly /></View>
          </If>
          <If when={s.unresolvedDrafts().length > 0}><DraftRecovery store={s} /></If>
          <If when={isImported(s.summary()) && s.settled()}>
            <ImportedHistoryBar store={s} onNewThread={() => env.nav.push({ kind: "new" })} />
          </If>
          <If when={s.readOnlyChild()}>
            <Text class="px-5 py-2 text-[13px] text-description">只读子会话 · 在原聊天的子任务卡片回复</Text>
          </If>
          <If when={!s.readOnlyChild() && !isImported(s.summary())}>
            <Text testID="readonly-note" class="px-5 py-2 text-[13px] text-description">只读 · 不能发送消息</Text>
          </If>
        </View>
      </If>
      <RelationshipsSheet store={s} open={sheet() === "relationships"} onClose={closeSheet} />
      <PullRequestSheet store={s} pullRequests={pullRequests()} open={sheet() === "pull-requests"} onClose={closeSheet} />
      <If when={sheet() === "files" || sheet() === "workspace"}>
        <ThreadFilesSheet store={s} step={sheet() === "files" ? "files" : "workspace"}
          onClose={() => { closeSheet(); s.clearMobileFilesRequest(); }}
          onWorkspace={() => { s.clearMobileFilesRequest(); sheet.set("workspace"); }}
          onBack={() => sheet.set("files")}
          onOpenThread={(tid) => { closeSheet(); cards.openThread(tid); }} />
      </If>
      <MediaLayer store={s} />
    </View>
  );
}
