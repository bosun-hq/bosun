import { useMemo } from "react";
import { github } from "@bosun/client-core";
import { Icon } from "../Icon.tsx";
import { MarkdownBody } from "../MarkdownBody.tsx";
import { Ago, Avatar, Banner, Fold, GONE, Live, MoreRows, OutLink, RetryButton, SectionState } from "./parts.tsx";
import { checkCounts, type PrPanelContext } from "./usePrPanel.ts";

interface ViewProps {
  ctx: PrPanelContext;
  overview: github.GitHubOverview;
}

const CUT = "内容过长，已截断";

function Comment({ row, testId }: { row: github.GitHubComment; testId: string }) {
  return (
    <article className="pr-comment" data-testid={testId}>
      <div className="pr-line">
        <Avatar login={row.author?.login ?? "?"} />
        <strong className="truncate">{row.author?.login ?? GONE}</strong>
        <Ago at={row.at} />
      </div>
      {row.path && <span className="mono pr-place">{row.line ? `${row.path}:${row.line}` : row.path}</span>}
      {row.body && <MarkdownBody markdown={row.body} size="card" />}
      {row.bodyTruncated && <span className="pr-note">{CUT}</span>}
    </article>
  );
}

function Description({ ctx, overview, trailing }: ViewProps & { trailing?: string | undefined }) {
  const { body, bodyTruncated } = overview.summary;
  const [open, setOpen] = ctx.remember("description", true);
  if (!body) return null;
  return (
    <section className="pr-section">
      <Fold title="描述" testId="pr-description-toggle" open={open} onToggle={() => setOpen(!open)} trailing={trailing && <span className="pr-note" data-testid="issue-progress">{trailing}</span>} />
      {open && (
        <div data-testid="pr-description">
          <MarkdownBody markdown={body} size="card" />
          {bodyTruncated && <p className="pr-note">{CUT} · <OutLink href={github.githubUrl(ctx.target)} testId="pr-description-truncated">在 GitHub 查看完整描述</OutLink></p>}
        </div>
      )}
    </section>
  );
}

const REVIEWER_TONE: Record<github.ReviewerState, string> = { approved: "success", changes_requested: "danger", commented: "neutral" };

/** 摘要: why the merge is off, who reviewed, the description, the checks and the comments. */
export function Summary({ ctx, overview, gate }: ViewProps & { gate: github.MergeGate }) {
  const comments = ctx.section("comments");
  const reviews = ctx.section("reviews");
  const counts = checkCounts(ctx);
  const people = reviews.loaded ? github.reviewers(reviews.items) : [];
  const note = github.mergeNote(gate.block);
  const [newestFirst, setNewestFirst] = ctx.remember("newest-first", true);
  // Until the last page is in, the rows are the oldest ones, and they stay in order.
  const complete = comments.loaded && !comments.more && !comments.truncated;
  const rows = newestFirst && complete ? [...comments.items].reverse() : comments.items;
  const count = github.commentCount(comments);
  const row = counts && github.checksRowText(counts);
  return (
    <div className="pr-view" data-testid="pr-summary">
      {note && (
        <Banner tone={note.tone} icon="alert" testId="pr-merge-note" action={note.action === "checks"
          ? <button type="button" className="pr-banner__action" data-testid="pr-view-checks" onClick={() => ctx.openTab("checks")}>查看检查</button>
          : note.action === "retry" ? <RetryButton testId="pr-merge-note-retry" onRetry={() => ctx.retry("checks")} /> : undefined}>
          {note.text}
        </Banner>
      )}
      {people.length > 0 && (
        <div className="pr-reviewers" data-testid="pr-reviewers">
          <span className="pr-reviewers__label"><Icon name="users" size={15} />审查者</span>
          <div className="pr-reviewers__people">
            {people.map(({ login, state }) => (
              <span key={login} className="pr-line" data-testid={`pr-reviewer:${login}`}>
                <Avatar login={login} />
                <span className="truncate">{login}</span>
                <span className={`badge badge--${REVIEWER_TONE[state]}`}>{github.REVIEWER_LABEL[state]}</span>
              </span>
            ))}
          </div>
        </div>
      )}
      <Description ctx={ctx} overview={overview} />
      {row && (
        <button type="button" className="pr-heading" data-testid="pr-checks-row" onClick={() => ctx.openTab("checks")}>
          检查<Icon name="chevron-right" size={13} /><span className="pr-tone" data-tone={github.checksTone(counts!)}>{row}</span>
        </button>
      )}
      <section className="pr-section">
        <div className="pr-line pr-line--between">
          <strong className="pr-heading" data-testid="pr-comments-title">{`评论${count ? ` (${count})` : ""}`}</strong>
          {complete && comments.items.length > 1 && (
            <button type="button" className="pr-quiet" data-testid="pr-comments-order" onClick={() => setNewestFirst(!newestFirst)}>
              <Icon name="clock" size={13} />{newestFirst ? "最新在前" : "最早在前"}
            </button>
          )}
        </div>
        {rows.map(entry => <Comment key={entry.id} row={entry} testId={`pr-comment:${entry.id}`} />)}
        <SectionState ctx={ctx} section="comments" testId="pr-comments" failed="无法读取评论" />
        {comments.loaded && comments.items.length === 0 && <p className="pr-note" data-testid="pr-comments-empty">还没有评论</p>}
        <MoreRows ctx={ctx} section="comments" label="显示更多评论" testId="pr-comments" truncated={<p className="pr-note">评论过多，只显示前面的部分</p>} />
      </section>
    </div>
  );
}

