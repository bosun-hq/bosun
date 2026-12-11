// The PR and issue panel (Desktop-PR-Issue board): the shell inside the right panel's tab. It owns the header, the tab
// row, the banner of a stale snapshot, the centred states and the footer, and hands the visible view a `PrViewProps`.
// Data comes from `source.githubPreviews` only, through the controller; nothing here reads a thread record's PR
// snapshot except `store.canConfirmPullRequest`, which the signed merge command binds to.
//
// The boundary for the view PRs (动态, 代码, 检查, issue): replace the body of the matching file in ./views. A view gets
// `PrViewProps`, reads `ctx.section(name)` for its rows, pages with `ctx.more(name)`, and never calls the port, maps an
// error code or decides when to load. The tab → sections table is `TAB_SECTIONS` in src/data/pr-panel.ts.
import { Clipboard, computed, effect, Scroll, Text, token, untracked, View } from "nsh";
import { Menu, MenuItem, Tab, Tabs } from "nsh/base";
import type { GitHubTarget } from "@bosun/protocol";
import type { PullRequest, PullRequestRef } from "../../data/types";
import { openExternalLink } from "../web-url";
import {
  checkoutMenu, type CheckoutItem, confirmBlock, REVIEWER_LABEL, reviewers as reviewersOf, type ViewLayout, checkoutCommand, checksLine, checksTone, commentCount, githubUrl, isOffline, mergeGate, noticeText, PANEL_SEGMENTS,
  panelFooter, stateCopy, summarizeChecks, TAB_LABEL, ago, type MergeGate, type PanelTab,
} from "../../data/pr-panel";
import type { Store } from "../../store";
import { Glyph } from "../glyphs";
import { Button, Icon, ink } from "../kit";
import { measured } from "../measure";
import { createSquashMerge } from "../PullRequests";
import { checkoutOffer } from "../../data/pr-checkout";
import { createPrCheckout } from "./checkout";
import { createPrPanelController, type PrPanelContext } from "./controller";
import { Avatar, Banner, Footer, Live, Skeleton, StateView, toneInk, CopyButton } from "./parts";
import { LAYOUT as summaryLayout, Summary } from "./Summary";
import { ChecksView, LAYOUT as checksLayout } from "./views/ChecksView";
import { CodeView, LAYOUT as codeLayout } from "./views/CodeView";
import { IssueView, LAYOUT as issueLayout } from "./views/IssueView";
import { TimelineView, LAYOUT as timelineLayout } from "./views/TimelineView";
import { ATTACHED_CHECKOUT_TEXT } from "../../data/attach-workspace";

/** What a view receives. The follow-up PRs depend on exactly this. */
export type PrViewProps = {
  ctx: PrPanelContext;
  store: Store;
  /** Whether and why 合并 is off (the header's button and 摘要's banner read the same gate). */
  gate: () => MergeGate;
  /** The thread machine's name, as the footer and the banners say it. */
  machine: () => string;
};

function StatePill(props: { state: "open" | "closed" | "merged"; draft: boolean; kind: "pr" | "issue" }) {
  const label = () => props.draft ? "草稿" : props.state === "open" ? "打开" : props.state === "merged" ? "已合并" : "已关闭";
  const open = () => props.state === "open" && !props.draft;
  return (
    <View testID="pr-state" class="h-7 shrink-0 flex-row items-center gap-1 rounded-full px-2.5"
      classList={{
        "border border-success-border bg-surface": open() && props.kind === "pr",
        "bg-success-bg": open() && props.kind === "issue",
        "bg-info-bg": props.state === "merged",
        "bg-fill": !open() && props.state !== "merged",
      }}>
      <If when={props.kind === "pr"}>
        <View class="shrink-0"><Icon name="pullRequest" size={12} color={open() ? ink.successFg : props.state === "merged" ? ink.infoFg : ink.subtitle} /></View>
      </If>
      <Text class="text-xs font-semibold" classList={{
        "text-success-fg": open(), "text-info-fg": props.state === "merged", "text-subtitle": !open() && props.state !== "merged",
      }}>{label()}</Text>
    </View>
  );
}

