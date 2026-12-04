// Version 2 check runs in the 检查 view (§5.6.2, #749 / #760): which fields a reader may use, the duration of a run, the label and link
// of a row, and the ranking of this commit's durations. The module has no UI imports; apps/client is ignored by `bun test`.
import { describe, expect, test } from "bun:test";
import type { GitHubCheck } from "@bosun/protocol";
import {
  checkDuration, checkRun, checkRunUrl, checkTime, checkWorkflow, rankChecks, rankingKey, rankingToDraw, RANKED_MAX, workflowLabels,
} from "../../apps/client/src/data/pr-checks";

const REPO = "bosun-hq/bosun";
const NOW = 1_000_000_000_000;
const url = (id: number) => `https://github.com/${REPO}/runs/${id}`;
const row = (id: string, status: string, conclusion: string | null, at: number | null = null, name = id): GitHubCheck => ({ id, name, status, conclusion, at });
/** A finished version 2 run: `at` is its completion, as the contract has it. */
const finished = (id: number, name: string, conclusion: string, seconds: number, extra: Partial<GitHubCheck> = {}): GitHubCheck => {
  const at = NOW - id * 60_000;
  return { id: `run:${id}`, name, status: "completed", conclusion, at, startedAt: at - seconds * 1000, completedAt: at, workflow: "GitHub Actions", url: url(id), ...extra };
};
const running = (id: number, seconds: number, extra: Partial<GitHubCheck> = {}): GitHubCheck => ({
  id: `run:${id}`, name: `job-${id}`, status: "in_progress", conclusion: null, at: NOW - seconds * 1000, startedAt: NOW - seconds * 1000, completedAt: null, workflow: "GitHub Actions", url: url(id), ...extra,
});

describe("checkRun", () => {
  test("is the details of a valid version 2 run, with a missing field read as null", () => {
    expect(checkRun(finished(1, "lint", "success", 38), REPO)).toEqual({ startedAt: NOW - 60_000 - 38_000, completedAt: NOW - 60_000, workflow: "GitHub Actions", url: url(1) });
    const base = row("run:2", "completed", "success", NOW);
    expect(checkRun({ ...base, workflow: "ci" }, REPO)).toEqual({ startedAt: null, completedAt: null, workflow: "ci", url: null });
  });
  test("is null for a version 1 row, a commit status and a run that carries none of the four fields", () => {
    expect(checkRun(row("run:3", "completed", "success", NOW), REPO)).toBeNull();
    expect(checkRun(row("status:3", "success", "success", NOW), REPO)).toBeNull();
    expect(checkRun({ ...row("status:3", "success", "success", NOW), url: url(3) }, REPO)).toBeNull();
  });
  test("is null for a row the protocol's version 2 check refuses, so none of its fields is used", () => {
    const refused: GitHubCheck[] = [
      finished(1, "x", "success", 10, { completedAt: NOW }),
      finished(1, "x", "success", 10, { startedAt: NOW + 1 }),
      finished(1, "x", "success", 10, { workflow: "" }),
      finished(1, "x", "success", 10, { url: `${url(1)}?check_suite_focus=true` }),
      finished(1, "x", "success", 10, { url: `${url(1)}#step:1` }),
      finished(1, "x", "success", 10, { url: `https://github.com/${REPO}/actions/runs/7/job/1` }),
      finished(1, "x", "success", 10, { url: "https://github.com/other/repo/runs/1" }),
      finished(1, "x", "success", 10, { url: "http://github.com/bosun-hq/bosun/runs/1" }),
      finished(1, "x", "success", 10, { url: "https://evil.example/bosun-hq/bosun/runs/1" }),
      finished(1, "x", "success", 10, { url: "https://user@github.com/bosun-hq/bosun/runs/1" }),
      finished(1, "x", "success", 10, { url: `https://github.com/${REPO}/runs/01` }),
      finished(1, "x", "success", 10, { url: `https://github.com/${REPO}/runs/0` }),
      finished(1, "x", "success", 10, { url: "javascript:alert(1)" }),
      { ...finished(1, "x", "success", 10), extra: true } as GitHubCheck,
    ];
    for (const check of refused) expect(checkRun(check, REPO)).toBeNull();
    // Only the repository the panel was opened for may be linked.
    expect(checkRun(finished(1, "x", "success", 10), "bosun-hq/other")).toBeNull();
  });
});

