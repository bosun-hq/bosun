import { expect, test } from "bun:test";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { buildCommand } from "@bosun/identity";
import { isGitHubPreviewOp, parseGitHubPreview, parseGitHubPreviewReply, type GitHubPreviewRequest } from "@bosun/protocol";
import { fixture, TestClient, until, type Fixture } from "../testing/e2e.ts";

function projectFor(f: Fixture, repo: string) {
  const registration = { ...f.project, remote: `github.com/${repo}` };
  return {
    resolve: (id: string) => id === registration.id ? registration : undefined,
    list: () => [registration],
    relink: (next: string) => { registration.remote = `github.com/${next}`; },
  };
}

function command(thread: string, kind: "pr" | "issue", repo: string, number: number): GitHubPreviewRequest {
  return { op: "github.preview", kind, repo, number, thread, expiresAt: Date.now() + 60_000 };
}

async function reply(client: TestClient, request: GitHubPreviewRequest) {
  const id = await client.command(request);
  await client.result(id, 18_000);
  const received = client.replies.get(id)![0]!;
  client.list.acceptCheckpoint(received.body.ckpt);
  const version = request.op === "github.previewPage" ? request.checkRowVersion : undefined;
  return { ...received, id, ...parseGitHubPreviewReply(received.body, request.op, version) };
}

const checkHead = "b".repeat(40);
const checkStart = "2026-11-27T00:00:00Z";
const checkEnd = "2026-11-27T00:01:20Z";
const completedRun = {
  id: 1123, node_id: "CR_kwDOFixture", name: "macOS build", status: "completed", conclusion: "success",
  head_sha: checkHead, started_at: checkStart, completed_at: checkEnd, app: { name: "GitHub Actions" },
  html_url: "https://github.com/Fixture/Repo/actions/runs/810/job/1123",
  details_url: "https://github.com/fixture/repo/actions/runs/810",
};
const invalidRunLinks = [
  "https://example.invalid/fixture/repo/runs/1200",
  "https://github.com/fixture/other/runs/1201",
  "https://github.com/fixture/repo/runs/1202?attempt=2",
  "https://github.com/fixture/repo/runs/1203#step:1",
  "https://github.com/fixture/repo/runs/%31%32%30%34",
  "https://github.com:443/fixture/repo/runs/1205",
  "https://writer@github.com/fixture/repo/runs/1206",
  "https://github.com/fixture/repo/actions/runs/012/job/1207",
  "https://github.com/fixture/repo/actions/runs/9007199254740992/job/1208",
  "https://github.com/fixture/repo/runs/1209/attempts/1",
  "https://github.com/fixture/repo/runs/1210\n",
  "https://github.com/fixture/repo/actions/runs/1211/job/810",
];
const checkRuns = [
  completedRun,
  { ...completedRun, id: 1124, node_id: "CR_running", name: "Linux build", status: "in_progress", conclusion: null,
    completed_at: null, html_url: "https://github.com/fixture/repo/runs/1124" },
  { ...completedRun, id: 1125, node_id: "CR_old", head_sha: "a".repeat(40), html_url: "https://github.com/fixture/repo/runs/1125" },
  { ...completedRun, id: 1126, node_id: "CR_inverted", started_at: checkEnd, completed_at: checkStart,
    html_url: null, app: { name: "á".repeat(129) }, check_suite: { app: { name: "Ignored suite label" } } },
  { ...completedRun, id: 1127, node_id: "CR_invalid_time", completed_at: "2026-02-30T00:00:00Z",
    app: { name: "invalid\u0000label" }, html_url: null },
  { ...completedRun, id: 1128, node_id: "CR_missing_head", head_sha: undefined, html_url: "https://github.com/fixture/repo/runs/1128" },
  { ...completedRun, id: "1129", node_id: "CR_text_id", html_url: "https://github.com/fixture/repo/runs/1129" },
  ...invalidRunLinks.map((html_url, index) => ({ ...completedRun, id: 1200 + index, node_id: "CR_link_" + index, html_url })),
  ...Array.from({ length: 6 }, (_, index) => ({ ...completedRun, id: 1300 + index, node_id: "CR_another_" + index, html_url: null })),
];
const commitStatuses = [
  { id: 1410, node_id: "SC_current", context: "deploy/preview", state: "success", created_at: checkStart, updated_at: checkEnd,
    target_url: "https://github.com/fixture/repo/runs/1410", app: { name: "ignored status app" } },
  { id: 1411, node_id: "SC_bad_time", context: "external/lint", state: "pending", updated_at: "42", created_at: checkStart },
];

