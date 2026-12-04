// The view model of the 动态 tab (Desktop-PR-Issue figure 2): what each row of the `timeline` section says, in which order,
// and which bodies fold. It has no UI imports (nothing from `nsh`), so root `bun test` covers it (tests/client-pr-panel/).
//
// What a timeline row carries (docs/protocol.md §5.6.2) is `id`, `event` (GitHub's event type), `actor` and `at`: nothing
// else. The board's extra lines are joined from the other sections the writer already captured, never invented:
//   - a `commented` event takes the body of the `comments` row `conversation:<same id>`;
//   - a `reviewed` event takes the state and body of the `reviews` row `review:<same id>`;
//   - the first row, "打开了此 PR", is the overview's author and `createdAt`.
// The writer derives the ids of both from GitHub's node id (`event:<node>`, `conversation:<node>`, `review:<node>`), so the
// part after the colon is what joins them. A row without a match is drawn as the plain event.
// The commit's hash and message, a label's name, a check's duration and a rename's text are not in the data: not drawn.
import type { GitHubActor, GitHubComment, GitHubReview, GitHubTimelineItem } from "@bosun/protocol";

export type TimelineIcon =
  | "pullRequest" | "commit" | "comment" | "approve" | "changes" | "close" | "branch" | "people" | "label" | "link" | "edit" | "dot";
export type TimelineTone = "info" | "neutral" | "success" | "danger" | "warning";

export type TimelineBody = {
  markdown: string;
  /** The writer cut the text at its 16 KiB bound. */
  truncated: boolean;
  /** The file and line of a review comment. */
  place: string | null;
  /** Long enough to fold behind 展开. */
  long: boolean;
};

export type TimelineRow = {
  id: string;
  event: string;
  icon: TimelineIcon;
  tone: TimelineTone;
  /** The bold name in front, null where the writer has none (a commit's author is not an actor of the event). */
  actor: string | null;
  /** What happened, after the actor. */
  text: string;
  at: number;
  body: TimelineBody | null;
};

/** Events GitHub's own page does not draw either: a person subscribing or being mentioned says nothing about the PR. */
export const HIDDEN_EVENTS: ReadonlySet<string> = new Set(["subscribed", "unsubscribed", "mentioned"]);

type Copy = { icon: TimelineIcon; tone: TimelineTone; text: string };
const kindWord = (kind: "pr" | "issue") => (kind === "pr" ? "PR" : "Issue");

/** The events GitHub sends for a PR or an issue, in the board's wording. Anything else is shown as its own name. */
const EVENTS: Record<string, (kind: "pr" | "issue") => Copy> = {
  committed: () => ({ icon: "commit", tone: "neutral", text: "提交了代码" }),
  commented: () => ({ icon: "comment", tone: "neutral", text: "评论" }),
  "line-commented": () => ({ icon: "comment", tone: "neutral", text: "评论了代码" }),
  "commit-commented": () => ({ icon: "comment", tone: "neutral", text: "评论了提交" }),
  reviewed: () => ({ icon: "approve", tone: "neutral", text: "审阅了此 PR" }),
  review_requested: () => ({ icon: "people", tone: "neutral", text: "请求了审阅" }),
  review_request_removed: () => ({ icon: "people", tone: "neutral", text: "取消了审阅请求" }),
  review_dismissed: () => ({ icon: "changes", tone: "neutral", text: "撤销了一次审阅" }),
  merged: (k) => ({ icon: "pullRequest", tone: "info", text: `合并了此 ${kindWord(k)}` }),
  closed: (k) => ({ icon: "close", tone: "danger", text: `关闭了此 ${kindWord(k)}` }),
  reopened: (k) => ({ icon: "pullRequest", tone: "success", text: `重新打开了此 ${kindWord(k)}` }),
  ready_for_review: () => ({ icon: "pullRequest", tone: "success", text: "标记为可审阅" }),
  convert_to_draft: () => ({ icon: "pullRequest", tone: "neutral", text: "转为草稿" }),
  head_ref_force_pushed: () => ({ icon: "branch", tone: "warning", text: "强制推送了分支" }),
  base_ref_force_pushed: () => ({ icon: "branch", tone: "warning", text: "强制推送了目标分支" }),
  head_ref_deleted: () => ({ icon: "branch", tone: "neutral", text: "删除了分支" }),
  head_ref_restored: () => ({ icon: "branch", tone: "neutral", text: "恢复了分支" }),
  base_ref_changed: () => ({ icon: "branch", tone: "neutral", text: "更改了目标分支" }),
  renamed: () => ({ icon: "edit", tone: "neutral", text: "修改了标题" }),
  labeled: () => ({ icon: "label", tone: "neutral", text: "添加了标签" }),
  unlabeled: () => ({ icon: "label", tone: "neutral", text: "移除了标签" }),
  assigned: () => ({ icon: "people", tone: "neutral", text: "指派了人员" }),
  unassigned: () => ({ icon: "people", tone: "neutral", text: "取消了指派" }),
  milestoned: () => ({ icon: "label", tone: "neutral", text: "设置了里程碑" }),
  demilestoned: () => ({ icon: "label", tone: "neutral", text: "移除了里程碑" }),
  locked: () => ({ icon: "dot", tone: "neutral", text: "锁定了讨论" }),
  unlocked: () => ({ icon: "dot", tone: "neutral", text: "解锁了讨论" }),
  auto_merge_enabled: () => ({ icon: "pullRequest", tone: "neutral", text: "启用了自动合并" }),
  auto_merge_disabled: () => ({ icon: "pullRequest", tone: "neutral", text: "关闭了自动合并" }),
  referenced: (k) => ({ icon: "link", tone: "neutral", text: `在提交中提到了此 ${kindWord(k)}` }),
  "cross-referenced": (k) => ({ icon: "link", tone: "neutral", text: `在别处提到了此 ${kindWord(k)}` }),
};