const EVENT_ICON: Record<github.TimelineIcon, string> = {
  pullRequest: "pull-request", commit: "git-commit", comment: "message", approve: "eye", changes: "circle-x", close: "circle-x",
  branch: "branch", people: "users", label: "list", link: "link", edit: "edit", dot: "",
};

function Event({ ctx, row }: { ctx: PrPanelContext; row: github.TimelineRow }) {
  const [open, setOpen] = ctx.remember(`event:${row.id}`, false);
  const shut = github.folded(row, open);
  const icon = EVENT_ICON[row.icon];
  return (
    <li className="pr-event" data-testid={`pr-event:${row.id}`}>
      <span className="pr-event__icon" data-tone={row.tone}>{icon ? <Icon name={icon} size={14} /> : <i />}</span>
      <div className="pr-event__body">
        <span>{row.actor && <strong>{row.actor} </strong>}{row.text} <Ago at={row.at} /></span>
        {row.body && (
          <div className="pr-event__text">
            {row.body.place && <span className="mono pr-place">{row.body.place}</span>}
            <div data-folded={shut || undefined}><MarkdownBody markdown={row.body.markdown} size="card" /></div>
            {row.body.truncated && <span className="pr-note">{CUT}</span>}
            {row.body.long && (
              <button type="button" className="pr-quiet" aria-expanded={!shut} data-testid={`pr-event-fold:${row.id}`} onClick={() => setOpen(!open)}>
                <Icon name={shut ? "chevron-down" : "chevron-right"} size={12} />{shut ? "展开" : "收起"}
              </button>
            )}
          </div>
        )}
      </div>
    </li>
  );
}

/** 动态: what happened on the pull request, oldest first. */
export function Timeline({ ctx, overview }: ViewProps) {
  const section = ctx.section("timeline");
  const rows = github.timelineRows({
    kind: overview.kind,
    opened: { author: overview.summary.author, createdAt: overview.summary.createdAt },
    events: section.items, comments: ctx.section("comments").items, reviews: ctx.section("reviews").items,
  });
  return (
    <div className="pr-view" data-testid="pr-timeline">
      <ol className="pr-events">{rows.map(row => <Event key={row.id} ctx={ctx} row={row} />)}</ol>
      <div className="pr-events__end">
        <SectionState ctx={ctx} section="timeline" testId="pr-timeline" failed="无法读取动态" />
        {section.loaded && section.items.length === 0 && <p className="pr-note" data-testid="pr-timeline-empty">还没有其他动态</p>}
        <MoreRows ctx={ctx} section="timeline" testId="pr-timeline" truncated={<p className="pr-note">动态过多，只显示前面的部分</p>} />
      </div>
    </div>
  );
}

const CHECK_ICON: Record<github.CheckKind, string> = {
  failed: "circle-x", action_required: "error-circle", expired: "circle-minus", cancelled: "stop-circle", pending: "circle-clock", unknown: "help",
  passed: "circle-check", skipped: "circle-slash", neutral: "circle-minus",
};
const checkTone = (kind: github.CheckKind) =>
  kind === "passed" ? "success" : github.isFailedKind(kind) ? "danger" : kind === "pending" ? "warning" : "muted";

