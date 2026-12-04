// Pure rules of the PR and issue panel (Desktop-PR-Issue board, #302): the state mapping, the merge gate, the 检出 menu,
// the retry countdown and the section loading policy. The module has no UI imports and apps/client is ignored by
// `bun test` (bunfig.toml), so this file lives here, where CI collects it.
import { describe, expect, test } from "bun:test";
import type { GitHubOverview, GitHubPage, GitHubSection } from "@bosun/protocol";
import type { GitHubPreviewState } from "../../apps/client/src/data/github-previews";
import {
  ago, BASELINE_WANTS, checkoutMenu, checksLine, checksRowText, checksTone, checkState, clock, commentCount, confirmBlock, countdown,
  focusIsFresh, FOCUS_FRESH_MS, isOffline, MAX_TIMER_MS, mergeGate, mergeNote, noticeText, panelFooter, panelView, retryDelay,
  RETRY_LIMIT, retryTimerMs, reviewers, secondsUntil, sectionNote, sectionToLoad, sectionView, stateCopy, summarizeChecks, TAB_SECTIONS,
  updated, wantsFor, type ChecksSummary, type PanelData, type SectionWant,
} from "../../apps/client/src/data/pr-panel";

const SHA = "a".repeat(40);
const prOverview = (extra: Record<string, unknown> = {}, fetchedAt = 1_000): GitHubOverview => ({
  kind: "pr", repo: "bosun-hq/bosun", number: 650, snapshot: "snap1", fetchedAt,
  summary: {
    title: "Fix", body: "", bodyTruncated: false, state: "open", author: { login: "demo-agent" }, createdAt: 1, updatedAt: 2,
    draft: false, baseBranch: "main", headBranch: "fix", baseSha: SHA, headSha: SHA, additions: 1, deletions: 0, changedFiles: 1, ...extra,
  },
}) as GitHubOverview;
const state = (patch: Partial<GitHubPreviewState> = {}): GitHubPreviewState => ({
  overview: null, pages: [], status: "loading", refreshing: false, loadingSection: false, error: null, sectionError: null, ...patch,
});
const page = (section: GitHubSection, items: unknown[], next: string | null = null, cursor: string | null = null, truncated = false): GitHubPage =>
  ({ kind: "pr", repo: "bosun-hq/bosun", number: 650, snapshot: "snap1", fetchedAt: 2_000, section, cursor, next, truncated, items }) as unknown as GitHubPage;
const check = (name: string, status: string, conclusion: string | null) => ({ id: name, name, status, conclusion, at: 1 });
const options = { hasTarget: true, hasSource: true, hasThread: true };
const data = (patch: Partial<PanelData> = {}): PanelData => ({ ...state(), stalePages: [], sections: {}, ...patch });

