// The view model of the PR and issue panel (Desktop-PR-Issue board). It maps what `source.githubPreviews` reports
// (`GitHubPreviewState`, #671, docs/protocol.md §5.6.2) to what the panel draws, and holds every rule the panel
// applies to that data: which view a state is, which sections a tab needs, how checks and reviews read, why a merge is
// disabled, what the 检出 menu offers, how a retry deadline counts down. It has no UI imports (nothing from `nsh`), so
// root `bun test` covers it (tests/client-pr-panel/).
//
// The boundary for the view PRs (动态, 代码, 检查, issue): a view reads `SectionView`s of its own sections and renders
// them. It never calls the panel, never decides when to load, never maps an error code. The session
// (src/data/pr-panel-session.ts) turns `wantsFor(kind, tab)` into `show` / `next` calls and the controller hands every view
// a `PrPanelContext`.
import type {
  GitHubCheck, GitHubOverview, GitHubPage, GitHubReview, GitHubSection, GitHubSectionItems, GitHubTarget,
} from "@bosun/protocol";
import type { GitHubPreviewFailure, GitHubPreviewState } from "./github-previews";

export type PanelKind = GitHubTarget["kind"];
export type PanelTab = "summary" | "timeline" | "code" | "checks";

/** Every view of a kind. The checks view is reached from 摘要 (the 检查 row, 查看检查) and from the check status on the tab row. */
export const PANEL_TABS: Record<PanelKind, readonly PanelTab[]> = {
  pr: ["summary", "timeline", "code", "checks"],
  issue: ["summary"],
};
/** The segmented control above the body (the board draws 摘要 / 动态 / 代码). */
export const PANEL_SEGMENTS: Record<PanelKind, readonly PanelTab[]> = {
  pr: ["summary", "timeline", "code"],
  issue: [],
};
export const TAB_LABEL: Record<PanelTab, string> = { summary: "摘要", timeline: "动态", code: "代码", checks: "检查" };

/** A section a view needs. `all` pages it to the end (bounded by the 200 rows of §5.6.2); otherwise the first page is enough. */
export type SectionWant = { section: GitHubSection; all?: boolean };

/** What each view loads, in order. 摘要 needs every review for the reviewers. `diff` is not here: the 代码 view asks for it
 * per file, through `ctx.show("diff")`. What every view needs (the header's check status, the merge gate, the comment
 * count) is `BASELINE_WANTS`, loaded whichever tab is shown. */
export const TAB_SECTIONS: Record<PanelKind, Partial<Record<PanelTab, readonly SectionWant[]>>> = {
  pr: {
    summary: [{ section: "reviews", all: true }],
    // The bodies of comments and reviews are joined to their events (src/data/pr-timeline.ts).
    timeline: [{ section: "timeline" }, { section: "reviews", all: true }, { section: "comments", all: true }],
    code: [{ section: "files" }],
    checks: [{ section: "checks", all: true }],
  },
  issue: {
    summary: [{ section: "comments" }, { section: "timeline" }],
  },
};

/** Loaded for every tab, after the tab's own sections: the header's comment count and the checks that the merge gate and the
 * tab row's status read. A refresh empties the port's pages, and without this a tab that does not list them would lose both. */
export const BASELINE_WANTS: Record<PanelKind, readonly SectionWant[]> = {
  pr: [{ section: "checks", all: true }, { section: "comments" }],
  issue: [{ section: "comments" }],
};

/** The sections to have loaded while `tab` shows: its own, then the baseline, each once. */
export function wantsFor(kind: PanelKind, tab: PanelTab): SectionWant[] {
  const out: SectionWant[] = [];
  for (const want of [...(TAB_SECTIONS[kind][tab] ?? []), ...BASELINE_WANTS[kind]]) {
    const prior = out.find((item) => item.section === want.section);
    if (!prior) out.push({ ...want });
    else if (want.all) prior.all = true;
  }
  return out;
}

/** How a view sits in the body: `scroll` is the shell's one Scroll with the 20pt gutters, `full` hands the view the whole
 * body to lay out and scroll itself (the board's 代码 figures 3 and 4). Each file in src/ui/pr-panel/views exports its own. */
export type ViewLayout = "scroll" | "full";

