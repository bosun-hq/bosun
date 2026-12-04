// The rules of the 检查 view (Desktop-PR-Issue figure 5, #302): a row's kind, the order of the list, the time beside a check and
// the link. The module has no UI imports; apps/client is ignored by `bun test`, so this file lives here.
import { describe, expect, test } from "bun:test";
import type { GitHubCheck } from "@bosun/protocol";
import { checkKind, checkLabel, checksUrl, checkTime, dedupeChecks, formatDuration, groupChecks, isFailedKind } from "../../apps/client/src/data/pr-checks";
import { checkState } from "../../apps/client/src/data/pr-panel";

const row = (id: string, status: string, conclusion: string | null, at: number | null = null, name = id): GitHubCheck => ({ id, name, status, conclusion, at });
const NOW = 1_000_000_000_000;

describe("checkKind", () => {
  test("reads the conclusion of a finished run and the status of a running one", () => {
    expect(checkKind(row("run:1", "completed", "success"))).toBe("passed");
    expect(checkKind(row("run:1", "completed", "failure"))).toBe("failed");
    expect(checkKind(row("run:1", "completed", "timed_out"))).toBe("failed");
    expect(checkKind(row("run:1", "completed", "action_required"))).toBe("action_required");
    expect(checkKind(row("run:1", "completed", "stale"))).toBe("expired");
    expect(checkKind(row("run:1", "completed", "startup_failure"))).toBe("failed");
    expect(checkKind(row("run:1", "completed", "cancelled"))).toBe("cancelled");
    expect(checkKind(row("run:1", "completed", "skipped"))).toBe("skipped");
    expect(checkKind(row("run:1", "completed", "neutral"))).toBe("neutral");
    expect(checkKind(row("run:1", "in_progress", null))).toBe("pending");
    expect(checkKind(row("run:1", "queued", null))).toBe("pending");
    expect(checkKind(row("status:1", "pending", "pending"))).toBe("pending");
    expect(checkKind(row("status:1", "success", "success"))).toBe("passed");
    expect(checkKind(row("status:1", "error", "error"))).toBe("failed");
  });

  test("a conclusion it does not know is unknown, never passed", () => {
    expect(checkKind(row("run:1", "completed", "something_new"))).toBe("unknown");
    expect(checkKind(row("run:1", "completed", null))).toBe("unknown");
  });

  test("every kind the summary line counts as failed is a failed kind, so a row's colour agrees with the line", () => {
    for (const conclusion of ["failure", "error", "timed_out", "cancelled", "action_required", "startup_failure", "stale"]) {
      const input = row("run:1", "completed", conclusion);
      expect(isFailedKind(checkKind(input))).toBe(checkState(input) === "failed");
    }
    for (const conclusion of ["success", "skipped", "neutral", "bogus", null]) expect(isFailedKind(checkKind(row("run:1", "completed", conclusion)))).toBe(false);
    expect(isFailedKind("pending")).toBe(false);
  });

  test("agrees with the merge gate's classification: only the finer kinds differ", () => {
    const merged = { failed: "failed", action_required: "failed", expired: "failed", cancelled: "failed", pending: "pending", unknown: "unknown", passed: "passed", skipped: "skipped", neutral: "skipped" } as const;
    for (const conclusion of ["success", "failure", "cancelled", "skipped", "neutral", "timed_out", "stale", "action_required", "startup_failure", "bogus", null]) {
      for (const status of ["completed", "in_progress", "queued"]) {
        const input = row("run:1", status, conclusion);
        expect(merged[checkKind(input)]).toBe(checkState(input));
      }
    }
  });
});

describe("groupChecks", () => {
  const rows = [
    row("run:1", "completed", "success", 1, "lint"), row("run:2", "completed", "failure", 2, "test-macos"),
    row("run:3", "in_progress", null, 3, "package"), row("run:4", "completed", "neutral", 4, "notes"),
    row("run:5", "completed", "cancelled", 5, "e2e"), row("run:6", "completed", "failure", 6, "test-linux"),
    row("run:7", "completed", "skipped", 7, "docs"), row("run:8", "completed", "success", 8, "build"),
    row("run:9", "completed", "stale", 9, "old"), row("run:10", "completed", "action_required", 10, "approve"),
    row("run:11", "completed", "startup_failure", 11, "boot"),
  ];

  test("puts what needs attention first, keeping GitHub's order inside a group", () => {
    expect(groupChecks(rows).map((group) => [group.kind, group.rows.map((r) => r.name)])).toEqual([
      ["failed", ["test-macos", "test-linux", "boot"]], ["action_required", ["approve"]], ["expired", ["old"]], ["cancelled", ["e2e"]], ["pending", ["package"]],
      ["passed", ["lint", "build"]], ["skipped", ["docs"]], ["neutral", ["notes"]],
    ]);
  });

  test("keeps every row exactly once, and no group for a kind that has none", () => {
    expect(groupChecks(rows).flatMap((group) => group.rows)).toHaveLength(rows.length);
    expect(groupChecks([])).toEqual([]);
    expect(groupChecks([row("run:1", "completed", "success")]).map((group) => group.kind)).toEqual(["passed"]);
  });
});