/** The signed 检出 on the thread's machine (#688): the menu's first item while the panel can offer it. */
type CheckoutControl = {
  available: () => boolean; busy: () => boolean; sending: () => boolean; run: () => void;
  /** The thread works in a worktree it does not own, which cannot switch to a PR branch (§5.6.3). */
  attached: () => boolean;
};

function CheckoutMenu(props: { target: GitHubTarget; machine: () => string; checkout: CheckoutControl }) {
  const items = () => checkoutMenu(props.target, props.checkout.available() ? props.machine() : undefined);
  return (
    <Menu placement="bottom" align="end" offset={6}
      popupClass="min-w-[240px] max-w-[320px] gap-0.5 rounded-xl border border-hairline bg-popover p-1 shadow-md"
      trigger={
        <View ref={measured("desk:pr-checkout")} role="button" testID="pr-checkout" accessibilityLabel="检出"
          class="h-7 shrink-0 flex-row items-center gap-1 rounded-full border border-hairline bg-surface px-3 hover:bg-fill-weak active:bg-fill"
          focusVisibleStyle={{ outlineWidth: 2, outlineOffset: 2, outlineColor: token("ring") }}>
          <View class="shrink-0"><Icon name="branch" size={13} color={ink.subtitle} /></View>
          <Text class="text-[13px] font-medium text-title">检出</Text>
          <View class="shrink-0"><Icon name="chevronDown" size={12} color={ink.subtitle} /></View>
        </View>
      }>
      <Each of={items()} key={(item) => item.id}>
        {(item) => (
          <MenuItem testID={`pr-checkout:${item().id}`}
            accessibilityLabel={item().id === "machine" && props.checkout.sending() ? SENDING : menuLabel(item(), props.target.number)}
            disabled={item().id === "machine" && props.checkout.busy()}
            onSelect={() => {
              const chosen = item();
              if (chosen.id === "machine") props.checkout.run();
              else if (chosen.id === "copy") void Clipboard.writeText(chosen.command).catch(() => {});
              else openExternalLink(chosen.url);
            }}
            class="min-h-9 flex-row items-center gap-2 rounded-lg px-2.5 py-1 hover:bg-fill-weak active:bg-fill-weak disabled:opacity-[.45]">
            <View class="shrink-0">
              <If when={item().id === "copy"} else={<Icon name={item().id === "machine" ? "branch" : "external"} size={14} color={ink.subtitle} />}>
                <Glyph name="copy" size={14} color={ink.subtitle} />
              </If>
            </View>
            <If when={item().id === "machine"}>
              <Text class="min-w-0 flex-1 text-[13px] text-body">{props.checkout.sending() ? SENDING : menuLabel(item(), props.target.number)}</Text>
            </If>
            <If when={item().id === "copy"}>
              <Text class="min-w-0 flex-1 text-[13px] text-body">{"复制 "}<Text class="font-mono text-[13px] text-body">{checkoutCommand(props.target.number)}</Text></Text>
            </If>
            <If when={item().id === "github"}>
              <Text class="min-w-0 flex-1 text-[13px] text-body">在 GitHub 打开</Text>
            </If>
          </MenuItem>
        )}
      </Each>
    </Menu>
  );
}

const SENDING = "正在检出…";
const menuLabel = (item: CheckoutItem, number: number): string =>
  item.id === "machine" ? item.label : item.id === "copy" ? `复制 ${checkoutCommand(number)}` : "在 GitHub 打开";

