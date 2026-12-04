// Pure rules of the issue view (Desktop-PR-Issue figure 6, #302): the checklist and its progress, the activity rows, the comments plan
// and the failure text of a part. The module has no UI imports; apps/client is ignored by `bun test`, so this file lives here.
import { describe, expect, test } from "bun:test";
import type { GitHubComment, GitHubTimelineItem } from "@bosun/protocol";
import {
  activityCount, activityOf, activityRows, activityVisible, commentsPlan, sectionErrorText, taskItems, taskProgress,
} from "../../apps/client/src/data/issue-view";

const event = (id: string, name: string, login: string | null = "demo-agent", at = 1): GitHubTimelineItem => ({ id, event: name, actor: login ? { login } : null, at });
const comment = (id: string, at: number, extra: Partial<GitHubComment> = {}): GitHubComment => ({
  id, source: "conversation", author: { login: "demo-agent" }, body: `body ${id}`, bodyTruncated: false, at, path: null, line: null, ...extra,
});

describe("task list items", () => {
  test("reads GitHub's checkboxes, checked or not, in reading order", () => {
    const body = ["Track what is left:", "", "- [x] Unified and split layouts", "- [ ] Diff parity", "* [X] Capital X", "+ [ ] Plus marker", "1. [ ] Ordered"].join("\n");
    expect(taskItems(body)).toEqual([
      { checked: true, text: "Unified and split layouts" }, { checked: false, text: "Diff parity" }, { checked: true, text: "Capital X" },
      { checked: false, text: "Plus marker" }, { checked: false, text: "Ordered" },
    ]);
  });

  test("counts nested items and items with CRLF line ends", () => {
    expect(taskItems("- [x] a\r\n  - [ ] b\r\n    - [x] c")).toEqual([
      { checked: true, text: "a" }, { checked: false, text: "b" }, { checked: true, text: "c" },
    ]);
  });

  test("a box that is not an item is not counted: no marker, no space inside, no text after, plain bullets, quotes", () => {
    const body = ["[ ] no marker", "- [] empty box", "- [xx] two letters", "-[ ] no space", "- [ ]no space after", "- plain", "> - [ ] quoted", "text - [ ] mid line"].join("\n");
    expect(taskItems(body)).toEqual([]);
  });

  test("lines inside a fenced code block are not items, and the fence ends where GitHub ends it", () => {
    const body = ["- [x] before", "```md", "- [ ] inside", "~~~", "- [ ] still inside", "```", "- [ ] after", "~~~~", "- [x] in a tilde fence", "~~~~~", "- [ ] last"].join("\n");
    expect(taskItems(body).map((item) => item.text)).toEqual(["before", "after", "last"]);
  });

  test("an item may have no text", () => {
    expect(taskItems("- [ ]")).toEqual([{ checked: false, text: "" }]);
  });
});

describe("task progress", () => {
  test("is done over total, and nothing for a text with no checklist", () => {
    expect(taskProgress("- [x] a\n- [ ] b\n- [ ] c")).toEqual({ done: 1, total: 3, text: "1/3" });
    expect(taskProgress("- [x] a\n- [x] b")).toEqual({ done: 2, total: 2, text: "2/2" });
    expect(taskProgress("just text\n\n- a list")).toBeNull();
    expect(taskProgress("")).toBeNull();
  });

  test("a truncated description counts what GitHub gave and says so", () => {
    expect(taskProgress("- [x] a\n- [ ] b", true)?.text).toBe("1/2+");
  });
});