async function fakeCli(f: Fixture) {
  const file = join(f.dir, "preview-gh");
  const trace = join(f.dir, "preview.calls");
  const modeFile = join(f.dir, "preview.mode");
  await Bun.write(modeFile, "ok");
  await Bun.write(file, `#!${process.execPath}
const argv = process.argv.slice(2);
const mode = await Bun.file(${JSON.stringify(modeFile)}).text();
const scrubbed = !["GH_CONFIG_DIR", "GH_TOKEN", "GITHUB_TOKEN", "GH_HOST", "GH_DEBUG", "BOSUN_HOME"].some(key => process.env[key] !== undefined);
if (!scrubbed || argv[argv.indexOf("--hostname") + 1] !== "github.com") process.exit(7);
await Bun.write(${JSON.stringify(trace)}, (await Bun.file(${JSON.stringify(trace)}).text().catch(() => "")) + argv.at(-1) + "\\n");
if (argv[0] === "auth") {
  if (mode === "logged-out") process.exit(1);
  console.log("local-fixture-credential");
  process.exit(0);
}
const response = async (status, body, headers = "") => {
  await Bun.write(Bun.stdout, "HTTP/2.0 " + status + "\\r\\n" + headers + "\\r\\n" + JSON.stringify(body));
  process.exit(status === 200 ? 0 : 1);
};
if (mode === "404") await response(404, {});
if (mode === "limited") await response(429, {}, "Retry-After: 90\\r\\n");
const at = "2026-11-27T00:00:00Z";
const endpoint = argv.at(-1);
if (endpoint === "graphql") {
  if (mode === "hold") {
    while (await Bun.file(${JSON.stringify(modeFile)}).text() === "hold") await Bun.sleep(5);
  }
  const issue = argv.some(arg => arg.startsWith("query=") && arg.includes("issue(number:"));
  const requested = Number(argv.find(arg => arg.startsWith("number=")).slice(7));
  const row = { number: requested, title: "Fixture", body: "private preview fixture", state: "OPEN",
    author: { login: "fixture" }, createdAt: at, updatedAt: at };
  const item = mode === "absent" ? null : issue ? row : { ...row, isDraft: false, baseRefName: "main",
    headRefName: "feature", baseRefOid: "a".repeat(40), headRefOid: "b".repeat(40), additions: 0, deletions: 0, changedFiles: 0 };
  await response(200, { data: { repository: { nameWithOwner: "fixture/repo", [issue ? "issue" : "pullRequest"]: item } } });
}
if (endpoint.includes("/comments?")) {
  const page = Number(endpoint.split("page=").at(-1));
  const rows = Array.from({ length: page === 1 ? 25 : page === 2 ? 2 : 0 }, (_, index) => ({
    node_id: "comment-" + (page * 25 + index), body: "comment", user: { login: "fixture" }, created_at: at,
  }));
  await response(200, rows);
}
const checkPath = "/repos/fixture/repo/commits/${checkHead}";
const url = new URL(endpoint, "https://api.github.com/");
const size = Number(url.searchParams.get("per_page"));
const offset = (Number(url.searchParams.get("page")) - 1) * size;
if (url.pathname === checkPath + "/check-runs") {
  const rows = ${JSON.stringify(checkRuns)};
  if (mode === "invalid-checks") rows[0].name = "x".repeat(4097);
  await response(200, { total_count: rows.length, check_runs: rows.slice(offset, offset + size) });
}
if (url.pathname === checkPath + "/statuses" || url.pathname === checkPath + "/status") {
  const rows = ${JSON.stringify(commitStatuses)};
  const statuses = rows.slice(offset, offset + size);
  await response(200, url.pathname.endsWith("/statuses") ? statuses : { total_count: rows.length, statuses, state: "pending" });
}
await response(200, []);
`);
  chmodSync(file, 0o700);
  return {
    file,
    mode: (mode: string) => Bun.write(modeFile, mode),
    calls: () => Bun.file(trace).text().catch(() => ""),
  };
}