// ---------------------------------------------------------------- views

export type PanelNotice =
  /** The writer is offline: the overview is the cached one, from `at`. */
  | { kind: "offline"; at: number }
  /** GitHub asked us to wait; `retryAt` is the writer's own deadline, never estimated. */
  | { kind: "rate_limited"; retryAt: number; at: number }
  /** The refresh failed (`code`); the cached overview from `at` stays. */
  | { kind: "failed"; at: number; code: string };

export type BlockedReason =
  | "gh_not_logged_in" | "gh_missing" | "no_access" | "rate_limited"
  /** The writer does not know the preview operation (`unsupported_op`): an older bosund. */
  | "unsupported"
  /** This client has no preview source at all (a cached, read-only start): nothing to ask. */
  | "no_source"
  | "no_project" | "failed";

export type PanelView =
  | { kind: "loading" }
  | { kind: "ready"; overview: GitHubOverview; refreshing: boolean; notice: PanelNotice | null }
  | { kind: "blocked"; reason: BlockedReason; retryAt?: number; code?: string }
  /** The writer is offline and nothing is cached for this target. */
  | { kind: "offline" }
  /** `not_found` also is what the port reports while the thread's inventory is still loading, so it offers a retry. */
  | { kind: "empty"; reason: "no_target" | "not_found" };

/** Rejections that end in "the thread's machine cannot serve this" rather than a retry. */
const BLOCKED: Record<string, BlockedReason> = {
  gh_not_logged_in: "gh_not_logged_in",
  gh_missing: "gh_missing",
  github_no_access: "no_access",
  unsupported_op: "unsupported",
  unknown_project: "no_project",
};

/** Rejections that are a read in flight rather than an answer: the signed request outlived its deadline (`expired`) and the
 * writer's two in-flight reads per sender were taken (`busy`). The session reads again with `retryDelay`; once it `gaveUp` they
 * read as any other failure. */
export const RETRYABLE = new Set(["expired", "busy"]);

/** `state` is null when there is no source port or no target. */
export function panelView(
  state: GitHubPreviewState | null,
  options: { hasTarget: boolean; hasSource: boolean; hasThread?: boolean; gaveUp?: boolean },
): PanelView {
  if (!options.hasTarget) return { kind: "empty", reason: "no_target" };
  if (!options.hasSource) return { kind: "blocked", reason: "no_source" };
  // The thread of the selection is not loaded yet: there is nothing to ask, and nothing is wrong.
  if (options.hasThread === false || !state) return { kind: "loading" };
  const { overview, error } = state;
  const reopening = !!error && RETRYABLE.has(error.code) && !options.gaveUp;
  if (overview) {
    if (state.status === "ready" || !error) return { kind: "ready", overview, refreshing: state.refreshing, notice: null };
    if (reopening) return { kind: "ready", overview, refreshing: true, notice: null };
    return { kind: "ready", overview, refreshing: false, notice: noticeFor(error, overview.fetchedAt) };
  }
  if (!error || reopening) return { kind: "loading" };
  if (error.code === "machine_offline") return { kind: "offline" };
  if (error.code === "not_found") return { kind: "empty", reason: "not_found" };
  if (error.code === "rate_limited" && error.retryAt !== undefined) return { kind: "blocked", reason: "rate_limited", retryAt: error.retryAt };
  const reason = BLOCKED[error.code];
  return reason ? { kind: "blocked", reason } : { kind: "blocked", reason: "failed", code: error.code };
}

function noticeFor(error: GitHubPreviewFailure, at: number): PanelNotice {
  if (error.code === "machine_offline") return { kind: "offline", at };
  if (error.code === "rate_limited" && error.retryAt !== undefined) return { kind: "rate_limited", retryAt: error.retryAt, at };
  return { kind: "failed", at, code: error.code };
}

/** Reads that fail for a moment are asked again, at most this many times in a row. */
export const RETRY_LIMIT = 3;
const BUSY_BACKOFF_MS = [1_500, 3_000, 6_000];

/** When to read again after the overview failed with `code`, or null (an answer, not a hiccup). `expired` needs a new signed
 * request, so at once; `busy` waits for one of the writer's two in-flight reads to end. */
