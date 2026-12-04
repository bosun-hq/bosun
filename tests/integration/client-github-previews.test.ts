import { expect, test } from "bun:test";
import type { GitHubOverview, GitHubPage, GitHubPreview, GitHubPreviewRequest, GitHubTarget } from "@bosun/protocol";
import { CommandOutcomeError } from "../../apps/client/src/commands/client";
import { LiveGitHubPreviews } from "../../apps/client/src/data/github-previews";

const target: GitHubTarget = { kind: "issue", repo: "fixture/repo", number: 25 };
const thread = "thr_" + "a".repeat(26);
const at = 1_790_000_000_000;
function overview(snapshot: string, fetchedAt = at): GitHubOverview {
  return { ...target, kind: "issue", snapshot, fetchedAt, summary: {
    title: "An issue", body: "private fixture body", bodyTruncated: false,
    state: "open", author: null, createdAt: at - 1, updatedAt: at,
  } };
}
function page(request: GitHubPreviewRequest): GitHubPage {
  if (request.op !== "github.previewPage") throw new Error("expected page request");
  return { ...target, snapshot: request.snapshot, section: "comments", fetchedAt: at, cursor: request.cursor,
    next: request.cursor === null ? "second" : null, truncated: false, items: [
      { id: request.cursor ?? "first", source: "conversation", author: null, body: "comment", bodyTruncated: false, at, path: null, line: null },
    ] };
}

function fixture() {
  const saved = new Map<string, unknown>();
  const failing = new Set<string>();
  const storage = {
    async getSetting(account: string | null, key: string) { return saved.get(account + key); },
    async setSetting(account: string | null, key: string, value: unknown) {
      if (failing.has(key)) throw new Error("write failed");
      saved.set(account + key, structuredClone(value));
    },
  };
  let access: { machine: string; project: string; epoch: number; online: boolean } | null | undefined =
    { machine: "machine", project: "project", epoch: 0, online: true };
  let now = at;
  const calls: GitHubPreviewRequest[] = [];
  const build = (read = async (request: GitHubPreviewRequest): Promise<GitHubPreview> =>
    request.op === "github.preview" ? overview("snapshot_" + calls.length, now) : page(request)) =>
    new LiveGitHubPreviews("account", storage, async () => access, {
      async githubPreview(machine, request) {
        expect(machine).toBe("machine");
        calls.push(request);
        return read(request);
      },
    }, () => now);
  return { build, saved, calls, failing, offline() { if (access) access = { ...access, online: false }; },
    scope(next: typeof access) { access = next; }, advance(ms: number) { now += ms; } };
}

test("open starts overview and the visible section, next stays on the same snapshot, and offline restores verified pages", async () => {
  const f = fixture();
  const live = f.build();
  const panel = live.open(thread, target, "comments");
  await panel.focus();
  expect(f.calls.map(call => call.op)).toEqual(["github.preview", "github.previewPage"]);
  expect(panel.state().status).toBe("ready");
  await panel.next("comments");
  expect(panel.state().pages.map(item => item.cursor)).toEqual([null, "second"]);
  const last = panel.state().overview;
  live.close();

  f.offline();
  const offline = f.build().open(thread, target);
  await offline.focus();
  expect(offline.state()).toMatchObject({ overview: last, status: "stale", error: { code: "machine_offline" } });
  expect(offline.state().pages).toHaveLength(2);
  expect(f.calls).toHaveLength(3);
  await offline.refresh();
  expect(f.calls).toHaveLength(3);
  offline.close();

  f.advance(24 * 60 * 60_000);
  const expired = f.build().open(thread, target);
  await expired.focus();
  expect(expired.state()).toMatchObject({ overview: null, status: "error", error: { code: "machine_offline" } });
});

test("focus joins an in-flight request, manual refresh replaces it, and late replies cannot replace newer data", async () => {
  const f = fixture();
  const started = Promise.withResolvers<void>();
  const late = Promise.withResolvers<GitHubOverview>();
  const live = f.build(async () => {
    if (f.calls.length === 1) {
      started.resolve();
      return late.promise;
    }
    return overview("new");
  });
  const panel = live.open(thread, target);
  const initial = panel.focus();
  await started.promise;
  expect(panel.focus()).toBe(initial);
  await panel.refresh();
  expect(panel.state().overview?.snapshot).toBe("new");
  late.resolve(overview("old"));
  await initial;
  expect(panel.state().overview?.snapshot).toBe("new");
  expect(f.calls).toHaveLength(2);
});