describe("which view a preview state is", () => {
  test("no target is the empty state, whatever the source says", () => {
    expect(panelView(null, { hasTarget: false, hasSource: true })).toEqual({ kind: "empty", reason: "no_target" });
  });

  test("no source (a cached, read-only start) is its own state, not the old-writer one", () => {
    expect(panelView(null, { hasTarget: true, hasSource: false })).toEqual({ kind: "blocked", reason: "no_source" });
    expect(panelView(state({ status: "error", error: { code: "unsupported_op" } }), options)).toEqual({ kind: "blocked", reason: "unsupported" });
  });

  test("a selection whose thread is not loaded yet is loading, never empty or not found", () => {
    expect(panelView(null, { hasTarget: true, hasSource: true, hasThread: false })).toEqual({ kind: "loading" });
    expect(panelView(state({ status: "error", error: { code: "not_found" } }), { ...options, hasThread: false })).toEqual({ kind: "loading" });
  });

  test("an unanswered open is the loading skeleton", () => {
    expect(panelView(state(), options)).toEqual({ kind: "loading" });
  });

  test("a ready overview is loaded, and refreshing keeps showing it (stale while revalidate)", () => {
    const overview = prOverview();
    expect(panelView(state({ overview, status: "ready" }), options)).toEqual({ kind: "ready", overview, refreshing: false, notice: null });
    expect(panelView(state({ overview, status: "stale", refreshing: true }), options)).toEqual({ kind: "ready", overview, refreshing: true, notice: null });
  });

  test("an offline writer with a cached overview shows the snapshot with its own timestamp, never the clock", () => {
    const overview = prOverview({}, 1_234);
    const view = panelView(state({ overview, status: "stale", error: { code: "machine_offline" } }), options);
    expect(view).toEqual({ kind: "ready", overview, refreshing: false, notice: { kind: "offline", at: 1_234 } });
    expect(isOffline(view)).toBe(true);
  });

  test("an offline writer with nothing cached has no snapshot to show", () => {
    const view = panelView(state({ status: "error", error: { code: "machine_offline" } }), options);
    expect(view).toEqual({ kind: "offline" });
    expect(isOffline(view)).toBe(true);
  });

  test("the writer's gh refusals each get their own state", () => {
    const code = (c: string) => panelView(state({ status: "error", error: { code: c } }), options);
    expect(code("gh_not_logged_in")).toEqual({ kind: "blocked", reason: "gh_not_logged_in" });
    expect(code("gh_missing")).toEqual({ kind: "blocked", reason: "gh_missing" });
    expect(code("github_no_access")).toEqual({ kind: "blocked", reason: "no_access" });
    expect(code("unsupported_op")).toEqual({ kind: "blocked", reason: "unsupported" });
    expect(code("unknown_project")).toEqual({ kind: "blocked", reason: "no_project" });
    expect(code("not_found")).toEqual({ kind: "empty", reason: "not_found" });
    expect(code("unavailable")).toEqual({ kind: "blocked", reason: "failed", code: "unavailable" });
  });

  test("a rate limit carries the writer's deadline and is never estimated", () => {
    expect(panelView(state({ status: "error", error: { code: "rate_limited", retryAt: 9_000 } }), options))
      .toEqual({ kind: "blocked", reason: "rate_limited", retryAt: 9_000 });
    // Without a deadline there is nothing to count down to: it reads as a plain failure.
    expect(panelView(state({ status: "error", error: { code: "rate_limited" } }), options))
      .toEqual({ kind: "blocked", reason: "failed", code: "rate_limited" });
    const overview = prOverview({}, 500);
    expect(panelView(state({ overview, status: "stale", error: { code: "rate_limited", retryAt: 9_000 } }), options))
      .toEqual({ kind: "ready", overview, refreshing: false, notice: { kind: "rate_limited", retryAt: 9_000, at: 500 } });
  });

  test("a failed refresh keeps the cached overview and says so", () => {
    const overview = prOverview({}, 500);
    expect(panelView(state({ overview, status: "stale", error: { code: "unavailable" } }), options))
      .toEqual({ kind: "ready", overview, refreshing: false, notice: { kind: "failed", at: 500, code: "unavailable" } });
  });

  test("an expired or busy read is in flight until the session gives up", () => {
    for (const code of ["expired", "busy"]) {
      const failed = state({ status: "error", error: { code } });
      expect(panelView(failed, options)).toEqual({ kind: "loading" });
      expect(panelView(failed, { ...options, gaveUp: true })).toEqual({ kind: "blocked", reason: "failed", code });
      const overview = prOverview();
      expect(panelView(state({ overview, status: "stale", error: { code } }), options))
        .toEqual({ kind: "ready", overview, refreshing: true, notice: null });
    }
  });

  test("the retry policy: expired at once, busy backing off, both bounded, answers never retried", () => {
    for (let attempt = 0; attempt < RETRY_LIMIT; attempt++) expect(retryDelay("expired", attempt)).toBe(0);
    expect(retryDelay("expired", RETRY_LIMIT)).toBeNull();
    expect([0, 1, 2].map(attempt => retryDelay("busy", attempt))).toEqual([1_500, 3_000, 6_000]);
    expect(retryDelay("busy", RETRY_LIMIT)).toBeNull();
    for (const code of ["unavailable", "gh_not_logged_in", "rate_limited", "machine_offline", undefined]) expect(retryDelay(code, 0)).toBeNull();
  });

  test("a rate limit's timer never exceeds what a timer holds, and waits for the deadline", () => {
    expect(retryTimerMs(10_000, 4_000)).toBe(6_250);
    expect(retryTimerMs(1_000, 5_000)).toBe(250);
    expect(retryTimerMs(Number.MAX_SAFE_INTEGER, 0)).toBe(MAX_TIMER_MS);
  });

  test("focus and wake skip a fresh overview and nothing else", () => {
    expect(focusIsFresh(1_000, 1_000 + FOCUS_FRESH_MS - 1)).toBe(true);
    expect(focusIsFresh(1_000, 1_000 + FOCUS_FRESH_MS)).toBe(false);
    expect(focusIsFresh(null, 5)).toBe(false);
  });
});

