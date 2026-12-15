// Links in message Markdown (#578): ONE handler for every surface that shows a message (the thread's rows, subagent and
// subtask cards, the split pane, the file preview, the iPhone cards). A text view in report mode opens nothing by itself;
// this decides. Handed to the system: http, https and mailto only. In the app: a `bosun://thread/…` reference to a
// subtask, a pull request the thread knows, and a path inside the thread's project (opens the files tab, or the editor of a
// read-only thread). Everything else (file:, javascript:, data:, custom schemes, a bare `//host`) is refused: it is never
// given to the system (`file:///…` reaches only the in-app path rule above, which never leaves the project).
import { githubLink, pullRequestLink } from "../data/pull-requests";
import { markdownFileReference, projectRelativePath } from "../editorTargets";
import type { Store } from "../store";
import { openGitHub } from "./github-opener";
import { openPr } from "./PullRequests";
import { externalLinkUrl, openExternalLink } from "./web-url";

export { externalLinkUrl, openExternalLink };

/** A path in the project as the project-relative path the files tab reads, or undefined for one that leaves the project (absolute
 * outside the project root, or with a `..` segment). */
export function pathInProject(path: string, root: string): string | undefined {
  const relative = projectRelativePath(path, root);
  if (relative.startsWith("/") || relative.split(/[\\/]/).includes("..")) return;
  return relative;
}

/** Whether `openMessageLink` will open `url` for `store` (used to decide if a link context menu offers 打开链接). */
export function canOpenMessageLink(store: Store | undefined, url: string): boolean {
  if (externalLinkUrl(url)) return true;
  if (!store) return false;
  if (url.startsWith("bosun://")) return true;
  const file = markdownFileReference(url);
  const thread = store.summary();
  if (!file || !thread || store.loadedId() !== thread.id) return false;
  return pathInProject(file.path, thread.location.path) !== undefined;
}

/** What a press on a link of a message does, on every surface. */
export function openMessageLink(store: Store | undefined, url: string) {
  if (openExternalLinkInApp(store, url)) return;
  if (!store) return;
  if (url.startsWith("bosun://")) {
    store.openSubtaskLink(url);
    return;
  }
  const file = markdownFileReference(url);
  const thread = store.summary();
  if (!file || !thread || store.loadedId() !== thread.id) return;
  // Only a path inside the thread's project: `/etc/passwd` and `../../x` are refused here, before anything reads a file.
  const inside = pathInProject(file.path, thread.location.path);
  if (inside === undefined) return;
  // A path in the thread opens in the right panel's files tab (the editor button is in the file view).
  if (!store.readOnly()) {
    store.openFiles(inside, file.line);
    return;
  }
  if (!store.editors?.visible) return;
  const machine = store.machine(thread.location.machineId);
  if (machine) void store.editors.open({ location: thread.location, machine, file });
}

/** A window with a page for pull requests and issues (the iPhone) takes any github.com one; the writer says whether this thread may read it.
 * On the desktop a pull request the thread knows opens its tab, and so does an issue of a repository one of the thread's pull
 * requests is in (the project's repository, which the machine reads from; an issue elsewhere would only fail there); any other
 * external link goes to the system. */
function openExternalLinkInApp(store: Store | undefined, url: string): boolean {
  const target = store && githubLink(url);
  if (store && target && openGitHub(store, target)) return true;
  const ref = store && pullRequestLink(url);
  if (store && ref && store.pullRequest(ref)) {
    openPr(store, ref);
    return true;
  }
  if (store && target?.kind === "issue" && store.details()?.pullRequests.some((pr) => pr.repo === target.repo) && !store.readOnly() &&
      store.openIssue(target)) {
    return true;
  }
  return openExternalLink(url);
}