export function retryDelay(code: string | undefined, attempts: number): number | null {
  if (!code || !RETRYABLE.has(code) || attempts >= RETRY_LIMIT) return null;
  return code === "expired" ? 0 : BUSY_BACKOFF_MS[Math.min(attempts, BUSY_BACKOFF_MS.length - 1)]!;
}

/** The longest delay a timer takes (a 32-bit signed count of milliseconds); a larger one fires at once. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** When to read again after a rate limit: the writer's deadline and a quarter second, never a delay a timer cannot hold. */
export const retryTimerMs = (retryAt: number, now: number): number => Math.min(MAX_TIMER_MS, Math.max(0, retryAt - now) + 250);

/** A window coming forward or a wake does not read again while the overview is this fresh (the writer allows two reads in
 * flight per sender and GitHub counts them). */
export const FOCUS_FRESH_MS = 45_000;
export const focusIsFresh = (readAt: number | null, now: number): boolean => readAt !== null && now - readAt < FOCUS_FRESH_MS;

// ---------------------------------------------------------------- sections

/** What the session knows of one section's read: each section has its own, so a view that needs two (files and a diff) can load both. */
export type SectionStatus = { loading: boolean; error: GitHubPreviewFailure | null };

/** The port's state, plus what the session keeps for it: the pages of the previous snapshot until the new ones arrive (a
 * refresh empties the port's pages, and the summary must not flicker), and a status per section. */
export type PanelData = GitHubPreviewState & {
  stalePages: readonly GitHubPage[];
  sections: Readonly<Partial<Record<GitHubSection, SectionStatus>>>;
};

export type SectionView<S extends GitHubSection = GitHubSection> = {
  section: S;
  /** Every row received so far, in page order. */
  items: readonly GitHubSectionItems[S][];
  /** Rows are there (of this snapshot or, `stale`, of the previous one). */
  loaded: boolean;
  /** The rows are from the previous snapshot, until the new overview's pages arrive. */
  stale: boolean;
  /** A page after the last one received exists: ask `ctx.more(section)`. */
  more: boolean;
  /** The bounded capture omitted rows after the last page (§5.6.2): the list is a prefix. */
  truncated: boolean;
  /** Capture time of the section's pages, which is not the overview's. */
  fetchedAt: number | null;
  /** The panel is reading this section now. */
  loading: boolean;
  /** The last read of this section failed. */
  error: GitHubPreviewFailure | null;
};

export function sectionView<S extends GitHubSection>(
  state: GitHubPreviewState | PanelData | null, section: S,
): SectionView<S> {
  const own = state?.pages.filter(page => page.section === section) ?? [];
  const retained = own.length ? [] : ((state as PanelData | null)?.stalePages?.filter(page => page.section === section) ?? []);
  const pages = own.length ? own : retained;
  const last = pages.at(-1);
  const status = (state as PanelData | null)?.sections?.[section];
  return {
    section,
    items: pages.flatMap(page => page.items as unknown as GitHubSectionItems[S][]),
    loaded: pages.length > 0,
    stale: own.length === 0 && retained.length > 0,
    more: !!last && last.next !== null,
    truncated: !!last && last.truncated,
    fetchedAt: last?.fetchedAt ?? null,
    loading: status?.loading ?? false,
    error: status?.error ?? null,
  };
}

/** What the session does next to satisfy `wants`, or null. One read at a time, in the order of `wants`.
 * `failed` holds sections whose read already failed for this snapshot: they wait for a refresh, never loop. */
export type SectionStep = { op: "show" | "next"; section: GitHubSection };
export function sectionToLoad(
  state: GitHubPreviewState | PanelData | null, wants: readonly SectionWant[], failed: ReadonlySet<GitHubSection>,
): SectionStep | null {
  // The panel pages a ready overview only (a cached or offline one cannot).
  if (!state || state.status !== "ready" || !state.overview || state.loadingSection) return null;
  for (const want of wants) {
    if (failed.has(want.section)) continue;
    const view = sectionView(state, want.section);
    if (!view.loaded || view.stale) return { op: "show", section: want.section };
    if (want.all && view.more) return { op: "next", section: want.section };
  }
  return null;
}

/** What a view says for a section with no rows to draw (a loaded section draws its rows): the read, its failure, or that there
 * is nothing it can read now (offline, or a refresh that failed). */