describe("checkRunUrl and checkWorkflow", () => {
  test("a valid run gives its canonical page and its provider label; nothing else does", () => {
    const check = finished(7, "lint", "success", 5);
    expect(checkRunUrl(check, REPO)).toBe(url(7));
    expect(checkWorkflow(check, REPO)).toBe("GitHub Actions");
    expect(checkRunUrl(finished(7, "lint", "success", 5, { url: null }), REPO)).toBeNull();
    expect(checkWorkflow(finished(7, "lint", "success", 5, { workflow: null }), REPO)).toBeNull();
    expect(checkRunUrl(row("run:7", "completed", "success", NOW), REPO)).toBeNull();
    expect(checkWorkflow(row("run:7", "completed", "success", NOW), REPO)).toBeNull();
  });
  test("never builds an address from the row id", () => {
    expect(checkRunUrl({ ...row("run:123456", "completed", "success", NOW), workflow: "ci" }, REPO)).toBeNull();
  });
});

describe("checkDuration", () => {
  test("a finished run took completedAt minus startedAt", () => {
    expect(checkDuration(finished(1, "t", "success", 252), "passed", REPO, NOW)).toBe(252_000);
    expect(checkDuration(finished(1, "t", "failure", 363), "failed", REPO, NOW)).toBe(363_000);
    expect(checkDuration(finished(1, "t", "cancelled", 95), "cancelled", REPO, NOW)).toBe(95_000);
  });
  test("a finished run without a start, or a skipped one, has none", () => {
    expect(checkDuration(finished(1, "t", "success", 5, { startedAt: null }), "passed", REPO, NOW)).toBeNull();
    expect(checkDuration(finished(1, "t", "success", 5, { completedAt: null, at: null }), "passed", REPO, NOW)).toBeNull();
    expect(checkDuration(finished(1, "t", "skipped", 0), "skipped", REPO, NOW)).toBeNull();
    expect(checkDuration(row("run:1", "completed", "success", NOW), "passed", REPO, NOW)).toBeNull();
  });
  test("only a kind the ranking also counts has one: not a run that waited for an action, went stale or has no verdict", () => {
    expect(checkDuration(finished(1, "t", "action_required", 600), "action_required", REPO, NOW)).toBeNull();
    expect(checkDuration(finished(1, "t", "stale", 600), "expired", REPO, NOW)).toBeNull();
    expect(checkDuration(finished(1, "t", "something_new", 600), "unknown", REPO, NOW)).toBeNull();
    expect(checkDuration(finished(1, "t", "neutral", 600), "neutral", REPO, NOW)).toBe(600_000);
    expect(checkTime(finished(1, "t", "action_required", 600), "action_required", NOW, null, REPO)).toBe("1 分钟前");
  });
  test("a running run took the time since its start, up to now, or up to the capture of a snapshot", () => {
    const check = running(5, 72);
    expect(checkDuration(check, "pending", REPO, NOW)).toBe(72_000);
    expect(checkDuration(check, "pending", REPO, NOW + 3_600_000)).toBe(3_672_000);
    expect(checkDuration(check, "pending", REPO, NOW + 3_600_000, NOW)).toBe(72_000);
  });
  test("the reference must not precede the start, and a queued run or a status has none", () => {
    expect(checkDuration(running(5, 72), "pending", REPO, NOW - 100_000)).toBeNull();
    expect(checkDuration(running(5, 72), "pending", REPO, NOW + 10, NOW - 100_000)).toBeNull();
    expect(checkDuration({ ...running(5, 72), status: "queued", startedAt: null, at: null }, "pending", REPO, NOW)).toBeNull();
    expect(checkDuration(row("status:1", "pending", "pending", NOW - 5_000), "pending", REPO, NOW)).toBeNull();
  });
});

