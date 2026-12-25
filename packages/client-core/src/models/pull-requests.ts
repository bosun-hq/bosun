import type { DeliveryWatchRecord, PlanLifecycleRecord } from "../automation.ts";
import type { ThreadId, ThreadSnapshot } from "../types.ts";

export type PullRequestState = "checks_running" | "checks_passed" | "checks_failed" | "merged" | "closed";

export interface WorkTaskPullRequest {
  repo: string;
  number: number;
  url: string;
  title?: string;
  /** Absent when nothing has reported on the pull request yet. */
  state?: PullRequestState;
  /** What the agent can be asked to fix. Only on an open pull request. */
  fixes?: PullRequestFix[];
  /** What the thread's machine last wrote down. A merge is only offered for this commit. */
  record?: PullRequestRecord;
}

export interface PullRequestRecord {
  headSha: string;
  state: "open" | "merged" | "closed";
  draft: boolean;
  /** Every check passed or was skipped. */
  checksPassed: boolean;
  /** How many there are, and how many passed. Absent without any. */
  checks?: { passed: number; total: number };
  /** The machine could not read it from GitHub again. */
  syncFailed: boolean;
}

export interface PullRequestFix {
  kind: "checks" | "review";
  /** The failed checks, or who asks for changes. */
  names: { name: string; url?: string }[];
  /** A sentence of `message` that no other failure and no other review has. */
  key: string;
  message: string;
}

export const PULL_REQUEST_STATE_LABEL: Readonly<Record<PullRequestState, string>> = {
  checks_running: "检查进行中",
  checks_passed: "检查通过",
  checks_failed: "检查未通过",
  merged: "已合并",
  closed: "已关闭",
};

const PULL_REQUEST_URL = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d{1,9})(?!\d)/;
const CREATES_PULL_REQUEST = /\bgh\s+pr\s+create\b|create_pull_request/;

function parseUrl(text: string | undefined): WorkTaskPullRequest | null {
  const match = text ? PULL_REQUEST_URL.exec(text) : null;
  return match ? { repo: match[1]!, number: Number(match[2]), url: match[0] } : null;
}

/** The record in which a thread's machine keeps the pull request of its branch. */
export const PULL_REQUEST_ITEM = "itm_pr_snapshot";

const FAILED_CHECK = /^(ACTION_REQUIRED|CANCELLED|ERROR|FAILURE|STALE|STARTUP_FAILURE|TIMED_OUT)$/;
const PASSED_CHECK = /^(SUCCESS|NEUTRAL|SKIPPED)$/;

/** Names come from GitHub, so they must not end the code span they are shown in. */
const plain = (name: unknown): string =>
  typeof name === "string" ? name.replace(/[`\s]+/g, " ").trim().slice(0, 200) : "";

function fixesOf(pr: WorkTaskPullRequest, snapshot: Record<string, unknown>): PullRequestFix[] {
  const { state, headSha, checks, reviews, reviewDecision } = snapshot;
  if (state !== "OPEN" || typeof headSha !== "string" || !headSha) return [];
  const entries = (list: unknown) => (Array.isArray(list) ? (list as (Record<string, unknown> | null)[]) : []);
  const intro = `拉取请求 [${pr.repo}#${pr.number}](${pr.url})`;
  const fixes: PullRequestFix[] = [];

  const failed = new Map<string, { name: string; url?: string }>();
  for (const check of entries(checks)) {
    const name = plain(check?.name);
    if (!name || !FAILED_CHECK.test(String(check?.state))) continue;
    const url = typeof check?.url === "string" && /^https:\/\/[^\s<>]+$/.test(check.url) ? check.url : undefined;
    if (!failed.has(name)) failed.set(name, { name, ...(url ? { url } : {}) });
  }
  if (failed.size > 0) {
    const names = [...failed.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
    const key = `#${pr.number} 的提交 \`${headSha}\` 有 ${names.length} 项检查没有通过：${names.map(({ name }) => `\`${name}\``).join("、")}。`;
    const logs = names.flatMap(({ name, url }) => (url ? [`- \`${name}\`：${url}`] : []));
    fixes.push({
      kind: "checks",
      names,
      key,
      message: [
        intro,
        key,
        ...(logs.length > 0 ? [logs.join("\n")] : []),
        `请先用 \`gh\` 读失败检查的日志（例如 \`gh pr checks ${pr.number}\`、\`gh run view <run> --log-failed\`），找到原因，修好后推送到这个分支。`,
      ].join("\n\n"),
    });
  }

  const asking = entries(reviews).filter(review => review?.state === "CHANGES_REQUESTED" && plain(review.author));
  if (asking.length > 0 && reviewDecision !== "APPROVED") {
    const by = asking.map(review => ({ name: plain(review!.author), at: plain(review!.submittedAt) })).sort((a, b) => (a.name < b.name ? -1 : 1));
    // The same review stays after a push, so it is known by its time and not by the commit.
    const key = `#${pr.number} 的评审要求修改：${by.map(({ name, at }) => `\`${name}\`${at ? `（${at}）` : ""}`).join("、")}。`;
    fixes.push({
      kind: "review",
      names: by.map(({ name }) => ({ name })),
      key,
      message: [
        intro,
        key,
        `现在的提交是 \`${headSha}\`。请用 \`gh\` 读评审意见（例如 \`gh pr view ${pr.number} --comments\`、\`gh api repos/${pr.repo}/pulls/${pr.number}/comments\`），按意见修改后推送到这个分支。`,
      ].join("\n\n"),
    });
  }
  return fixes;
}

