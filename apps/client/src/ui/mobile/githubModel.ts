// The words and numbers of the iPhone's PR and issue page (Desktop-PR-Issue, in one column), as pure functions of what the thread's machine
// returned. Nothing is invented: a field the preview does not carry (labels, assignees, durations, a comment count before the comments
// are read) has no word here, so the page leaves it out. A status the machine names that this table does not know shows as the machine wrote it.
import type {
  GitHubCheck, GitHubPage, GitHubReview, GitHubSection, GitHubSectionItems, GitHubSummary, GitHubTarget, GitHubTimelineItem,
} from "@bosun/protocol";
import type { GitHubPreviewFailure } from "../../data/github-previews";
import type { DiffLine } from "../../data/types";
import type { Tone } from "../kit";
import { ageLabel } from "./format";

/** The sections each view of a pull request shows, in the order they are read. An issue shows its activity and comments on one page. */
export type PrView = "summary" | "timeline" | "code";
export const prViews: readonly { id: PrView; title: string }[] = [
  { id: "summary", title: "摘要" }, { id: "timeline", title: "动态" }, { id: "code", title: "代码" },
];
export function viewSections(kind: GitHubTarget["kind"], view: PrView): readonly GitHubSection[] {
  if (kind === "issue") return ["timeline", "comments"];
  return view === "summary" ? ["checks", "reviews", "comments"] : view === "timeline" ? ["timeline"] : ["files"];
}
/** The section read with the overview, so the first screen has something under the title. */
export const firstSection = (kind: GitHubTarget["kind"]): GitHubSection => kind === "issue" ? "timeline" : "checks";

export function sectionItems<S extends GitHubSection>(pages: readonly GitHubPage[], section: S): GitHubSectionItems[S][] {
  return pages.flatMap((page) => page.section === section ? page.items as unknown as GitHubSectionItems[S][] : []);
}
export type SectionPaging = { loaded: boolean; more: boolean; truncated: boolean };
export function sectionPaging(pages: readonly GitHubPage[], section: GitHubSection): SectionPaging {
  const last = pages.filter((page) => page.section === section).at(-1);
  return { loaded: !!last, more: !!last?.next, truncated: !!last?.truncated };
}

const MIN = 60_000;