describe("formatDuration", () => {
  test("is seconds, minutes with two-digit seconds, then hours", () => {
    expect(formatDuration(0)).toBe("0 秒");
    expect(formatDuration(38_400)).toBe("38 秒");
    expect(formatDuration(252_000)).toBe("4 分 12 秒");
    expect(formatDuration(363_000)).toBe("6 分 03 秒");
    expect(formatDuration(3_900_000)).toBe("1 小时 05 分");
  });
  test("never goes below zero (a clock that is behind)", () => {
    expect(formatDuration(-5_000)).toBe("0 秒");
  });
});

describe("checkTime", () => {
  test("a check run that is running says how long, from its start", () => {
    const running = row("run:5", "in_progress", null, NOW - 72_000);
    expect(checkTime(running, "pending", NOW)).toBe("已运行 1 分 12 秒");
    expect(checkTime(running, "pending", NOW + 60_000)).toBe("已运行 2 分 12 秒");
  });
  test("a check run waiting for a runner, and a commit status, claim no start", () => {
    expect(checkTime(row("run:9", "queued", null, null), "pending", NOW)).toBe("排队中");
    expect(checkTime(row("status:1", "pending", "pending", NOW - 120_000), "pending", NOW)).toBe("进行中");
    expect(checkTime(row("run:9", "in_progress", null, null), "pending", NOW)).toBe("进行中");
  });
  test("a finished check says when it finished, or nothing without a time", () => {
    expect(checkTime(row("run:3", "completed", "failure", NOW - 24 * 60_000), "failed", NOW)).toBe("24 分钟前");
    expect(checkTime(row("run:3", "completed", "success", NOW - 5_000), "passed", NOW)).toBe("刚刚");
    expect(checkTime(row("run:3", "completed", "success", null), "passed", NOW)).toBeNull();
  });
  test("a snapshot's time stands still at its capture: a running check does not keep growing", () => {
    const running = row("run:5", "in_progress", null, NOW - 72_000);
    const capture = NOW;
    const hoursLater = NOW + 3 * 3_600_000;
    expect(checkTime(running, "pending", hoursLater, capture)).toBe("已运行 1 分 12 秒");
    expect(checkTime(running, "pending", hoursLater)).toBe("已运行 3 小时 01 分");
    const done = row("run:3", "completed", "failure", NOW - 24 * 60_000);
    expect(checkTime(done, "failed", hoursLater, capture)).toBe("24 分钟前");
    expect(checkTime(done, "failed", hoursLater)).toBe("3 小时前");
    expect(checkTime(row("run:9", "queued", null, null), "pending", hoursLater, capture)).toBe("排队中");
  });
  test("the accessible name has the name and the kind and no time (it would be stale, or tick)", () => {
    expect(checkLabel(row("run:3", "completed", "failure", NOW - 24 * 60_000, "test-macos"), "failed")).toBe("test-macos，失败");
    expect(checkLabel(row("run:5", "in_progress", null, NOW, "package"), "pending")).toBe("package，进行中");
    expect(checkLabel(row("run:7", "completed", "action_required", null, "approve"), "action_required")).toBe("approve，需要操作");
    expect(checkLabel(row("run:8", "completed", "stale", null, "old"), "expired")).toBe("old，已过期");
    expect(checkLabel(row("run:9", "completed", "cancelled", null, "e2e"), "cancelled")).toBe("e2e，已取消");
  });
});

describe("checksUrl", () => {
  test("is the PR's checks page on github.com, built from the target the panel was opened for", () => {
    expect(checksUrl({ kind: "pr", repo: "bosun-hq/bosun", number: 650 })).toBe("https://github.com/bosun-hq/bosun/pull/650/checks");
  });
  test("an issue has no checks", () => {
    expect(checksUrl({ kind: "issue", repo: "bosun-hq/bosun", number: 296 })).toBeNull();
  });
});

describe("dedupeChecks", () => {
  test("a commit status context that went pending then success shows once, its newest", () => {
    // The writer lists every update of a context, newest first.
    const rows = [
      row("status:3", "success", "success", 300, "ci/deploy"), row("status:2", "pending", "pending", 200, "ci/deploy"),
      row("run:1", "completed", "success", 100, "lint"), row("status:1", "pending", "pending", 100, "ci/deploy"),
    ];
    expect(dedupeChecks(rows).map((r) => r.id)).toEqual(["status:3", "run:1"]);
  });
  test("keeps the newest by time even when the writer's order is not newest first, and the first of a tie", () => {
    expect(dedupeChecks([row("status:1", "pending", "pending", 100, "x"), row("status:2", "success", "success", 300, "x")]).map((r) => r.id)).toEqual(["status:2"]);
    expect(dedupeChecks([row("status:1", "success", "success", 100, "x"), row("status:2", "pending", "pending", 100, "x")]).map((r) => r.id)).toEqual(["status:1"]);
    expect(dedupeChecks([row("status:1", "pending", "pending", null, "x"), row("status:2", "success", "success", 1, "x")]).map((r) => r.id)).toEqual(["status:2"]);
  });
  test("never merges check runs (a matrix has several of one name) or different contexts", () => {
    const rows = [row("run:1", "completed", "success", 1, "test"), row("run:2", "completed", "failure", 2, "test"), row("status:1", "success", "success", 3, "test"), row("status:2", "success", "success", 3, "other")];
    expect(dedupeChecks(rows)).toHaveLength(4);
  });
});
