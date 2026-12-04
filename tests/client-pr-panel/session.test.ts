// The PR panel's session against the REAL headless client port (`LiveGitHubPreviews`, #671), as tests/integration/
// client-github-previews.test.ts drives it: a reopen after `expired` really sends a request (a `focus()` there would join the
// read that just failed and send nothing), busy backs off, wake and focus do not hammer the writer, a rate limit is retried at
// its deadline, sections keep their own status, and the previous snapshot's pages stay until the new ones arrive. The session
// has no UI imports, so root `bun test` covers it.
import { describe, expect, test } from "bun:test";
import type { GitHubOverview, GitHubPage, GitHubPreview, GitHubPreviewRequest, GitHubSection, GitHubTarget } from "@bosun/protocol";
import { CommandOutcomeError } from "../../apps/client/src/commands/client";
import { LiveGitHubPreviews } from "../../apps/client/src/data/github-previews";
import { FOCUS_FRESH_MS, RETRY_LIMIT, sectionView, type SectionWant } from "../../apps/client/src/data/pr-panel";
import { PrPanelSession } from "../../apps/client/src/data/pr-panel-session";

const target: GitHubTarget = { kind: "pr", repo: "fixture/repo", number: 7 };
const thread = "thr_" + "a".repeat(26);
const SHA = "a".repeat(40);
const T0 = 1_790_000_000_000;

function overview(snapshot: string, at: number): GitHubOverview {
  return { ...target, kind: "pr", snapshot, fetchedAt: at, summary: {
    title: "A PR", body: "body", bodyTruncated: false, state: "open", author: null, createdAt: at - 1, updatedAt: at,
    draft: false, baseBranch: "main", headBranch: "fix", baseSha: SHA, headSha: SHA, additions: 1, deletions: 0, changedFiles: 1,
  } };
}
const ROWS: Record<GitHubSection, unknown[]> = {
  checks: [{ id: "run:1", name: "lint", status: "completed", conclusion: "success", at: T0 }],
  comments: [{ id: "conversation:1", source: "conversation", author: null, body: "hi", bodyTruncated: false, at: T0, path: null, line: null }],
  reviews: [], timeline: [], diff: [],
  files: [{ path: "a.ts", previousPath: null, status: "modified", additions: 1, deletions: 0 }],
};
function page(request: GitHubPreviewRequest, at: number): GitHubPage {
  if (request.op !== "github.previewPage") throw new Error("expected a page request");
  return { ...target, kind: "pr", snapshot: request.snapshot, section: request.section, fetchedAt: at, cursor: request.cursor, next: null,
    truncated: false, items: ROWS[request.section] } as unknown as GitHubPage;
}
const rejected = (reason: string, retryAt?: number) => new CommandOutcomeError({
  outcome: "rejected", reason, replyTo: "cmd", at: T0, ...(retryAt !== undefined && { retryAt }),
} as never);

/** A manual clock for the session and the port, and the writer behind the port. */
function fixture(read?: (request: GitHubPreviewRequest, now: number, calls: GitHubPreviewRequest[]) => Promise<GitHubPreview> | GitHubPreview) {
  let now = T0;
  const timers: { at: number; run: () => void; id: number }[] = [];
  let ids = 0;
  const clock = {
    now: () => now,
    setTimeout: (run: () => void, ms: number) => { const id = ++ids; timers.push({ at: now + ms, run, id }); return id; },
    clearTimeout: (handle: unknown) => { const i = timers.findIndex((timer) => timer.id === handle); if (i >= 0) timers.splice(i, 1); },
  };
  const advance = async (ms: number) => {
    const until = now + ms;
    for (;;) {
      const due = timers.filter((timer) => timer.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      timers.splice(timers.indexOf(due), 1);
      now = Math.max(now, due.at);
      due.run();
      await settle();
    }
    now = until;
    await settle();
  };
  const calls: GitHubPreviewRequest[] = [];
  let access: { machine: string; project: string; epoch: number; online: boolean } = { machine: "machine", project: "project", epoch: 0, online: true };
  const live = new LiveGitHubPreviews("account", undefined, async () => access, {
    async githubPreview(_machine, request) {
      calls.push(request);
      return read ? read(request, now, calls) : request.op === "github.preview" ? overview("snap" + calls.length, now) : page(request, now);
    },
  }, () => now);
  const sessions: PrPanelSession[] = [];
  let wants: SectionWant[] = [{ section: "checks", all: true }, { section: "comments" }];
  let changes = 0;
  const open = () => {
    const session = new PrPanelSession({ source: live, thread, target, clock, wants: () => wants, onChange: () => { changes++; } });
    sessions.push(session);
    return session;
  };
  return {
    open, advance, calls, clock, live, offline() { access = { ...access, online: false }; }, online() { access = { ...access, online: true }; },
    setWants(next: SectionWant[]) { wants = next; }, changes: () => changes, now: () => now,
    ops: () => calls.map((call) => call.op === "github.preview" ? "overview" : (call as { section: string }).section),
  };
}
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise((resolve) => setTimeout(resolve, 0)); };

