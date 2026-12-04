// The issue view (Desktop-PR-Issue figure 6): the description with its checklist, the activity (the `timeline` section) and the
// comments. The shell asks for `comments` and `timeline` (TAB_SECTIONS.issue.summary) and draws the header, the footer and every
// state around this view; here are only the rows. Everything is read-only: there is no write API, so nothing composes or comments.
// What the data does not carry is not drawn (labels, assignees, why an issue closed, the subject of a reference): see
// src/data/issue-view.ts.
import { Text, View } from "nsh";
import type { GitHubComment } from "@bosun/protocol";
import { activityCount, activityRows, activityVisible, commentsPlan, sectionErrorText, taskProgress, type ActivityRow } from "../../../data/issue-view";
import { ago, githubUrl, sectionNote } from "../../../data/pr-panel";
import { Icon, ink } from "../../kit";
import { issueMarkdown } from "../../markdown";
import { SafeMarkdown } from "../../SafeMarkdown";
import { openExternalLink } from "../../web-url";
import { Avatar, Live } from "../parts";
import type { PrPanelContext } from "../controller";
import type { PrViewProps } from "../PrPanel";

/** How the shell lays this view out: `scroll` (its one Scroll and gutters) or `full` (the whole body, the view scrolls itself). */
export const LAYOUT = "scroll" as const;

function Heading(props: { title: string; testID: string; chevron?: "down" | "right"; onPress?: () => void; trailing?: string | undefined; trailingID?: string }) {
  const body = (
    <View class="mt-1.5 min-h-7 flex-row flex-wrap items-center gap-x-1.5 gap-y-0.5">
      <Text class="shrink-0 text-sm font-semibold text-subtitle">{props.title}</Text>
      <If when={props.chevron}>{(c) => <View class="shrink-0"><Icon name={c() === "down" ? "chevronDown" : "chevronRight"} size={13} color={ink.description} /></View>}</If>
      <If when={props.trailing}>
        {(text) => <Text testID={props.trailingID} class="ml-1.5 min-w-0 shrink text-[13px] text-description">{text()}</Text>}
      </If>
    </View>
  );
  return props.onPress
    ? <View role="button" testID={props.testID} accessibilityLabel={props.title} onPress={props.onPress} class="max-w-full self-start rounded-lg active:bg-fill-weak">{body}</View>
    : <View testID={props.testID}>{body}</View>;
}

/** What a part says while it has no rows to draw or after a failed read: the read in progress (a skeleton), the failure with its
 * retry (a rate limit says so and counts down), or that nothing can be read now and this part was never cached. */
function PartState(props: { ctx: PrPanelContext; section: "timeline" | "comments"; testID: string }) {
  const view = () => props.ctx.section(props.section);
  const note = () => sectionNote(view(), { read: props.ctx.canRead(), refreshing: props.ctx.refreshing() });
  return (
    <>
      <If when={view().error}>
        {(error) => (
          <View testID={`${props.testID}:error`} class="flex-row flex-wrap items-center gap-2 py-1">
            <Live class="min-w-0 shrink text-[13px] text-description" read={(now) => sectionErrorText(error(), now || Date.now())} />
            <View role="button" testID={`${props.testID}:retry`} accessibilityLabel="重试" onPress={() => void props.ctx.retry(props.section)}
              class="h-7 shrink-0 items-center justify-center rounded-full bg-fill px-3 active:bg-fill-medium">
              <Text class="text-[13px] font-medium text-title">重试</Text>
            </View>
          </View>
        )}
      </If>
      <If when={note() === "uncached"}>
        <Text testID={`${props.testID}:uncached`} class="text-[13px] text-description">现在读不到，也没有缓存这部分</Text>
      </If>
      <If when={note() === "loading"}>
        <View testID={`${props.testID}:loading`} accessibilityLabel="正在读取" class="gap-3 py-1">
          <View class="h-3.5 w-full rounded-lg bg-fill" />
          <View class="h-3.5 w-[84%] rounded-lg bg-fill" />
          <View class="h-3.5 w-[62%] rounded-lg bg-fill" />
        </View>
      </If>
    </>
  );
}

function MoreButton(props: { label: string; testID: string; loading: boolean; onPress: () => void }) {
  return (
    <View role="button" testID={props.testID} accessibilityLabel={props.label} onPress={props.onPress}
      class="h-8 items-center justify-center self-start rounded-full bg-fill px-3.5 active:bg-fill-medium">
      <Text class="text-sm font-medium text-title">{props.loading ? "正在读取…" : props.label}</Text>
    </View>
  );
}

function ActivityLine(props: { row: ActivityRow }) {
  const row = () => props.row;
  return (
    <View testID={`issue-activity:${row().id}`} class="min-h-8 flex-row items-center gap-2">
      <Avatar login={row().actor ?? "?"} />
      <Text class="min-w-0 max-w-[45%] shrink truncate text-sm font-semibold text-title">{row().actor ?? "已删除的用户"}</Text>
      <Text class="min-w-0 shrink truncate text-[13px] text-description">{`· ${row().text}`}</Text>
      <View class="min-w-2 flex-1" />
      <Live class="shrink-0 text-[13px] text-description" read={(now) => ago(row().at, now || Date.now())} />
    </View>
  );
}

