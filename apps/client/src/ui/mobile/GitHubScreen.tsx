// The iPhone's pull request and issue page (Desktop-PR-Issue in one column): the page a PR or issue reference of a thread pushes. It opens
// the thread machine's GitHub preview (#671) and says what it has: skeletons while the first read runs, the content, an offline snapshot
// with its age, or why nothing could be read. Merging is the desktop's signed squash command, behind the same confirmation, and appears
// only where this thread tracks the PR and the client can sign it. Nothing here is a second data path: the page reads the panel.
import { segmentGlide, segmentLabel } from "../segments";
import type { GitHubTarget } from "@bosun/protocol";
import { cleanup, Clipboard, computed, openUrl, Scroll, signal, Text, token, View } from "nsh";
import { githubUrl } from "../../data/pull-requests";
import { Dot, Icon, Spinner } from "../kit";
import { measured } from "../measure";
import { confirmSquashMerge } from "../PullRequests";
import type { MobileEnv } from "./env";
import {
  agoLabel, checkSummary, clockLabel, failedNote, failureFacts, prViews, staleNote, stateFacts, type PrView,
} from "./githubModel";
import { createGitHubPanel } from "./githubPanel";
import {
  Avatar, ChecksSection, CommentsSection, Description, DiffView, FilesSection, ReviewsSection, TimelineSection,
} from "./GitHubSections";
import { HeaderButton, NavHeader, PillButton, StatePill, TOUCH } from "./kit";
import { touch } from "./touch";

function Note(props: { text: string; tone: "warning" | "danger"; inset?: boolean; action?: { label: string; onPress: () => void; testID: string }; testID: string }) {
  const danger = () => props.tone === "danger";
  return (
    <View ref={measured(`row:${props.testID}`)} testID={props.testID} class="flex-row items-center gap-2.5 rounded-xl border px-3.5 py-1.5"
      classList={{ "mx-5": !!props.inset, "border-warning-border bg-warning-bg": !danger(), "border-danger-border bg-danger-bg": danger() }}>
      <View class="shrink-0"><Icon name="alert" size={16} color={token(danger() ? "danger" : "warning-fg")} /></View>
      <Text class="min-w-0 flex-1 py-1 text-[13px] leading-5" classList={{ "text-warning-fg": !danger(), "text-danger": danger() }}>{props.text}</Text>
      <If when={props.action}>
        {(action) => (
          <View ref={touch(action().testID)} role="button" testID={action().testID} accessibilityLabel={action().label} onPress={action().onPress}
            class="shrink-0 items-center justify-center" style={{ minHeight: TOUCH, minWidth: TOUCH }}>
            <View class="h-7 items-center justify-center rounded-full border px-3"
              classList={{ "border-warning-border": !danger(), "border-danger-border": danger() }}>
              <Text class="text-[13px] font-medium" classList={{ "text-warning-fg": !danger(), "text-danger": danger() }}>{action().label}</Text>
            </View>
          </View>
        )}
      </If>
    </View>
  );
}

function Skeleton() {
  return (
    <View testID="github-skeleton" class="min-h-0 flex-1 gap-3 px-5 pt-2">
      <View class="gap-2.5">
        <View class="h-3.5 w-[180px] rounded-lg bg-fill" />
        <View class="h-[22px] w-[70%] rounded-lg bg-fill" />
        <View class="h-3.5 w-[46%] rounded-lg bg-fill" />
      </View>
      <View class="gap-3 pt-3">
        <View class="h-3.5 w-full rounded-lg bg-fill" />
        <View class="h-3.5 w-[92%] rounded-lg bg-fill" />
        <View class="h-3.5 w-[78%] rounded-lg bg-fill" />
        <View class="h-14 w-full rounded-lg bg-fill" />
        <View class="h-3.5 w-[60%] rounded-lg bg-fill" />
      </View>
    </View>
  );
}