describe("a read that failed for a moment is read again, through the real port", () => {
  test("an expired signed request is read again with refresh(): the real port sends a new request", async () => {
    const f = fixture((request, now, calls) => {
      if (calls.length === 1) throw rejected("expired");
      return request.op === "github.preview" ? overview("snap", now) : page(request, now);
    });
    const session = f.open();
    await settle();
    expect(session.data()).toMatchObject({ status: "error", error: { code: "expired" } });
    expect(f.calls).toHaveLength(1);
    // The reopen runs outside the port's own update loop, at once.
    await f.advance(0);
    expect(f.calls.map((call) => call.op).slice(0, 2)).toEqual(["github.preview", "github.preview"]);
    expect(session.data()?.status).toBe("ready");
    expect(session.gaveUp()).toBe(false);
    session.close();
  });

  test("focus() on the same panel would have sent nothing: it joins the read in flight", async () => {
    // The reason the session uses refresh(): in the port, `focus()` returns the in-flight load.
    const gate = Promise.withResolvers<GitHubOverview>();
    const f = fixture(() => gate.promise);
    const panel = f.live.open(thread, target);
    const first = panel.focus();
    expect(panel.focus()).toBe(first);
    await settle();
    expect(f.calls).toHaveLength(1);
    gate.resolve(overview("s", T0));
    await first;
    panel.close();
  });

  test("it gives up after RETRY_LIMIT and says so", async () => {
    const f = fixture(() => { throw rejected("expired"); });
    const session = f.open();
    await settle();
    for (let i = 0; i < RETRY_LIMIT + 2; i++) await f.advance(0);
    expect(f.calls).toHaveLength(1 + RETRY_LIMIT);
    expect(session.gaveUp()).toBe(true);
    session.close();
  });

  test("a busy writer is asked again after a backoff, not at once", async () => {
    const f = fixture((request, now, calls) => {
      if (calls.length === 1) throw rejected("busy");
      return request.op === "github.preview" ? overview("snap", now) : page(request, now);
    });
    const session = f.open();
    await settle();
    expect(session.data()).toMatchObject({ error: { code: "busy" } });
    await f.advance(1_000);
    expect(f.calls).toHaveLength(1);
    await f.advance(600);
    expect(f.calls.length).toBeGreaterThanOrEqual(2);
    expect(session.data()?.status).toBe("ready");
    session.close();
  });

  test("a rate limit is read again at the writer's deadline and not before", async () => {
    let limited = true;
    const f = fixture((request, now, calls) => {
      if (calls.length === 1) return overview("first", now);
      if (limited && request.op === "github.preview") { limited = false; throw rejected("rate_limited", now + 60_000); }
      return request.op === "github.preview" ? overview("second", now) : page(request, now);
    });
    const session = f.open();
    await settle();
    await session.refresh();
    await settle();
    expect(session.data()).toMatchObject({ status: "stale", error: { code: "rate_limited" } });
    const sent = f.calls.length;
    await f.advance(59_000);
    expect(f.calls).toHaveLength(sent);
    await f.advance(1_500);
    expect(f.calls.length).toBeGreaterThan(sent);
    expect(session.data()?.overview?.snapshot).toBe("second");
    session.close();
  });

  test("close() cancels what is pending: nothing is sent afterwards", async () => {
    const f = fixture(() => { throw rejected("busy"); });
    const session = f.open();
    await settle();
    session.close();
    const sent = f.calls.length;
    await f.advance(60_000);
    expect(f.calls).toHaveLength(sent);
  });
});