export type SectionNote = "loading" | "error" | "uncached" | null;
export function sectionNote(view: Pick<SectionView, "loaded" | "loading" | "error">, can: { read: boolean; refreshing: boolean }): SectionNote {
  if (view.loaded) return null;
  if (view.error) return "error";
  if (view.loading || can.refreshing || can.read) return "loading";
  return "uncached";
}

// ---------------------------------------------------------------- checks and reviews

export type CheckState = "passed" | "failed" | "pending" | "skipped" | "unknown";

/** Check runs carry `status` (queued, in_progress, completed) and `conclusion`; commit statuses carry their state in both. */
export function checkState(row: Pick<GitHubCheck, "status" | "conclusion">): CheckState {
  const status = row.status.toLowerCase();
  const conclusion = row.conclusion?.toLowerCase() ?? null;
  if (status === "queued" || status === "in_progress" || status === "pending" || status === "waiting" || status === "requested") return "pending";
  switch (conclusion) {
    case "success": return "passed";
    case "neutral": case "skipped": return "skipped";
    case "failure": case "error": case "timed_out": case "cancelled": case "action_required": case "startup_failure": case "stale":
      return "failed";
    case "pending": return "pending";
    default: return "unknown";
  }
}

export type ChecksSummary = {
  total: number; passed: number; failed: number; pending: number; skipped: number; unknown: number;
  failedNames: string[];
  /** Every row was received: the counts are the checks, not a prefix of them. */
  complete: boolean;
  /** The capture itself omitted rows (more than the 200 of §5.6.2): reading further cannot make it complete. */
  truncatedRows: boolean;
};

export function summarizeChecks(view: Pick<SectionView<"checks">, "items" | "more" | "truncated">): ChecksSummary {
  const summary: ChecksSummary = { total: view.items.length, passed: 0, failed: 0, pending: 0, skipped: 0, unknown: 0, failedNames: [], complete: !view.more && !view.truncated, truncatedRows: view.truncated };
  for (const row of view.items) {
    const state = checkState(row);
    summary[state]++;
    if (state === "failed") summary.failedNames.push(row.name);
  }
  return summary;
}

export type StatusTone = "success" | "warning" | "danger" | "muted";
export const checksTone = (s: ChecksSummary): StatusTone =>
  s.failed ? "danger" : s.pending || !s.complete ? "warning" : s.total ? "success" : "muted";

/** The tab row's status: "5 项中 3 项通过，1 项失败，1 项进行中". Nothing when there are no checks. */
export function checksLine(s: ChecksSummary): string | null {
  if (!s.total) return s.truncatedRows ? "检查结果不完整" : null;
  const parts = [`${s.passed} 项通过`];
  if (s.failed) parts.push(`${s.failed} 项失败`);
  if (s.pending) parts.push(`${s.pending} 项进行中`);
  if (s.skipped) parts.push(`${s.skipped} 项跳过`);
  if (s.truncatedRows) return `只显示 ${s.total} 项，${parts.join("，")}`;
  return `${s.total}${s.complete ? "" : "+"} 项中 ${parts.join("，")}`;
}

/** The 检查 row of 摘要: "1 失败 · 1 进行中", or 全部通过. */
export function checksRowText(s: ChecksSummary): string | null {
  if (!s.total && !s.truncatedRows) return null;
  const parts: string[] = [];
  if (s.failed) parts.push(`${s.failed} 失败`);
  if (s.pending) parts.push(`${s.pending} 进行中`);
  if (!s.complete) parts.push(s.truncatedRows ? "检查结果不完整" : "检查加载中");
  return parts.length ? parts.join(" · ") : "全部通过";
}

export type ReviewerState = "approved" | "changes_requested" | "commented";
export type Reviewer = { login: string; state: ReviewerState };
export const REVIEWER_LABEL: Record<ReviewerState, string> = { approved: "已批准", changes_requested: "要求修改", commented: "已评论" };

/** One row per reviewer: the latest decision (approved or changes requested) stands over later comments, and a dismissal
 * clears it, as on GitHub. A review that is only pending is not a review yet. Reviews without an author are dropped. */