test("losing project eligibility purges the persisted snapshot and clears the open panel", async () => {
  const f = fixture();
  const source = f.build();
  const view = source.open(thread, target);
  await view.focus();
  expect(view.state().overview).not.toBeNull();
  // Unknown inventory may withhold a view while the app starts, but it does not destroy a persisted snapshot.
  f.scope(undefined);
  await source.revalidate();
  expect(view.state().overview).toBeNull();
  expect(JSON.stringify([...f.saved.values()])).toContain("private fixture body");
  f.scope(null);
  await source.revalidate();
  expect(JSON.stringify([...f.saved.values()])).not.toContain("private fixture body");
});

test("GitHub throttling prevents refetch until retryAt and provider access denial clears cached content", async () => {
  const f = fixture();
  const source = f.build(async () => {
    if (f.calls.length === 1) return overview("cached");
    const throttled = f.calls.length === 2;
    throw new CommandOutcomeError({
      outcome: "rejected", reason: throttled ? "rate_limited" : "github_no_access", replyTo: "cmd", at,
      ...(throttled && { retryAt: at + 60_000 }),
    });
  });
  const panel = source.open(thread, target);
  await panel.focus();
  await panel.focus();
  expect(panel.state()).toMatchObject({ status: "stale", error: { code: "rate_limited", retryAt: at + 60_000 } });
  await panel.focus();
  expect(f.calls).toHaveLength(2);
  f.advance(60_000);
  await panel.refresh();
  expect(panel.state()).toMatchObject({ status: "error", error: { code: "github_no_access" }, overview: null, pages: [] });
  expect(JSON.stringify([...f.saved.values()])).not.toContain("private fixture body");
});

// ---------------------------------------------------------------- PR check rows, version 2 (§5.6.2, #749)

const pr: GitHubTarget = { kind: "pr", repo: "fixture/repo", number: 650 };
const head = "a".repeat(40);
const runUrl = (id: number) => `https://github.com/${pr.repo}/runs/${id}`;
function prOverview(snapshot: string): GitHubOverview {
  return { ...pr, kind: "pr", snapshot, fetchedAt: at, summary: {
    title: "A PR", body: "private pr body", bodyTruncated: false, state: "open", author: null, createdAt: at - 1, updatedAt: at,
    draft: false, baseBranch: "main", headBranch: "topic", baseSha: "b".repeat(40), headSha: head, additions: 1, deletions: 1, changedFiles: 1,
  } };
}
/** A page of the checks of the PR: version 2 rows for a request that asks for them, the original five fields otherwise. */
function checksPage(request: GitHubPreviewRequest, rows = 2): GitHubPage {
  if (request.op !== "github.previewPage") throw new Error("expected page request");
  const v2 = "checkRowVersion" in request && request.checkRowVersion === 2;
  const items = Array.from({ length: rows }, (_, i) => {
    const row = { id: `run:${i + 1}`, name: `job-${i + 1}`, status: "completed", conclusion: "success", at: at - i * 1000 };
    return v2 ? { ...row, startedAt: row.at - 5000, completedAt: row.at, workflow: "GitHub Actions", url: runUrl(i + 1) } : row;
  });
  return { ...pr, snapshot: request.snapshot, section: "checks", fetchedAt: at, cursor: request.cursor,
    next: request.cursor === null ? "more" : null, truncated: false, items } as GitHubPage;
}
const prRead = (calls: GitHubPreviewRequest[]) => async (request: GitHubPreviewRequest): Promise<GitHubPreview> => {
  if (request.op === "github.preview") return prOverview("snapshot_" + calls.length);
  return request.section === "checks" ? checksPage(request) : { ...checksPage(request), section: "timeline", items: [] } as unknown as GitHubPage;
};
const invalid = () => new CommandOutcomeError({ outcome: "rejected", reason: "invalid", replyTo: "cmd", at });

test("a PR's checks are asked for in version 2, the later pages in the same format, and no other section carries the field", async () => {
  const f = fixture();
  const live = f.build(prRead(f.calls));
  const panel = live.open(thread, pr, "checks");
  await panel.focus();
  await panel.next("checks");
  await panel.show("timeline");
  const pages = f.calls.filter(call => call.op === "github.previewPage");
  expect(pages.map(call => [call.section, call.cursor, "checkRowVersion" in call ? call.checkRowVersion : undefined])).toEqual([
    ["checks", null, 2], ["checks", "more", 2], ["timeline", null, undefined],
  ]);
  const rows = panel.state().pages.filter(page => page.section === "checks").flatMap(page => page.items);
  expect(rows[0]).toMatchObject({ startedAt: at - 5000, completedAt: at, workflow: "GitHub Actions", url: runUrl(1) });
  live.close();
});

