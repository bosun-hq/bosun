import { cleanup, platform, signal, Text, View } from "nsh";
import { AlertDialog, Popover } from "nsh/base";
import { checkSummaryText, pullRequestSubtitleParts } from "../data/detailsRows";
import { canMergePullRequest, type PullRequest, type PullRequestCheck, type PullRequestRef } from "../data/types";
import type { Store } from "../store";
import { hasGitHubOpener, openGitHub } from "./github-opener";
import { popupLinkContextMenu } from "./context-menus";
import { openExternalLink } from "./web-url";
import { Badge, Button, Icon, ink, type Tone } from "./kit";

const card = "gap-2 rounded-[14px] border border-hairline bg-surface p-3 shadow-xs";

const reviewDecision: Record<PullRequest["reviewDecision"], [string, Tone]> = {
  approved: ["审阅通过", "success"],
  required: ["待审阅", "warning"],
  changes_requested: ["要求修改", "danger"],
  unknown: ["审阅状态未知", "muted"],
};

const checkState: Record<PullRequestCheck["state"], [string, Tone]> = {
  passed: ["通过", "success"],
  failed: ["失败", "danger"],
  pending: ["检查中", "warning"],
  skipped: ["已跳过", "muted"],
};

const subtitleTone = { plain: "text-description", success: "text-success-fg", warning: "text-warning-fg", danger: "text-danger" };

const prState: Record<PullRequest["state"], [string, Tone]> = {
  open: ["打开", "info"],
  merged: ["已合并", "success"],
  closed: ["已关闭", "muted"],
};

function CheckSummary(props: { checks: PullRequestCheck[] }) {
  const summary = () => checkSummaryText(props.checks);
  return <Badge text={summary()?.text ?? "暂无检查"} tone={summary() ? checkState[summary()!.state][1] : "muted"} />;
}

function SnapshotStatus(props: { pr: PullRequest; store: Store }) {
  const label = () => {
    if (props.store.connection() !== "connected") return "离线快照";
    if (props.pr.snapshot?.syncFailed) return "同步失败 · 已存快照";
    return props.pr.snapshot?.source === "query" ? "来自线程机器的快照" : "已同步快照";
  };
  return <If when={props.pr.snapshot}><Badge text={label()} tone="muted" /></If>;
}

/** A window with a page of its own for pull requests (the iPhone's) takes the reference; the desktop opens the right panel's tab. */
export function openPr(store: Store, ref: PullRequestRef) {
  if (openGitHub(store, { kind: "pr", repo: ref.repo, number: ref.number })) return;
  store.openPr(ref);
}

/** The squash confirmation of 合并: the dialog names the signed repository, number and head, then the store sends the signed command.
 * Resolves true once the merge is done; a failure or an unknown outcome says so in a second dialog. */
export async function confirmSquashMerge(store: Store, thread: string, pr: PullRequestRef & { headSha: string }, stillOpen: () => boolean): Promise<boolean> {
  const { action } = await AlertDialog.show({
    title: "确认 Squash 合并",
    description: `${pr.repo} #${pr.number} · ${pr.headSha}`,
    actions: [
      { id: "cancel", label: "取消", role: "cancel" },
      { id: "squash", label: "Squash 合并" },
    ],
  });
  if (action !== "squash" || !stillOpen()) return false;
  let title = "合并未完成";
  try {
    if (await store.mergePullRequest(thread, pr, pr.headSha, stillOpen)) return true;
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "delivery_unknown") title = "无法确认合并结果";
  }
  if (stillOpen()) await AlertDialog.show({
    title,
    description: "请刷新 PR，核对提交和检查状态。",
    actions: [{ id: "close", label: "关闭" }],
  });
  return false;
}

export function PullRequestMessageLink(props: { refTarget: PullRequestRef; url: string; label: string; store: Store }) {
  const mobile = platform.os === "ios";
  const pr = () => props.store.pullRequest(props.refTarget);
  const label = () => props.label || `${props.refTarget.repo} #${props.refTarget.number}`;
  const here = () => hasGitHubOpener(props.store) && !!props.store.source.githubPreviews;
  const open = () => {
    if (openGitHub(props.store, { kind: "pr", ...props.refTarget })) return;
    if (pr()) openPr(props.store, props.refTarget);
    else openExternalLink(props.url);
  };
  const preview = () => (
    <View testID="pr-link-preview" class="w-full max-w-[260px] gap-2">
      <Text class="text-xs text-description">{`${props.refTarget.repo} #${props.refTarget.number}`}</Text>
      <If when={pr()} else={<Text class="text-sm text-description">此线程没有该 PR 的快照</Text>}>
        {(entry) => (
          <>
            <Text class="text-sm font-medium text-title">{entry().title}</Text>
            <View class="flex-row flex-wrap gap-1.5">
              <Badge text={prState[entry().state][0]} tone={prState[entry().state][1]} />
              <CheckSummary checks={entry().checks} />
              <SnapshotStatus pr={entry()} store={props.store} />
            </View>
          </>
        )}
      </If>
      <If when={mobile}>
        <Button testID="pr-link-preview-open" label={pr() || here() ? "查看 PR" : "在 GitHub 中打开"} onPress={open} compact />
      </If>
    </View>
  );
  const link = (interactive: boolean) => (
    <View
      testID={`pr-link:${props.refTarget.repo}#${props.refTarget.number}`}
      role={interactive ? "link" : undefined}
      accessible
      accessibilityLabel={label()}
      tooltip={interactive ? preview() : undefined}
      onPress={interactive ? open : undefined}
      onContextMenu={interactive && platform.desktop
        ? (e) => popupLinkContextMenu({ store: props.store, url: props.url, label: label(), onOpen: open, canOpen: true, at: e.pagePosition })
        : undefined}
    >
      <Text class="text-sm text-primary underline">{label()}</Text>
    </View>
  );
  if (!mobile) return link(true);
  return <Popover align="start" popupClass={card} trigger={link(false)}>{preview()}</Popover>;
}

