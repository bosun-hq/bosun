// The sections of the iPhone's PR and issue page (Desktop-PR-Issue, one column): the description, checks, reviewers, comments, activity and the
// changed files with one file's diff. Each reads the page's panel view and draws only what the thread's machine returned; the tail of a
// section says honestly whether it is still being read, could not be read (with a retry), has more pages, or is empty.
import type { GitHubSection } from "@bosun/protocol";
import { effect, openUrl, Text, token, untracked, View } from "nsh";
import { githubLink } from "../../data/pull-requests";
import { DiffCodeLine, PlainCodeBlock } from "../Code";
import { openGitHub } from "../github-opener";
import { Icon, ink, Spinner } from "../kit";
import { phoneCardMarkdown } from "../markdown";
import { SafeMarkdown } from "../SafeMarkdown";
import { Divider, Group, GroupRow, MIcon, PillButton, StatePill, TOUCH } from "./kit";
import type { MobileEnv } from "./env";
import {
  agoLabel, checkFacts, checkSummary, diffStateText, latestReviews, pathParts, patchRows, sectionFailure, timelineActor,
  timelineFacts, type PatchRow,
} from "./githubModel";
import type { GitHubPanelView } from "./githubPanel";
import { touch } from "./touch";

const SECTION_ROWS = 200;

export function Avatar(props: { login: string | null }) {
  return (
    <View class="shrink-0 items-center justify-center rounded-full bg-fill" style={{ width: 20, height: 20 }}>
      <Text class="text-[10px] font-semibold text-subtitle">{(props.login ?? "?").slice(0, 1).toUpperCase()}</Text>
    </View>
  );
}

export function SectionHead(props: { title: string; note?: string; tone?: "danger" | "warning" | "success" }) {
  return (
    <View class="min-h-7 flex-row items-center gap-1.5 pt-1.5">
      <Text role="header" class="min-w-0 shrink text-sm font-semibold text-subtitle">{props.title}</Text>
      <If when={props.note}>
        {(note) => (
          <Text class="shrink-0 text-[13px]" classList={{
            "text-danger": props.tone === "danger", "text-warning-fg": props.tone === "warning",
            "text-success-fg": props.tone === "success", "text-description": !props.tone,
          }}>{note()}</Text>
        )}
      </If>
    </View>
  );
}

/** What follows a section's rows. */
export function SectionTail(props: { panel: GitHubPanelView; section: GitHubSection; now: () => number; empty: string; count: number }) {
  const { panel, section } = props;
  const paging = () => panel.paging(section);
  const failure = () => panel.failure(section);
  const ready = () => panel.state().status === "ready" || panel.state().refreshing;
  return (
    <View testID={`github-tail:${section}`} class="gap-1">
      <If when={panel.pending(section)}>
        <View testID={`github-loading:${section}`} class="flex-row items-center gap-2" style={{ minHeight: TOUCH }}>
          <View class="shrink-0"><Spinner size={16} /></View>
          <Text class="text-[15px] text-description">正在读取</Text>
        </View>
      </If>
      <If when={panel.pending(section) ? undefined : failure()}>
        {(why) => (
          <View class="flex-row items-center gap-3 py-1" style={{ minHeight: TOUCH }}>
            <Text testID={`github-failed:${section}`} class="min-w-0 flex-1 text-[15px] text-description">{sectionFailure(why(), props.now())}</Text>
            <View class="shrink-0"><PillButton testID={`github-retry:${section}`} label="重试" onPress={() => panel.retry(section)} /></View>
          </View>
        )}
      </If>
      <If when={!panel.pending(section) && !failure() && !paging().loaded}>
        <If when={ready()} else={<Text testID={`github-uncached:${section}`} class="py-2 text-[15px] text-description">离线，没有这部分的快照</Text>}>
          <View testID={`github-loading:${section}`} class="flex-row items-center gap-2" style={{ minHeight: TOUCH }}>
            <View class="shrink-0"><Spinner size={16} /></View>
            <Text class="text-[15px] text-description">正在读取</Text>
          </View>
        </If>
      </If>
      <If when={props.empty && paging().loaded && !props.count && !panel.pending(section) && !failure()}>
        <Text testID={`github-empty:${section}`} class="py-2 text-[15px] text-description">{props.empty}</Text>
      </If>
      <If when={paging().loaded && paging().more && !panel.pending(section) && !failure()}>
        <PillButton testID={`github-more:${section}`} label="加载更多" onPress={() => panel.more(section)} />
      </If>
      <If when={paging().loaded && paging().truncated && !paging().more}>
        <Text class="py-1 text-[13px] text-description">{`只显示前 ${SECTION_ROWS} 条，其余在 GitHub 上查看`}</Text>
      </If>
    </View>
  );
}