function Header(props: PrViewProps & { onBack?: () => void; merging: () => boolean; onMerge: () => void; checkout: CheckoutControl }) {
  const { ctx } = props;
  const overview = () => ctx.overview();
  const summary = () => overview().summary;
  const pr = () => {
    const value = overview();
    return value.kind === "pr" ? value.summary : null;
  };
  const comments = () => commentCount(ctx.section("comments"));
  const link = () => openExternalLink(githubUrl(ctx.target));
  return (
    <View testID="pr-header" class="gap-2.5 px-5 pb-3.5 pt-3">
      <View class="min-h-7 flex-row flex-wrap items-center gap-x-2 gap-y-1.5">
        <If when={props.onBack}>
          {(back) => (
            <View role="button" testID="pr-back" accessibilityLabel="返回" onPress={back()}
              class="h-6 w-6 shrink-0 items-center justify-center rounded-full hover:bg-fill-weak active:bg-fill">
              <Icon name="chevronLeft" size={15} color={ink.subtitle} />
            </View>
          )}
        </If>
        <Text testID="pr-repo" class="min-w-0 shrink truncate text-sm text-subtitle">{ctx.target.repo}</Text>
        <View role="link" testID="pr-number" accessibilityLabel={`在 GitHub 打开 #${ctx.target.number}`} onPress={link}
          class="shrink-0 flex-row items-center gap-1">
          <Text class="text-sm font-semibold" style={{ color: ctx.target.kind === "pr" ? ink.dsh : ink.successFg }}>{`#${ctx.target.number}`}</Text>
          <View class="shrink-0"><Icon name="external" size={12} color={ctx.target.kind === "pr" ? ink.dsh : ink.successFg} /></View>
        </View>
        <View class="flex-1" />
        <If when={comments()}>
          {(count) => (
            <View testID="pr-comment-count" class="shrink-0 flex-row items-center gap-1">
              <View class="shrink-0"><Icon name="sideChat" size={15} color={ink.subtitle} /></View>
              <Text class="text-sm text-subtitle">{count()}</Text>
            </View>
          )}
        </If>
        <StatePill state={summary().state} draft={pr()?.draft === true && summary().state === "open"} kind={ctx.target.kind} />
        <If when={ctx.target.kind === "pr" && !props.checkout.attached()}><CheckoutMenu target={ctx.target} machine={props.machine} checkout={props.checkout} /></If>
        <If when={ctx.target.kind === "pr" && props.checkout.attached()}>
          <Text testID="pr-checkout-attached" class="shrink-0 text-xs text-description">{ATTACHED_CHECKOUT_TEXT}</Text>
        </If>
        <If when={props.gate().show}>
          <View class="shrink-0">
            <Button testID="pr-merge:tab" label="合并" variant="primary" compact disabled={!props.gate().enabled || props.merging()}
              onPress={props.onMerge} />
          </View>
        </If>
      </View>
      <Text testID="pr-title" class="select-text text-[19px] font-semibold leading-[26px] text-title">{summary().title}</Text>
      <View class="flex-row flex-wrap items-center gap-x-2 gap-y-1">
        <If when={summary().author}>
          {(author) => (
            <>
              <Avatar login={author().login} />
              <Text testID="pr-author" class="min-w-0 shrink truncate text-sm font-semibold text-body">{author().login}</Text>
            </>
          )}
        </If>
        <Live testID="pr-updated" class="text-sm text-description" read={(now) => `· 更新于 ${ago(summary().updatedAt, now || Date.now())}`} />
        <View class="min-w-2 flex-1" />
        <If when={ctx.target.kind === "pr"}>
          <View class="min-w-0 max-w-full flex-row items-center gap-0.5">
            <Text testID="pr-checkout-command" class="min-w-0 shrink select-text font-mono text-xs text-description">{checkoutCommand(ctx.target.number)}</Text>
            <CopyButton iconOnly text={checkoutCommand(ctx.target.number)} testID="pr-copy-checkout" />
          </View>
        </If>
      </View>
      <If when={pr()}>
        {(value) => (
          <View class="flex-row flex-wrap items-center gap-x-2 gap-y-1">
            <Text testID="pr-base" class="min-w-0 shrink font-mono text-xs text-description">{value().baseBranch}</Text>
            <Text class="shrink-0 font-mono text-xs text-helper">←</Text>
            <Text ref={measured("desk:pr-head")} testID="pr-head" class="min-w-0 shrink font-mono text-xs text-description">{value().headBranch}</Text>
            <View class="min-w-2 flex-1" />
            <View testID="pr-diffstat" class="shrink-0 flex-row items-center gap-1.5">
              <View class="shrink-0"><Icon name="file" size={14} color={ink.subtitle} /></View>
              <Text class="text-[13px] text-subtitle">{`${value().changedFiles} 个文件`}</Text>
              <Text class="font-mono text-xs font-semibold text-success-fg">{`+${value().additions}`}</Text>
              <Text class="font-mono text-xs font-semibold text-danger">{`−${value().deletions}`}</Text>
            </View>
          </View>
        )}
      </If>
    </View>
  );
}

