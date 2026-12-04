// 摘要 of a PR (Desktop-PR-Issue figure 1): why the merge is off, who reviewed, the description, the checks row and the
// comments. Every row is a field `GitHubPrSummary` or a section page carries; labels, assignees and requested reviewers
// are not in the data (§5.6.2) and are not drawn.
import { Text, View } from "nsh";
import type { GitHubComment } from "@bosun/protocol";
import {
  ago, checksRowText, checksTone, commentCount, githubUrl, mergeNote, REVIEWER_LABEL, reviewers, summarizeChecks, type ReviewerState,
} from "../../data/pr-panel";
import { Glyph } from "../glyphs";
import { Badge, Icon, ink, type Tone } from "../kit";
import { SafeMarkdown } from "../SafeMarkdown";
import { openExternalLink } from "../web-url";
import { Avatar, Banner, Live, toneClass } from "./parts";
import type { PrViewProps } from "./PrPanel";

/** How the shell lays this view out: `scroll` (its one Scroll and gutters) or `full` (the whole body, the view scrolls itself). */
export const LAYOUT = "scroll" as const;

const reviewerTone: Record<ReviewerState, Tone> = { approved: "success", changes_requested: "danger", commented: "neutral" };

function Section(props: { title: string; testID?: string; onPress?: () => void; trailing?: string; trailingClass?: string; chevron?: "down" | "right" }) {
  const body = (
    <View class="min-h-7 flex-row flex-wrap items-center gap-x-1.5 gap-y-0.5">
      <Text class="shrink-0 text-sm font-semibold text-subtitle">{props.title}</Text>
      <If when={props.chevron}>{(c) => <View class="shrink-0"><Icon name={c() === "down" ? "chevronDown" : "chevronRight"} size={13} color={ink.description} /></View>}</If>
      <If when={props.trailing}>
        {(text) => <Text class={`ml-1.5 min-w-0 shrink text-[13px] ${props.trailingClass ?? "text-description"}`}>{text()}</Text>}
      </If>
    </View>
  );
  return props.onPress
    ? <View role="button" testID={props.testID} accessibilityLabel={props.title} onPress={props.onPress} class="max-w-full self-start rounded-lg active:bg-fill-weak">{body}</View>
    : <View testID={props.testID}>{body}</View>;
}

function Comment(props: { row: GitHubComment; props: PrViewProps }) {
  const row = () => props.row;
  return (
    <View testID={`pr-comment:${row().id}`} class="gap-1 rounded-xl border border-hairline px-3.5 pb-1 pt-2.5">
      <View class="flex-row flex-wrap items-center gap-x-2 gap-y-0.5">
        <Avatar login={row().author?.login ?? "?"} />
        <Text class="min-w-0 shrink truncate text-sm font-semibold text-title">{row().author?.login ?? "已删除的用户"}</Text>
        <Live class="text-[13px] text-description" read={(now) => `· ${ago(row().at, now || Date.now())}`} />
      </View>
      <If when={row().path}>
        {(path) => <Text class="font-mono text-xs text-description">{row().line ? `${path()}:${row().line}` : path()}</Text>}
      </If>
      <If when={row().body}>
        {(body) => <SafeMarkdown markdown={body()} pullRequests={props.props.store} selectable />}
      </If>
      <If when={row().bodyTruncated}><Text class="pb-1.5 text-xs text-description">内容过长，已截断</Text></If>
    </View>
  );
}