export function reviewers(rows: readonly GitHubReview[]): Reviewer[] {
  const decisions = new Map<string, "approved" | "changes_requested" | "commented" | null>();
  for (const row of [...rows].sort((a, b) => a.at - b.at)) {
    const login = row.author?.login;
    if (!login) continue;
    switch (row.state.toLowerCase()) {
      case "approved": decisions.set(login, "approved"); break;
      case "changes_requested": decisions.set(login, "changes_requested"); break;
      case "dismissed": decisions.set(login, null); break;
      case "commented": if (!decisions.get(login)) decisions.set(login, "commented"); break;
    }
  }
  return [...decisions].flatMap(([login, state]) => state ? [{ login, state }] : []);
}

// ---------------------------------------------------------------- merge

export type ConfirmBlock =
  | "read_only" | "disconnected" | "not_tracked" | "head_changed" | "record_sync_failed" | "record_checks" | "record_state" | "unconfirmed";

export type MergeBlock =
  | { kind: "offline" }
  /** What is shown is not a fresh read (a refresh is running, or it failed): the banner says which. */
  | { kind: "stale" }
  | { kind: "draft" }
  | { kind: "checks_failed"; count: number; names: string[] }
  | { kind: "checks_pending"; count: number }
  | { kind: "checks_unknown"; count: number }
  /** The checks are being read: disabled without a note. */
  | { kind: "checks_loading" }
  /** The checks could not be read, or are more than the 200 rows the preview carries: "all passed" cannot be claimed. */
  | { kind: "checks_error" }
  | { kind: "checks_truncated"; shown: number }
  /** The signed merge binds to the thread's own PR record: why it does not allow this merge. */
  | { kind: "confirm"; reason: ConfirmBlock };

export type MergeGate = { show: boolean; enabled: boolean; block: MergeBlock | null };

/** What `store.canConfirmPullRequest` weighs, as data, so each reason reads as itself. `record` is the thread's own PR record. */
export function confirmBlock(input: {
  readOnly: boolean; connected: boolean; expectedHeadSha: string;
  record: { state: string; draft: boolean; headSha: string; syncFailed: boolean; checksPassed: boolean } | undefined;
  /** `canConfirmPullRequest`'s own answer, for a reason this does not name. */
  confirmable: boolean;
}): ConfirmBlock | null {
  if (input.confirmable) return null;
  if (input.readOnly) return "read_only";
  if (!input.connected) return "disconnected";
  const { record } = input;
  if (!record) return "not_tracked";
  if (record.headSha !== input.expectedHeadSha) return "head_changed";
  if (record.syncFailed) return "record_sync_failed";
  if (record.state !== "open" || record.draft) return "record_state";
  if (!record.checksPassed) return "record_checks";
  return "unconfirmed";
}

/** Only reasons the data supports. GitHub's own mergeability (conflicts, required reviews) is not in the preview
 * (§5.6.2), so it is never claimed: a merge GitHub refuses fails at the signed command and says so there. */
export function mergeGate(input: {
  overview: GitHubOverview;
  /** The checks section: the rows' summary (null until the first page), whether its read failed, whether the rows are the previous snapshot's. */
  checks: { summary: ChecksSummary | null; error: boolean; stale: boolean };
  offline: boolean;
  /** The overview is a fresh, finished read: not refreshing, no failure notice. */
  fresh: boolean;
  confirm: ConfirmBlock | null;
}): MergeGate {
  const { overview } = input;
  if (overview.kind !== "pr" || overview.summary.state !== "open") return { show: false, enabled: false, block: null };
  const blocked = (block: MergeBlock): MergeGate => ({ show: true, enabled: false, block });
  if (input.offline) return blocked({ kind: "offline" });
  if (!input.fresh) return blocked({ kind: "stale" });
  if (overview.summary.draft) return blocked({ kind: "draft" });
  const { summary, error, stale } = input.checks;
  if (error && !summary) return blocked({ kind: "checks_error" });
  if (!summary || stale) return blocked({ kind: "checks_loading" });
  if (summary.failed) return blocked({ kind: "checks_failed", count: summary.failed, names: summary.failedNames });
  if (summary.pending) return blocked({ kind: "checks_pending", count: summary.pending });
  if (summary.unknown) return blocked({ kind: "checks_unknown", count: summary.unknown });
  if (error) return blocked({ kind: "checks_error" });
  if (!summary.complete) return summary.truncatedRows ? blocked({ kind: "checks_truncated", shown: summary.total }) : blocked({ kind: "checks_loading" });
  if (input.confirm) return blocked({ kind: "confirm", reason: input.confirm });
  return { show: true, enabled: true, block: null };
}

