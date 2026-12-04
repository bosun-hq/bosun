// What the details popover's server, PR and 会话关系 rows say (Desktop-Thread aside, Desktop-Panels figure 1). The module has no UI imports.
import { describe, expect, test } from "bun:test";
import {
  checkSummaryText, listenerAddress, pullRequestSubtitle, pullRequestSubtitleParts, SERVER_TUNNEL, splitPrevious,
} from "../../apps/client/src/data/detailsRows";
import { previousSessionDetail, relationshipHeader, type RelationshipRow } from "../../apps/client/src/data/threadRelationships";
import type { PullRequest, PullRequestCheck } from "../../apps/client/src/data/types";

const checks = (n: number, state: PullRequestCheck["state"] = "passed"): PullRequestCheck[] =>
  Array.from({ length: n }, (_, i) => ({ name: `check ${i}`, state }));

const pr = (over: Partial<PullRequest> = {}): PullRequest => ({
  repo: "example/pay-gateway", number: 88, title: "Fix callback signature on raw body", state: "open",
  baseBranch: "main", headBranch: "fix", headSha: "a".repeat(40), checks: checks(12), reviewDecision: "approved",
  reviews: [], files: [], ...over,
});

describe("server row", () => {
  test("a listener is shown as the address typed in a browser, reached through the tunnel", () => {
    expect(listenerAddress(5173)).toBe("localhost:5173");
    expect(SERVER_TUNNEL).toBe("经加密隧道");
  });
});

describe("check summary", () => {
  test("the worst state names the line and the count is passed over all", () => {
    expect(checkSummaryText(checks(12))).toEqual({ state: "passed", text: "检查通过 12/12" });
    expect(checkSummaryText([...checks(2), ...checks(1, "pending")])).toEqual({ state: "pending", text: "检查中 2/3" });
    expect(checkSummaryText([...checks(2), ...checks(1, "pending"), ...checks(1, "failed")])).toEqual({ state: "failed", text: "检查失败 2/4" });
    expect(checkSummaryText(checks(2, "skipped"))).toEqual({ state: "skipped", text: "检查已跳过 0/2" });
  });

  test("no checks says nothing", () => {
    expect(checkSummaryText([])).toBeUndefined();
  });
});

describe("PR subtitle", () => {
  test("an open PR synced from the thread's machine: number, checks, who synced", () => {
    const synced = pr({ snapshot: { source: "record", syncFailed: false } });
    expect(pullRequestSubtitle(synced, "dev-vm")).toBe("#88 · 检查通过 12/12 · 由 dev-vm 同步");
    expect(pullRequestSubtitle({ ...synced, snapshot: { source: "query", syncFailed: false } }, "dev-vm")).toBe("#88 · 检查通过 12/12 · 由 dev-vm 同步");
  });

  test("only what is known is said", () => {
    // Read by this client, no snapshot: no machine to name.
    expect(pullRequestSubtitle(pr(), "dev-vm")).toBe("#88 · 检查通过 12/12");
    // Machine name not known.
    expect(pullRequestSubtitle(pr({ snapshot: { source: "record", syncFailed: false } }))).toBe("#88 · 检查通过 12/12");
    expect(pullRequestSubtitle(pr({ checks: [] }))).toBe("#88");
    // A failed sync comes before the checks and replaces the machine part.
    expect(pullRequestSubtitle(pr({ snapshot: { source: "record", syncFailed: true } }), "dev-vm")).toBe("#88 · 同步失败 · 检查通过 12/12");
  });

  test("the checks carry their state's tone; only the machine part may shrink", () => {
    const tones = (over: Partial<PullRequest>) => pullRequestSubtitleParts(pr(over), "dev-vm").map((part) => part.tone);
    expect(tones({ checks: checks(3) })).toEqual(["plain", "success"]);
    expect(tones({ checks: [...checks(2), ...checks(1, "pending")] })).toEqual(["plain", "warning"]);
    expect(tones({ checks: [...checks(2), ...checks(1, "failed")] })).toEqual(["plain", "danger"]);
    expect(tones({ checks: checks(2, "skipped") })).toEqual(["plain", "plain"]);
    const synced = pullRequestSubtitleParts(pr({ snapshot: { source: "record", syncFailed: false } }), "dev-vm");
    expect(synced.map((part) => !!part.shrink)).toEqual([false, false, true]);
    const failed = pullRequestSubtitleParts(pr({ snapshot: { source: "record", syncFailed: true } }), "dev-vm");
    expect(failed.map((part) => part.tone)).toEqual(["plain", "danger", "success"]);
    expect(failed.some((part) => part.shrink)).toBe(false);
  });

  test("a merged or closed PR shows its state, not its checks", () => {
    expect(pullRequestSubtitle(pr({ state: "merged", number: 131 }), "dev-vm")).toBe("#131 · 已合并");
    expect(pullRequestSubtitle(pr({ state: "closed" }), "dev-vm")).toBe("#88 · 已关闭");
  });
});

describe("earlier agents", () => {
  const row = (id: string, kind: RelationshipRow["kind"]): RelationshipRow => ({ id, kind, title: id, machine: "mac-mini", runtime: "" });

  test("the previous sessions leave the list and are counted as one row", () => {
    const split = splitPrevious([row("a", "remote"), row("p1", "previous"), row("b", "native"), row("p2", "previous")]);
    expect(split.rows.map((r) => r.id)).toEqual(["a", "b"]);
    expect(split.previous.map((r) => r.id)).toEqual(["p1", "p2"]);
  });

  test("none means no row", () => {
    expect(splitPrevious([row("a", "remote")]).previous).toEqual([]);
    expect(splitPrevious([])).toEqual({ rows: [], previous: [] });
  });
});

describe("earlier sessions of the same runtime", () => {
  test("are told apart by the last part of their folder, else the start of their id", () => {
    expect(previousSessionDetail({ id: "ses_abcdef123456", cwd: "/Users/demo/work/pay-gateway/.worktrees/retry" })).toBe("retry");
    expect(previousSessionDetail({ id: "ses_abcdef123456", cwd: "C:\\work\\pay-gateway\\" })).toBe("pay-gateway");
    expect(previousSessionDetail({ id: "ses_abcdef123456" })).toBe("ses_abcd");
    expect(previousSessionDetail({ id: "ses_abcdef123456", cwd: "/" })).toBe("ses_abcd");
  });

  test("the header keeps each inactive session's folder, and not the active one", () => {
    const header = relationshipHeader({
      item: "itm_thread", kind: "thread", status: "completed",
      data: { nativeSessions: [
        { provider: "claude", id: "one", cwd: "/work/a", active: false },
        { provider: "claude", id: "two", cwd: null, active: false },
        { provider: "claude", id: "three", cwd: "/work/c", active: true },
      ] },
    });
    expect(header?.previous).toEqual([{ provider: "claude", id: "one", cwd: "/work/a" }, { provider: "claude", id: "two" }]);
  });
});