function CommentCard(props: { row: GitHubComment; view: PrViewProps }) {
  const row = () => props.row;
  return (
    <View testID={`issue-comment:${row().id}`} class="gap-1 rounded-xl border border-hairline px-3.5 pb-1 pt-2.5">
      <View class="flex-row flex-wrap items-center gap-x-2 gap-y-0.5">
        <Avatar login={row().author?.login ?? "?"} />
        <Text class="min-w-0 shrink truncate text-sm font-semibold text-title">{row().author?.login ?? "已删除的用户"}</Text>
        <Live class="text-[13px] text-description" read={(now) => `· ${ago(row().at, now || Date.now())}`} />
      </View>
      <If when={row().body}>
        {(body) => <SafeMarkdown markdown={body()} pullRequests={props.view.store} classes={issueMarkdown} selectable />}
      </If>
      <If when={row().bodyTruncated}><Text class="pb-1.5 text-xs text-description">内容过长，已截断</Text></If>
    </View>
  );
}

export function IssueView(props: PrViewProps) {
  const { ctx } = props;
  const summary = () => ctx.overview().summary;
  const timeline = () => ctx.section("timeline");
  const comments = () => ctx.section("comments");
  const progress = () => taskProgress(summary().body, summary().bodyTruncated);
  const activity = () => activityRows(timeline().items);
  const plan = () => commentsPlan(comments());
  // Kept by the panel, so a tab switch or a refresh does not close what a person closed.
  const descriptionOpen = ctx.remember("issue.description", true);
  const activityOpen = ctx.remember("issue.activity", true);

  return (
    <View testID="pr-slot:issue" class="gap-2.5">
      <If when={summary().body}>
        {(body) => (
          <View class="gap-2.5">
            <Heading title="描述" testID="issue-description-toggle" chevron={descriptionOpen() ? "down" : "right"}
              onPress={() => descriptionOpen.set(!descriptionOpen())}
              trailing={progress() ? `${progress()!.text} 已完成` : undefined} trailingID="issue-progress" />
            <If when={descriptionOpen()}>
              <View testID="issue-description" class="gap-1.5">
                <SafeMarkdown markdown={body()} pullRequests={props.store} classes={issueMarkdown} selectable />
                <If when={summary().bodyTruncated}>
                  <View role="link" testID="issue-description-truncated" accessibilityLabel="在 GitHub 查看完整描述" class="max-w-full self-start"
                    onPress={() => openExternalLink(githubUrl(ctx.target))}>
                    <View class="flex-row flex-wrap items-center gap-x-1.5 gap-y-0.5">
                      <Text class="text-[13px] text-description">内容过长，已截断 ·</Text>
                      <Text class="text-[13px] text-info-fg underline">在 GitHub 查看完整描述</Text>
                    </View>
                  </View>
                </If>
              </View>
            </If>
          </View>
        )}
      </If>

      <If when={activityVisible(activity(), timeline())}>
        <View testID="issue-activity" class="gap-2.5">
          <Heading title={timeline().loaded ? `活动 (${activityCount(activity(), timeline())})` : "活动"} testID="issue-activity-toggle"
            chevron={activityOpen() ? "down" : "right"} onPress={() => activityOpen.set(!activityOpen())} />
          <If when={activityOpen()}>
            <Each of={activity()} key={(row) => row.id}>{(row) => <ActivityLine row={row()} />}</Each>
            <PartState ctx={ctx} section="timeline" testID="issue-activity" />
            <If when={timeline().more}>
              <MoreButton label="显示更多活动" testID="issue-activity-more" loading={timeline().loading} onPress={() => void ctx.more("timeline")} />
            </If>
            <If when={timeline().truncated}><Text class="text-xs text-description">活动过多，只显示前面的部分</Text></If>
          </If>
        </View>
      </If>

      <View testID="issue-comments" class="gap-2.5">
        <Heading title={plan().title} testID="issue-comments-title" />
        <Each of={plan().rows} key={(row) => row.id}>{(row) => <CommentCard row={row()} view={props} />}</Each>
        <PartState ctx={ctx} section="comments" testID="issue-comments" />
        <If when={plan().empty}>
          <Text testID="issue-comments-empty" class="text-[13px] text-description">还没有评论</Text>
        </If>
        <If when={plan().more}>
          <MoreButton label="显示更多评论" testID="issue-comments-more" loading={comments().loading} onPress={() => void ctx.more("comments")} />
        </If>
        <If when={plan().truncated}><Text class="text-xs text-description">评论过多，只显示前面的部分</Text></If>
      </View>
    </View>
  );
}