function TabRow(props: { ctx: PrPanelContext }) {
  const { ctx } = props;
  // 检查 is not one of the board's segments; while it is the view, it shows as the selected one, and any other segment leads back.
  const segments = () => (ctx.tab() === "checks" ? [...PANEL_SEGMENTS[ctx.target.kind], "checks" as const] : PANEL_SEGMENTS[ctx.target.kind]);
  const checks = () => ctx.section("checks");
  // The 检查 view has its own summary line, so the tab row does not say it twice.
  const line = () => (checks().loaded && ctx.tab() !== "checks" ? checksLine(summarizeChecks(checks())) : null);
  const tone = () => checksTone(summarizeChecks(checks()));
  return (
    <If when={segments().length}>
      <View testID="pr-tabs" class="min-h-[52px] flex-row flex-wrap items-center gap-x-2 gap-y-1.5 border-y border-hairline px-5 py-2">
        <Tabs class="h-9 shrink-0 flex-row items-center gap-0.5 rounded-full border border-hairline bg-fill-weak p-0.5">
          <Each of={segments() as PanelTab[]} key={(tab) => tab}>
            {(tab) => (
              <Tab testID={`pr-tab:${tab()}`} accessibilityLabel={TAB_LABEL[tab()]} selected={ctx.tab() === tab()}
                onPress={() => ctx.openTab(tab())}
                class="h-[30px] shrink-0 items-center justify-center rounded-full px-3.5"
                classList={{ "border border-hairline bg-surface shadow-xs": ctx.tab() === tab() }}>
                <Text class="text-sm font-medium" classList={{ "text-title": ctx.tab() === tab(), "text-description": ctx.tab() !== tab() }}>{TAB_LABEL[tab()]}</Text>
              </Tab>
            )}
          </Each>
        </Tabs>
        <View class="flex-1" />
        <If when={line()}>
          {(text) => (
            <View ref={measured("desk:pr-checks-status")} role="button" testID="pr-checks-status" accessibilityLabel={text()} onPress={() => ctx.openTab("checks")}
              class="min-w-0 max-w-full shrink flex-row items-center gap-1.5 rounded-full px-2 py-1 active:bg-fill-weak">
              <View class="shrink-0">
                <If when={tone() === "danger"} else={<Icon name={tone() === "success" ? "check" : "spinner"} size={15} color={toneInk(tone())} />}>
                  <Glyph name="circleX" size={15} color={toneInk(tone())} />
                </If>
              </View>
              <Text class="min-w-0 shrink truncate text-[13px]" style={{ color: toneInk(tone()) }}>{text()}</Text>
            </View>
          )}
        </If>
      </View>
    </If>
  );
}

const LAYOUTS: Record<PanelTab, ViewLayout> = { summary: summaryLayout, timeline: timelineLayout, code: codeLayout, checks: checksLayout };

/** A thread record's PR (the cached snapshot a client without the preview source keeps), read-only: what the record holds and
 * nothing the preview would add. */