export type MergeNote = { tone: "danger" | "warning"; text: string; action: "checks" | "retry" | null };

const CONFIRM_TEXT: Record<ConfirmBlock, string> = {
  read_only: "这个线程是只读的，不能合并。",
  disconnected: "没有连接到中继，不能合并。",
  not_tracked: "线程里没有记录这个 PR，不能合并。",
  head_changed: "线程记录的是这个 PR 的另一个提交，同步后才能合并。",
  record_sync_failed: "线程里这个 PR 的记录同步失败，暂时不能合并。",
  record_checks: "线程记录里的检查还没有通过，暂时不能合并。",
  record_state: "线程记录里这个 PR 不能合并。",
  unconfirmed: "线程里的 PR 记录不允许这次合并。",
};

/** The banner above the body that says why 合并 is off. Offline, a stale read and loading have their own places. */
export function mergeNote(block: MergeBlock | null): MergeNote | null {
  switch (block?.kind) {
    case "draft": return { tone: "warning", text: "这是草稿 PR，标记为可审阅后才能合并。", action: null };
    case "checks_failed": {
      const shown = block.names.slice(0, 2).join("、");
      const names = block.names.length > 2 ? `${shown} 等` : shown;
      return { tone: "danger", text: `有 ${block.count} 项检查失败${names ? `（${names}）` : ""}，修复后才能合并。`, action: "checks" };
    }
    case "checks_pending": return { tone: "warning", text: `有 ${block.count} 项检查进行中，完成后才能合并。`, action: "checks" };
    case "checks_unknown": return { tone: "warning", text: `有 ${block.count} 项检查的状态读不出来，不能确认能否合并。`, action: "checks" };
    case "checks_error": return { tone: "warning", text: "无法读取检查，不能确认能否合并。", action: "retry" };
    case "checks_truncated": return { tone: "warning", text: `检查太多，只显示前 ${block.shown} 项，不能确认全部通过。`, action: "checks" };
    case "confirm": return { tone: "warning", text: CONFIRM_TEXT[block.reason], action: null };
    default: return null;
  }
}

// ---------------------------------------------------------------- links and checkout

export const githubUrl = ({ kind, repo, number }: GitHubTarget): string =>
  `https://github.com/${repo}/${kind === "pr" ? "pull" : "issues"}/${number}`;
export const checkoutCommand = (number: number): string => `gh pr checkout ${number}`;

export type CheckoutItem =
  | { id: "machine"; label: string }
  | { id: "copy"; command: string }
  | { id: "github"; url: string };

/** The 检出 menu. With a machine to check out on (the thread's writer, when the signed `pr.checkout` is possible, #688) its first
 * item does that; the command to copy and the page on GitHub need no machine and stay. */
export function checkoutMenu(target: GitHubTarget, machine?: string): CheckoutItem[] {
  if (target.kind !== "pr") return [];
  const items: CheckoutItem[] = [{ id: "copy", command: checkoutCommand(target.number) }, { id: "github", url: githubUrl(target) }];
  return machine === undefined ? items : [{ id: "machine", label: `在 ${machine} 检出` }, ...items];
}

// ---------------------------------------------------------------- time

const pad = (n: number) => String(n).padStart(2, "0");
const MINUTE = 60_000, HOUR = 3_600_000, DAY = 86_400_000;

/** "刚刚", "12 分钟前", "3 小时前", "6 天前", then the date. */
export function ago(at: number, now: number): string {
  const d = Math.max(0, now - at);
  if (d < MINUTE) return "刚刚";
  if (d < HOUR) return `${Math.floor(d / MINUTE)} 分钟前`;
  if (d < DAY) return `${Math.floor(d / HOUR)} 小时前`;
  if (d < 30 * DAY) return `${Math.floor(d / DAY)} 天前`;
  return clock(at, now, true);
}

