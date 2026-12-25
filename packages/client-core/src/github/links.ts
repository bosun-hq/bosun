import { isGitHubTarget, type GitHubTarget } from "@bosun/protocol";
import { pullRequestsOpenedIn } from "../models/pull-requests.ts";
import type { ThreadSnapshot } from "../types.ts";

const LINK = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(pull|issues)\/(\d{1,10})(?:\/(?:files|checks|commits|conversation))?\/?(?:[?#]\S*)?$/i;

/** The pull request or issue that an address names. */
export function githubLink(url: string): GitHubTarget | undefined {
  const match = LINK.exec(url);
  if (!match) return undefined;
  const target = { kind: match[2]!.toLowerCase() === "pull" ? "pr" : "issue", repo: match[1]!.toLowerCase(), number: Number(match[3]) };
  return isGitHubTarget(target) ? target : undefined;
}

/** The pull requests that a thread works on, the one of its branch first. */
export function threadPullRequests(snapshot: ThreadSnapshot): GitHubTarget[] {
  const own = snapshot.summary.pullRequest?.url;
  const urls = pullRequestsOpenedIn(snapshot).map(({ url }) => url);
  return [...urls.filter(url => url === own), ...urls.filter(url => url !== own)].flatMap(url => githubLink(url) ?? []);
}

/** The target of a link that this thread's machine can read. It reads only the repository of the project, which a pull request of the thread names. */
export function githubLinkIn(snapshot: ThreadSnapshot, url: string): GitHubTarget | undefined {
  const target = githubLink(url);
  return target && threadPullRequests(snapshot).some(({ repo }) => repo === target.repo) ? target : undefined;
}
