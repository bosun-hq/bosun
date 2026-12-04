// The view model of the 检查 view (Desktop-PR-Issue figure 5): how a check row reads (its kind, the order the list is drawn in,
// the time beside it) and where GitHub shows it. A row of §5.6.2 carries `id`, `name`, `status`, `conclusion` and `at`; a version 2
// check run (#749, #760) also `startedAt`, `completedAt`, `workflow` (the check run's app name) and `url`. Those four are used only
// for a row that passes the protocol package's own version 2 check bound to the PR's repository (`isGitHubCheck`): then a finished
// run has a duration, a row can name its provider and a run can link to its page. A row without them (every version 1 row, a
// commit status) reads exactly as before, and nothing is invented for it: no duration, no label, no link, and no run history
// (the contract gives none, so there is no per-check history chart).
//
// Conventions this module relies on are the writer's (apps/bosund/src/github-preview/provider.ts) and are normative in
// docs/protocol.md §5.6.2 "Check rows":
// - `id` starts with `run:` for a check run (`/commits/{sha}/check-runs`) and `status:` for a commit status
//   (`/commits/{sha}/statuses`, every update of every context, newest first);
// - `at` is `completed_at ?? started_at` of a check run (so a run still running carries its start and a finished one its end), and
//   `updated_at ?? created_at` of a commit status (its last update, never a start).
// No UI imports (nothing from `nsh`), so root `bun test` covers it.
import { isGitHubCheck, type GitHubCheck, type GitHubTarget } from "@bosun/protocol";
import { ago, checkState, githubUrl, type CheckState } from "./pr-panel";

/** What a row is, finer than the merge gate's `CheckState`: cancelled, action required and stale are failed there, neutral is skipped. */
export type CheckKind = "failed" | "action_required" | "expired" | "cancelled" | "pending" | "unknown" | "passed" | "skipped" | "neutral";

/** The order the list is drawn in: what needs attention first (the failed kinds, together), then what is running, then what passed. */
export const CHECK_ORDER: readonly CheckKind[] = ["failed", "action_required", "expired", "cancelled", "pending", "unknown", "passed", "skipped", "neutral"];

export function checkKind(row: Pick<GitHubCheck, "status" | "conclusion">): CheckKind {
  const state: CheckState = checkState(row);
  if (state === "pending") return "pending";
  if (state === "passed") return "passed";
  if (state === "unknown") return "unknown";
  const conclusion = row.conclusion?.toLowerCase();
  if (state === "failed") {
    return conclusion === "cancelled" ? "cancelled" : conclusion === "action_required" ? "action_required" : conclusion === "stale" ? "expired" : "failed";
  }
  return conclusion === "neutral" ? "neutral" : "skipped";
}

/** Kinds that the summary line and the merge gate count as failed: what the row's colour must agree with. */
export const isFailedKind = (kind: CheckKind): boolean => kind === "failed" || kind === "action_required" || kind === "expired" || kind === "cancelled";

export const CHECK_KIND_LABEL: Record<CheckKind, string> = {
  failed: "失败", action_required: "需要操作", expired: "已过期", cancelled: "已取消", pending: "进行中", unknown: "状态未知",
  passed: "通过", skipped: "已跳过", neutral: "中性",
};

/** A commit status is reported once per update (§ writer: newest first), so a context that went pending, then success, has two rows.
 * Of the `status:` rows of one name keep the one with the newest `at` (the first, on a tie); check runs are never merged (a matrix
 * has several runs of one name). Order is kept. */
export function dedupeChecks(rows: readonly GitHubCheck[]): GitHubCheck[] {
  const best = new Map<string, GitHubCheck>();
  for (const row of rows) {
    if (!row.id.startsWith("status:")) continue;
    const prior = best.get(row.name);
    if (!prior || (row.at ?? -1) > (prior.at ?? -1)) best.set(row.name, row);
  }
  return rows.filter((row) => !row.id.startsWith("status:") || best.get(row.name) === row);
}

