import type { DeliveryWatchRecord, PlanLifecycleRecord } from "../automation.ts";
import type { ThreadId, ThreadSnapshot } from "../types.ts";

export type PullRequestState = "checks_running" | "checks_passed" | "checks_failed" | "merged" | "closed";

export interface WorkTaskPullRequest {
  repo: string;
  number: number;
  url: string;
  /** Absent when nothing has reported on the pull request yet. */
  state?: PullRequestState;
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

/** Pull requests this session opened itself. Ones it only mentions are not its own, so they are left out. */
export function pullRequestsOpenedIn(snapshot: ThreadSnapshot): WorkTaskPullRequest[] {
  const found = new Map<string, WorkTaskPullRequest>();
  for (const item of snapshot.items) {
    if (item.kind !== "tool_run") continue;
    for (const step of item.steps) {
      if (step.status !== "ok" || !CREATES_PULL_REQUEST.test(`${step.title}\n${step.code ?? ""}`)) continue;
      const pr = parseUrl(step.output);
      if (pr) found.set(pr.url, pr);
    }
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