/** The id part that joins a timeline event to its comment or review (`event:IC_x` and `conversation:IC_x`). */
export const idTail = (id: string): string => id.slice(id.indexOf(":") + 1);

/** A body folds behind 展开 when it is more than this many lines or characters (the board's rows are one to three lines). */
/** `closed` and `merged` of one merge are the same moment to the second; allow a second of skew. */
export const MERGE_CLOSE_MS = 1_000;

export const FOLD_LINES = 6;
export const FOLD_CHARS = 420;
export const isLong = (markdown: string): boolean =>
  markdown.length > FOLD_CHARS || markdown.split("\n").filter((line) => line.trim() !== "").length > FOLD_LINES;

const body = (markdown: string, truncated: boolean, place: string | null = null): TimelineBody | null =>
  markdown.trim() === "" && !truncated ? null : { markdown, truncated, place, long: isLong(markdown) };

/** The word a review's state is drawn with: "批准了此 PR", "要求修改", "审阅了此 PR". */
export function reviewCopy(state: string | null): Copy {
  switch (state?.toLowerCase()) {
    case "approved": return { icon: "approve", tone: "success", text: "批准了此 PR" };
    case "changes_requested": return { icon: "changes", tone: "danger", text: "要求修改" };
    case "dismissed": return { icon: "changes", tone: "neutral", text: "的审阅已被撤销" };
    case "commented": return { icon: "comment", tone: "neutral", text: "审阅了此 PR" };
    default: return { icon: "approve", tone: "neutral", text: "审阅了此 PR" };
  }
}

/** A name that is not in the table: the event type itself, with its separators opened ("head_ref_foo" reads "head ref foo"). */
const plain = (event: string): Copy => ({ icon: "dot", tone: "neutral", text: event.replace(/[_-]+/g, " ") });

export type TimelineInput = {
  kind: "pr" | "issue";
  /** The overview's author and creation time: the first row. */
  opened: { author: GitHubActor | null; createdAt: number } | null;
  events: readonly GitHubTimelineItem[];
  comments: readonly GitHubComment[];
  reviews: readonly GitHubReview[];
};

/** The rows of the tab, oldest first as the board draws them. Equal times keep the order the writer sent. */
export function timelineRows(input: TimelineInput): TimelineRow[] {
  const comments = new Map<string, GitHubComment>();
  for (const row of input.comments) if (row.source === "conversation") comments.set(idTail(row.id), row);
  const reviews = new Map<string, GitHubReview>();
  for (const row of input.reviews) reviews.set(idTail(row.id), row);

  const rows: TimelineRow[] = [];
  // GitHub sends `closed` with `merged` when a PR is merged (same moment): the merge is the one row.
  const mergedAt = input.kind === "pr" ? input.events.filter((event) => event.event === "merged").map((event) => event.at) : [];
  for (const event of input.events) {
    if (HIDDEN_EVENTS.has(event.event)) continue;
    if (event.event === "closed" && mergedAt.some((at) => Math.abs(at - event.at) <= MERGE_CLOSE_MS)) continue;
    let copy = (EVENTS[event.event]?.(input.kind)) ?? plain(event.event);
    let text: TimelineBody | null = null;
    if (event.event === "commented") {
      const match = comments.get(idTail(event.id));
      if (match) text = body(match.body, match.bodyTruncated);
    } else if (event.event === "reviewed") {
      const match = reviews.get(idTail(event.id));
      if (match) {
        copy = reviewCopy(match.state);
        text = body(match.body, match.bodyTruncated);
      }
    }
    const actor = event.actor?.login ?? null;
    // A commit's author is not the event's actor: without a name the row says what happened, not who did it.
    if (event.event === "committed" && !actor) copy = { ...copy, text: "有新的提交" };
    // A commit is dated by its author, which is before the PR was opened when it was written first: it never reads as older than the
    // opening row it follows. (Commits are ordered among the events by this time.)
    const at = event.event === "committed" && input.opened ? Math.max(event.at, input.opened.createdAt) : event.at;
    rows.push({ id: event.id, event: event.event, ...copy, actor, at, body: text });
  }
  // The opening row always leads; only the events are ordered.
  const ordered = rows.map((row, index) => ({ row, index })).sort((a, b) => a.row.at - b.row.at || a.index - b.index).map(({ row }) => row);
  if (!input.opened) return ordered;
  const opened: TimelineRow = {
    id: "opened", event: "opened", icon: "pullRequest", tone: "info", actor: input.opened.author?.login ?? null,
    text: `打开了此 ${kindWord(input.kind)}`, at: input.opened.createdAt, body: null,
  };
  return [opened, ...ordered];
}

/** Whether a body of this row is shown folded: it is long and the person has not opened it. */
export const folded = (row: Pick<TimelineRow, "body">, open: boolean): boolean => !!row.body?.long && !open;
