import { useEffect, useMemo } from "react";
import { github, isThreadHandedOver, type BosunDataSource, type ThreadSnapshot } from "@bosun/client-core";
import { MessageLinksContext, type MessageLinks } from "../../markdown/context.ts";
import { usePanelOpeners } from "../../state/panel-openers.ts";
import { Icon } from "../Icon.tsx";
import { CopyButton } from "../kit.tsx";
import { SegmentedControl } from "../Primitives.tsx";
import { CheckoutMenu, MergeButton } from "./actions.tsx";
import { CodeView, Counts } from "./CodeView.tsx";
import { Avatar, Banner, Footer, Live, OutLink, RetryButton, Skeleton, StateView } from "./parts.tsx";
import { checkCounts, usePrPanel } from "./usePrPanel.ts";
import { Checks, Issue, Summary, Timeline } from "./views.tsx";
import "../../styles/pr-panel.css";

const STATE_LABEL = { open: "打开", merged: "已合并", closed: "已关闭", draft: "草稿" };

export interface PrPanelProps {
  source: BosunDataSource;
  snapshot: ThreadSnapshot;
  target: github.GitHubTarget;
  /** The tab to show, asked for again with each new `request`. */
  ask?: github.PanelTab | undefined;
  request?: unknown;
}

/** One pull request or issue of a thread's repository, read by the thread's machine. */
export function PrPanel({ source, snapshot, target, ask, request }: PrPanelProps) {
  const { summary: thread } = snapshot;
  const ctx = usePrPanel(source, thread.id, target, ask);
  const { openTab, view } = ctx;
  useEffect(() => { if (ask) openTab(ask); }, [ask, request, openTab]);
  const machine = thread.location.machineName || "线程所在机器";

  const content = () => {
    if (view.kind === "loading") return <Skeleton />;
    if (view.kind !== "ready") {
      const testId = `pr-state:${view.kind === "blocked" ? view.reason : view.kind}`;
      return <StateView testId={testId} read={now => github.stateCopy(view, target.kind, machine, now)} onRetry={ctx.refresh} />;
    }
    const { overview, notice } = view;
    const { summary } = overview;
    const pr = overview.kind === "pr" ? overview.summary : undefined;
    const checks = ctx.section("checks");
    const counts = checkCounts(ctx);
    const line = counts && ctx.tab !== "checks" ? github.checksLine(counts) : null;
    const comments = github.commentCount(ctx.section("comments"));
    const connected = source.connection() === "connected";
    const readOnly = isThreadHandedOver(thread) || thread.location.machineRemoved === true || thread.imported === true;
    const own = thread.pullRequest;
    const record = own?.number === target.number && own.repo.toLowerCase() === target.repo ? own.record : undefined;
    const commit = pr && { repo: target.repo, number: target.number, expectedHeadSha: pr.headSha };
    const gate = github.mergeGate({
      overview, offline: github.isOffline(view), fresh: ctx.fresh,
      checks: { summary: counts, error: checks.error !== null, stale: checks.stale },
      confirm: github.confirmBlock({
        readOnly, connected, record, expectedHeadSha: pr?.headSha ?? "",
        confirmable: !readOnly && connected && commit !== undefined && github.canMerge(own, commit),
      }),
    });
    const offer = github.checkoutOffer({
      supported: source.checkoutPullRequest !== undefined, readOnly, connected, fresh: ctx.fresh, overview,
      scratch: thread.location.workspaceMode === "scratch", located: Boolean(thread.location.machineId),
    });
    const state = pr?.draft && summary.state === "open" ? "draft" : summary.state;
    const segments = github.PANEL_SEGMENTS[target.kind];
    const tabs = ctx.tab === "checks" ? [...segments, "checks" as const] : segments;
    const warning = github.noticeText(notice, machine, Date.now());
    const actions = pr && { source, thread, machine, ctx, head: pr.headSha };
    return (
      <>
        {warning && (
          <Banner tone="warning" icon="wifi-off" testId="pr-notice" action={<RetryButton testId="pr-retry" onRetry={ctx.refresh} />}>
            <Live read={now => github.noticeText(notice, machine, now)?.text} />
          </Banner>
        )}
        <header className="pr-head" data-stale={notice !== null || undefined}>
          <div className="pr-line">
            <span className="truncate" data-testid="pr-repo">{target.repo}</span>
            <OutLink className="pr-number" href={github.githubUrl(target)} label={`在 GitHub 打开 #${target.number}`} testId="pr-number">#{target.number}</OutLink>
            <span className="pr-line pr-line__end">
              {comments && <span className="pr-line pr-note" data-testid="pr-comment-count" title="评论"><Icon name="side-chat" size={15} />{comments}</span>}
              <span className="pr-state-pill" data-state={state} data-kind={target.kind} data-testid="pr-state">{pr && <Icon name="pull-request" size={12} />}{STATE_LABEL[state]}</span>
              {actions && <CheckoutMenu {...actions} offer={offer} />}
              {actions && gate.show && source.mergePullRequest && <MergeButton variant="primary" source={source} threadId={thread.id} repo={target.repo} number={target.number} head={pr.headSha} enabled={gate.enabled} onRefresh={ctx.refresh} />}
            </span>
          </div>
          <h2 data-testid="pr-title">{summary.title}</h2>
          <div className="pr-line">
            {summary.author && <><Avatar login={summary.author.login} /><strong className="truncate" data-testid="pr-author">{summary.author.login}</strong></>}
            <Live className="pr-note" testId="pr-updated" read={now => `· 更新于 ${github.ago(summary.updatedAt, now)}`} />
            {pr && (
              <span className="pr-line">
                <span className="mono pr-place" data-testid="pr-checkout-command">{github.checkoutCommand(target.number)}</span>
                <CopyButton inline text={github.checkoutCommand(target.number)} name="复制检出命令" testId="pr-copy-checkout" />
              </span>
            )}
          </div>
          {pr && (
            <div className="pr-line">
              <span className="mono pr-place" data-testid="pr-base">{pr.baseBranch}</span><span className="pr-note" aria-hidden="true">←</span>
              <span className="mono pr-place" data-testid="pr-head">{pr.headBranch}</span>
              <span className="pr-line pr-line__end" data-testid="pr-diffstat"><Icon name="file" size={14} />{pr.changedFiles} 个文件<Counts row={pr} /></span>
            </div>
          )}
        </header>
        {segments.length > 0 && (
          <div className="pr-tabs">
            <SegmentedControl items={tabs.map(id => ({ id, label: github.TAB_LABEL[id] }))} value={ctx.tab} label="PR 的内容" size="sm" onChange={openTab} testId="pr-tabs" />
            {line && (
              <button type="button" className="pr-quiet pr-tone" data-tone={github.checksTone(counts!)} data-testid="pr-checks-status" onClick={() => openTab("checks")}>
                <Icon name={{ danger: "circle-x", success: "check", warning: "circle-clock", muted: "circle-clock" }[github.checksTone(counts!)]} size={15} /><span className="truncate">{line}</span>
              </button>
            )}
          </div>
        )}
        <div className="pr-body" data-full={ctx.tab === "code" || undefined} data-stale={notice !== null || undefined}>
          {target.kind === "issue" ? <Issue ctx={ctx} overview={overview} />
            : ctx.tab === "summary" ? <Summary ctx={ctx} overview={overview} gate={gate} />
            : ctx.tab === "timeline" ? <Timeline ctx={ctx} overview={overview} />
            : ctx.tab === "code" ? <CodeView ctx={ctx} />
            : <Checks ctx={ctx} overview={overview} />}
        </div>
      </>
    );
  };
  const { openGitHub } = usePanelOpeners();
  const links = useMemo<MessageLinks>(() => ({
    ...(openGitHub ? {
      openGitHub: url => {
        const linked = github.githubLink(url);
        if (linked?.repo !== target.repo) return false;
        openGitHub(thread.id, linked);
        return true;
      },
    } : {}),
  }), [openGitHub, thread.id, target.repo]);
  return (
    <div className="pr-panel" data-testid="pr-panel" tabIndex={-1}>
      <MessageLinksContext.Provider value={links}><div className="pr-panel__main">{content()}</div></MessageLinksContext.Provider>
      <Footer read={now => github.panelFooter(view, machine, now)} onRefresh={ctx.refresh} />
    </div>
  );
}