function Tabs(props: { selected: PrView; onChange: (view: PrView) => void }) {
  const glide = segmentGlide(6, true);
  return (
    <View role="tablist" accessibilityLabel="PR 视图" testID="github-tabs" class="relative" style={{ height: TOUCH }}>
      <View ref={measured("row:github-tabs-track")} class={`absolute left-0 right-0 ${glide.railClass}`} style={{ top: 4, height: 36 }} />
      <View class="flex-row px-0.5" style={{ height: TOUCH }}>
        <View class={glide.thumbClass} style={glide.style()} />
        <Each of={prViews} key={(view) => view.id}>
          {(view) => {
            const binding = glide.item(() => props.selected === view().id);
            return <View {...binding} ref={touch(`github-tab:${view().id}`)} role="tab" testID={`github-tab:${view().id}`} accessibilityLabel={view().title}
              accessibilityState={{ selected: props.selected === view().id }} onPress={() => props.onChange(view().id)}
              class="flex-1 justify-center px-0.5" style={{ height: TOUCH }}>
              <View class="h-8 items-center justify-center">
                <Text class={`text-[15px] ${segmentLabel(props.selected === view().id)}`}>
                  {view().title}
                </Text>
              </View>
            </View>;
          }}
        </Each>
      </View>
    </View>
  );
}