describe("sections", () => {
  const checks = page("checks", [check("lint", "completed", "success"), check("test", "completed", "failure")], "c2");
  const second = page("checks", [check("pkg", "in_progress", null)], null, "c2");

  test("a section view joins its pages in order and reports whether more exist", () => {
    const s = state({ overview: prOverview(), status: "ready", pages: [checks, page("reviews", []), second] });
    const view = sectionView(s, "checks");
    expect(view.items.map(row => row.name)).toEqual(["lint", "test", "pkg"]);
    expect(view.loaded).toBe(true);
    expect(view.more).toBe(false);
    expect(view.fetchedAt).toBe(2_000);
    expect(sectionView({ ...s, pages: [checks] }, "checks").more).toBe(true);
    expect(sectionView(s, "files")).toMatchObject({ loaded: false, stale: false, items: [], more: false, fetchedAt: null });
  });

  test("each section has its own loading and error, so a view can read two at once", () => {
    const s = data({ overview: prOverview(), status: "ready", sections: { files: { loading: true, error: null }, diff: { loading: false, error: { code: "unavailable" } } } });
    expect(sectionView(s, "files")).toMatchObject({ loading: true, error: null });
    expect(sectionView(s, "diff")).toMatchObject({ loading: false, error: { code: "unavailable" } });
    expect(sectionView(s, "checks")).toMatchObject({ loading: false, error: null });
  });

  test("a refresh keeps the previous snapshot's rows, marked stale, until the new pages arrive", () => {
    const old = page("checks", [check("lint", "completed", "success")]);
    const fresh = data({ overview: prOverview(), status: "ready", pages: [], stalePages: [old] });
    expect(sectionView(fresh, "checks")).toMatchObject({ loaded: true, stale: true });
    expect(sectionView(fresh, "checks").items).toHaveLength(1);
    const arrived = data({ overview: prOverview(), status: "ready", pages: [page("checks", [])], stalePages: [old] });
    expect(sectionView(arrived, "checks")).toMatchObject({ loaded: true, stale: false, items: [] });
  });

  test("stale rows are reloaded, not trusted", () => {
    const old = page("checks", [check("lint", "completed", "success")]);
    const fresh = data({ overview: prOverview(), status: "ready", pages: [], stalePages: [old] });
    expect(sectionToLoad(fresh, [{ section: "checks", all: true }], new Set())).toEqual({ op: "show", section: "checks" });
  });

  test("what a section with no rows says: loading, error, or that nothing can be read", () => {
    const none = { loaded: false, loading: false, error: null };
    expect(sectionNote({ ...none, loaded: true }, { read: false, refreshing: false })).toBeNull();
    expect(sectionNote({ ...none, error: { code: "x" } }, { read: true, refreshing: false })).toBe("error");
    expect(sectionNote(none, { read: true, refreshing: false })).toBe("loading");
    expect(sectionNote(none, { read: false, refreshing: true })).toBe("loading");
    // Offline, or a refresh that failed: not "loading" forever.
    expect(sectionNote(none, { read: false, refreshing: false })).toBe("uncached");
  });

  test("a truncated terminal page is reported, not hidden", () => {
    const s = state({ overview: prOverview(), status: "ready", pages: [page("files", [{}], null, null, true)] });
    expect(sectionView(s, "files")).toMatchObject({ truncated: true, more: false });
  });

  const wants: SectionWant[] = [{ section: "checks", all: true }, { section: "reviews", all: true }, { section: "comments" }];
  const ready = (pages: GitHubPage[], patch: Partial<GitHubPreviewState> = {}) => state({ overview: prOverview(), status: "ready", pages, ...patch });

  test("sections load one at a time, in the order a view lists them", () => {
    expect(sectionToLoad(ready([]), wants, new Set())).toEqual({ op: "show", section: "checks" });
    expect(sectionToLoad(ready([second]), wants, new Set())).toEqual({ op: "show", section: "reviews" });
    expect(sectionToLoad(ready([page("checks", [])]), wants, new Set())).toEqual({ op: "show", section: "reviews" });
  });

  test("`all` pages a section to its end, a plain want stops at the first page", () => {
    expect(sectionToLoad(ready([checks]), wants, new Set())).toEqual({ op: "next", section: "checks" });
    const done = [page("checks", []), page("reviews", []), page("comments", [], "more")];
    expect(sectionToLoad(ready(done), wants, new Set())).toBeNull();
  });

  test("nothing loads while a page is in flight, while the overview is stale or while it is missing", () => {
    expect(sectionToLoad(ready([], { loadingSection: true }), wants, new Set())).toBeNull();
    expect(sectionToLoad(ready([], { status: "stale" }), wants, new Set())).toBeNull();
    expect(sectionToLoad(state(), wants, new Set())).toBeNull();
    expect(sectionToLoad(null, wants, new Set())).toBeNull();
  });

  test("a section that failed for this snapshot is skipped, so a refusal never loops", () => {
    expect(sectionToLoad(ready([]), wants, new Set<GitHubSection>(["checks"]))).toEqual({ op: "show", section: "reviews" });
    expect(sectionToLoad(ready([]), wants, new Set<GitHubSection>(["checks", "reviews", "comments"]))).toBeNull();
  });

  test("each view's sections are the ones its rows come from", () => {
    expect(TAB_SECTIONS.pr.summary?.map(w => w.section)).toEqual(["reviews"]);
    // 动态 joins the bodies of comments and reviews to their events.
    expect(TAB_SECTIONS.pr.timeline?.map(w => w.section)).toEqual(["timeline", "reviews", "comments"]);
    expect(TAB_SECTIONS.pr.code?.map(w => w.section)).toEqual(["files"]);
    expect(TAB_SECTIONS.pr.checks?.map(w => w.section)).toEqual(["checks"]);
    // An issue has only timeline and comments (§5.6.2).
    expect(TAB_SECTIONS.issue.summary?.map(w => w.section).sort()).toEqual(["comments", "timeline"]);
  });

  test("the header's checks and comment count load whichever tab shows, after the tab's own sections", () => {
    expect(BASELINE_WANTS.pr.map(w => w.section)).toEqual(["checks", "comments"]);
    for (const tab of ["summary", "timeline", "code"] as const) {
      const sections = wantsFor("pr", tab).map(w => w.section);
      expect(sections).toContain("checks");
      expect(sections).toContain("comments");
    }
    expect(wantsFor("pr", "timeline")).toEqual([
      { section: "timeline" }, { section: "reviews", all: true }, { section: "comments", all: true }, { section: "checks", all: true },
    ]);
    expect(wantsFor("pr", "code").map(w => w.section)).toEqual(["files", "checks", "comments"]);
    // A section both lists asks once, and pages to the end if either does.
    expect(wantsFor("pr", "checks")).toEqual([{ section: "checks", all: true }, { section: "comments" }]);
    expect(wantsFor("issue", "summary").map(w => w.section)).toEqual(["comments", "timeline"]);
  });
});

