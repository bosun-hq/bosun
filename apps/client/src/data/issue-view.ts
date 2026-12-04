// The view model of the issue view (Desktop-PR-Issue figure 6): what an issue's description, its activity and its comments say,
// computed from what `source.githubPreviews` reports (§5.6.2) and nothing else. No UI imports (nothing from `nsh`), so root
// `bun test` covers it (tests/client-pr-panel/issue-view.test.ts).
//
// What the data does not carry, and so is not drawn: labels, assignees, why an issue closed (completed or not planned), and the
// subject of a timeline row (the issue or PR that referenced this one: a row has `event`, `actor` and `at` only).
import type { GitHubComment, GitHubTimelineItem } from "@bosun/protocol";
import type { GitHubPreviewFailure } from "./github-previews";
import { commentCount, countdown, type SectionView } from "./pr-panel";

// ---------------------------------------------------------------- the checklist of the description

export type TaskItem = { checked: boolean; text: string };
export type TaskProgress = { done: number; total: number; text: string };

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
// GitHub's task list item: a list marker, then `[ ]`, `[x]` or `[X]`, then a space and the item's text.
const TASK = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+\[([ xX])\](?:[ \t]+(.*))?$/;

/** The task list items of a Markdown text, in reading order (nested ones too). Lines of a fenced code block are not items. */
export function taskItems(markdown: string): TaskItem[] {
  const items: TaskItem[] = [];
  let fence: { char: string; length: number } | null = null;
  for (const line of markdown.split(/\r\n|\r|\n/)) {
    const mark = FENCE.exec(line);
    if (fence) {
      // A fence closes on the same character, at least as long, with nothing after it.
      if (mark && mark[1]![0] === fence.char && mark[1]!.length >= fence.length && line.trim() === mark[1]) fence = null;
      continue;
    }
    if (mark) {
      fence = { char: mark[1]![0]!, length: mark[1]!.length };
      continue;
    }
    const task = TASK.exec(line);
    if (task) items.push({ checked: task[1] !== " ", text: (task[2] ?? "").trim() });
  }
  return items;
}

/** `done/total` of the description's checklist, or null when it has none. A truncated description (§5.6.2 cuts at 16 KiB) is only
 * the part GitHub gave: its count says so with a plus. */
export function taskProgress(markdown: string, truncated = false): TaskProgress | null {
  const items = taskItems(markdown);
  if (items.length === 0) return null;
  const done = items.filter((item) => item.checked).length;
  return { done, total: items.length, text: `${done}/${items.length}${truncated ? "+" : ""}` };
}

// ---------------------------------------------------------------- activity (the `timeline` section)

export type ActivityKind = "reference" | "state" | "change" | "other";
export type ActivityRow = { id: string; kind: ActivityKind; actor: string | null; text: string; at: number };

const EVENTS: Readonly<Record<string, { kind: ActivityKind; text: string }>> = {
  "cross-referenced": { kind: "reference", text: "在其他 issue 或 PR 中引用了此 issue" },
  referenced: { kind: "reference", text: "在提交中引用了此 issue" },
  mentioned: { kind: "reference", text: "被提到" },
  connected: { kind: "reference", text: "关联了 PR" },
  disconnected: { kind: "reference", text: "取消关联了 PR" },
  closed: { kind: "state", text: "关闭了此 issue" },
  reopened: { kind: "state", text: "重新打开了此 issue" },
  renamed: { kind: "change", text: "修改了标题" },
  labeled: { kind: "change", text: "添加了标签" },
  unlabeled: { kind: "change", text: "移除了标签" },
  assigned: { kind: "change", text: "指派了负责人" },
  unassigned: { kind: "change", text: "取消了指派" },
  milestoned: { kind: "change", text: "设置了里程碑" },
  demilestoned: { kind: "change", text: "移除了里程碑" },
  locked: { kind: "change", text: "锁定了对话" },
  unlocked: { kind: "change", text: "解锁了对话" },
  pinned: { kind: "change", text: "置顶了此 issue" },
  unpinned: { kind: "change", text: "取消置顶了此 issue" },
  transferred: { kind: "change", text: "转移了此 issue" },
  marked_as_duplicate: { kind: "change", text: "标记为重复" },
  unmarked_as_duplicate: { kind: "change", text: "取消了重复标记" },
  converted_to_discussion: { kind: "change", text: "转为了讨论" },
};

/** Events the timeline carries that are not activity of their own: a comment is drawn in the comments, a subscription is noise. */
const HIDDEN = new Set(["commented", "subscribed", "unsubscribed"]);

/** What a timeline event reads as, or null for an event that is not drawn. An event this client has no words for shows as its
 * own name (it is the type GitHub reports, a short text). */
export function activityOf(event: string): { kind: ActivityKind; text: string } | null {
  if (HIDDEN.has(event)) return null;
  return EVENTS[event] ?? { kind: "other", text: event.replaceAll("_", " ").replaceAll("-", " ") };
}

/** The rows of the activity, in the order GitHub gave them (oldest first), without the events that are not drawn. */
export function activityRows(items: readonly GitHubTimelineItem[]): ActivityRow[] {
  const rows: ActivityRow[] = [];
  for (const item of items) {
    const row = activityOf(item.event);
    if (row) rows.push({ id: item.id, kind: row.kind, actor: item.actor?.login ?? null, text: row.text, at: item.at });
  }
  return rows;
}

type Paged = { more: boolean; truncated: boolean };

/** The count beside 活动: the rows drawn, with a plus while more exist. */
export const activityCount = (rows: readonly ActivityRow[], view: Paged): string => `${rows.length}${view.more || view.truncated ? "+" : ""}`;

/** Whether 活动 is drawn: not for an issue whose timeline is read and has nothing to say. */
export function activityVisible(rows: readonly ActivityRow[], view: Paged & { loaded: boolean }): boolean {
  return !view.loaded || rows.length > 0 || view.more || view.truncated;
}

// ---------------------------------------------------------------- comments

export type CommentsPlan = {
  /** `评论 (3)`, with a plus while more exist; just `评论` before any is known. */
  title: string;
  /** Oldest first, which is the order the writer reads them in; each page continues towards the newest. */
  rows: GitHubComment[];
  /** The section was read and there is no comment. */
  empty: boolean;
  /** The next page can be asked for. */
  more: boolean;
  /** The bounded capture omitted comments after the last page. */
  truncated: boolean;
};

export function commentsPlan(view: Pick<SectionView<"comments">, "items" | "loaded" | "more" | "truncated">): CommentsPlan {
  const count = commentCount(view);
  return {
    title: count ? `评论 (${count})` : "评论",
    // Pages arrive oldest first already; the stable sort keeps that when two comments share a second.
    rows: [...view.items].sort((a, b) => a.at - b.at),
    empty: view.loaded && view.items.length === 0 && !view.more && !view.truncated,
    more: view.more,
    truncated: view.truncated,
  };
}

// ---------------------------------------------------------------- a section that could not be read

/** What a part says when its read failed: a rate limit counts down, anything else is a plain failure. `now` only matters for the rate limit. */
export function sectionErrorText(error: GitHubPreviewFailure, now: number): string {
  if (error.code === "rate_limited") {
    return error.retryAt !== undefined && error.retryAt > now ? `GitHub 请求过于频繁，${countdown(error.retryAt, now)}后可重试` : "GitHub 请求过于频繁";
  }
  return "无法读取这部分";
}
