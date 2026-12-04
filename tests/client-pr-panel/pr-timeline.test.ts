// The 动态 tab's rules (Desktop-PR-Issue figure 2, #302): what each event says, which comment or review body joins it, the
// order, and which bodies fold. The module has no UI imports; apps/client is ignored by `bun test`, so this lives here.
import { describe, expect, test } from "bun:test";
import type { GitHubComment, GitHubReview, GitHubTimelineItem } from "@bosun/protocol";
import {
  FOLD_CHARS, FOLD_LINES, folded, HIDDEN_EVENTS, idTail, isLong, reviewCopy, timelineRows, type TimelineInput,
} from "../../apps/client/src/data/pr-timeline";

const event = (id: string, name: string, login: string | null, at: number): GitHubTimelineItem =>
  ({ id: `event:${id}`, event: name, actor: login ? { login } : null, at });
const comment = (id: string, markdown: string, extra: Partial<GitHubComment> = {}): GitHubComment =>
  ({ id: `conversation:${id}`, source: "conversation", author: { login: "x" }, body: markdown, bodyTruncated: false, at: 1, path: null, line: null, ...extra });
const review = (id: string, state: string, markdown = ""): GitHubReview =>
  ({ id: `review:${id}`, author: { login: "x" }, state, body: markdown, bodyTruncated: false, at: 1 });
const input = (patch: Partial<TimelineInput> = {}): TimelineInput =>
  ({ kind: "pr", opened: null, events: [], comments: [], reviews: [], ...patch });