describe("checks and reviews", () => {
  test("check runs and commit statuses read the same way", () => {
    expect(checkState({ status: "completed", conclusion: "success" })).toBe("passed");
    expect(checkState({ status: "completed", conclusion: "failure" })).toBe("failed");
    expect(checkState({ status: "completed", conclusion: "timed_out" })).toBe("failed");
    expect(checkState({ status: "completed", conclusion: "cancelled" })).toBe("failed");
    expect(checkState({ status: "completed", conclusion: "skipped" })).toBe("skipped");
    expect(checkState({ status: "completed", conclusion: "neutral" })).toBe("skipped");
    expect(checkState({ status: "in_progress", conclusion: null })).toBe("pending");
    expect(checkState({ status: "queued", conclusion: null })).toBe("pending");
    expect(checkState({ status: "pending", conclusion: "pending" })).toBe("pending");
    expect(checkState({ status: "success", conclusion: "success" })).toBe("passed");
    expect(checkState({ status: "error", conclusion: "error" })).toBe("failed");
    expect(checkState({ status: "completed", conclusion: "something_new" })).toBe("unknown");
  });

  const rows = [check("lint", "completed", "success"), check("test-linux", "completed", "success"), check("test-macos", "completed", "failure"),
    check("relay-image", "completed", "success"), check("package-macos", "in_progress", null)];
  const summary = summarizeChecks({ items: rows, more: false, truncated: false });

  test("the counts and the failed names", () => {
    expect(summary).toMatchObject({ total: 5, passed: 3, failed: 1, pending: 1, skipped: 0, failedNames: ["test-macos"], complete: true });
  });

  test("the board's lines, with the numbers the data gives", () => {
    expect(checksLine(summary)).toBe("5 项中 3 项通过，1 项失败，1 项进行中");
    expect(checksRowText(summary)).toBe("1 失败 · 1 进行中");
    expect(checksTone(summary)).toBe("danger");
    const green = summarizeChecks({ items: rows.slice(0, 2), more: false, truncated: false });
    expect(checksLine(green)).toBe("2 项中 2 项通过");
    expect(checksRowText(green)).toBe("全部通过");
    expect(checksTone(green)).toBe("success");
    expect(checksTone(summarizeChecks({ items: [rows[4]!], more: false, truncated: false }))).toBe("warning");
    expect(checksLine(summarizeChecks({ items: [], more: false, truncated: false }))).toBeNull();
  });

  test("skipped checks are counted apart, and a partial list is marked", () => {
    const partial = summarizeChecks({ items: [check("a", "completed", "skipped"), check("b", "completed", "success")], more: true, truncated: false });
    expect(checksLine(partial)).toBe("2+ 项中 1 项通过，1 项跳过");
    expect(partial.complete).toBe(false);
  });

  test("a truncated capture cannot report that all checks passed", () => {
    const passing = Array.from({ length: 200 }, (_, index) => check(`run-${index}`, "completed", "success"));
    const capped = summarizeChecks({ items: passing, more: false, truncated: true });
    expect(checksTone(capped)).toBe("warning");
    expect(checksLine(capped)).toBe("只显示 200 项，200 项通过");
    expect(checksRowText(capped)).toBe("检查结果不完整");
  });

  const review = (login: string | null, state: string, at: number) => ({ id: `${login}${at}`, author: login ? { login } : null, state, body: "", bodyTruncated: false, at });

  test("a reviewer's decision stands over a later comment and a dismissal clears it", () => {
    expect(reviewers([review("a", "APPROVED", 1), review("a", "COMMENTED", 2)])).toEqual([{ login: "a", state: "approved" }]);
    expect(reviewers([review("a", "APPROVED", 1), review("a", "CHANGES_REQUESTED", 2)])).toEqual([{ login: "a", state: "changes_requested" }]);
    expect(reviewers([review("a", "APPROVED", 1), review("a", "DISMISSED", 2)])).toEqual([]);
    expect(reviewers([review("a", "COMMENTED", 1)])).toEqual([{ login: "a", state: "commented" }]);
    expect(reviewers([review("a", "PENDING", 1)])).toEqual([]);
    expect(reviewers([review(null, "APPROVED", 1)])).toEqual([]);
  });

  test("reviews are read in time order whatever order they arrive in", () => {
    expect(reviewers([review("a", "CHANGES_REQUESTED", 5), review("a", "APPROVED", 9), review("b", "APPROVED", 1)]))
      .toEqual([{ login: "b", state: "approved" }, { login: "a", state: "approved" }]);
  });
});