/** `14:08` on the day of `now`, else `11-27 14:08`. `always` writes the date. */
export function clock(at: number, now: number, always = false): string {
  const a = new Date(at), n = new Date(now);
  const sameDay = a.getFullYear() === n.getFullYear() && a.getMonth() === n.getMonth() && a.getDate() === n.getDate();
  const time = `${pad(a.getHours())}:${pad(a.getMinutes())}`;
  return sameDay && !always ? time : `${pad(a.getMonth() + 1)}-${pad(a.getDate())} ${time}`;
}

/** The freshness of a snapshot in the footer: "刚刚更新", "5 分钟前更新". */
export const updated = (at: number, now: number): string => `${ago(at, now)}更新`;

/** Seconds until a retry deadline the writer or GitHub gave. Never below 0. */
export const secondsUntil = (retryAt: number, now: number): number => Math.max(0, Math.ceil((retryAt - now) / 1000));

export function countdown(retryAt: number, now: number): string {
  const s = secondsUntil(retryAt, now);
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  return `${m} 分 ${pad(s % 60)} 秒`;
}

// ---------------------------------------------------------------- state copy

export type StateCopy = {
  icon: "key" | "offline" | "pullRequest" | "alert" | "hexagonDot";
  tone: "warning" | "muted";
  title: string;
  description?: string;
  /** A command the person runs on the machine, with a copy button. */
  command?: string;
  retry: boolean;
};

const noun = (kind: PanelKind) => kind === "pr" ? "PR" : "issue";

/** The centred states of the board (gh not logged in, empty) and the same layout for the other refusals. `machine` is the
 * thread machine's name; `now` only matters for the rate limit's countdown. */
export function stateCopy(view: Exclude<PanelView, { kind: "ready" } | { kind: "loading" }>, kind: PanelKind, machine: string, now: number): StateCopy {
  const what = noun(kind);
  switch (view.kind) {
    case "empty":
      return view.reason === "no_target"
        ? { icon: kind === "pr" ? "pullRequest" : "hexagonDot", tone: "muted", retry: false,
            title: kind === "pr" ? "这个线程还没有关联的 PR" : "这个线程还没有关联的 issue",
            description: kind === "pr" ? "agent 在这个线程里创建 PR 后会自动出现在这里。" : "在线程里引用 issue 编号，或让 agent 创建 issue 后会出现在这里。" }
        : { icon: kind === "pr" ? "pullRequest" : "hexagonDot", tone: "muted", retry: true, title: `找不到这个 ${what}`,
            description: `${what} 不存在，或这个线程的信息还没有加载完。` };
    case "offline":
      return { icon: "offline", tone: "warning", retry: true, title: `${machine} 离线`, description: "没有缓存的快照，机器上线后会自动读取。" };
    case "blocked":
      switch (view.reason) {
        case "gh_not_logged_in":
          return { icon: "key", tone: "warning", retry: true, title: `${machine} 上的 gh 还没有登录`,
            description: "PR 和 issue 通过这台机器的 gh 读取。在该机器上登录后重试即可。", command: "gh auth login" };
        case "gh_missing":
          return { icon: "key", tone: "warning", retry: true, title: `${machine} 上没有找到 gh`,
            description: "PR 和 issue 通过这台机器的 gh 读取。在该机器上安装 gh 并登录后重试即可。" };
        case "no_access":
          return { icon: "key", tone: "warning", retry: true, title: `${machine} 上的 gh 无权访问这个仓库`,
            description: "在该机器上用有权访问它的账号登录 gh 后重试即可。", command: "gh auth login" };
        case "rate_limited":
          return { icon: "alert", tone: "warning", retry: true, title: "GitHub 请求过于频繁",
            description: view.retryAt !== undefined && view.retryAt > now ? `将在 ${countdown(view.retryAt, now)} 后自动重试。` : "现在可以重试。" };
        case "unsupported":
          return { icon: "alert", tone: "warning", retry: true, title: `${machine} 上的 Bosun 还不能读取 ${what}`, description: "升级该机器上的 bosund 后重试。" };
        case "no_source":
          return { icon: "alert", tone: "muted", retry: false, title: `这个客户端现在读不了 ${what}`, description: "连接到中继后才能读取。" };
        case "no_project":
          return { icon: "alert", tone: "muted", retry: false, title: "这个线程没有项目", description: `没有项目的线程不能读取 ${what}。` };
        case "failed":
          return { icon: "alert", tone: "warning", retry: true, title: `无法读取这个 ${what}`,
            ...(view.code === "busy" && { description: "这台机器正在处理别的请求，稍后重试。" }) };
      }
  }
}