/** 检查: one row for each check, the failed ones first, and how long each took. */
export function Checks({ ctx }: ViewProps) {
  const checks = ctx.section("checks");
  const { repo } = ctx.target;
  const rows = useMemo(() => github.dedupeChecks(checks.items), [checks.items]);
  const summary = github.summarizeChecks({ ...checks, items: rows });
  const labels = github.workflowLabels(rows, repo);
  const ranking = github.rankingToDraw({ ...checks, items: rows }, repo, null);
  // The clock of a saved read stands still, because a check that ran then may be done now.
  const snapshotAt = ctx.fresh && !checks.stale ? null : checks.fetchedAt;
  const url = github.checksUrl(ctx.target);
  return (
    <div className="pr-view" data-testid="pr-checks">
      {rows.length > 0 && (
        <div className="pr-line pr-line--between">
          <span><strong>检查</strong> <span className="pr-tone" data-tone={github.checksTone(summary)} data-testid="pr-checks-summary">{github.checksLine(summary)}</span></span>
          {url && <OutLink className="pr-pill" href={url} testId="pr-checks-github">在 GitHub 查看</OutLink>}
        </div>
      )}
      <ul className="pr-checks">
        {github.groupChecks(rows).flatMap(({ kind, rows: group }) => group.map(row => {
          const page = github.checkRunUrl(row, repo);
          return (
            <li key={row.id} className="pr-check" data-testid={`pr-check:${row.id}`}>
              <span className="pr-tone" data-tone={checkTone(kind)} role="img" aria-label={github.CHECK_KIND_LABEL[kind]}><Icon name={CHECK_ICON[kind]} size={16} /></span>
              <strong className="truncate">{row.name}</strong>
              {labels.has(row.id) && <span className="truncate pr-check__label">{labels.get(row.id)}</span>}
              <Live className="pr-check__time tabular" read={now => github.checkTime(row, kind, now, snapshotAt, repo)} />
              {page && <OutLink href={page} label={`${row.name} 日志`} testId={`pr-check-link:${row.id}`}>日志</OutLink>}
            </li>
          );
        }))}
      </ul>
      {ranking.length > 0 && (
        <figure className="pr-ranking" data-testid="pr-checks-ranking">
          <figcaption>检查用时</figcaption>
          {ranking.map(({ key, label, value }) => (
            <div key={key} className="pr-ranking__row">
              <span className="truncate" title={label}>{label}</span>
              <span className="pr-ranking__track"><i style={{ width: `${Math.max(1, (value / Math.max(1, ranking[0]!.value)) * 100)}%` }} /></span>
              <span className="tabular">{github.formatDuration(value)}</span>
            </div>
          ))}
        </figure>
      )}
      {checks.loaded && rows.length === 0 && <p className="pr-note" data-testid="pr-checks-empty">没有检查</p>}
      <SectionState ctx={ctx} section="checks" testId="pr-checks-state" />
      {checks.truncated && <p className="pr-note" data-testid="pr-checks-truncated">{github.CHECKS_TRUNCATED}</p>}
    </div>
  );
}

/** An issue: its description with the finished points, what happened to it, and its comments. */
export function Issue({ ctx, overview }: ViewProps) {
  const timeline = ctx.section("timeline");
  const comments = ctx.section("comments");
  const progress = github.taskProgress(overview.summary.body, overview.summary.bodyTruncated);
  const activity = github.activityRows(timeline.items);
  const plan = github.commentsPlan(comments);
  const [open, setOpen] = ctx.remember("activity", true);
  return (
    <div className="pr-view" data-testid="pr-issue">
      <Description ctx={ctx} overview={overview} trailing={progress ? `${progress.text} 已完成` : undefined} />
      {github.activityVisible(activity, timeline) && (
        <section className="pr-section">
          <Fold title={timeline.loaded ? `活动 (${github.activityCount(activity, timeline)})` : "活动"} testId="issue-activity-toggle" open={open} onToggle={() => setOpen(!open)} />
          {open && (
            <>
              {activity.map(row => (
                <div key={row.id} className="pr-line" data-testid={`issue-activity:${row.id}`}>
                  <Avatar login={row.actor ?? "?"} />
                  <strong className="truncate">{row.actor ?? GONE}</strong>
                  <span className="truncate pr-note">· {row.text}</span>
                  <Live className="pr-note pr-line__end" read={now => github.ago(row.at, now)} />
                </div>
              ))}
              <SectionState ctx={ctx} section="timeline" testId="issue-activity" />
              <MoreRows ctx={ctx} section="timeline" label="显示更多活动" testId="issue-activity" truncated={<p className="pr-note">活动过多，只显示前面的部分</p>} />
            </>
          )}
        </section>
      )}
      <section className="pr-section">
        <strong className="pr-heading" data-testid="issue-comments-title">{plan.title}</strong>
        {plan.rows.map(row => <Comment key={row.id} row={row} testId={`issue-comment:${row.id}`} />)}
        <SectionState ctx={ctx} section="comments" testId="issue-comments" />
        {plan.empty && <p className="pr-note" data-testid="issue-comments-empty">还没有评论</p>}
        <MoreRows ctx={ctx} section="comments" label="显示更多评论" testId="issue-comments" truncated={<p className="pr-note">评论过多，只显示前面的部分</p>} />
      </section>
    </div>
  );
}