describe("why a merge is disabled", () => {
  const green: ChecksSummary = summarizeChecks({ items: [check("lint", "completed", "success")], more: false, truncated: false });
  const failing = summarizeChecks({ items: [check("lint", "completed", "success"), check("test-macos", "completed", "failure")], more: false, truncated: false });
  const pending = summarizeChecks({ items: [check("pkg", "queued", null)], more: false, truncated: false });
  const checks = (summary: ChecksSummary | null, extra: { error?: boolean; stale?: boolean } = {}) => ({ summary, error: false, stale: false, ...extra });
  const input = { overview: prOverview(), checks: checks(green), offline: false, fresh: true, confirm: null };

  test("an open, fresh PR with passing checks that the thread's record allows can be merged", () => {
    expect(mergeGate(input)).toEqual({ show: true, enabled: true, block: null });
  });

  test("merged and closed PRs offer no merge button at all", () => {
    expect(mergeGate({ ...input, overview: prOverview({ state: "merged" }) }).show).toBe(false);
    expect(mergeGate({ ...input, overview: prOverview({ state: "closed" }) }).show).toBe(false);
  });

  test("an issue has no merge", () => {
    const issue = { kind: "issue", repo: "bosun-hq/bosun", number: 296, snapshot: "s", fetchedAt: 1, summary: {} } as unknown as GitHubOverview;
    expect(mergeGate({ ...input, overview: issue }).show).toBe(false);
  });

  test("each reason the data supports, in the order they are checked", () => {
    expect(mergeGate({ ...input, offline: true, fresh: false, checks: checks(failing) }).block).toEqual({ kind: "offline" });
    expect(mergeGate({ ...input, fresh: false, checks: checks(failing) }).block).toEqual({ kind: "stale" });
    expect(mergeGate({ ...input, overview: prOverview({ draft: true }), checks: checks(failing) }).block).toEqual({ kind: "draft" });
    expect(mergeGate({ ...input, checks: checks(failing) }).block).toEqual({ kind: "checks_failed", count: 1, names: ["test-macos"] });
    expect(mergeGate({ ...input, checks: checks(pending) }).block).toEqual({ kind: "checks_pending", count: 1 });
    expect(mergeGate({ ...input, checks: checks(null) }).block).toEqual({ kind: "checks_loading" });
    expect(mergeGate({ ...input, confirm: "head_changed" }).block).toEqual({ kind: "confirm", reason: "head_changed" });
  });

  test("a refresh, a failed refresh or a rate limit never leaves 合并 on: the data is not a fresh read", () => {
    expect(mergeGate({ ...input, fresh: false })).toMatchObject({ show: true, enabled: false, block: { kind: "stale" } });
    expect(mergeNote({ kind: "stale" })).toBeNull();
  });

  test("checks that cannot be read, or that are more than the preview carries, never read as passing", () => {
    expect(mergeGate({ ...input, checks: checks(null, { error: true }) }).block).toEqual({ kind: "checks_error" });
    expect(mergeGate({ ...input, checks: checks(green, { error: true }) }).block).toEqual({ kind: "checks_error" });
    const capped = summarizeChecks({ items: [check("a", "completed", "success"), check("b", "completed", "success")], more: false, truncated: true });
    expect(mergeGate({ ...input, checks: checks(capped) }).block).toEqual({ kind: "checks_truncated", shown: 2 });
    const paging = summarizeChecks({ items: [check("a", "completed", "success")], more: true, truncated: false });
    expect(mergeGate({ ...input, checks: checks(paging) }).block).toEqual({ kind: "checks_loading" });
    // A partial list can already say failed.
    const partialFailing = summarizeChecks({ items: [check("a", "completed", "failure")], more: true, truncated: false });
    expect(mergeGate({ ...input, checks: checks(partialFailing) }).block).toMatchObject({ kind: "checks_failed" });
    // The previous snapshot's rows are not this overview's checks.
    expect(mergeGate({ ...input, checks: checks(green, { stale: true }) }).block).toEqual({ kind: "checks_loading" });
    const unknown = summarizeChecks({ items: [check("a", "completed", "something_new")], more: false, truncated: false });
    expect(mergeGate({ ...input, checks: checks(unknown) }).block).toEqual({ kind: "checks_unknown", count: 1 });
  });

  test("conflicts and required reviews are never claimed: the preview does not carry them", () => {
    expect(mergeGate({ ...input })).toMatchObject({ enabled: true });
  });

  test("the thread record's reasons are told apart", () => {
    const record = { state: "open", draft: false, headSha: SHA, syncFailed: false, checksPassed: true };
    const base = { readOnly: false, connected: true, expectedHeadSha: SHA, record, confirmable: false };
    expect(confirmBlock({ ...base, confirmable: true })).toBeNull();
    expect(confirmBlock({ ...base, readOnly: true })).toBe("read_only");
    expect(confirmBlock({ ...base, connected: false })).toBe("disconnected");
    expect(confirmBlock({ ...base, record: undefined })).toBe("not_tracked");
    expect(confirmBlock({ ...base, record: { ...record, headSha: "b".repeat(40) } })).toBe("head_changed");
    expect(confirmBlock({ ...base, record: { ...record, syncFailed: true } })).toBe("record_sync_failed");
    expect(confirmBlock({ ...base, record: { ...record, draft: true } })).toBe("record_state");
    expect(confirmBlock({ ...base, record: { ...record, checksPassed: false } })).toBe("record_checks");
    expect(confirmBlock(base)).toBe("unconfirmed");
  });

  test("the banner copy is the board's, and each record reason has its own", () => {
    expect(mergeNote({ kind: "checks_failed", count: 1, names: ["test-macos"] })).toEqual({
      tone: "danger", text: "有 1 项检查失败（test-macos），修复后才能合并。", action: "checks" });
    expect(mergeNote({ kind: "checks_failed", count: 3, names: ["a", "b", "c"] })?.text).toBe("有 3 项检查失败（a、b 等），修复后才能合并。");
    expect(mergeNote({ kind: "checks_pending", count: 2 })?.text).toBe("有 2 项检查进行中，完成后才能合并。");
    expect(mergeNote({ kind: "draft" })?.text).toBe("这是草稿 PR，标记为可审阅后才能合并。");
    expect(mergeNote({ kind: "checks_error" })).toMatchObject({ text: "无法读取检查，不能确认能否合并。", action: "retry" });
    expect(mergeNote({ kind: "checks_truncated", shown: 200 })?.text).toBe("检查太多，只显示前 200 项，不能确认全部通过。");
    expect(mergeNote({ kind: "confirm", reason: "read_only" })?.text).toBe("这个线程是只读的，不能合并。");
    expect(mergeNote({ kind: "confirm", reason: "head_changed" })?.text).toContain("另一个提交");
    expect(mergeNote({ kind: "confirm", reason: "record_checks" })?.text).toContain("线程记录里的检查");
    expect(mergeNote({ kind: "offline" })).toBeNull();
    expect(mergeNote({ kind: "checks_loading" })).toBeNull();
    expect(mergeNote(null)).toBeNull();
  });
});