describe("timelineRows", () => {
  test("the first row is the overview's author and creation time", () => {
    const rows = timelineRows(input({ opened: { author: { login: "demo-agent" }, createdAt: 10 } }));
    expect(rows).toEqual([{ id: "opened", event: "opened", icon: "pullRequest", tone: "info", actor: "demo-agent", text: "打开了此 PR", at: 10, body: null }]);
    expect(timelineRows(input({ kind: "issue", opened: { author: null, createdAt: 10 } }))[0]).toMatchObject({ actor: null, text: "打开了此 Issue" });
  });

  test("events are ordered oldest first and equal times keep the writer's order", () => {
    const rows = timelineRows(input({
      opened: { author: { login: "a" }, createdAt: 5 },
      events: [event("3", "merged", "a", 30), event("1", "labeled", "a", 10), event("2", "unlabeled", "a", 10)],
    }));
    expect(rows.map((row) => row.id)).toEqual(["opened", "event:1", "event:2", "event:3"]);
  });

  test("the opening row leads even when a commit was authored before the PR was opened", () => {
    const rows = timelineRows(input({
      opened: { author: { login: "a" }, createdAt: 1_000 },
      events: [event("c1", "committed", null, 100), event("c2", "committed", null, 900), event("1", "labeled", "a", 1_500), event("c3", "committed", null, 2_000)],
    }));
    expect(rows.map((row) => row.id)).toEqual(["opened", "event:c1", "event:c2", "event:1", "event:c3"]);
    // A commit dated before the PR reads as of the opening, never older than it.
    expect(rows.slice(1, 3).map((row) => row.at)).toEqual([1_000, 1_000]);
    expect(rows[4]!.at).toBe(2_000);
  });

  test("a merge is one row: the closed event that comes with it is dropped", () => {
    const events = [event("1", "closed", "a", 5_000), event("2", "merged", "a", 5_000), event("3", "closed", "a", 1_000)];
    const rows = timelineRows(input({ events }));
    // The earlier close (the PR was reopened, then merged) stays.
    expect(rows.map((row) => row.event)).toEqual(["closed", "merged"]);
    expect(rows[0]!.at).toBe(1_000);
    // An issue has no merge: its close stays.
    expect(timelineRows(input({ kind: "issue", events: [event("1", "closed", "a", 5_000), event("2", "merged", "a", 5_000)] })).map((row) => row.event)).toEqual(["closed", "merged"]);
  });

  test("the kinds of §5.6.2's timeline read in the board's words", () => {
    const text = (name: string, kind: "pr" | "issue" = "pr") => timelineRows(input({ kind, events: [event("1", name, "a", 1)] }))[0]!.text;
    expect(text("committed")).toBe("提交了代码");
    expect(text("commented")).toBe("评论");
    expect(text("merged")).toBe("合并了此 PR");
    expect(text("closed")).toBe("关闭了此 PR");
    expect(text("closed", "issue")).toBe("关闭了此 Issue");
    expect(text("reopened")).toBe("重新打开了此 PR");
    expect(text("head_ref_force_pushed")).toBe("强制推送了分支");
    expect(text("renamed")).toBe("修改了标题");
    expect(text("labeled")).toBe("添加了标签");
    expect(text("assigned")).toBe("指派了人员");
    expect(text("review_requested")).toBe("请求了审阅");
  });

  test("an event that is not in the table is drawn as its own name, never as another kind", () => {
    const [row] = timelineRows(input({ events: [event("1", "head_ref_flipped", "a", 1)] }));
    expect(row).toMatchObject({ event: "head_ref_flipped", icon: "dot", tone: "neutral", text: "head ref flipped", actor: "a" });
  });

  test("subscribing and mentioning say nothing about the PR and are not drawn", () => {
    expect([...HIDDEN_EVENTS].sort()).toEqual(["mentioned", "subscribed", "unsubscribed"]);
    const rows = timelineRows(input({ events: [event("1", "subscribed", "a", 1), event("2", "mentioned", "a", 2), event("3", "merged", "a", 3)] }));
    expect(rows.map((row) => row.event)).toEqual(["merged"]);
  });

  test("a commit has no actor of its own: the row says what happened", () => {
    const [named, anonymous] = timelineRows(input({ events: [event("1", "committed", "a", 1), event("2", "committed", null, 2)] }));
    expect(named).toMatchObject({ actor: "a", text: "提交了代码" });
    expect(anonymous).toMatchObject({ actor: null, text: "有新的提交", icon: "commit" });
  });

  test("a commented event takes the body of the conversation comment with the same id", () => {
    const rows = timelineRows(input({
      events: [event("IC_1", "commented", "a", 1), event("IC_2", "commented", "b", 2)],
      comments: [comment("IC_1", "Opening for review."), comment("IC_9", "unrelated")],
    }));
    expect(rows[0]!.body).toEqual({ markdown: "Opening for review.", truncated: false, place: null, long: false });
    // No loaded comment yet (or none that matches): the plain event.
    expect(rows[1]!.body).toBeNull();
    expect(rows[1]!.text).toBe("评论");
  });

  test("a review comment never joins a conversation event of the same id", () => {
    const rows = timelineRows(input({ events: [event("5", "commented", "a", 1)], comments: [comment("5", "on a line", { source: "review", path: "a.ts", line: 3 })] }));
    expect(rows[0]!.body).toBeNull();
  });

  test("a reviewed event takes the state and the body of its review", () => {
    const rows = timelineRows(input({
      events: [event("PRR_1", "reviewed", "claude-bosun", 1), event("PRR_2", "reviewed", "b", 2), event("PRR_3", "reviewed", "c", 3)],
      reviews: [review("PRR_1", "APPROVED", "Looks right."), review("PRR_2", "CHANGES_REQUESTED")],
    }));
    expect(rows[0]).toMatchObject({ text: "批准了此 PR", tone: "success", icon: "approve", body: { markdown: "Looks right." } });
    expect(rows[1]).toMatchObject({ text: "要求修改", tone: "danger", body: null });
    // No review row for the third: the plain event.
    expect(rows[2]).toMatchObject({ text: "审阅了此 PR", tone: "neutral", body: null });
  });

  test("a truncated body is flagged even when nothing is left to show", () => {
    const [row] = timelineRows(input({ events: [event("1", "commented", "a", 1)], comments: [comment("1", "", { bodyTruncated: true })] }));
    expect(row!.body).toMatchObject({ markdown: "", truncated: true });
  });

  test("the review states", () => {
    expect(reviewCopy("approved").text).toBe("批准了此 PR");
    expect(reviewCopy("COMMENTED").text).toBe("审阅了此 PR");
    expect(reviewCopy("dismissed").tone).toBe("neutral");
    expect(reviewCopy("pending").text).toBe("审阅了此 PR");
    expect(reviewCopy(null).text).toBe("审阅了此 PR");
  });

  test("ids join on what follows the first colon", () => {
    expect(idTail("event:IC_kwDO:a")).toBe("IC_kwDO:a");
    expect(idTail("nocolon")).toBe("nocolon");
  });
});

describe("folding", () => {
  test("a body is long past the line or the character bound", () => {
    expect(isLong("short")).toBe(false);
    expect(isLong("x".repeat(FOLD_CHARS))).toBe(false);
    expect(isLong("x".repeat(FOLD_CHARS + 1))).toBe(true);
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}`).join("\n");
    expect(isLong(lines(FOLD_LINES))).toBe(false);
    expect(isLong(lines(FOLD_LINES + 1))).toBe(true);
    // Blank lines are spacing, not lines.
    expect(isLong(Array.from({ length: FOLD_LINES }, (_, i) => `line ${i}`).join("\n\n"))).toBe(false);
  });

  test("a long body is folded until it is opened; a short one and a row without a body never are", () => {
    const long = { body: { markdown: "x".repeat(500), truncated: false, place: null, long: true } };
    const short = { body: { markdown: "x", truncated: false, place: null, long: false } };
    expect(folded(long, false)).toBe(true);
    expect(folded(long, true)).toBe(false);
    expect(folded(short, false)).toBe(false);
    expect(folded({ body: null }, false)).toBe(false);
  });
});