describe("focus, wake and the connection", () => {
  test("a fresh overview is not read again on focus or wake, an older one is", async () => {
    const f = fixture();
    const session = f.open();
    await settle();
    expect(session.data()?.status).toBe("ready");
    const overviews = () => f.calls.filter((call) => call.op === "github.preview").length;
    expect(overviews()).toBe(1);
    session.activate("focus");
    session.activate("wake");
    await settle();
    expect(overviews()).toBe(1);
    await f.advance(FOCUS_FRESH_MS + 1_000);
    session.activate("focus");
    await settle();
    expect(overviews()).toBe(2);
    session.close();
  });

  test("a connection change always revalidates: the writer offline shows the cached snapshot, back online reads again", async () => {
    const f = fixture();
    const session = f.open();
    await settle();
    const before = session.data()?.overview;
    f.offline();
    session.activate("connection");
    await settle();
    expect(session.data()).toMatchObject({ status: "stale", error: { code: "machine_offline" } });
    expect(session.data()?.overview).toEqual(before);
    // The cached pages are still there to draw.
    expect(sectionView(session.data(), "checks").loaded).toBe(true);
    f.online();
    session.activate("connection");
    await settle();
    expect(session.data()?.status).toBe("ready");
    session.close();
  });
});

describe("sections", () => {
  test("the baseline loads, one read at a time and in order, and nothing loops", async () => {
    const f = fixture();
    const session = f.open();
    await settle();
    expect(f.ops()).toEqual(["overview", "checks", "comments"]);
    await f.advance(1_000);
    expect(f.ops()).toEqual(["overview", "checks", "comments"]);
    session.close();
  });

  test("another tab's wants load after the baseline already there, and are asked once", async () => {
    const f = fixture();
    const session = f.open();
    await settle();
    f.setWants([{ section: "files" }, { section: "checks", all: true }, { section: "comments" }]);
    session.wantsChanged();
    await settle();
    expect(f.ops()).toEqual(["overview", "checks", "comments", "files"]);
    session.close();
  });

  test("each section has its own status: one that fails does not mark the others, and is not asked again", async () => {
    const f = fixture((request, now) => {
      if (request.op === "github.preview") return overview("snap", now);
      if (request.section === "files") throw rejected("unavailable");
      return page(request, now);
    });
    f.setWants([{ section: "files" }, { section: "checks", all: true }, { section: "comments" }]);
    const session = f.open();
    await settle();
    const data = session.data()!;
    expect(sectionView(data, "files")).toMatchObject({ loaded: false, loading: false, error: { code: "unavailable" } });
    expect(sectionView(data, "checks")).toMatchObject({ loaded: true, loading: false, error: null });
    expect(sectionView(data, "comments")).toMatchObject({ loaded: true, error: null });
    const sent = f.calls.length;
    await f.advance(5_000);
    expect(f.calls).toHaveLength(sent);
    session.close();
  });

  test("a view's own request (a file's diff) reads alongside the wants, with its own status", async () => {
    const f = fixture();
    f.setWants([{ section: "files" }]);
    const session = f.open();
    await settle();
    await session.show("diff");
    await settle();
    const data = session.data()!;
    expect(sectionView(data, "files").loaded).toBe(true);
    expect(sectionView(data, "diff")).toMatchObject({ loaded: true, loading: false, error: null });
    session.close();
  });

  test("a retry reads a failed section again; a snapshot the writer dropped is refreshed once, not looped", async () => {
    let fail = true;
    const f = fixture((request, now) => {
      if (request.op === "github.preview") return overview("snap" + Math.floor(Math.random() * 1e6), now);
      if (request.section === "comments" && fail) throw rejected("stale");
      return page(request, now);
    });
    const session = f.open();
    await settle();
    // `stale` makes the session ask for a new overview, once per snapshot and at most RETRY_LIMIT times without a success.
    const overviews = () => f.calls.filter((call) => call.op === "github.preview").length;
    expect(overviews()).toBeLessThanOrEqual(1 + RETRY_LIMIT);
    expect(overviews()).toBeGreaterThan(1);
    const before = overviews();
    await f.advance(5_000);
    expect(overviews()).toBe(before);
    fail = false;
    await session.retry("comments");
    await settle();
    expect(sectionView(session.data(), "comments")).toMatchObject({ loaded: true, error: null });
    session.close();
  });

  test("a refresh keeps the old pages (stale) until the new snapshot's arrive, so the summary does not flicker", async () => {
    const gate = Promise.withResolvers<void>();
    let overviews = 0;
    const f = fixture(async (request, now) => {
      if (request.op === "github.preview") return overview("snap" + ++overviews, now);
      if (overviews > 1) await gate.promise;
      return page(request, now);
    });
    const session = f.open();
    await settle();
    expect(sectionView(session.data(), "checks")).toMatchObject({ loaded: true, stale: false });
    const refreshing = session.refresh();
    await settle();
    // The port emptied its pages; the session still shows the previous rows, marked stale.
    expect(session.data()?.pages).toHaveLength(0);
    expect(sectionView(session.data(), "checks")).toMatchObject({ loaded: true, stale: true });
    expect(sectionView(session.data(), "comments")).toMatchObject({ loaded: true, stale: true });
    gate.resolve();
    await refreshing;
    await settle();
    expect(sectionView(session.data(), "checks")).toMatchObject({ loaded: true, stale: false });
    session.close();
  });

  test("a denial clears every page, the previous snapshot's included", async () => {
    let denied = false;
    const f = fixture((request, now) => {
      if (denied && request.op === "github.preview") throw rejected("github_no_access");
      return request.op === "github.preview" ? overview("snap", now) : page(request, now);
    });
    const session = f.open();
    await settle();
    denied = true;
    await session.refresh();
    await settle();
    expect(session.data()).toMatchObject({ overview: null, status: "error", error: { code: "github_no_access" } });
    expect(sectionView(session.data(), "checks").loaded).toBe(false);
    session.close();
  });
});