describe("the 检出 menu", () => {
  test("a PR offers the command to copy and the page on GitHub, exactly", () => {
    expect(checkoutMenu({ kind: "pr", repo: "bosun-hq/bosun", number: 650 })).toEqual([
      { id: "copy", command: "gh pr checkout 650" },
      { id: "github", url: "https://github.com/bosun-hq/bosun/pull/650" },
    ]);
  });

  test("without a machine to check out on there is no checkout item, with one it comes first", () => {
    expect(checkoutMenu({ kind: "pr", repo: "a/b", number: 1 }).map(item => item.id)).toEqual(["copy", "github"]);
    expect(checkoutMenu({ kind: "pr", repo: "a/b", number: 1 }, "demo-linux")).toEqual([
      { id: "machine", label: "在 demo-linux 检出" },
      { id: "copy", command: "gh pr checkout 1" },
      { id: "github", url: "https://github.com/a/b/pull/1" },
    ]);
  });

  test("an issue has no checkout", () => {
    expect(checkoutMenu({ kind: "issue", repo: "bosun-hq/bosun", number: 296 }, "demo-linux")).toEqual([]);
    expect(checkoutMenu({ kind: "issue", repo: "bosun-hq/bosun", number: 296 })).toEqual([]);
  });
});

describe("time and the retry countdown", () => {
  const now = new Date(2026, 10, 27, 14, 26).getTime();
  const at = (h: number, m: number, d = 27) => new Date(2026, 10, d, h, m).getTime();

  test("relative times", () => {
    expect(ago(now - 5_000, now)).toBe("刚刚");
    expect(ago(now - 12 * 60_000, now)).toBe("12 分钟前");
    expect(ago(now - 3 * 3_600_000, now)).toBe("3 小时前");
    expect(ago(now - 6 * 86_400_000, now)).toBe("6 天前");
    expect(ago(new Date(2026, 9, 1, 9, 5).getTime(), now)).toBe("10-01 09:05");
    expect(ago(now + 5_000, now)).toBe("刚刚");
  });

  test("snapshot times drop the date on the same day", () => {
    expect(clock(at(14, 8), now)).toBe("14:08");
    expect(clock(at(14, 8, 26), now)).toBe("11-26 14:08");
    expect(clock(at(14, 8), now, true)).toBe("11-27 14:08");
    expect(updated(now - 1_000, now)).toBe("刚刚更新");
    expect(updated(now - 5 * 60_000, now)).toBe("5 分钟前更新");
  });

  test("the countdown runs to the deadline the writer gave and stops at zero", () => {
    expect(secondsUntil(10_000, 4_500)).toBe(6);
    expect(secondsUntil(10_000, 10_000)).toBe(0);
    expect(secondsUntil(10_000, 99_000)).toBe(0);
    expect(countdown(10_000, 4_500)).toBe("6 秒");
    expect(countdown(10_000 + 61_000, 10_000)).toBe("1 分 01 秒");
    expect(countdown(10_000 + 59_001, 10_000)).toBe("1 分 00 秒");
  });
});