test("signed previews scope local gh, freeze pages, ignore conflicting replay, and return closed refusals", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const fake = await fakeCli(f);
    const repo = "fixture/repo";
    const { bosund, store } = await f.bosund({
      projects: projectFor(f, repo),
      github: { executable: fake.file, env: { HOME: f.dir, GH_CONFIG_DIR: f.dir, GH_TOKEN: "ignored", GH_HOST: "example.invalid" } },
    });
    const thread = await f.createThread();
    const request = command(thread, "issue", repo, 10);
    expect((await reply(f.client, { ...request, repo: "other/repo" })).body.reason).toBe("not_found");
    expect((await reply(f.client, { ...request, expiresAt: Date.now() - 1 })).body.reason).toBe("expired");
    expect(await fake.calls()).toBe("");

    const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list, true);
    await peer.connect();
    try {
      expect((await reply(peer, request)).body.reason).toBe("not_client");
      expect(await fake.calls()).toBe("");
      const found = await reply(f.client, request);
      expect(found.githubPreview).toMatchObject({ kind: "issue", summary: { body: "private preview fixture" } });
      expect(peer.inbox.some(entry => entry.t === "cmd")).toBe(false);
      expect(store.ledger(f.client.keys.device, found.id)?.result).not.toContain("private preview fixture");
      expect(f.client.bodies(thread).some(entry => JSON.stringify(entry).includes("private preview fixture"))).toBe(false);
      const preview = found.githubPreview!;
      const first = { ...request, op: "github.previewPage", section: "comments", snapshot: preview.snapshot, cursor: null } as const;
      const pageOne = (await reply(f.client, first)).githubPreview;
      if (!pageOne || !("items" in pageOne)) throw new Error("missing first page");
      expect(pageOne.items).toHaveLength(25);
      expect(pageOne.next).toBeTruthy();
      const second = { ...first, cursor: pageOne.next };
      const pageTwo = (await reply(f.client, second)).githubPreview;
      if (!pageTwo || !("items" in pageTwo)) throw new Error("missing second page");
      expect(pageTwo.items).toHaveLength(2);
      expect(pageTwo.fetchedAt).toBe(pageOne.fetchedAt);
      expect(pageTwo.next).toBeNull();
      expect((await reply(f.client, { ...second, number: 11 })).body.reason).toBe("stale");

      const sealed = store.ledger(f.client.keys.device, found.id)?.result;
      const resend = (body: GitHubPreviewRequest) => buildCommand({
        list: f.client.list, from: f.client.keys, to: f.machine.device, id: found.id, body,
      });
      await bosund.handleCommand({ ...resend(request) });
      await bosund.handleCommand({ ...resend({ ...request, number: 11 }) });
      expect(store.ledger(f.client.keys.device, found.id)?.result).toBe(sealed);
    } finally { peer.disconnect(); }

    await fake.mode("404");
    expect((await reply(f.client, request)).body.reason).toBe("github_no_access");
    await fake.mode("absent");
    expect((await reply(f.client, request)).body.reason).toBe("not_found");
    await fake.mode("logged-out");
    expect((await reply(f.client, request)).body.reason).toBe("gh_not_logged_in");
    await fake.mode("limited");
    const limited = await reply(f.client, request);
    expect(limited.body.reason).toBe("rate_limited");
    expect(limited.retryAt).toBeGreaterThan(Date.now());
    expect(isGitHubPreviewOp(request.op)).toBe(true);
  } finally { await f.cleanup(); }
}, 20_000);

test("a registration change during acquisition suppresses the private payload", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const fake = await fakeCli(f);
    const repo = "fixture/repo";
    const projects = projectFor(f, repo);
    const { store } = await f.bosund({ projects, github: { executable: fake.file, env: { HOME: f.dir } } });
    const thread = await f.createThread();
    await fake.mode("hold");
    const reading = reply(f.client, command(thread, "pr", repo, 10));
    await until(() => Bun.file(join(f.dir, "preview.calls")).size > 12);
    projects.relink("different/repo");
    await fake.mode("ok");
    const result = await reading;
    expect(result.body).toMatchObject({ outcome: "rejected", reason: "not_found" });
    expect(result.githubPreview).toBeUndefined();
    expect(store.readScope(f.client.keys.device, result.id)).toBeNull();
  } finally { await f.cleanup(); }
}, 20_000);