function RecordPanel(props: { store: Store; pr: () => PullRequest; machine: () => string; onBack?: () => void }) {
  const pr = props.pr;
  const counts = () => {
    const count = (state: PullRequest["checks"][number]["state"]) => pr().checks.filter((check) => check.state === state).length;
    const failed = count("failed"), pending = count("pending"), skipped = count("skipped");
    const total = pr().checks.length;
    const parts = [`${count("passed")} 项通过`];
    if (failed) parts.push(`${failed} 项失败`);
    if (pending) parts.push(`${pending} 项进行中`);
    if (skipped) parts.push(`${skipped} 项跳过`);
    return { total, text: `${total} 项中 ${parts.join("，")}`, tone: failed ? "danger" as const : pending ? "warning" as const : "success" as const };
  };
  const people = () => reviewersOf(pr().reviews.map((review, index) => ({
    id: String(index), author: { login: review.author }, state: review.state.toUpperCase(), body: "", bodyTruncated: false, at: index,
  })));
  return (
    <View testID="pr-record" class="min-h-0 flex-1">
      <View class="gap-2.5 px-5 pb-3.5 pt-3">
        <View class="min-h-7 flex-row flex-wrap items-center gap-x-2 gap-y-1.5">
          <If when={props.onBack}>
            {(back) => (
              <View role="button" testID="pr-back" accessibilityLabel="返回" onPress={back()} class="h-6 w-6 shrink-0 items-center justify-center rounded-full hover:bg-fill-weak active:bg-fill">
                <Icon name="chevronLeft" size={15} color={ink.subtitle} />
              </View>
            )}
          </If>
          <Text class="min-w-0 shrink truncate text-sm text-subtitle">{pr().repo}</Text>
          <Text class="shrink-0 text-sm font-semibold" style={{ color: ink.dsh }}>{`#${pr().number}`}</Text>
          <View class="flex-1" />
          <StatePill state={pr().state} draft={pr().draft === true && pr().state === "open"} kind="pr" />
        </View>
        <Text testID="pr-title" class="select-text text-[19px] font-semibold leading-[26px] text-title">{pr().title}</Text>
        <View class="flex-row flex-wrap items-center gap-x-2 gap-y-0.5">
          <Text class="min-w-0 shrink font-mono text-xs text-description">{pr().baseBranch}</Text>
          <Text class="shrink-0 font-mono text-xs text-helper">←</Text>
          <Text class="min-w-0 shrink font-mono text-xs text-description">{pr().headBranch}</Text>
        </View>
      </View>
      <Scroll class="min-h-0 flex-1" contentClass="gap-2.5 px-5 pb-4 pt-1.5">
        <If when={counts().total}>
          <Text testID="pr-record-checks" class="text-[13px]" style={{ color: toneInk(counts().tone) }}>{counts().text}</Text>
        </If>
        <Each of={people()} key={(person) => person.login}>
          {(person) => (
            <View class="flex-row items-center gap-2">
              <Avatar login={person().login} />
              <Text class="min-w-0 flex-1 truncate text-sm text-body">{person().login}</Text>
              <Text class="shrink-0 text-[13px] text-description">{REVIEWER_LABEL[person().state]}</Text>
            </View>
          )}
        </Each>
      </Scroll>
      <View testID="pr-record-footer" class="min-h-[34px] flex-row items-center gap-2 border-t border-hairline bg-fill-weak px-3.5 py-1.5">
        <View class="h-[7px] w-[7px] shrink-0 rounded-full bg-helper" />
        <Text class="min-w-0 flex-1 text-xs text-description">已存快照 · 现在读不了最新</Text>
      </View>
    </View>
  );
}

/** The view an opener asked for (the right panel's 差异 asks for 代码): `peek` reads it, `done` takes it once the panel has a session
 * to show it with. It applies once: later the person's own choice of tab stands and a remount does not bring it back, while a reset
 * of the panel that happens before it is taken (the thread loading, the source arriving) still opens on it. */