/** "18 分钟前", "3 小时前", "刚刚": the age the board's meta lines give. */
export function agoLabel(at: number, now: number): string {
  const label = ageLabel(at, now);
  return label === "刚刚" ? label : `${label}前`;
}
/** "11-27 14:08" in the device's time zone: the moment a snapshot was read. */
export function clockLabel(at: number): string {
  const date = new Date(at);
  const two = (value: number) => String(value).padStart(2, "0");
  return `${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

export function stateFacts(summary: Pick<GitHubSummary, "state"> & { draft?: boolean }, kind: GitHubTarget["kind"]): { label: string; tone: Tone; merged: boolean } {
  if (summary.state === "merged") return { label: "已合并", tone: "neutral", merged: true };
  if (summary.state === "closed") return { label: "已关闭", tone: kind === "pr" ? "danger" : "neutral", merged: false };
  return { label: "打开", tone: "success", merged: false };
}

export type CheckFacts = { label: string; tone: Tone; state: "passed" | "failed" | "pending" | "skipped" };
/** A check run (status, then conclusion) or a commit status (both its state). */
export function checkFacts(check: Pick<GitHubCheck, "status" | "conclusion">): CheckFacts {
  const status = check.status.toLowerCase();
  const conclusion = check.conclusion?.toLowerCase() ?? null;
  if (conclusion === null || (status !== "completed" && status !== "success" && status !== "failure" && status !== "error")) {
    return { label: "进行中", tone: "warning", state: "pending" };
  }
  switch (conclusion) {
    case "success": return { label: "通过", tone: "success", state: "passed" };
    case "neutral": case "skipped": return { label: "已跳过", tone: "muted", state: "skipped" };
    case "failure": case "error": case "startup_failure": return { label: "失败", tone: "danger", state: "failed" };
    case "timed_out": return { label: "超时", tone: "danger", state: "failed" };
    case "cancelled": return { label: "已取消", tone: "danger", state: "failed" };
    case "action_required": return { label: "需要处理", tone: "danger", state: "failed" };
    case "stale": return { label: "已过期", tone: "danger", state: "failed" };
    case "pending": case "queued": case "in_progress": return { label: "进行中", tone: "warning", state: "pending" };
    default: return { label: conclusion, tone: "muted", state: "skipped" };
  }
}

export type CheckSummary = { text: string; tone: Tone; failed: CheckFacts[]; failedNames: string[]; pending: number; passed: number; total: number };
/** "5 项中 3 项通过，1 项失败，1 项进行中"; while more checks are unread the count says how many it has, not how many there are. */
export function checkSummary(checks: readonly GitHubCheck[], more: boolean, truncated = false): CheckSummary {
  const facts = checks.map((check) => ({ check, facts: checkFacts(check) }));
  const count = (state: CheckFacts["state"]) => facts.filter((entry) => entry.facts.state === state).length;
  const failed = facts.filter((entry) => entry.facts.state === "failed");
  const [passed, pending] = [count("passed"), count("pending")];
  const parts = [`${passed} 项通过`, ...(failed.length ? [`${failed.length} 项失败`] : []), ...(pending ? [`${pending} 项进行中`] : [])];
  const text = truncated ? (checks.length ? `只显示 ${checks.length} 项，${parts.join("，")}` : "检查结果不完整")
    : !checks.length ? (more ? "还有更多" : "暂无检查")
      : more ? `已读取 ${checks.length} 项，${parts.join("，")}` : `${checks.length} 项中 ${parts.join("，")}`;
  return {
    text, passed, pending, total: checks.length, failed: failed.map((entry) => entry.facts),
    failedNames: failed.map((entry) => entry.check.name),
    tone: failed.length ? "danger" : pending || truncated || more ? "warning" : "success",
  };
}
/** The red line over the summary: which check failed, in the board's words. */
export function failedNote(summary: CheckSummary): string | null {
  const first = summary.failedNames[0];
  if (!first) return null;
  return summary.failedNames.length === 1 ? `有 1 项检查失败（${first}），修复后才能合并。`
    : `有 ${summary.failedNames.length} 项检查失败（${first} 等），修复后才能合并。`;
}

export type ReviewFacts = { label: string; tone: Tone };
export function reviewFacts(state: string): ReviewFacts {
  switch (state.toUpperCase()) {
    case "APPROVED": return { label: "已批准", tone: "success" };
    case "CHANGES_REQUESTED": return { label: "要求修改", tone: "danger" };
    case "COMMENTED": return { label: "已评论", tone: "muted" };
    case "DISMISSED": return { label: "已撤销", tone: "muted" };
    default: return { label: state.toLowerCase(), tone: "muted" };
  }
}
/** Each reviewer once, with the state of their last review; a review not yet submitted says nothing. */
export function latestReviews(reviews: readonly GitHubReview[]): { author: string; facts: ReviewFacts }[] {
  const last = new Map<string, GitHubReview>();
  for (const review of reviews) {
    if (review.state.toUpperCase() === "PENDING") continue;
    const name = review.author?.login ?? "未知用户";
    last.delete(name);
    last.set(name, review);
  }
  return [...last].map(([author, review]) => ({ author, facts: reviewFacts(review.state) }));
}

const timelineWords: Record<string, string> = {
  committed: "提交了代码", commented: "评论了", reviewed: "审阅了", closed: "关闭了", reopened: "重新打开了", merged: "合并了此 PR",
  labeled: "添加了标签", unlabeled: "移除了标签", assigned: "指派了负责人", unassigned: "取消了指派",
  referenced: "引用了此条", "cross-referenced": "在别处引用了此条", renamed: "修改了标题", review_requested: "请求了审阅",
  review_request_removed: "取消了审阅请求", head_ref_force_pushed: "强制推送了分支", head_ref_deleted: "删除了分支", head_ref_restored: "恢复了分支",
  ready_for_review: "标记为可审阅", convert_to_draft: "转为草稿", base_ref_changed: "修改了目标分支", milestoned: "设置了里程碑",
  demilestoned: "移除了里程碑", locked: "锁定了对话", unlocked: "解锁了对话", auto_merge_enabled: "开启了自动合并",
};
export type TimelineLook = { icon: "branch" | "pullRequest" | "check" | "x" | "prompt" | "link" | "details"; tone: "default" | "merged" | "success" | "danger" };
export function timelineFacts(event: string): { text: string; look: TimelineLook } {
  const known = Object.hasOwn(timelineWords, event);
  const look: TimelineLook = event === "merged" ? { icon: "pullRequest", tone: "merged" }
    : event === "closed" ? { icon: "x", tone: "danger" }
    : event === "reopened" ? { icon: "pullRequest", tone: "success" }
    : event === "committed" || event === "head_ref_force_pushed" ? { icon: "branch", tone: "default" }
    : event === "reviewed" ? { icon: "check", tone: "default" }
    : event === "commented" ? { icon: "prompt", tone: "default" }
    : event.includes("referenced") ? { icon: "link", tone: "default" }
    : { icon: "details", tone: "default" };
  return { text: known ? timelineWords[event]! : event, look };
}
export const timelineActor = (item: Pick<GitHubTimelineItem, "actor">): string | null => item.actor?.login ?? null;

export function pathParts(path: string): { dir: string; name: string } {
  const cut = path.lastIndexOf("/");
  return cut < 0 ? { dir: "", name: path } : { dir: path.slice(0, cut + 1), name: path.slice(cut + 1) };
}

export type PatchRow = { kind: "hunk"; text: string } | { kind: "line"; line: DiffLine };
/** The rows of one file's unified patch: its hunk headers and its lines, numbered from the headers. The file header lines before the first hunk are dropped. */
export function patchRows(patch: string): PatchRow[] {
  const rows: PatchRow[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  const lines = patch.split("\n");
  if (lines.at(-1) === "") lines.pop();
  for (const raw of lines) {
    const head = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (head) {
      inHunk = true;
      oldLine = Number(head[1]);
      newLine = Number(head[2]);
      rows.push({ kind: "hunk", text: raw });
    } else if (!inHunk) continue;
    else if (raw.startsWith("\\")) rows.push({ kind: "hunk", text: raw });
    else if (raw.startsWith("+")) rows.push({ kind: "line", line: { type: "add", newLine: newLine++, text: raw.slice(1) } });
    else if (raw.startsWith("-")) rows.push({ kind: "line", line: { type: "del", oldLine: oldLine++, text: raw.slice(1) } });
    else rows.push({ kind: "line", line: { type: "context", oldLine: oldLine++, newLine: newLine++, text: raw.slice(1) } });
  }
  return rows;
}
export const diffStateText: Record<"binary" | "too_large" | "unavailable", string> = {
  binary: "二进制文件，不显示差异", too_large: "差异过大，不在这里显示", unavailable: "这个文件没有可显示的差异",
};

export type FailureFacts = {
  title: string;
  detail: string;
  /** What to run on the machine (gh not signed in): shown with 复制. */
  command?: string;
  /** The line at the foot of the page. */
  foot: string;
  /** GitHub itself may still show it. */
  browser: boolean;
};
const noun = (kind: GitHubTarget["kind"]) => kind === "pr" ? "PR" : "issue";

/** Why nothing could be read, and the next step. `machine` is the thread machine's name. */
export function failureFacts(failure: GitHubPreviewFailure, machine: string, target: GitHubTarget, now: number): FailureFacts {
  switch (failure.code) {
    case "gh_not_logged_in":
      return { title: `${machine} 上的 gh 还没有登录`, detail: "PR 和 issue 通过这台机器的 gh 读取。在该机器上登录后重试即可。", command: "gh auth login", foot: `${machine} · gh 未登录`, browser: false };
    case "gh_missing":
      return { title: `${machine} 上没有安装 gh`, detail: "PR 和 issue 通过这台机器的 gh 读取。在该机器上安装并登录后重试即可。", foot: `${machine} · 未安装 gh`, browser: false };
    case "github_no_access":
      return { title: `这台机器的 gh 账号不能读取 ${target.repo}`, detail: "换一个有权限的账号登录后重试。", foot: `${machine} · 没有访问权限`, browser: true };
    case "not_found":
      return { title: `找不到这个 ${noun(target.kind)}`, detail: `它可能已被删除，或不在这个线程的仓库里。`, foot: `${machine} · 未找到`, browser: true };
    case "machine_offline":
      return { title: `${machine} 离线`, detail: `机器上线后才能读取 ${noun(target.kind)}，这里还没有它的快照。`, foot: `${machine} · 离线`, browser: true };
    case "rate_limited": {
      const wait = failure.retryAt !== undefined && failure.retryAt > now ? Math.max(1, Math.ceil((failure.retryAt - now) / MIN)) : 0;
      return { title: "GitHub 请求过于频繁", detail: wait ? `约 ${wait} 分钟后重试。` : "稍后重试。", foot: `${machine} · 请求受限`, browser: true };
    }
    case "too_large": case "unsupported_content":
      return { title: `这个 ${noun(target.kind)} 超出了预览范围`, detail: "可以在 GitHub 上查看。", foot: `${machine} · 无法预览`, browser: true };
    default:
      return { title: "读取失败", detail: "请重试。", foot: `${machine} · 读取失败`, browser: true };
  }
}

/** The line over a snapshot that could not be refreshed: which snapshot this is and why it is not newer. */
export function staleNote(failure: GitHubPreviewFailure, machine: string, at: number, now: number): string {
  const snapshot = `显示 ${clockLabel(at)} 的快照（${agoLabel(at, now)}）。`;
  switch (failure.code) {
    case "machine_offline": return `${machine} 离线。${snapshot}`;
    case "rate_limited": return `GitHub 请求过于频繁。${snapshot}`;
    case "gh_not_logged_in": return `${machine} 上的 gh 没有登录。${snapshot}`;
    default: return `无法更新。${snapshot}`;
  }
}
/** What a section says when its page could not be read. */
export function sectionFailure(failure: GitHubPreviewFailure, now: number): string {
  if (failure.code === "rate_limited") {
    const wait = failure.retryAt !== undefined && failure.retryAt > now ? Math.max(1, Math.ceil((failure.retryAt - now) / MIN)) : 0;
    return wait ? `请求过于频繁，约 ${wait} 分钟后重试` : "请求过于频繁，稍后重试";
  }
  return "未能读取";
}