/** Undefined when the branch has no pull request. */
export function readPullRequest(data: Record<string, unknown>): WorkTaskPullRequest | undefined {
  const snapshot = (data.snapshot ?? {}) as Record<string, unknown>;
  const { url, title, state, checks, headSha, draft } = snapshot;
  const pr = typeof url === "string" ? parseUrl(url) : null;
  if (!pr) return undefined;
  const results = Array.isArray(checks) ? checks.map(check => String(check?.state)) : [];
  const shown: PullRequestState | undefined =
    state === "MERGED" ? "merged"
    : state === "CLOSED" ? "closed"
    : results.length === 0 ? undefined
    : results.some(result => FAILED_CHECK.test(result)) ? "checks_failed"
    : results.every(result => PASSED_CHECK.test(result)) ? "checks_passed"
    : "checks_running";
  const fixes = fixesOf(pr, snapshot);
  const record: PullRequestRecord | undefined = typeof headSha === "string" && /^[a-f\d]{40}$/.test(headSha) ? {
    headSha,
    state: state === "MERGED" ? "merged" : state === "OPEN" ? "open" : "closed",
    draft: draft === true,
    checksPassed: results.every(result => PASSED_CHECK.test(result)),
    ...(results.length > 0 ? { checks: { passed: results.filter(result => result === "SUCCESS").length, total: results.length } } : {}),
    syncFailed: typeof data.syncError === "string",
  } : undefined;
  return {
    ...pr,
    ...(typeof title === "string" && title ? { title } : {}),
    ...(shown ? { state: shown } : {}),
    ...(fixes.length > 0 ? { fixes } : {}),
    ...(record ? { record } : {}),
  };
}

/** Pull requests of this session: its branch's, and those it opened itself. Ones it only mentions are left out. */
export function pullRequestsOpenedIn(snapshot: ThreadSnapshot): WorkTaskPullRequest[] {
  const found = new Map<string, WorkTaskPullRequest>();
  const own = snapshot.summary.pullRequest;
  for (const item of snapshot.items) {
    if (item.kind !== "tool_run") continue;
    for (const step of item.steps) {
      if (step.status !== "ok" || !CREATES_PULL_REQUEST.test(`${step.title}\n${step.code ?? ""}`)) continue;
      const pr = parseUrl(step.output);
      if (pr) found.set(pr.url, pr);
    }
  }
  // The machine reads this one from GitHub, so it also has a state.
  if (own) {
    for (const url of found.keys()) if (url.toLowerCase() === own.url.toLowerCase()) found.delete(url);
    found.set(own.url, own);
  }
  return [...found.values()];
}

const FINAL: ReadonlySet<PullRequestState | undefined> = new Set(["merged", "closed"]);

function checkState(watch: DeliveryWatchRecord): PullRequestState | undefined {
  switch (watch.state) {
    case "watching":
    case "rate_limited":
      return "checks_running";
    case "passed":
      return "checks_passed";
    case "failed":
    case "timed_out":
      return "checks_failed";
    case "cancelled":
      return undefined;
  }
}

/** With several checks on one pull request, a failure matters most, then one still running. */
function worse(a: PullRequestState | undefined, b: PullRequestState | undefined): PullRequestState | undefined {
  const order = [undefined, "checks_passed", "checks_running", "checks_failed"] as const;
  return order.indexOf(a as (typeof order)[number]) >= order.indexOf(b as (typeof order)[number]) ? a : b;
}

/**
 * Finds the pull requests of every task. The key is a subtask id when the source names one, otherwise a thread id.
 * `watches` must hold only the newest record of each check.
 */
export function pullRequestsByOwner(input: {
  opened?: ReadonlyMap<ThreadId, readonly WorkTaskPullRequest[]>;
  plans: readonly PlanLifecycleRecord[];
  watches: readonly DeliveryWatchRecord[];
}): Map<string, WorkTaskPullRequest[]> {
  const owners = new Map<string, Map<string, WorkTaskPullRequest>>();
  const add = (owner: string, pr: WorkTaskPullRequest) => {
    const prs = owners.get(owner) ?? new Map<string, WorkTaskPullRequest>();
    owners.set(owner, prs);
    const key = pr.url.toLowerCase();
    const seen = prs.get(key);
    const state = FINAL.has(seen?.state) ? seen!.state : FINAL.has(pr.state) ? pr.state : worse(seen?.state, pr.state);
    prs.set(key, { ...(seen ?? pr), ...(state ? { state } : {}) });
  };

  for (const [thread, prs] of input.opened ?? []) for (const pr of prs) add(thread, pr);
  for (const plan of input.plans) {
    for (const link of plan.prLinks) {
      const pr = parseUrl(link.url);
      if (pr) add(plan.threadId, { ...pr, ...(link.state === "open" ? {} : { state: link.state }) });
    }
  }
  for (const watch of input.watches) {
    if (watch.kind === "deployment") continue;
    const pr = parseUrl(watch.prUrl);
    const state = checkState(watch);
    if (pr) add(watch.subtaskId ?? watch.threadId, { ...pr, ...(state ? { state } : {}) });
  }
  return new Map([...owners].map(([owner, prs]) => [owner, [...prs.values()]]));
}