export function GitHubScreen(props: { env: MobileEnv; thread: string; target: GitHubTarget }) {
  const { store, nav } = props.env;
  const target = props.target;
  const now = props.env.now;
  const view = signal<PrView>("summary");
  const panel = createGitHubPanel(store.source.githubPreviews, props.thread, target, () => view());
  let alive = true;
  cleanup(() => { alive = false; });

  const state = panel.state;
  const overview = () => state().overview;
  const summary = () => overview()?.summary;
  const pr = () => { const current = overview(); return current?.kind === "pr" ? current.summary : undefined; };
  const machine = () => {
    const id = store.threads().find((thread) => thread.id === props.thread)?.location.machineId;
    return id ? store.machineLabel(id) : "线程所在机器";
  };
  const offline = () => state().error?.code === "machine_offline";
  const open = () => void openUrl(githubUrl(target)).catch(() => {});

  // 合并 is the desktop's: a squash of the head this thread's record names, confirmed in the same dialog, and only where the client signs it.
  const record = () => target.kind === "pr" ? store.pullRequest({ repo: target.repo, number: target.number }) : undefined;
  const merging = signal(false);
  const checks = () => {
    const { more, truncated } = panel.paging("checks");
    return checkSummary(panel.items("checks"), more, truncated);
  };
  const canMerge = () => {
    const entry = record();
    return !!entry && summary()?.state === "open" && (!entry.snapshot || !!store.source.canMergeLivePullRequests);
  };
  const mergeBlocked = () => {
    const entry = record();
    const current = pr();
    return merging() || !entry || !current || state().status !== "ready" || !!state().error || current.headSha !== entry.headSha ||
      checks().failed.length > 0 || !store.canConfirmPullRequest(props.thread, entry, entry.headSha);
  };
  const merge = async () => {
    const entry = record();
    if (!entry || mergeBlocked()) return;
    const generation = store.timelineKey();
    const stillOpen = () => alive && store.selectedId() === props.thread && store.timelineKey() === generation;
    merging.set(true);
    try {
      if (await confirmSquashMerge(store, props.thread, entry, stillOpen) && alive) panel.refresh();
    } finally {
      merging.set(false);
    }
  };

  const checksOpen = signal(false);
  const file = signal<string | null>(null);
  const choose = (next: PrView) => { file.set(null); view.set(next); };

  const head = () => {
    const current = summary();
    if (!current) return null;
    const facts = stateFacts(current, target.kind);
    return { current, facts };
  };
  const foot = () => {
    const s = state();
    if (s.status === "error" && !s.overview) {
      const text = failureFacts(s.error ?? { code: "unavailable" }, machine(), target, now()).foot;
      return { kind: "bad" as const, text };
    }
    if (!s.overview) return { kind: "busy" as const, text: "正在读取" };
    if (s.error) {
      const note = `快照 ${clockLabel(s.overview.fetchedAt)}`;
      return { kind: "off" as const, text: offline() && canMerge() ? `${note} · 合并需要机器在线` : note };
    }
    if (s.refreshing) return { kind: "busy" as const, text: "正在刷新" };
    return { kind: "ok" as const, text: `数据来自 ${machine()} 的 gh · ${agoLabel(s.overview.fetchedAt, now())}更新` };
  };
  const failureView = computed(() => {
    const s = state();
    return s.status === "error" && !s.overview ? failureFacts(s.error ?? { code: "unavailable" }, machine(), target, now()) : null;
  });
  const copied = signal<"copied" | "failed" | null>(null);

  return (
    <View testID="github-screen" class="min-h-0 flex-1">
      <NavHeader title={`${target.kind === "pr" ? "PR" : "Issue"} #${target.number}`} onBack={nav.pop}
        sub={<Text testID="github-repo" class="max-w-full truncate text-xs leading-4 text-description">{target.repo}</Text>}
        trailing={<HeaderButton icon="external" label="在 GitHub 打开" testID="github-open" onPress={open} />} />
      <If when={state().overview && state().error}>
        {(why) => (
          <Note testID="github-note" inset tone="warning" text={staleNote(why(), machine(), state().overview!.fetchedAt, now())}
            action={panel.available ? { label: "重试", testID: "github-note-retry", onPress: panel.refresh } : undefined} />
        )}
      </If>
      <If when={failureView()} else={
        <If when={head()} else={<Skeleton />}>
          {(top) => (
            <Scroll testID="github-scroll" class="min-h-0 flex-1" contentClass="gap-3.5 px-5 pb-8 pt-2">
              <View class="gap-2.5" classList={{ "opacity-60": !!offline() }}>
                <View class="flex-row items-center gap-2">
                  <View class="shrink-0"><StatePill testID="github-state" text={top().facts.label} tone={top().facts.tone} /></View>
                  <If when={pr()?.draft}><View class="shrink-0"><StatePill text="草稿" tone="neutral" /></View></If>
                </View>
                <View selectable><Text testID="github-title" role="header" class="text-[19px] font-semibold leading-[26px] text-title">{top().current.title}</Text></View>
                <View testID="github-author" class="flex-row flex-wrap items-center gap-2">
                  <If when={top().current.author}>
                    {(author) => <View class="min-w-0 max-w-full flex-row items-center gap-1.5"><Avatar login={author().login} /><Text class="min-w-0 shrink truncate text-[15px] font-semibold text-title">{author().login}</Text></View>}
                  </If>
                  <Text class="shrink-0 text-[13px] text-description">
                    {`更新于 ${agoLabel(top().current.updatedAt, now())}`}
                  </Text>
                </View>
                <If when={pr()}>
                  {(current) => (
                    <View class="gap-1">
                      <View selectable><Text testID="github-branches" class="font-mono text-xs leading-[18px] text-description">{`${current().headBranch} → ${current().baseBranch}`}</Text></View>
                      <View testID="github-stats" class="flex-row items-center gap-2">
                        <Text class="text-[13px] text-subtitle">{`${current().changedFiles} 个文件`}</Text>
                        <Text class="font-mono text-xs font-semibold text-success-fg">{`+${current().additions}`}</Text>
                        <Text class="font-mono text-xs font-semibold text-danger">{`−${current().deletions}`}</Text>
                      </View>
                    </View>
                  )}
                </If>
                <If when={canMerge()}>
                  <PillButton testID="github-merge" label="合并" variant="primary" disabled={mergeBlocked()} onPress={() => void merge()} />
                </If>
              </View>
              <If when={target.kind === "pr"}>
                <Tabs selected={view()} onChange={choose} />
              </If>
              <If when={target.kind === "issue"}>
                <View class="gap-3.5">
                  <Description env={props.env} md={top().current.body} truncated={top().current.bodyTruncated} />
                  <TimelineSection env={props.env} panel={panel} title="活动" />
                  <CommentsSection env={props.env} panel={panel} />
                </View>
              </If>
              <If when={target.kind === "pr" && view() === "summary"}>
                <View class="gap-3.5">
                  <If when={failedNote(checks())}>
                    {(text) => <Note testID="github-failed-note" tone="danger" text={text()} action={{ label: "查看检查", testID: "github-view-checks", onPress: () => checksOpen.set(true) }} />}
                  </If>
                  <ReviewsSection panel={panel} now={now} />
                  <Description env={props.env} md={top().current.body} truncated={top().current.bodyTruncated} />
                  <ChecksSection panel={panel} now={now} open={checksOpen()} onToggle={() => checksOpen.set(!checksOpen())} />
                  <CommentsSection env={props.env} panel={panel} />
                </View>
              </If>
              <If when={target.kind === "pr" && view() === "timeline"}>
                <TimelineSection env={props.env} panel={panel} />
              </If>
              <If when={target.kind === "pr" && view() === "code"}>
                <If when={file()} else={<FilesSection env={props.env} panel={panel} onOpen={(path) => file.set(path)} />}>
                  {(path) => <DiffView panel={panel} path={path()} now={now} onBack={() => file.set(null)} />}
                </If>
              </If>
            </Scroll>
          )}
        </If>
      }>
        {(why) => (
          <Scroll testID="github-error" class="min-h-0 flex-1" contentClass="grow items-center justify-center gap-2.5 px-6 py-4">
            <View ref={measured("row:github-error-icon")} class="shrink-0 items-center justify-center rounded-full bg-warning-bg" style={{ width: 44, height: 44 }}>
              <Icon name="alert" size={22} color={token("warning-fg")} />
            </View>
            <Text testID="github-error-title" class="max-w-full text-center text-base text-title">{why().title}</Text>
            <Text testID="github-error-detail" class="max-w-full text-center text-[13px] leading-5 text-description">{why().detail}</Text>
            <If when={why().command}>
              {(command) => (
                <View class="w-full flex-row items-center gap-2 rounded-[10px] border border-border bg-fill-weak py-1 pl-3 pr-1">
                  <View selectable class="min-w-0 flex-1"><Text testID="github-command" class="font-mono text-[13px] text-title">{`在该机器上运行 ${command()}`}</Text></View>
                  <View ref={touch("github-copy")} role="button" testID="github-copy" accessibilityLabel="复制命令"
                    onPress={() => void Clipboard.writeText(command()).then(() => copied.set("copied"), () => copied.set("failed"))}
                    class="shrink-0 flex-row items-center justify-center gap-1 rounded-full px-3 active:bg-fill-weak" style={{ minHeight: TOUCH, minWidth: TOUCH }}>
                    <Text class="text-[15px] font-medium text-title">{copied() === "copied" ? "已复制" : copied() === "failed" ? "无法复制" : "复制"}</Text>
                  </View>
                </View>
              )}
            </If>
            <View class="flex-row flex-wrap items-center justify-center gap-2.5 pt-1">
              <If when={panel.available}><PillButton testID="github-retry" label="重试" variant="primary" onPress={panel.refresh} /></If>
              <If when={why().browser}><PillButton testID="github-browser" label="在 GitHub 打开" onPress={open} /></If>
            </View>
          </Scroll>
        )}
      </If>
      <View ref={measured("row:github-foot")} testID="github-foot" class="flex-row items-center gap-2 border-t border-hairline bg-fill-weak px-5"
        style={{ minHeight: 44 + props.env.bottomInset(), paddingTop: 8, paddingBottom: Math.max(props.env.bottomInset(), 8) }}>
        <If when={foot().kind === "busy"}><View class="shrink-0"><Spinner size={12} /></View></If>
        <If when={foot().kind !== "busy"}>
          <Dot color={foot().kind === "ok" ? "bg-success" : foot().kind === "bad" ? "bg-danger" : "bg-helper"} size={7} />
        </If>
        <Text testID="github-foot-text" class="min-w-0 flex-1 text-xs text-description">{foot().text}</Text>
        <If when={foot().kind === "ok" && panel.available}>
          <View ref={touch("github-refresh")} role="button" testID="github-refresh" accessibilityLabel="刷新" onPress={panel.refresh}
            class="-my-2 shrink-0 flex-row items-center justify-center gap-1 rounded-full px-2 active:bg-fill" style={{ minHeight: TOUCH, minWidth: TOUCH }}>
            <View class="shrink-0"><Icon name="refresh" size={14} color={token("subtitle")} /></View>
            <Text class="text-[13px] text-subtitle">刷新</Text>
          </View>
        </If>
      </View>
    </View>
  );
}