/** The squash-merge confirmation of the card and the panel: the signed command path (`store.mergePullRequest`) behind an
 * explicit dialog that names the repository, number and head. Nothing is sent without the "Squash 合并" action. */
export function createSquashMerge(store: Store) {
  const pending = signal(false);
  let mounted = true;
  cleanup(() => { mounted = false; });

  const confirm = async (pr: PullRequestRef & { headSha: string }, merged?: () => void) => {
    const thread = store.selectedId();
    if (!thread || pending() || !store.canConfirmPullRequest(thread, pr, pr.headSha)) return;
    const generation = store.timelineKey();
    const stillOpen = () => mounted && store.selectedId() === thread && store.timelineKey() === generation;
    pending.set(true);
    try {
      if (await confirmSquashMerge(store, thread, pr, stillOpen)) merged?.();
    } finally {
      pending.set(false);
    }
  };
  return { pending, confirm };
}

function MergeButton(props: { pr: () => PullRequest; store: Store; testID: string }) {
  const { store } = props;
  const merge = createSquashMerge(store);
  const disabled = () => {
    const thread = store.selectedId();
    const pr = props.pr();
    return merge.pending() || !thread || !canMergePullRequest(pr, pr.headSha) || !store.canConfirmPullRequest(thread, pr, pr.headSha);
  };
  return <Button label="合并" testID={props.testID} disabled={disabled()} onPress={() => void merge.confirm(props.pr())} compact />;
}

/** A pull request on the details card (Desktop-Panels figure 1): a branch glyph tinted by state,
 * the title over `#number`, and 合并 on the right while it can still be merged. */
function PullRequestRow(props: { pr: () => PullRequest; store: Store }) {
  const id = () => `details:${props.pr().number}`;
  const tint = () => props.pr().state === "merged" ? ink.dsh : props.pr().state === "closed" ? ink.helper : ink.success;
  const machine = () => {
    const thread = props.store.summary();
    return thread ? props.store.machine(thread.location.machineId)?.name : undefined;
  };
  const subtitle = () => pullRequestSubtitleParts(props.pr(), machine());
  return (
    <View testID={`pr-card:${id()}`} class="min-h-12 flex-row items-center gap-3">
      <View
        role="button"
        testID={`pr-open:${id()}`}
        accessibilityLabel={`查看 PR #${props.pr().number} ${props.pr().title}`}
        onPress={() => openPr(props.store, props.pr())}
        class="min-w-0 flex-1 flex-row items-center gap-3 rounded-lg py-1 active:bg-fill-weak"
      >
        <View class="shrink-0"><Icon name="pullRequest" size={16} color={tint()} /></View>
        <View class="min-w-0 flex-1">
          <Text class="line-clamp-2 text-sm text-title">{props.pr().title}</Text>
          <View testID={`pr-subtitle:${id()}`} class="flex-row">
            <Each of={subtitle()} key={(part) => part.text}>
              {(part, index) => (
                <Text class={`text-xs leading-4 ${part().shrink ? "min-w-0 shrink truncate" : "shrink-0"} ${subtitleTone[part().tone]}`}>
                  {index() === 0 ? part().text : ` · ${part().text}`}
                </Text>
              )}
            </Each>
          </View>
        </View>
      </View>
      <If when={props.pr().state === "open" && (!props.pr().snapshot || props.store.source.canMergeLivePullRequests)}>
        <View class="shrink-0"><MergeButton pr={props.pr} store={props.store} testID={`pr-merge:${id()}`} /></View>
      </If>
    </View>
  );
}

export function PullRequestCard(props: { pr: () => PullRequest; store: Store; location: "timeline" | "details" }) {
  if (props.location === "details") return <PullRequestRow pr={props.pr} store={props.store} />;
  const id = () => `${props.location}:${props.pr().number}`;
  return (
    <View testID={`pr-card:${id()}`} class={card}>
      <View
        role="button"
        testID={`pr-open:${id()}`}
        accessibilityLabel={`查看 PR #${props.pr().number} ${props.pr().title}`}
        onPress={() => openPr(props.store, props.pr())}
        class="flex-row items-center gap-2 rounded-md active:bg-fill-weak"
      >
        <Text class="min-w-0 flex-1 text-sm font-medium text-title">{props.pr().title}</Text>
        <Text class="shrink-0 text-xs text-description">{`#${props.pr().number} ›`}</Text>
      </View>
      <View class="flex-row flex-wrap items-center gap-1.5">
        <CheckSummary checks={props.pr().checks} />
        <SnapshotStatus pr={props.pr()} store={props.store} />
        <Badge text={reviewDecision[props.pr().reviewDecision][0]} tone={reviewDecision[props.pr().reviewDecision][1]} />
      </View>
      <View class="flex-row flex-wrap items-center justify-between gap-2">
        <Badge text={prState[props.pr().state][0]} tone={prState[props.pr().state][1]} />
        <If when={!props.pr().snapshot || props.store.source.canMergeLivePullRequests}>
          <View class="shrink-0"><MergeButton pr={props.pr} store={props.store} testID={`pr-merge:${id()}`} /></View>
        </If>
      </View>
    </View>
  );
}
