import type { GitHubTarget } from "@bosun/protocol";
import type { PullRequest, PullRequestCheck, PullRequestRef, PullRequestReview, ThreadDetails } from "./types";

export const PR_SNAPSHOT_ITEM = "itm_pr_snapshot";

const repoPattern = /^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i;

function normalizeRepo(value: unknown): string | undefined {
  if (typeof value !== "string" || !repoPattern.test(value) || /\/\.{1,2}$/.test(value)) return;
  return value.toLowerCase();
}

export function pullRequestLink(url: string): PullRequestRef | undefined {
  const match = /^https:\/\/github\.com\/([^/?#]+\/[^/?#]+)\/pull\/([1-9]\d*)(?:\/(?:files|checks|commits|conversation))?\/?(?:[?#][^\s]*)?$/i.exec(url);
  if (!match) return;
  const repo = normalizeRepo(match[1]);
  const number = Number(match[2]);
  if (repo && Number.isSafeInteger(number)) return { repo, number };
}

/** A github.com pull request or issue address as a preview target. Whether the thread's repository may read it is the writer's to say. */
export function githubLink(url: string): GitHubTarget | undefined {
  const pr = pullRequestLink(url);
  if (pr) return { kind: "pr", ...pr };
  const match = /^https:\/\/github\.com\/([^/?#]+\/[^/?#]+)\/issues\/([1-9]\d*)\/?(?:[?#][^\s]*)?$/i.exec(url);
  if (!match) return;
  const repo = normalizeRepo(match[1]);
  const number = Number(match[2]);
  if (repo && Number.isSafeInteger(number)) return { kind: "issue", repo, number };
}

/** The target's page on GitHub. */
export function githubUrl({ kind, repo, number }: GitHubTarget): string {
  return `https://github.com/${repo}/${kind === "pr" ? "pull" : "issues"}/${number}`;
}

function pullRequestUrl({ repo, number }: PullRequestRef): string {
  return `https://github.com/${repo}/pull/${number}`;
}

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const boundedText = (value: unknown, limit: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= limit;

function checkState(state: string): PullRequestCheck["state"] {
  switch (state) {
    case "SUCCESS": return "passed";
    case "NEUTRAL": case "SKIPPED": return "skipped";
    case "ACTION_REQUIRED": case "CANCELLED": case "ERROR": case "FAILURE":
    case "STALE": case "STARTUP_FAILURE": case "TIMED_OUT": return "failed";
    default: return "pending";
  }
}

function reviewState(state: string): PullRequestReview["state"] | undefined {
  switch (state) {
    case "APPROVED": return "approved";
    case "CHANGES_REQUESTED": return "changes_requested";
    case "COMMENTED": return "commented";
  }
}

/** The daemon bounds both GitHub collections to its first 100 results. */
export function parsePullRequestSnapshot(raw: unknown): PullRequest | undefined {
  const { repo: rawRepo, number, url, title, state, headBranch, headSha, baseBranch, checks, reviews, reviewDecision, draft } = object(raw);
  const repo = normalizeRepo(rawRepo);
  if (!repo || typeof number !== "number" || !Number.isSafeInteger(number) || number < 1 ||
      typeof url !== "string" || url.toLowerCase() !== pullRequestUrl({ repo, number }) ||
      !boundedText(title, 1024) || !boundedText(headBranch, 1024) || !boundedText(baseBranch, 1024) ||
      typeof headSha !== "string" || !/^[a-f\d]{40}$/.test(headSha) || typeof draft !== "boolean" ||
      !Array.isArray(checks) || checks.length > 100 || !Array.isArray(reviews) || reviews.length > 100) return;
  const status = state === "OPEN" ? "open" : state === "MERGED" ? "merged" : state === "CLOSED" ? "closed" : undefined;
  if (!status) return;
  const parsedChecks: PullRequestCheck[] = [];
  for (const rawCheck of checks) {
    const check = object(rawCheck);
    if (!boundedText(check.name, 1024) || !boundedText(check.state, 48)) return;
    parsedChecks.push({ name: check.name, state: checkState(check.state) });
  }
  const parsedReviews: PullRequestReview[] = [];
  for (const rawReview of reviews) {
    const review = object(rawReview);
    if (!boundedText(review.author, 256) || !boundedText(review.state, 48)) return;
    const state = reviewState(review.state);
    if (state) parsedReviews.push({ author: review.author, state });
  }
  return {
    repo, number, title, state: status, headBranch, headSha, baseBranch, draft,
    checks: parsedChecks, reviews: parsedReviews, files: [],
    reviewDecision: reviewDecision === "APPROVED" ? "approved"
      : reviewDecision === "CHANGES_REQUESTED" ? "changes_requested"
      : reviewDecision === "REVIEW_REQUIRED" ? "required" : "unknown",
    snapshot: { source: "record", syncFailed: false },
  };
}

/** Only the verified writer's stable PR notice is projected. A null snapshot removes the old PR. */
export function pullRequestFromRecord(raw: unknown): PullRequest | undefined {
  const { item, kind, status, data } = object(raw);
  const { code, snapshot, syncError } = object(data);
  if (item !== PR_SNAPSHOT_ITEM || kind !== "notice" || status !== "completed" || code !== "pr_snapshot") return;
  const pr = parsePullRequestSnapshot(snapshot);
  if (pr?.snapshot && typeof syncError === "string") pr.snapshot.syncFailed = true;
  return pr;
}

export function withPullRequests(details: ThreadDetails | null, pullRequests: PullRequest[]): ThreadDetails | null {
  if (details) return { ...details, pullRequests };
  return pullRequests.length ? { scripts: [], servers: [], previousAgents: 0, pullRequests } : null;
}