/** The rows grouped by kind in `CHECK_ORDER`, each group in the order GitHub gave. A row's kind is computed once. */
export type CheckGroup = { kind: CheckKind; rows: GitHubCheck[] };
export function groupChecks(rows: readonly GitHubCheck[]): CheckGroup[] {
  const groups = new Map<CheckKind, GitHubCheck[]>();
  for (const row of rows) {
    const kind = checkKind(row);
    const list = groups.get(kind);
    if (list) list.push(row);
    else groups.set(kind, [row]);
  }
  return CHECK_ORDER.flatMap((kind) => (groups.has(kind) ? [{ kind, rows: groups.get(kind)! }] : []));
}

/** "38 秒", "4 分 12 秒", "6 分 03 秒", "1 小时 05 分". */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total} 秒`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes} 分 ${String(total % 60).padStart(2, "0")} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${String(minutes % 60).padStart(2, "0")} 分`;
}

const WAITING = new Set(["queued", "waiting", "requested", "pending"]);

/** The version 2 details of a check run. */
export type CheckRun = { startedAt: number | null; completedAt: number | null; workflow: string | null; url: string | null };

/** The version 2 details of `row`, or null when it has none the reader may use: a version 1 row, a commit status, a run that carries
 * none of the four fields, or a row the protocol's version 2 check refuses for `repo` (ordering, `completedAt` equal to `at`, an
 * empty workflow, a URL that is not exactly `https://github.com/{repo}/runs/{id}`): then nothing of it is trusted. */
export function checkRun(row: GitHubCheck, repo: string): CheckRun | null {
  if (!row.id.startsWith("run:")) return null;
  if (row.startedAt === undefined && row.completedAt === undefined && row.workflow === undefined && row.url === undefined) return null;
  if (!isGitHubCheck(row, repo, 2)) return null;
  return { startedAt: row.startedAt ?? null, completedAt: row.completedAt ?? null, workflow: row.workflow ?? null, url: row.url ?? null };
}

/** Kinds whose duration says how long a check ran to a verdict: the row's duration and the ranking count these. A skipped check never
 * ran (GitHub stamps it with the same time twice, and "0 秒" would say it did), one that needs an action or went stale waited, an
 * unknown one has no verdict, and one still running has no final time. */
const RANKED: ReadonlySet<CheckKind> = new Set<CheckKind>(["passed", "failed", "cancelled", "neutral"]);

/** How long a check run took, in ms: a finished run (a kind in `RANKED`) `completedAt - startedAt` (both known, in order); one still
 * running (`in_progress`, a known start, no completion) the time since its start, up to `now`, or up to the capture time for a section
 * that is not a live read; never before the start. Null for a row without version 2 details or when the times do not give one. */
export function checkDuration(row: GitHubCheck, kind: CheckKind, repo: string, now: number, snapshotAt: number | null = null): number | null {
  const run = checkRun(row, repo);
  if (!run || run.startedAt === null) return null;
  if (kind !== "pending") {
    return RANKED.has(kind) && run.completedAt !== null && run.completedAt >= run.startedAt ? run.completedAt - run.startedAt : null;
  }
  if (row.status.toLowerCase() !== "in_progress" || run.completedAt !== null) return null;
  const reference = snapshotAt ?? now;
  return reference >= run.startedAt ? reference - run.startedAt : null;
}

/** The provider label of a row (a version 2 run's `workflow`, the check run's app name), or null. */
export const checkWorkflow = (row: GitHubCheck, repo: string): string | null => checkRun(row, repo)?.workflow ?? null;

/** The page of a check run on GitHub: the verified `url` of a version 2 run, never `details_url` or anything derived from the row id. */
export const checkRunUrl = (row: GitHubCheck, repo: string): string | null => checkRun(row, repo)?.url ?? null;

/** The provider labels to draw, by row id. A label every labelled row shares ("GitHub Actions" on each) says nothing a row does not, so
 * with two or more labelled rows that all read the same, none is drawn; a lone label, or labels that differ, are. */
export function workflowLabels(rows: readonly GitHubCheck[], repo: string): Map<string, string> {
  const labels = new Map<string, string>();
  for (const row of rows) {
    const label = checkWorkflow(row, repo);
    if (label !== null) labels.set(row.id, label);
  }
  const first = labels.values().next().value;
  if (labels.size >= 2 && [...labels.values()].every((label) => label === first)) labels.clear();
  return labels;
}