describe("a reply that arrives too late", () => {
  test("after close() (the tab closed or the thread switched) it changes nothing", async () => {
    const gate = Promise.withResolvers<GitHubOverview>();
    const f = fixture(() => gate.promise);
    const session = f.open();
    await settle();
    const changes = f.changes();
    session.close();
    gate.resolve(overview("late", T0));
    await settle();
    expect(f.changes()).toBe(changes);
    expect(session.data()?.overview ?? null).toBeNull();
  });

  test("a switch to another thread's session is not touched by the first one's late reply", async () => {
    const gate = Promise.withResolvers<GitHubOverview>();
    let first = true;
    const f = fixture((request, now) => {
      if (request.op === "github.preview" && first) { first = false; return gate.promise; }
      return request.op === "github.preview" ? overview("second", now) : page(request, now);
    });
    const one = f.open();
    await settle();
    one.close();
    const two = f.open();
    await settle();
    gate.resolve(overview("first", T0));
    await settle();
    expect(two.data()?.overview?.snapshot).toBe("second");
    expect(one.data()?.overview ?? null).toBeNull();
    two.close();
  });

  test("a late page of the old snapshot cannot replace the new snapshot's rows", async () => {
    const late = Promise.withResolvers<GitHubPreview>();
    let overviews = 0;
    const f = fixture((request, now) => {
      if (request.op === "github.preview") return overview("snap" + ++overviews, now);
      if (overviews === 1 && request.section === "comments") return late.promise;
      return page(request, now);
    });
    const session = f.open();
    await settle();
    await session.refresh();
    await settle();
    late.resolve({ ...page({ op: "github.previewPage", thread, ...target, expiresAt: 0, snapshot: "snap1", section: "comments", cursor: null }, T0), items: [] } as GitHubPreview);
    await settle();
    expect(session.data()?.overview?.snapshot).toBe("snap2");
    expect(sectionView(session.data(), "comments").items).toHaveLength(1);
    session.close();
  });
});