export type PrViewRequest = { peek: () => PanelTab | undefined; done: () => void };

/** `target`: what to read; null while there is nothing (the empty state). `onBack` draws the board's back arrow. */
export function PrPanel(props: { store: Store; target: () => GitHubTarget | null; onBack?: () => void; request?: PrViewRequest }) {
  const { store } = props;
  const ctl = createPrPanelController({
    source: () => store.source.githubPreviews,
    // The selected thread, once it is loaded: a switch never reads for the new thread with the old thread's PR.
    thread: () => (store.loadedId() === store.selectedId() ? store.selectedId() : null),
    connection: () => store.connection(),
    ...(props.request && { initialTab: props.request.peek }),
  }, props.target);
  const machine = () => {
    const id = store.summary()?.location.machineId;
    return id ? store.machineLabel(id) : "线程所在机器";
  };
  const kind = () => props.target()?.kind ?? "pr";
  const ctx: PrPanelContext = ctl.context(() => props.target()!);
  // A request made while the panel shows (the tab opened again), or one that waited for a session to show it with.
  effect(() => {
    const view = props.request?.peek();
    if (view && ctl.opened()) untracked(() => {
      ctx.openTab(view);
      props.request?.done();
    });
  });

  const merge = createSquashMerge(store);
  const gate = computed((): MergeGate => {
    const view = ctl.view();
    const none: MergeGate = { show: false, enabled: false, block: null };
    const target = props.target();
    if (view.kind !== "ready" || view.overview.kind !== "pr" || !target) return none;
    const checks = ctx.section("checks");
    const ref: PullRequestRef = { repo: target.repo, number: target.number };
    const sha = view.overview.summary.headSha;
    const thread = store.selectedId();
    const record = store.pullRequest(ref);
    const data = ctl.data();
    return mergeGate({
      overview: view.overview,
      checks: { summary: checks.loaded ? summarizeChecks(checks) : null, error: !!checks.error, stale: checks.stale },
      offline: isOffline(view),
      fresh: data?.status === "ready" && !data.refreshing && !data.error && view.notice === null,
      confirm: confirmBlock({
        readOnly: store.readOnly(), connected: store.connection() === "connected", expectedHeadSha: sha,
        confirmable: !!thread && store.canConfirmPullRequest(thread, ref, sha),
        record: record && {
          state: record.state, draft: record.draft === true, headSha: record.headSha, syncFailed: record.snapshot?.syncFailed === true,
          checksPassed: record.checks.every((check) => check.state === "passed" || check.state === "skipped"),
        },
      }),
    });
  });
  const viewProps: PrViewProps = { ctx, store, gate, machine };
  // The signed 检出 (#688): offered only while the panel shows the machine's fresh read of a PR, on a project thread that can write.
  const offer = computed(() => {
    const view = ctl.view();
    const data = ctl.data();
    return checkoutOffer({
      supported: !!store.source.checkoutPullRequest, readOnly: store.readOnly(), connected: store.connection() === "connected",
      scratch: store.summary()?.location.scratch === true, located: !!store.summary()?.location.machineId,
      fresh: view.kind === "ready" && view.notice === null && data?.status === "ready" && !data.error && store.loadedId() === store.selectedId(),
      overview: view.kind === "ready" ? view.overview : null,
    });
  });
  const checkout = createPrCheckout(store, {
    machine,
    refresh: () => void ctl.refresh(),
    head: () => {
      const view = ctl.view();
      return view.kind === "ready" && view.overview.kind === "pr" ? view.overview.summary.headSha : null;
    },
  });
  const checkoutControl: CheckoutControl = {
    attached: () => !!store.summary()?.attachment,
    available: () => offer() !== null && !store.summary()?.attachment,
    busy: checkout.pending,
    sending: checkout.sending,
    run: () => {
      const current = offer();
      if (current) void checkout.run(current);
    },
  };
  const mergeNow = () => {
    const target = props.target();
    const view = ctl.view();
    if (!target || view.kind !== "ready" || view.overview.kind !== "pr" || !gate().enabled) return;
    void merge.confirm({ repo: target.repo, number: target.number, headSha: view.overview.summary.headSha }, () => void ctl.refresh());
  };

  const ready = () => {
    const view = ctl.view();
    return view.kind === "ready" ? view : null;
  };
  const refusal = () => {
    const view = ctl.view();
    return view.kind === "ready" || view.kind === "loading" ? null : view;
  };
  // A client with no preview source that still holds the thread's own record of this PR shows that, read-only.
  const record = () => {
    const view = ctl.view();
    const target = props.target();
    if (view.kind !== "blocked" || view.reason !== "no_source" || !target || target.kind !== "pr") return undefined;
    return store.pullRequest({ repo: target.repo, number: target.number });
  };
  const footer = (now: number) => panelFooter(ctl.view(), machine(), now);
  const stale = () => !!ready()?.notice;
  const layout = (): ViewLayout => (ctx.target.kind === "issue" ? issueLayout : LAYOUTS[ctx.tab()]);
  const body = () => (
    <>
      <If when={ctx.target.kind === "issue"}><IssueView {...viewProps} /></If>
      <If when={ctx.target.kind === "pr" && ctx.tab() === "summary"}><Summary {...viewProps} /></If>
      <If when={ctx.target.kind === "pr" && ctx.tab() === "timeline"}><TimelineView {...viewProps} /></If>
      <If when={ctx.target.kind === "pr" && ctx.tab() === "code"}><CodeView {...viewProps} /></If>
      <If when={ctx.target.kind === "pr" && ctx.tab() === "checks"}><ChecksView {...viewProps} /></If>
    </>
  );

  return (
    <View testID="pr-panel" class="min-h-0 flex-1 bg-surface">
      <View testID="pr-tab" class="min-h-0 flex-1">
        <If when={record()}>
          {(pr) => <RecordPanel store={store} pr={pr} machine={machine} {...(props.onBack && { onBack: props.onBack })} />}
        </If>
        <If when={!record()}>
          <If when={ready()} else={
            <If when={refusal()} else={<Skeleton />}>
              {(view) => (
                <StateView testID={`pr-state:${view().kind === "blocked" ? (view() as { reason: string }).reason : view().kind}`}
                  read={(now) => stateCopy(view(), kind(), machine(), now)} onRetry={() => void ctl.refresh()} />
              )}
            </If>
          }>
            {(view) => (
              <View class="min-h-0 flex-1">
                <If when={noticeText(view().notice, machine(), Date.now())}>
                  {(notice) => (
                    <Banner testID="pr-notice" tone="warning" class="mx-5 mt-4"
                      icon={<Glyph name="wifiOff" size={15} color={ink.warningFg} />}
                      text={<Live class="text-[13px] leading-5 text-warning-fg" read={(now) => noticeText(view().notice, machine(), now || Date.now())?.text} />}
                      action={{ label: "重试", testID: "pr-retry", onPress: () => void ctl.refresh(), leading: <Icon name="refresh" size={13} color={ink.warningFg} /> }} />
                  )}
                </If>
                <View class="min-h-0 flex-1" classList={{ "opacity-60": stale() }}>
                  <Header {...viewProps} {...(props.onBack && { onBack: props.onBack })} merging={merge.pending} onMerge={mergeNow} checkout={checkoutControl} />
                  <TabRow ctx={ctx} />
                  <If when={layout() === "scroll"} else={<View testID="pr-full" class="min-h-0 flex-1">{body()}</View>}>
                    <Scroll testID="pr-scroll" class="min-h-0 flex-1" contentClass="px-5 pb-4 pt-1.5">{body()}</Scroll>
                  </If>
                </View>
              </View>
            )}
          </If>
        </If>
      </View>
      <If when={!record()}><Footer read={footer} onRefresh={() => void ctl.refresh()} /></If>
    </View>
  );
}