describe("copy of the states", () => {
  const now = 1_000;
  test("gh not logged in is the board's, with the command to copy", () => {
    expect(stateCopy({ kind: "blocked", reason: "gh_not_logged_in" }, "pr", "fish · Mac mini", now)).toEqual({
      icon: "key", tone: "warning", retry: true, title: "fish · Mac mini 上的 gh 还没有登录",
      description: "PR 和 issue 通过这台机器的 gh 读取。在该机器上登录后重试即可。", command: "gh auth login" });
  });

  test("empty, for a PR and for an issue", () => {
    expect(stateCopy({ kind: "empty", reason: "no_target" }, "pr", "m", now)).toMatchObject({
      title: "这个线程还没有关联的 PR", description: "agent 在这个线程里创建 PR 后会自动出现在这里。", retry: false });
    expect(stateCopy({ kind: "empty", reason: "no_target" }, "issue", "m", now).title).toBe("这个线程还没有关联的 issue");
    // `not_found` is also what the port says while the thread's inventory loads: it offers a retry.
    expect(stateCopy({ kind: "empty", reason: "not_found" }, "pr", "m", now)).toMatchObject({ title: "找不到这个 PR", retry: true });
    expect(stateCopy({ kind: "blocked", reason: "no_source" }, "pr", "m", now)).toMatchObject({ retry: false });
  });

  test("gh missing is an install hint with no command to copy", () => {
    const copy = stateCopy({ kind: "blocked", reason: "gh_missing" }, "pr", "m", now);
    expect(copy.command).toBeUndefined();
    expect(copy.description).toContain("安装 gh");
  });

  test("the rate limit counts down to the writer's deadline", () => {
    expect(stateCopy({ kind: "blocked", reason: "rate_limited", retryAt: 31_000 }, "pr", "m", now).description).toBe("将在 30 秒 后自动重试。");
    expect(stateCopy({ kind: "blocked", reason: "rate_limited", retryAt: 500 }, "pr", "m", now).description).toBe("现在可以重试。");
  });

  test("a PR with nothing cached while the machine is offline says what happens next, without a time it does not have", () => {
    const copy = stateCopy({ kind: "offline" }, "pr", "m", now);
    expect(copy).toMatchObject({ icon: "offline", retry: true, title: "m 离线" });
    expect(copy.command).toBeUndefined();
  });

  test("the banner over a cached overview names its snapshot time and age", () => {
    const n = new Date(2026, 10, 27, 14, 26).getTime();
    const snapshot = new Date(2026, 10, 27, 14, 8).getTime();
    expect(noticeText({ kind: "offline", at: snapshot }, "fish · Mac mini", n)).toEqual({
      tone: "warning", retry: true, text: "fish · Mac mini 离线。显示 11-27 14:08 的快照（18 分钟前）。" });
    expect(noticeText({ kind: "rate_limited", retryAt: n + 30_000, at: snapshot }, "m", n)?.text).toContain("30 秒 后自动重试");
    expect(noticeText(null, "m", n)).toBeNull();
  });

  test("footers", () => {
    const n = new Date(2026, 10, 27, 14, 26).getTime();
    const overview = prOverview({}, n - 1_000);
    expect(panelFooter({ kind: "ready", overview, refreshing: false, notice: null }, "fish · Mac mini", n))
      .toEqual({ tone: "ok", text: "数据来自 fish · Mac mini 的 gh · 刚刚更新", refresh: true });
    expect(panelFooter({ kind: "ready", overview, refreshing: true, notice: null }, "m", n)).toEqual({ tone: "spin", text: "正在读取", refresh: false });
    expect(panelFooter({ kind: "loading" }, "m", n)).toEqual({ tone: "spin", text: "正在读取", refresh: false });
    expect(panelFooter({ kind: "blocked", reason: "gh_not_logged_in" }, "fish · Mac mini", n)).toEqual({ tone: "bad", text: "fish · Mac mini · gh 未登录", refresh: false });
    const snapshot = new Date(2026, 10, 27, 14, 8).getTime();
    expect(panelFooter({ kind: "ready", overview: prOverview({}, snapshot), refreshing: false, notice: { kind: "offline", at: snapshot } }, "m", n))
      .toEqual({ tone: "off", text: "快照 14:08 · 合并需要机器在线", refresh: false });
  });

  test("the comment count carries a plus while more rows exist", () => {
    expect(commentCount({ items: [1, 2] as never, more: false, truncated: false, loaded: true })).toBe("2");
    expect(commentCount({ items: [1, 2] as never, more: true, truncated: false, loaded: true })).toBe("2+");
    expect(commentCount({ items: [], more: false, truncated: false, loaded: false })).toBeNull();
    expect(commentCount({ items: [], more: false, truncated: false, loaded: true })).toBeNull();
  });
});