describe("checkTime for a version 2 run", () => {
  test("a finished run says how long it took, a running one how long it has run", () => {
    expect(checkTime(finished(1, "t", "success", 38), "passed", NOW, null, REPO)).toBe("38 秒");
    expect(checkTime(finished(1, "t", "failure", 363), "failed", NOW, null, REPO)).toBe("6 分 03 秒");
    expect(checkTime(finished(1, "t", "success", 3900), "passed", NOW, null, REPO)).toBe("1 小时 05 分");
    expect(checkTime(running(5, 72), "pending", NOW, null, REPO)).toBe("已运行 1 分 12 秒");
    expect(checkTime(running(5, 72), "pending", NOW + 3_600_000, NOW, REPO)).toBe("已运行 1 分 12 秒");
  });
  test("without a duration it falls back to the original reading", () => {
    expect(checkTime(finished(1, "t", "success", 5, { startedAt: null }), "passed", NOW, null, REPO)).toBe("1 分钟前");
    expect(checkTime(finished(1, "t", "skipped", 0), "skipped", NOW, null, REPO)).toBe("1 分钟前");
    expect(checkTime({ ...running(5, 72), startedAt: null, at: null }, "pending", NOW, null, REPO)).toBe("进行中");
    expect(checkTime({ ...running(5, 72), status: "queued", startedAt: null, at: null }, "pending", NOW, null, REPO)).toBe("排队中");
  });
  test("a version 1 row reads exactly as before, with or without the repository", () => {
    const done = row("run:3", "completed", "failure", NOW - 24 * 60_000);
    expect(checkTime(done, "failed", NOW)).toBe("24 分钟前");
    expect(checkTime(done, "failed", NOW, null, REPO)).toBe("24 分钟前");
    const live = row("run:5", "in_progress", null, NOW - 72_000);
    expect(checkTime(live, "pending", NOW)).toBe("已运行 1 分 12 秒");
    expect(checkTime(live, "pending", NOW, null, REPO)).toBe("已运行 1 分 12 秒");
    expect(checkTime(row("status:1", "success", "success", NOW - 3 * 60_000), "passed", NOW, null, REPO)).toBe("3 分钟前");
  });
  test("a row the protocol refuses gets no duration", () => {
    expect(checkTime(finished(1, "t", "success", 38, { completedAt: NOW }), "passed", NOW, null, REPO)).toBe("1 分钟前");
  });
});