/** A ranking is drawn from this many rows, the longest first. */
export const RANKED_MAX = 10;
/** And only when at least this many rows have a duration: one bar says nothing a row does not. */
export const RANKED_MIN = 2;

export type RankedCheck = { key: string; label: string; value: number };

/** This commit's check durations, the longest first (a tie by name, then id), at most `RANKED_MAX`; empty when fewer than
 * `RANKED_MIN` rows have a duration. A name that appears twice (a matrix) is two bars. */
export function rankChecks(rows: readonly GitHubCheck[], repo: string): RankedCheck[] {
  const ranked: RankedCheck[] = [];
  for (const row of rows) {
    const kind = checkKind(row);
    if (!RANKED.has(kind)) continue;
    const value = checkDuration(row, kind, repo, 0);
    if (value !== null) ranked.push({ key: row.id, label: row.name, value });
  }
  if (ranked.length < RANKED_MIN) return [];
  ranked.sort((a, b) => b.value - a.value || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0) || (a.key < b.key ? -1 : 1));
  return ranked.slice(0, RANKED_MAX);
}

/** What identifies a ranking's data: the same rows with the same durations give the same key. */
export const rankingKey = (ranked: readonly RankedCheck[]): string => ranked.map((r) => `${r.key}:${r.value}`).join("|");

/** The ranking to draw for a section: none for a prefix (more pages still to read, or rows the capture omitted), which would rank only
 * part of the commit, and none for data whose drawing failed (`failedKey` is its `rankingKey`); new data is tried again. */
export function rankingToDraw(view: { items: readonly GitHubCheck[]; more: boolean; truncated: boolean }, repo: string, failedKey: string | null): RankedCheck[] {
  if (view.more || view.truncated) return [];
  const ranked = rankChecks(view.items, repo);
  return failedKey !== null && rankingKey(ranked) === failedKey ? [] : ranked;
}

/** The text beside a check, or null when the row has nothing to say.
 * - a version 2 run with a duration (`repo` given): "38 秒" finished, "已运行 1 分 12 秒" while it runs;
 * - a check run still running: "已运行 1 分 12 秒" (`at` is when it started, only for a check run, `id` "run:...");
 * - waiting for a runner: "排队中" (a commit status that is pending only says "进行中": its `at` is its last update, not a start);
 * - finished: when it finished, "12 分钟前".
 * `snapshotAt` is the capture time when what is shown is not a live read (a stale or offline snapshot): time then stands still at
 * the capture ("已运行" does not keep growing for a check that may have finished since), as if `now` were that moment. */
export function checkTime(row: GitHubCheck, kind: CheckKind, now: number, snapshotAt: number | null = null, repo?: string): string | null {
  const at = snapshotAt ?? now;
  const took = repo === undefined ? null : checkDuration(row, kind, repo, now, snapshotAt);
  if (took !== null) return kind === "pending" ? `已运行 ${formatDuration(took)}` : formatDuration(took);
  if (kind === "pending") {
    const status = row.status.toLowerCase();
    if (row.id.startsWith("run:") && status === "in_progress" && row.at !== null) return `已运行 ${formatDuration(at - row.at)}`;
    return WAITING.has(status) && row.id.startsWith("run:") ? "排队中" : "进行中";
  }
  return row.at === null ? null : ago(row.at, at);
}

/** The accessible name of a row: "test-macos，失败". It has no time: a label is read once, and a time in it would be stale (or tick). */
export const checkLabel = (row: GitHubCheck, kind: CheckKind): string => `${row.name}，${CHECK_KIND_LABEL[kind]}`;

/** The PR's checks page on GitHub: the one place the data can point to (a row has no run URL of its own). Null for an issue. */
export const checksUrl = (target: GitHubTarget): string | null => (target.kind === "pr" ? `${githubUrl(target)}/checks` : null);

/** The honest note under the list when the rows are a prefix: more pages not read yet (`more`) never shows, the capture's own limit does. */
export const CHECKS_TRUNCATED = "检查太多，只显示前面的部分";