describe("activity", () => {
  test("names the events of an issue's timeline, by kind", () => {
    expect(activityOf("cross-referenced")).toEqual({ kind: "reference", text: "在其他 issue 或 PR 中引用了此 issue" });
    expect(activityOf("referenced")?.kind).toBe("reference");
    expect(activityOf("mentioned")?.kind).toBe("reference");
    expect(activityOf("closed")).toEqual({ kind: "state", text: "关闭了此 issue" });
    expect(activityOf("reopened")?.kind).toBe("state");
    for (const name of ["renamed", "labeled", "unlabeled", "assigned", "unassigned", "milestoned", "locked"]) expect(activityOf(name)?.kind).toBe("change");
  });

  test("an event with no words of ours shows its own name; comments and subscriptions are not activity", () => {
    expect(activityOf("added_to_project")).toEqual({ kind: "other", text: "added to project" });
    expect(activityOf("some-new-event")).toEqual({ kind: "other", text: "some new event" });
    for (const name of ["commented", "subscribed", "unsubscribed"]) expect(activityOf(name)).toBeNull();
  });

  test("rows keep the order GitHub gave and drop what is not drawn; a deleted actor stays a null actor", () => {
    const rows = activityRows([event("1", "labeled", "a", 10), event("2", "commented", "b", 11), event("3", "closed", null, 12), event("4", "cross-referenced", "c", 13)]);
    expect(rows.map((row) => [row.id, row.actor, row.kind, row.at])).toEqual([["1", "a", "change", 10], ["3", null, "state", 12], ["4", "c", "reference", 13]]);
  });

  test("the count has a plus while more rows exist, and an empty read timeline is not drawn", () => {
    const rows = activityRows([event("1", "closed")]);
    expect(activityCount(rows, { more: false, truncated: false })).toBe("1");
    expect(activityCount(rows, { more: true, truncated: false })).toBe("1+");
    expect(activityCount(rows, { more: false, truncated: true })).toBe("1+");
    expect(activityVisible([], { loaded: true, more: false, truncated: false })).toBe(false);
    expect(activityVisible([], { loaded: false, more: false, truncated: false })).toBe(true);
    // A page of events that are not drawn, with more to come, still has a button to press.
    expect(activityVisible([], { loaded: true, more: true, truncated: false })).toBe(true);
    expect(activityVisible(rows, { loaded: true, more: false, truncated: false })).toBe(true);
  });
});

describe("comments plan", () => {
  const view = (items: GitHubComment[], extra: Partial<{ loaded: boolean; more: boolean; truncated: boolean }> = {}) =>
    ({ items, loaded: true, more: false, truncated: false, ...extra });

  test("lists the comments oldest first and counts them", () => {
    const plan = commentsPlan(view([comment("b", 20), comment("a", 10), comment("c", 20)]));
    expect(plan.rows.map((row) => row.id)).toEqual(["a", "b", "c"]);
    expect(plan.title).toBe("评论 (3)");
    expect(plan.empty).toBe(false);
  });

  test("more pages continue towards the newest comment: the count carries a plus", () => {
    const plan = commentsPlan(view([comment("a", 1)], { more: true }));
    expect(plan.title).toBe("评论 (1+)");
    expect(plan.more).toBe(true);
    expect(commentsPlan(view([comment("a", 1)], { truncated: true })).truncated).toBe(true);
  });

  test("empty only once the section is read, with nothing more to read", () => {
    expect(commentsPlan(view([])).empty).toBe(true);
    expect(commentsPlan(view([])).title).toBe("评论");
    expect(commentsPlan(view([], { loaded: false })).empty).toBe(false);
    expect(commentsPlan(view([], { more: true })).empty).toBe(false);
    expect(commentsPlan(view([], { truncated: true })).empty).toBe(false);
  });
});

describe("a part that could not be read", () => {
  test("a rate limit says so and counts down; a past deadline just says so", () => {
    expect(sectionErrorText({ code: "rate_limited", retryAt: 31_000 }, 1_000)).toBe("GitHub 请求过于频繁，30 秒后可重试");
    expect(sectionErrorText({ code: "rate_limited", retryAt: 500 }, 1_000)).toBe("GitHub 请求过于频繁");
    expect(sectionErrorText({ code: "rate_limited" }, 1_000)).toBe("GitHub 请求过于频繁");
  });

  test("any other failure is a plain failure", () => {
    expect(sectionErrorText({ code: "unavailable" }, 0)).toBe("无法读取这部分");
    expect(sectionErrorText({ code: "busy" }, 0)).toBe("无法读取这部分");
  });
});