export type FooterTone = "ok" | "bad" | "off" | "spin";
export type PanelFooter = { tone: FooterTone; text: string; refresh: boolean };

/** The status line under the panel. `refresh` is the 刷新 button on the right. */
export function panelFooter(view: PanelView, machine: string, now: number): PanelFooter {
  switch (view.kind) {
    case "loading": return { tone: "spin", text: "正在读取", refresh: false };
    case "offline": return { tone: "off", text: `${machine} 离线`, refresh: false };
    case "empty": return { tone: "ok", text: `数据来自 ${machine} 的 gh`, refresh: false };
    case "blocked":
      switch (view.reason) {
        case "gh_not_logged_in": return { tone: "bad", text: `${machine} · gh 未登录`, refresh: false };
        case "gh_missing": return { tone: "bad", text: `${machine} · 没有 gh`, refresh: false };
        case "no_access": return { tone: "bad", text: `${machine} · gh 无权访问`, refresh: false };
        case "rate_limited": return { tone: "bad", text: "GitHub 限流中", refresh: false };
        case "unsupported": return { tone: "off", text: `${machine} · 不支持读取`, refresh: false };
        case "no_source": return { tone: "off", text: "不能读取", refresh: false };
        case "no_project": return { tone: "off", text: "没有项目", refresh: false };
        case "failed": return { tone: "bad", text: "读取失败", refresh: false };
      }
    // eslint-disable-next-line no-fallthrough
    case "ready": {
      const { notice } = view;
      if (notice?.kind === "offline") return { tone: "off", text: `快照 ${clock(notice.at, now)} · 合并需要机器在线`, refresh: false };
      if (notice?.kind === "rate_limited") return { tone: "bad", text: `GitHub 限流中 · 快照 ${clock(notice.at, now)}`, refresh: false };
      if (notice?.kind === "failed") return { tone: "bad", text: `读取失败 · 快照 ${clock(notice.at, now)}`, refresh: true };
      if (view.refreshing) return { tone: "spin", text: "正在读取", refresh: false };
      return { tone: "ok", text: `数据来自 ${machine} 的 gh · ${updated(view.overview.fetchedAt, now)}`, refresh: true };
    }
  }
}

/** The banner on top of a stale overview. Null when the overview is current. */
export function noticeText(notice: PanelNotice | null, machine: string, now: number): { tone: "warning"; text: string; retry: boolean } | null {
  switch (notice?.kind) {
    case "offline":
      return { tone: "warning", retry: true, text: `${machine} 离线。显示 ${clock(notice.at, now, true)} 的快照（${ago(notice.at, now)}）。` };
    case "rate_limited":
      return { tone: "warning", retry: true, text: notice.retryAt > now
        ? `GitHub 请求过于频繁，${countdown(notice.retryAt, now)} 后自动重试。显示 ${clock(notice.at, now, true)} 的快照。`
        : `显示 ${clock(notice.at, now, true)} 的快照。现在可以重试。` };
    case "failed":
      return { tone: "warning", retry: true, text: `读取失败。显示 ${clock(notice.at, now, true)} 的快照（${ago(notice.at, now)}）。` };
    default: return null;
  }
}

/** The merge button is the only action an offline or stale snapshot loses (§5.6.2: the checkout command and the GitHub page do not need the machine). */
export const isOffline = (view: PanelView): boolean =>
  view.kind === "offline" || (view.kind === "ready" && view.notice?.kind === "offline");

/** Count shown beside the comment icon: the rows received, with a plus while more exist. Nothing for no comments. */
export function commentCount(view: Pick<SectionView<"comments">, "items" | "more" | "truncated" | "loaded">): string | null {
  if (!view.loaded || (view.items.length === 0 && !view.more && !view.truncated)) return null;
  return `${view.items.length}${view.more || view.truncated ? "+" : ""}`;
}