test("an older writer's verified invalid is answered once with the original rows, and the capture keeps that format", async () => {
  const f = fixture();
  const read = prRead(f.calls);
  const live = f.build(async request => {
    if (request.op === "github.previewPage" && request.section === "checks" && "checkRowVersion" in request) throw invalid();
    return read(request);
  });
  const panel = live.open(thread, pr, "checks");
  await panel.focus();
  await panel.next("checks");
  expect(panel.state()).toMatchObject({ status: "ready", sectionError: null });
  const pages = f.calls.filter(call => call.op === "github.previewPage");
  expect(pages.map(call => [call.cursor, "checkRowVersion" in call])).toEqual([[null, true], [null, false], ["more", false]]);
  expect(panel.state().pages.flatMap(page => page.items as unknown[])).toEqual(
    expect.arrayContaining([{ id: "run:1", name: "job-1", status: "completed", conclusion: "success", at }]));
  live.close();
});

test("only a verified invalid on the first checks page falls back: other refusals and later pages keep their usual handling", async () => {
  const f = fixture();
  const read = prRead(f.calls);
  const live = f.build(async request => {
    if (request.op === "github.previewPage" && request.section === "checks") {
      if (request.cursor === null) throw new CommandOutcomeError({ outcome: "rejected", reason: "stale", replyTo: "cmd", at });
    }
    return read(request);
  });
  const panel = live.open(thread, pr, "checks");
  await panel.focus();
  expect(panel.state().sectionError).toEqual({ code: "stale" });
  expect(f.calls.filter(call => call.op === "github.previewPage")).toHaveLength(1);
  live.close();
});

test("enriched checks are cached in a bucket the older reader never loads, and restored for offline reading", async () => {
  const f = fixture();
  const live = f.build(prRead(f.calls));
  const panel = live.open(thread, pr, "checks");
  await panel.focus();
  live.close();
  const keys = [...f.saved.keys()];
  expect(keys).toEqual(["accountgithub.preview.v1"]);
  expect(f.saved.has("accountgithub.preview.v0")).toBe(false);
  f.offline();
  const offline = f.build(prRead(f.calls)).open(thread, pr);
  await offline.focus();
  expect(offline.state().status).toBe("stale");
  expect(offline.state().pages[0]?.items[0]).toMatchObject({ workflow: "GitHub Actions", url: runUrl(1) });
  offline.close();
});

test("a cache entry of the older bucket is moved to the new one and the old bucket is emptied", async () => {
  const f = fixture();
  const live = f.build(async request => request.op === "github.preview" ? overview("old", at) : page(request));
  const first = live.open(thread, target, "comments");
  await first.focus();
  live.close();
  const [entry] = f.saved.get("accountgithub.preview.v1") as unknown[];
  f.saved.clear();
  f.saved.set("accountgithub.preview.v0", [entry]);
  f.offline();
  const next = f.build().open(thread, target);
  await next.focus();
  expect(next.state()).toMatchObject({ status: "stale", overview: { snapshot: "old" } });
  expect(f.saved.get("accountgithub.preview.v0")).toBeNull();
  expect(f.saved.get("accountgithub.preview.v1")).toHaveLength(1);
  next.close();
});

test("the older bucket is kept when the new one cannot be written, and emptied at the next start", async () => {
  const f = fixture();
  const live = f.build(async request => request.op === "github.preview" ? overview("old", at) : page(request));
  const first = live.open(thread, target, "comments");
  await first.focus();
  live.close();
  const [entry] = f.saved.get("accountgithub.preview.v1") as unknown[];
  f.saved.clear();
  f.saved.set("accountgithub.preview.v0", [entry]);
  f.offline();
  f.failing.add("github.preview.v1");
  const failed = f.build().open(thread, target);
  await failed.focus();
  // Read from the older bucket, which stays where it is until what it holds is safe in the new one.
  expect(failed.state()).toMatchObject({ status: "stale", overview: { snapshot: "old" } });
  expect(f.saved.get("accountgithub.preview.v0")).toEqual([entry]);
  failed.close();
  f.failing.clear();
  const again = f.build().open(thread, target);
  await again.focus();
  expect(again.state()).toMatchObject({ status: "stale", overview: { snapshot: "old" } });
  expect(f.saved.get("accountgithub.preview.v0")).toBeNull();
  expect(f.saved.get("accountgithub.preview.v1")).toHaveLength(1);
  again.close();
});

test("the older bucket is emptied whenever it holds anything, even beside a newer one (a downgrade refilled it)", async () => {
  const f = fixture();
  const live = f.build(async request => request.op === "github.preview" ? overview("new", at) : page(request));
  const first = live.open(thread, target, "comments");
  await first.focus();
  live.close();
  const newer = f.saved.get("accountgithub.preview.v1");
  f.saved.set("accountgithub.preview.v0", [{ stale: "entry from an older build" }]);
  f.offline();
  const next = f.build().open(thread, target);
  await next.focus();
  expect(next.state()).toMatchObject({ status: "stale", overview: { snapshot: "new" } });
  expect(f.saved.get("accountgithub.preview.v0")).toBeNull();
  expect(f.saved.get("accountgithub.preview.v1")).toEqual(newer);
  next.close();
});
