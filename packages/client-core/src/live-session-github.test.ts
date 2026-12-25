import { afterEach, describe, expect, test } from "bun:test";
import type { GitHubTarget, RecordBody } from "@bosun/protocol";
import { DemoDataSource, github, MemoryLocalStore } from "./index.ts";
import { demoGitHubPreview, DEMO_PULL_REQUEST_SHA } from "./demo-github.ts";
import { closeSessions, createAccountHarness, until, type Wire } from "./live-session-account.fixture.ts";

afterEach(closeSessions);

const SHA = "a".repeat(40);
const TARGET: GitHubTarget = { kind: "pr", repo: "acme/app", number: 7 };
const MERGE = { repo: "acme/app", number: 7, expectedHeadSha: SHA };
const CHALLENGE = "0b8b1c1e-8f43-4c1e-9d3f-0123456789ab";

const overview = () => ({
  ...TARGET, snapshot: "snap_1", fetchedAt: Date.now(),
  summary: {
    title: "Lock rows", body: "Why", bodyTruncated: false, state: "open", author: { login: "ada" }, createdAt: 1, updatedAt: 2, draft: false,
    baseBranch: "main", headBranch: "fix", baseSha: "b".repeat(40), headSha: SHA, additions: 1, deletions: 0, changedFiles: 1,
  },
});

async function connected(store = new MemoryLocalStore()) {
  const h = await createAccountHarness();
  h.header();
  const snapshot = { url: "https://github.com/Acme/app/pull/7", title: "Lock rows", state: "OPEN", draft: false, headSha: SHA, checks: [{ name: "ci", state: "SUCCESS" }] };
  h.append({ item: "itm_pr_snapshot", kind: "notice", status: "completed", data: { code: "pr_snapshot", snapshot, syncError: null } as unknown as RecordBody["data"] });
  const session = await h.connect(h.phone, store);
  await until(() => session.connection() === "connected" && session.thread(h.thread)?.summary.pullRequest !== undefined);
  h.announce({});
  await until(() => session.machines().some(machine => machine.id === h.machine.device && machine.online));
  const asked: Wire[] = [];
  /** Answers every command of the phone. A string is the reason of a refusal. */
  const answer = (with_: (body: Wire) => Wire | string) => h.onCommand(envelope => {
    const body = h.openBody(envelope);
    asked.push(body);
    const reply = with_(body);
    h.reply(envelope, typeof reply === "string" ? { outcome: "rejected", reason: reply } : { thread: body.thread, ...reply });
  });
  return { h, session, asked, answer };
}