describe("rankChecks", () => {
  test("ranks this commit's durations, the longest first, a tie by name", () => {
    const rows = [
      finished(1, "lint", "success", 38), finished(2, "test-linux", "success", 252), finished(3, "test-macos", "failure", 363),
      finished(4, "b-job", "success", 100), finished(5, "a-job", "success", 100),
    ];
    expect(rankChecks(rows, REPO).map((r) => [r.label, r.value])).toEqual([
      ["test-macos", 363_000], ["test-linux", 252_000], ["a-job", 100_000], ["b-job", 100_000], ["lint", 38_000],
    ]);
  });
  test("leaves out what has no final duration: a running, skipped or waiting row, a status and a version 1 row", () => {
    const rows = [
      finished(1, "lint", "success", 38), finished(2, "test", "failure", 90), running(3, 40),
      finished(4, "docs", "skipped", 0), finished(5, "approve", "action_required", 600), row("run:6", "completed", "success", NOW),
      row("status:7", "success", "success", NOW), finished(8, "e2e", "cancelled", 20),
    ];
    expect(rankChecks(rows, REPO).map((r) => r.label)).toEqual(["test", "lint", "e2e"]);
  });
  test("is empty with fewer than two durations (one bar says nothing a row does not)", () => {
    expect(rankChecks([], REPO)).toEqual([]);
    expect(rankChecks([finished(1, "lint", "success", 38)], REPO)).toEqual([]);
    expect(rankChecks([finished(1, "lint", "success", 38), row("run:2", "completed", "success", NOW), running(3, 9)], REPO)).toEqual([]);
    expect(rankChecks([finished(1, "lint", "success", 38), finished(2, "test", "success", 40)], REPO)).toHaveLength(2);
  });
  test("is empty for a capture of version 1 rows only", () => {
    expect(rankChecks([row("run:1", "completed", "success", NOW), row("run:2", "completed", "failure", NOW)], REPO)).toEqual([]);
  });
  test("keeps the ten longest, and a name used twice (a matrix) is two bars", () => {
    const rows = Array.from({ length: 14 }, (_, i) => finished(i + 1, i < 2 ? "matrix" : `job-${i}`, "success", (i + 1) * 10));
    const ranked = rankChecks(rows, REPO);
    expect(ranked).toHaveLength(RANKED_MAX);
    expect(ranked[0]).toMatchObject({ key: "run:14", value: 140_000 });
    expect(rankChecks(rows.slice(0, 2), REPO).map((r) => r.label)).toEqual(["matrix", "matrix"]);
  });
  test("ignores a row the protocol refuses", () => {
    const rows = [finished(1, "lint", "success", 38), finished(2, "bad", "success", 40, { url: "https://evil.example/x" }), finished(3, "test", "success", 50)];
    expect(rankChecks(rows, REPO).map((r) => r.label)).toEqual(["test", "lint"]);
  });
});

describe("rankingToDraw", () => {
  const items = [finished(1, "lint", "success", 38), finished(2, "test", "success", 40)];
  const whole = { items, more: false, truncated: false };
  test("draws the ranking of a whole capture", () => {
    expect(rankingToDraw(whole, REPO, null).map((r) => r.label)).toEqual(["test", "lint"]);
  });
  test("draws none for a prefix: more pages still to read, or rows the capture omitted", () => {
    expect(rankingToDraw({ ...whole, more: true }, REPO, null)).toEqual([]);
    expect(rankingToDraw({ ...whole, truncated: true }, REPO, null)).toEqual([]);
    expect(rankingToDraw({ ...whole, more: true, truncated: true }, REPO, null)).toEqual([]);
  });
  test("draws none for data whose drawing failed, and tries again when the data change", () => {
    const failed = rankingKey(rankingToDraw(whole, REPO, null));
    expect(rankingToDraw(whole, REPO, failed)).toEqual([]);
    expect(rankingToDraw({ ...whole, items: [...items, finished(3, "e2e", "success", 90)] }, REPO, failed)).toHaveLength(3);
    expect(rankingToDraw({ ...whole, items: [items[0]!, finished(2, "test", "success", 41)] }, REPO, failed)).toHaveLength(2);
  });
});

describe("workflowLabels", () => {
  test("keeps the labels that differ, and a lone label", () => {
    const rows = [finished(1, "a", "success", 5, { workflow: "ci" }), finished(2, "b", "success", 5, { workflow: "release" }), finished(3, "c", "success", 5, { workflow: "ci" })];
    expect([...workflowLabels(rows, REPO)]).toEqual([["run:1", "ci"], ["run:2", "release"], ["run:3", "ci"]]);
    expect([...workflowLabels([finished(1, "a", "success", 5), row("run:2", "completed", "success", NOW)], REPO)]).toEqual([["run:1", "GitHub Actions"]]);
  });
  test("draws none when two or more rows all carry the same label", () => {
    const rows = [finished(1, "a", "success", 5), finished(2, "b", "success", 5), row("run:3", "completed", "success", NOW)];
    expect(workflowLabels(rows, REPO).size).toBe(0);
  });
  test("ignores a label of a row the protocol refuses", () => {
    expect(workflowLabels([finished(1, "a", "success", 5, { url: "https://evil.example/x" })], REPO).size).toBe(0);
  });
});