export function Summary(props: PrViewProps) {
  const { ctx, store } = props;
  const summary = () => {
    const overview = ctx.overview();
    if (overview.kind !== "pr") throw new Error("Not a PR");
    return overview.summary;
  };
  const checks = () => ctx.section("checks");
  const reviews = () => ctx.section("reviews");
  const comments = () => ctx.section("comments");
  const counts = () => (checks().loaded ? summarizeChecks(checks()) : null);
  const people = () => (reviews().loaded ? reviewers(reviews().items) : []);
  const note = () => mergeNote(props.gate().block);
  // Kept by the panel, so a tab switch does not close the description or flip the order back.
  const descriptionOpen = ctx.remember("summary.description", true);
  const newestFirst = ctx.remember("summary.newest-first", true);
  // Newest first reverses what is loaded, which is the whole list only once the last page is in: until then the rows are the
  // oldest ones in order, and the order button waits.
  const reversed = () => newestFirst() && !comments().more && !comments().truncated;
  const ordered = () => (reversed() ? [...comments().items].reverse() : comments().items);
  const complete = () => comments().loaded && !comments().more && !comments().truncated;

  return (
    <View testID="pr-summary" class="gap-2.5">
      <If when={note()}>
        {(n) => (
          <Banner testID="pr-merge-note" tone={n().tone} class="mt-1"
            icon={<Icon name="alert" size={15} color={n().tone === "danger" ? ink.danger : ink.warningFg} />}
            text={<Text class={`text-[13px] leading-5 ${n().tone === "danger" ? "text-danger" : "text-warning-fg"}`}>{n().text}</Text>}
            action={n().action === "checks" ? { label: "查看检查", testID: "pr-view-checks", onPress: () => ctx.openTab("checks") }
              : n().action === "retry" ? { label: "重试", testID: "pr-merge-note-retry", onPress: () => void ctx.retry("checks") } : undefined} />
        )}
      </If>

      <If when={people().length}>
        <View testID="pr-reviewers" class="min-h-[34px] flex-row flex-wrap items-start gap-y-1.5">
          <View class="w-[92px] shrink-0 flex-row items-center gap-2 pt-0.5">
            <View class="shrink-0"><Icon name="users" size={15} color={ink.description} /></View>
            <Text class="text-sm text-description">审查者</Text>
          </View>
          <View class="min-w-0 flex-1 flex-row flex-wrap items-center gap-x-4 gap-y-1.5">
            <Each of={people()} key={(person) => person.login}>
              {(person) => (
                <View testID={`pr-reviewer:${person().login}`} class="min-w-0 max-w-full flex-row items-center gap-2">
                  <Avatar login={person().login} />
                  <Text class="min-w-0 shrink truncate text-sm text-body">{person().login}</Text>
                  <View class="shrink-0"><Badge text={REVIEWER_LABEL[person().state]} tone={reviewerTone[person().state]} /></View>
                </View>
              )}
            </Each>
          </View>
        </View>
      </If>

      <If when={summary().body}>
        {(body) => (
          <View class="gap-1">
            <Section title="描述" testID="pr-description-toggle" chevron={descriptionOpen() ? "down" : "right"}
              onPress={() => descriptionOpen.set(!descriptionOpen())} />
            <If when={descriptionOpen()}>
              <View testID="pr-description" class="gap-1.5">
                <SafeMarkdown markdown={body()} pullRequests={store} selectable />
                <If when={summary().bodyTruncated}>
                  <View role="link" testID="pr-description-truncated" accessibilityLabel="在 GitHub 查看完整描述" class="max-w-full self-start"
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

      <If when={counts()?.total ? counts() : null}>
        {(c) => (
          <Section title="检查" testID="pr-checks-row" chevron="right" onPress={() => ctx.openTab("checks")}
            trailing={checksRowText(c())!} trailingClass={toneClass(checksTone(c()))} />
        )}
      </If>

      <View class="gap-2.5">
        <View class="min-h-7 flex-row items-center gap-1.5">
          <Text testID="pr-comments-title" class="min-w-0 shrink truncate text-sm font-semibold text-subtitle">{`评论${commentCount(comments()) ? ` (${commentCount(comments())})` : ""}`}</Text>
          <View class="flex-1" />
          <If when={complete() && comments().items.length > 1}>
            <View role="button" testID="pr-comments-order" accessibilityLabel={newestFirst() ? "最新在前" : "最早在前"}
              onPress={() => newestFirst.set(!newestFirst())}
              class="h-7 shrink-0 flex-row items-center gap-1.5 rounded-full px-2.5 active:bg-fill-weak">
              <Glyph name="clock" size={13} color={ink.subtitle} />
              <Text class="text-[13px] font-medium text-subtitle">{newestFirst() ? "最新在前" : "最早在前"}</Text>
            </View>
          </If>
        </View>
        <Each of={ordered()} key={(row) => row.id}>
          {(row) => <Comment row={row()} props={props} />}
        </Each>
        <If when={comments().loading && !comments().loaded}>
          <View testID="pr-comments-loading" class="h-14 rounded-xl bg-fill" />
        </If>
        <If when={comments().error}>
          <View class="flex-row flex-wrap items-center gap-2">
            <Text testID="pr-comments-error" class="min-w-0 shrink text-[13px] text-description">无法读取评论</Text>
            <View role="button" testID="pr-comments-retry" accessibilityLabel="重试" onPress={() => void ctx.retry("comments")}
              class="h-7 shrink-0 items-center justify-center rounded-full bg-fill px-3 active:bg-fill-medium">
              <Text class="text-[13px] font-medium text-title">重试</Text>
            </View>
          </View>
        </If>
        <If when={comments().loaded && comments().items.length === 0}>
          <Text testID="pr-comments-empty" class="text-[13px] text-description">还没有评论</Text>
        </If>
        <If when={comments().more}>
          <View role="button" testID="pr-comments-more" accessibilityLabel="显示更多评论" onPress={() => void ctx.more("comments")}
            class="h-8 items-center justify-center self-start rounded-full bg-fill px-3.5 active:bg-fill-medium">
            <Text class="text-sm font-medium text-title">{comments().loading ? "正在读取…" : "显示更多评论"}</Text>
          </View>
        </If>
        <If when={comments().truncated}>
          <Text class="text-xs text-description">评论过多，只显示前面的部分</Text>
        </If>
      </View>
    </View>
  );
}