test("signed checks pin a successful capture and its cursors to the requested row version", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const fake = await fakeCli(f);
    const repo = "fixture/repo";
    await f.bosund({ projects: projectFor(f, repo), github: { executable: fake.file, env: { HOME: f.dir } } });
    const overview = command(await f.createThread(), "pr", repo, 42);
    const firstRequest = async () => {
      const data = (await reply(f.client, overview)).githubPreview;
      if (!data || !("summary" in data)) throw new Error("missing PR overview");
      return { ...overview, op: "github.previewPage", section: "checks", snapshot: data.snapshot, cursor: null } as const;
    };
    const checks = async (request: Parameters<typeof reply>[1]) => {
      const result = await reply(f.client, request);
      const page = result.githubPreview;
      if (!page || !("section" in page) || page.section !== "checks") throw new Error(`missing checks: ${result.body.reason}`);
      return page;
    };
    const calls = async () => (await fake.calls()).split("\n").filter(call => call.includes("/commits/"));
    const legacy = await firstRequest();
    const beforeInvalid = await fake.calls();
    expect((await reply(f.client, { ...legacy, section: "reviews", checkRowVersion: 2 })).body.reason).toBe("invalid");
    expect(await fake.calls()).toBe(beforeInvalid);
    await fake.mode("invalid-checks");
    expect((await reply(f.client, { ...legacy, checkRowVersion: 2 })).body.reason).toBe("unsupported_content");
    await fake.mode("ok");
    const beforeV1 = (await calls()).length;
    const oldPage = await checks(legacy);
    expect(oldPage.items).toHaveLength(25);
    expect(oldPage.items[0]).toEqual({
      id: "run:CR_kwDOFixture", name: "macOS build", status: "completed", conclusion: "success", at: Date.parse(checkEnd),
    });
    expect(parseGitHubPreview(oldPage)).toEqual(oldPage);
    if (!oldPage.next) throw new Error("missing legacy cursor");
    await fake.mode("limited");
    const beforeMismatch = await fake.calls();
    expect((await reply(f.client, { ...legacy, checkRowVersion: 2 })).body.reason).toBe("stale");
    expect((await reply(f.client, { ...legacy, checkRowVersion: 2, cursor: oldPage.next })).body.reason).toBe("stale");
    expect(await fake.calls()).toBe(beforeMismatch);
    await fake.mode("ok");
    const oldTail = await checks({ ...legacy, cursor: oldPage.next });
    expect(oldTail.items).toEqual([
      { id: "status:SC_current", name: "deploy/preview", status: "success", conclusion: "success", at: Date.parse(checkEnd) },
      { id: "status:SC_bad_time", name: "external/lint", status: "pending", conclusion: "pending", at: null },
    ]);
    const v1Calls = (await calls()).slice(beforeV1);
    expect(v1Calls).toHaveLength(3);

    const next = await firstRequest();
    const v2 = { ...next, checkRowVersion: 2 } as const;
    const beforeV2 = (await calls()).length;
    const rich = await checks(v2);
    expect(rich.items[0]).toEqual({
      ...oldPage.items[0]!, startedAt: Date.parse(checkStart), completedAt: Date.parse(checkEnd),
      workflow: "GitHub Actions", url: "https://github.com/fixture/repo/runs/1123",
    });
    expect(rich.items[1]).toMatchObject({ at: Date.parse(checkStart), startedAt: Date.parse(checkStart), completedAt: null,
      url: "https://github.com/fixture/repo/runs/1124" });
    expect(rich.items[2]).toEqual(oldPage.items[2]);
    expect(rich.items[3]).toMatchObject({ at: Date.parse(checkStart), startedAt: null, completedAt: Date.parse(checkStart), workflow: null, url: null });
    expect(rich.items[4]).toMatchObject({ at: null, startedAt: null, completedAt: null, workflow: null, url: null });
    expect(rich.items[5]).toEqual(oldPage.items[5]);
    expect(rich.items.slice(6, 7 + invalidRunLinks.length).map(item => item.url)).toEqual(Array(1 + invalidRunLinks.length).fill(null));
    expect(() => parseGitHubPreview(rich)).toThrow("Invalid GitHub preview");
    expect(await checks(v2)).toEqual(rich);
    if (!rich.next) throw new Error("missing v2 cursor");
    expect((await reply(f.client, next)).body.reason).toBe("stale");
    expect((await reply(f.client, { ...next, cursor: rich.next })).body.reason).toBe("stale");
    expect((await reply(f.client, { ...v2, cursor: oldPage.next })).body.reason).toBe("stale");
    const richTail = await checks({ ...v2, cursor: rich.next });
    expect(richTail.items).toEqual(oldTail.items);
    expect(richTail.fetchedAt).toBe(rich.fetchedAt);
    expect(richTail.next).toBeNull();
    expect(richTail.truncated).toBe(false);
    expect((await calls()).slice(beforeV2)).toEqual(v1Calls);
  } finally { await f.cleanup(); }
}, 20_000);