/** A link in text a person on GitHub wrote: a PR or issue of this thread's repository opens its page; anything else on the web goes to the browser. */
function follow(env: MobileEnv, url: string) {
  const target = githubLink(url);
  if (target && openGitHub(env.store, target)) return;
  if (/^https?:\/\//i.test(url)) void openUrl(url).catch(() => {});
}

export function Body(props: { env: MobileEnv; md: string; truncated?: boolean; testID?: string }) {
  return (
    <View testID={props.testID} class="gap-1">
      <SafeMarkdown markdown={props.md} selectable classes={phoneCardMarkdown} renderCodeBlock={PlainCodeBlock}
        onLinkPress={({ url }) => follow(props.env, url)} />
      <If when={props.truncated}><Text class="text-[13px] text-description">内容过长，已截断</Text></If>
    </View>
  );
}

export function Description(props: { env: MobileEnv; md: string; truncated: boolean }) {
  return (
    <View class="gap-1.5">
      <SectionHead title="描述" />
      <If when={props.md.trim()} else={<Text testID="github-no-body" class="text-[15px] text-description">没有描述</Text>}>
        <Body env={props.env} md={props.md} truncated={props.truncated} testID="github-body" />
      </If>
    </View>
  );
}

function CheckRow(props: { check: () => ReturnType<GitHubPanelView["items"]>[number] & { id: string; name: string }; index: () => number }) {
  const facts = () => checkFacts(props.check() as never);
  return (
    <>
      <If when={props.index() > 0}><Divider /></If>
      <View testID={`github-check:${props.check().id}`} class="flex-row items-center gap-3 px-3.5 py-2.5" style={{ minHeight: TOUCH }}>
        <Text class="min-w-0 flex-1 text-[15px] leading-5 text-title">{props.check().name}</Text>
        <View class="shrink-0"><StatePill text={facts().label} tone={facts().tone} /></View>
      </View>
    </>
  );
}

/** 检查: the count line (red while one fails), and the checks when it is opened. */
export function ChecksSection(props: { panel: GitHubPanelView; now: () => number; open: boolean; onToggle: () => void }) {
  const { panel } = props;
  const checks = () => panel.items("checks");
  const summary = () => {
    const { more, truncated } = panel.paging("checks");
    return checkSummary(checks(), more, truncated);
  };
  const loaded = () => panel.paging("checks").loaded;
  return (
    <View testID="github-checks" class="gap-1">
      <View ref={touch("github-checks-toggle")} role="button" testID="github-checks-toggle" accessibilityLabel="检查"
        accessibilityState={{ expanded: props.open }} onPress={props.onToggle}
        class="flex-row items-center gap-1.5 active:opacity-60" style={{ minHeight: TOUCH }}>
        <Text role="header" class="shrink-0 text-sm font-semibold text-subtitle">检查</Text>
        <If when={loaded()}>
          <Text testID="github-checks-summary" class="min-w-0 flex-1 text-[13px]"
            classList={{ "text-danger": summary().tone === "danger", "text-warning-fg": summary().tone === "warning", "text-success-fg": summary().tone === "success" }}>
            {summary().text}
          </Text>
        </If>
        <If when={!loaded()}><View class="flex-1" /></If>
        <View class="shrink-0"><MIcon name={props.open ? "chevronUp" : "chevronDown"} size={14} color={token("helper")} /></View>
      </View>
      <If when={props.open}>
        <If when={checks().length}>
          <Group testID="github-check-list">
            <Each of={checks()} key={(check) => check.id}>
              {(check, index) => <CheckRow check={check} index={index} />}
            </Each>
          </Group>
        </If>
        <SectionTail panel={panel} section="checks" now={props.now} empty="暂无检查记录" count={checks().length} />
      </If>
      <If when={!props.open && !loaded()}>
        <SectionTail panel={panel} section="checks" now={props.now} empty="暂无检查记录" count={0} />
      </If>
    </View>
  );
}

function FileDiffRow(props: { file: () => { path: string; additions: number; deletions: number }; index: () => number; onOpen: (path: string) => void }) {
  const parts = () => pathParts(props.file().path);
  return (
    <>
      <If when={props.index() > 0}><Divider /></If>
      <GroupRow tall testID={`github-file:${props.file().path}`} label={`${props.file().path}，新增 ${props.file().additions} 行，删除 ${props.file().deletions} 行`}
        onPress={() => props.onOpen(props.file().path)}>
        <Text class="min-w-0 flex-1 text-[15px] leading-5 text-title">
          <Text class="text-description">{parts().dir}</Text>{parts().name}
        </Text>
        <Text class="shrink-0 font-mono text-xs text-success-fg">{`+${props.file().additions}`}</Text>
        <Text class="shrink-0 font-mono text-xs text-danger">{`−${props.file().deletions}`}</Text>
      </GroupRow>
    </>
  );
}

/** 审阅: each reviewer once with the state of their last review (the board's 审查者 row). */
export function ReviewsSection(props: { panel: GitHubPanelView; now: () => number }) {
  const { panel } = props;
  const reviewers = () => latestReviews(panel.items("reviews"));
  return (
    <View testID="github-reviews" class="gap-1">
      <If when={reviewers().length}>
        <SectionHead title="审阅" />
        <Group>
          <Each of={reviewers()} key={(row) => row.author}>
            {(row, index) => (
              <>
                <If when={index() > 0}><Divider /></If>
                <View testID={`github-review:${row().author}`} class="flex-row items-center gap-2.5 px-3.5 py-2" style={{ minHeight: TOUCH }}>
                  <Avatar login={row().author} />
                  <Text class="min-w-0 flex-1 text-[15px] text-title">{row().author}</Text>
                  <View class="shrink-0"><StatePill text={row().facts.label} tone={row().facts.tone} /></View>
                </View>
              </>
            )}
          </Each>
        </Group>
      </If>
      <If when={!reviewers().length && !panel.pending("reviews") && panel.failure("reviews")}>
        <SectionTail panel={panel} section="reviews" now={props.now} empty="" count={0} />
      </If>
    </View>
  );
}

export function CommentsSection(props: { env: MobileEnv; panel: GitHubPanelView }) {
  const { panel, env } = props;
  const comments = () => panel.items("comments");
  const count = () => `${comments().length}${panel.paging("comments").more ? "+" : ""}`;
  return (
    <View testID="github-comments" class="gap-2">
      <SectionHead title={panel.paging("comments").loaded ? `评论 (${count()})` : "评论"} />
      <Each of={comments()} key={(comment) => comment.id}>
        {(comment) => (
          <View testID={`github-comment:${comment().id}`} class="gap-1.5 rounded-2xl border border-hairline bg-surface px-3.5 py-3">
            <View class="flex-row items-center gap-2">
              <Avatar login={comment().author?.login ?? null} />
              <Text class="min-w-0 shrink truncate text-[15px] font-semibold text-title">{comment().author?.login ?? "未知用户"}</Text>
              <Text class="shrink-0 text-[13px] text-description">{`· ${agoLabel(comment().at, env.now())}`}</Text>
            </View>
            <If when={comment().path}>
              {(path) => <Text class="font-mono text-xs text-description">{comment().line ? `${path()}:${comment().line}` : path()}</Text>}
            </If>
            <Body env={env} md={comment().body} truncated={comment().bodyTruncated} />
          </View>
        )}
      </Each>
      <SectionTail panel={panel} section="comments" now={env.now} empty="暂无评论" count={comments().length} />
    </View>
  );
}

const lookInk = {
  default: () => ink.subtitle, merged: () => ink.dsh, success: () => ink.successFg, danger: () => ink.danger,
};

/** 动态 (and an issue's 活动): the events as the machine lists them, with who did it and when. */
export function TimelineSection(props: { env: MobileEnv; panel: GitHubPanelView; title?: string }) {
  const { panel, env } = props;
  const events = () => panel.items("timeline");
  return (
    <View testID="github-timeline" class="gap-1">
      <If when={props.title}>
        {(title) => <SectionHead title={panel.paging("timeline").loaded ? `${title()} (${events().length}${panel.paging("timeline").more ? "+" : ""})` : title()} />}
      </If>
      <View class="relative">
        <If when={events().length > 1}><View class="absolute w-px bg-hairline" style={{ left: 13, top: 14, bottom: 14 }} /></If>
        <Each of={events()} key={(event) => event.id}>
          {(event) => {
            const facts = () => timelineFacts(event().event);
            return (
              <View testID={`github-event:${event().id}`} class="flex-row gap-3 py-1.5">
                <View class="shrink-0 items-center justify-center rounded-full border-2 border-background bg-fill" style={{ width: 28, height: 28 }}>
                  <Icon name={facts().look.icon} size={14} color={lookInk[facts().look.tone]()} />
                </View>
                <Text class="min-w-0 flex-1 pt-[3px] text-[15px] leading-[22px] text-body">
                  <If when={timelineActor(event())}>{(actor) => <Text class="font-semibold">{`${actor()} `}</Text>}</If>
                  {facts().text}
                  <Text class="text-description">{` · ${agoLabel(event().at, env.now())}`}</Text>
                </Text>
              </View>
            );
          }}
        </Each>
      </View>
      <SectionTail panel={panel} section="timeline" now={env.now} empty="暂无动态" count={events().length} />
    </View>
  );
}

/** 代码: the changed files; a row opens that file's diff. */
export function FilesSection(props: { env: MobileEnv; panel: GitHubPanelView; onOpen: (path: string) => void }) {
  const { panel } = props;
  const files = () => panel.items("files");
  return (
    <View testID="github-files" class="gap-2">
      <If when={files().length}>
        <Group>
          <Each of={files()} key={(file) => file.path}>
            {(file, index) => <FileDiffRow file={file} index={index} onOpen={props.onOpen} />}
          </Each>
        </Group>
      </If>
      <SectionTail panel={panel} section="files" now={props.env.now} empty="没有改动的文件" count={files().length} />
    </View>
  );
}

/** One file's diff, from the machine's diff pages. */
export function DiffView(props: { panel: GitHubPanelView; path: string; now: () => number; onBack: () => void }) {
  const { panel } = props;
  const entry = () => panel.items("diff").find((item) => item.path === props.path);
  const rows = (): PatchRow[] => {
    const found = entry();
    return found?.state === "complete" && found.patch ? patchRows(found.patch) : [];
  };
  const file = () => panel.items("files").find((item) => item.path === props.path);
  const searching = () => !entry();
  // The diff pages are read on open, and on while the file is not in them yet.
  effectLoad(panel, searching);
  return (
    <View testID="github-diff" class="gap-2">
      <View class="flex-row items-center gap-1">
        <View ref={touch("github-diff-back")} role="button" testID="github-diff-back" accessibilityLabel="返回文件列表" onPress={props.onBack}
          class="shrink-0 items-center justify-center rounded-full active:bg-fill-weak" style={{ width: TOUCH, height: TOUCH }}>
          <MIcon name="chevronLeft" size={20} color={token("title")} />
        </View>
        <View selectable class="min-w-0 flex-1"><Text testID="github-diff-path" class="font-mono text-[13px] leading-[18px] text-title">{props.path}</Text></View>
      </View>
      <If when={file()}>
        {(stats) => (
          <View class="flex-row gap-2 px-1">
            <Text class="font-mono text-xs text-success-fg">{`+${stats().additions}`}</Text>
            <Text class="font-mono text-xs text-danger">{`−${stats().deletions}`}</Text>
          </View>
        )}
      </If>
      <If when={entry()}>
        {(found) => (
          <If when={found().state === "complete"} else={
            <Text testID="github-diff-state" class="py-2 text-[15px] text-description">{diffStateText[found().state as "binary" | "too_large" | "unavailable"]}</Text>
          }>
            <View selectable testID="github-diff-rows" class="overflow-hidden rounded-[10px] border border-hairline bg-surface py-1.5">
              <Each of={rows()} key="index">
                {(row) => (
                  <If when={row().kind === "line" ? (row() as Extract<PatchRow, { kind: "line" }>).line : null}
                    else={<View class="bg-info-bg px-2.5"><Text class="font-mono text-xs leading-[22px] text-info-fg">{(row() as Extract<PatchRow, { kind: "hunk" }>).text}</Text></View>}>
                    {(line) => <DiffCodeLine line={line} numbers={false} sign />}
                  </If>
                )}
              </Each>
            </View>
          </If>
        )}
      </If>
      <If when={searching()}>
        <SectionTail panel={panel} section="diff" now={props.now} empty="这个文件没有可显示的差异" count={0} />
      </If>
    </View>
  );
}

/** Reads the diff pages for the open file: the first page when none has been asked for, then each next page until the file turns up. */
function effectLoad(panel: GitHubPanelView, searching: () => boolean) {
  effect(() => {
    if (!searching() || panel.state().status !== "ready") return;
    const paging = panel.paging("diff");
    const pending = panel.pending("diff");
    const failure = panel.failure("diff");
    untracked(() => {
      if (pending || failure) return;
      if (!paging.loaded) panel.retry("diff");
      else if (paging.more) panel.more("diff");
    });
  });
}