describe("pull requests and issues read by the thread's machine", () => {
  test("an overview and its pages are read, and a page is asked for in the new check format first", async () => {
    const { h, session, asked, answer } = await connected();
    answer(body => {
      if (body.op === "github.preview") return { githubPreview: overview() };
      if (body.checkRowVersion === 2) return "invalid";
      return { githubPreview: { ...TARGET, snapshot: "snap_1", fetchedAt: 5, section: body.section, cursor: null, next: null, truncated: false,
        items: [{ id: "run:1", name: "ci", status: "completed", conclusion: "success", at: 3 }] } };
    });
    const panel = session.githubPreviews.open(h.thread, TARGET, "checks");
    await until(() => panel.state().pages.length === 1);
    expect(panel.state()).toMatchObject({ status: "ready", overview: { summary: { title: "Lock rows" } }, pages: [{ section: "checks", items: [{ name: "ci" }] }] });
    expect(asked.map(({ op }) => op)).toEqual(["github.preview", "github.previewPage", "github.previewPage"]);
    expect(asked[2]).not.toHaveProperty("checkRowVersion");
  });

  test("a rate limit says when GitHub may be asked again", async () => {
    const { h, session } = await connected();
    const retryAt = Date.now() + 60_000;
    h.onCommand(envelope => h.reply(envelope, { outcome: "rejected", reason: "rate_limited", retryAt }));
    const panel = session.githubPreviews.open(h.thread, TARGET);
    await until(() => panel.state().status === "error");
    expect(panel.state().error).toEqual({ code: "rate_limited", retryAt });
  });

  test("a pull request that was read is still shown when the machine is offline, after a restart too", async () => {
    const store = new MemoryLocalStore();
    const { h, session, answer } = await connected(store);
    answer(() => ({ githubPreview: overview() }));
    const first = session.githubPreviews.open(h.thread, TARGET);
    await until(() => first.state().status === "ready");
    const offline = async (open: typeof session) => {
      h.broadcast({ v: 0, t: "presence", device: h.machine.device, online: false });
      await until(() => open.machines().every(machine => machine.id !== h.machine.device || !machine.online));
    };
    await offline(session);
    await session.githubPreviews.revalidate();
    expect(first.state().status).toBe("stale");
    session.close();
    const restarted = await h.connect(h.phone, store);
    await until(() => restarted.connection() === "connected" && restarted.thread(h.thread) !== undefined);
    await offline(restarted);
    const again = restarted.githubPreviews.open(h.thread, TARGET);
    await until(() => again.state().status === "stale");
    expect(again.state()).toMatchObject({ error: { code: "machine_offline" }, overview: { summary: { title: "Lock rows" } } });
  });

  test("a merge binds to the commit that the thread recorded", async () => {
    const { h, session, asked, answer } = await connected();
    const pr = { op: "pr.merge", thread: h.thread, repo: "acme/app", number: 7, method: "squash", expectedHeadSha: SHA, challenge: CHALLENGE };
    answer(body => ({ pr: body.op === "pr.mergeTarget" ? pr : { status: "merged", commit: "c".repeat(40) } }));
    expect(await session.mergePullRequest(h.thread, { ...MERGE, expectedHeadSha: "d".repeat(40) })).toBe(false);
    expect(asked).toEqual([]);
    expect(await session.mergePullRequest(h.thread, MERGE)).toBe(true);
    expect(asked[1]).toMatchObject(pr);
    answer(body => ({ pr: body.op === "pr.mergeTarget" ? { ...pr, number: 8 } : {} }));
    expect(await session.mergePullRequest(h.thread, MERGE)).toBe(false);
    expect(asked).toHaveLength(3);
    answer(body => ({ pr: body.op === "pr.mergeTarget" ? pr : {} }));
    await expect(session.mergePullRequest(h.thread, MERGE)).rejects.toMatchObject({ code: "delivery_unknown" });
  });

  test("a checkout is signed for the machine and the commit that the person confirmed", async () => {
    const { h, session, asked, answer } = await connected();
    answer(() => ({ prCheckout: { repo: "acme/app", number: 7, headSha: SHA } }));
    expect(await session.checkoutPullRequest(h.thread, h.machine.device, MERGE)).toEqual({ repo: "acme/app", number: 7, headSha: SHA });
    expect(asked[0]).toMatchObject({ op: "pr.checkout", origin: "user", expectedHeadSha: SHA });
    await expect(session.checkoutPullRequest(h.thread, "dev_other", MERGE)).rejects.toMatchObject({ code: "stale" });
    answer(() => ({ prCheckout: { repo: "acme/app", number: 7, headSha: "d".repeat(40) } }));
    await expect(session.checkoutPullRequest(h.thread, h.machine.device, MERGE)).rejects.toMatchObject({ code: "delivery_unknown" });
    answer(() => "conflict");
    await expect(session.checkoutPullRequest(h.thread, h.machine.device, MERGE)).rejects.toMatchObject({ code: "conflict" });
    expect(asked).toHaveLength(3);
  });
});

test("a link opens beside the thread only in the repository of its pull requests", () => {
  const thread = new DemoDataSource().thread("thr_web_push")!;
  expect(github.threadPullRequests(thread)[0]).toEqual({ kind: "pr", repo: "bosun/bosun", number: 412 });
  expect(github.githubLinkIn(thread, "https://github.com/Bosun/bosun/issues/398#issuecomment-1")).toEqual({ kind: "issue", repo: "bosun/bosun", number: 398 });
  expect(github.githubLinkIn(thread, "https://github.com/bosun/bosun/pull/412/files")).toMatchObject({ kind: "pr", number: 412 });
  for (const url of ["https://github.com/other/repo/pull/1", "https://github.com/bosun/bosun/pull/412/commits/abc", "https://github.com.evil.example/bosun/bosun/pull/1", "http://github.com/bosun/bosun/pull/1"]) {
    expect(github.githubLinkIn(thread, url)).toBeUndefined();
  }
});

test("the demo's pull request passes the checks of the protocol", async () => {
  const { githubPreviewOf } = await import("./github/commands.ts");
  const thread = "thr_demo";
  const base = { ...TARGET, repo: "bosun/bosun", number: 412, thread, expiresAt: 0 };
  const request = { ...base, op: "github.preview" as const };
  const now = Date.now();
  const read = githubPreviewOf({ thread, githubPreview: await demoGitHubPreview(request, now, false) }, request);
  expect(read).toMatchObject({ summary: { headSha: DEMO_PULL_REQUEST_SHA } });
  await Promise.all((["timeline", "comments", "checks", "reviews", "files", "diff"] as const).map(async section => {
    const page = { ...base, op: "github.previewPage" as const, snapshot: read.snapshot, section, cursor: null, ...(section === "checks" ? { checkRowVersion: 2 as const } : {}) };
    expect(githubPreviewOf({ thread, githubPreview: await demoGitHubPreview(page, now, false) }, page)).toMatchObject({ section });
  }));
});
