import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  accountSigner, addEntry, buildCommand, createAccount, createDevice, DeviceList, genesisEntry, joinRequest, revokeEntry,
} from "@bosun/identity";
import { resolveGhExecutable } from "./github.ts";
import { PrSync } from "./index.ts";

const minute = 60_000;
const repo = "example/pay";
const branch = "codex/bug#123";
const head = "a".repeat(40);
const commit = "b".repeat(40);
const nowAtStart = Date.UTC(2026, 0, 1);
const openPr = {
  number: 88, title: "Fix callback", url: `https://github.com/${repo}/pull/88`,
  state: "OPEN", isDraft: false, headRefName: branch, headRefOid: head, baseRefName: "main",
  isCrossRepository: false, mergeStateStatus: "CLEAN", reviewDecision: "APPROVED",
  latestReviews: [{ author: { login: "reviewer" }, state: "APPROVED", submittedAt: null }],
  statusCheckRollup: [
    { name: "unit", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://example.com/unit" },
    { context: "lint", state: "PENDING" },
    { name: "build", status: "IN_PROGRESS", conclusion: "" },
  ],
};
type Failure = {
  status?: number;
  exitCode?: number;
  diagnostic: string;
  headers?: Record<string, string>;
};
type Fixture = {
  open?: { repo: string; number: number }[];
  closed?: { repo: string; number: number }[];
  pr?: unknown;
  unavailable?: boolean;
  rejectMerge?: boolean;
  listError?: Failure;
  viewError?: Failure;
  mergeError?: Failure;
  badMergeOutput?: boolean;
  graphReset?: number;
  holdView?: boolean;
};
type Call = { argv: string[]; auth: string; env: string[]; host: string; path: string };

let dir: string;
let now: number;
let settingsToken: string | undefined;
let env: Record<string, string | undefined>;
let watcher: PrSync;
let devices: DeviceList;
let account: ReturnType<typeof createAccount>["keys"];
let client: ReturnType<typeof createDevice>;
let machine: ReturnType<typeof createDevice>;

const link = { repo, number: 88 };
const writeFixture = (fixture: Fixture) => Bun.write(join(dir, "fixture.json"), JSON.stringify(fixture));
const calls = async (): Promise<Call[]> =>
  (await Bun.file(join(dir, "calls.jsonl")).text()).trim().split("\n").map((line) => JSON.parse(line));

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "bosun-gh-"));
  const executable = join(dir, "gh");
  await Bun.write(executable, `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { join } from "node:path";
const dir = import.meta.dir;
const argv = process.argv.slice(2);
const auth = process.env.GH_TOKEN === "fake-setting" ? "setting" :
  process.env.GH_TOKEN === "fake-env" ? "env" :
  !process.env.GH_TOKEN && !process.env.GITHUB_TOKEN ? "local" : "other";
const keys = Object.keys(process.env);
const host = process.env.GH_HOST;
const path = process.env.PATH;
appendFileSync(join(dir, "calls.jsonl"), JSON.stringify({ argv, auth, env: keys, host, path }) + "\\n");
const fixture = await Bun.file(join(dir, "fixture.json")).json();
function failure(error) {
  if (!error) return;
  if (error.status && argv.includes("--include")) {
    const headers = Object.entries(error.headers ?? {}).map(([key, value]) => key + ": " + value);
    console.log(["HTTP/2.0 " + error.status, ...headers, "", "{}"].join("\\r\\n"));
  }
  console.error(error.diagnostic);
  process.exit(error.exitCode ?? 1);
}
function success(value) {
  if (argv.includes("--include")) console.log("HTTP/2.0 200 OK\\r\\nX-Fixture: yes\\r\\n\\r\\n" + JSON.stringify(value));
  else console.log(JSON.stringify(value));
}
if (fixture.unavailable) {
  console.error("private fixture error");
  process.exit(1);
}
if (argv.at(-1) === "rate_limit") {
  success({ resources: { graphql: { remaining: 0, reset: fixture.graphReset } } });
} else if (argv.at(-1) === "graphql") {
  failure(fixture.viewError);
  if (fixture.holdView) {
    await Bun.write(join(dir, "view-entered"), "");
    while (!await Bun.file(join(dir, "view-release")).exists()) await Bun.sleep(5);
  }
  const pr = fixture.pr;
  success({ data: { repository: { pullRequest: pr && {
    ...pr,
    latestReviews: { nodes: pr.latestReviews },
    commits: { nodes: [{ commit: { oid: pr.checkHead ?? pr.headRefOid, statusCheckRollup: { contexts: { nodes: pr.statusCheckRollup } } } }] },
  } } } });
} else if (argv.includes("state=open") || argv.includes("state=closed")) {
  failure(fixture.listError);
  success((argv.includes("state=open") ? fixture.open : fixture.closed) ?? []);
} else if (argv.at(-1) === "repos/example/pay/pulls/88/merge" && argv.includes("PUT") &&
         argv.includes("merge_method=squash") && argv.includes("sha=${head}")) {
  failure(fixture.mergeError);
  if (fixture.rejectMerge) process.exit(1);
  if (fixture.badMergeOutput) console.log("not JSON");
  else success({ merged: true, sha: "${commit}" });
} else process.exit(2);
`);
  await chmod(executable, 0o700);

  now = nowAtStart;
  settingsToken = "fake-setting";
  env = {
    HOME: dir,
    PATH: `${dir}:/usr/bin:/bin`,
    GH_HOST: "untrusted.example",
    GH_TOKEN: "fake-env",
    GH_CONFIG_DIR: dir,
    GITHUB_TOKEN: "ignored",
    OPENAI_API_KEY: "fixture-key",
    GH_DEBUG: "api",
    DYLD_INSERT_LIBRARIES: "fixture-library",
  };
  account = createAccount().keys;
  client = createDevice("client");
  machine = createDevice("machine");
  devices = new DeviceList(account.account);
  devices.append(genesisEntry(account, joinRequest(client, account.account), now));
  devices.append(addEntry(devices, accountSigner(account), joinRequest(machine, account.account), now));
  watcher = makeWatcher(executable);
  await writeFixture({ open: [link], pr: openPr });
});

afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

function makeWatcher(executable: string): PrSync {
  return new PrSync({ thread: "t-pay", repo, branch, machine, devices, now: () => now, github: {
    executable, env, token: () => settingsToken,
  } });
}

function signed(overrides: Record<string, unknown> = {}, from = client) {
  return buildCommand({
    list: devices, from, to: machine.device, id: "confirm", body: { ...watcher.mergeTarget()!, ...overrides },
  });
}

test("detects the branch PR, reads checks and reviews, and keeps credentials out of argv", async () => {
  await watcher.poll();
  expect(watcher.snapshot()).toMatchObject({
    number: 88, headSha: head, reviewDecision: "APPROVED", baseBranch: "main",
    checks: [
      { name: "unit", state: "SUCCESS" },
      { name: "lint", state: "PENDING" },
      { name: "build", state: "IN_PROGRESS" },
    ],
    reviews: [{ author: "reviewer", state: "APPROVED" }],
  });
  const initial = await calls();
  expect(initial).toHaveLength(2);
  expect(initial[0]!.argv).toContain(`head=example:${branch}`);
  expect(initial[1]!.argv).toContain("number=88");
  expect(initial[1]!.argv.slice(-2)).toEqual(["--", "graphql"]);
  expect(initial.every((call) => call.auth === "setting")).toBe(true);
  expect(initial[0]!.env).toContain("GH_CONFIG_DIR");
  expect(initial[0]!.env).not.toContain("OPENAI_API_KEY");
  expect(initial[0]!.env).not.toContain("GITHUB_TOKEN");
  expect(initial[0]!.env).not.toContain("GH_DEBUG");
  expect(initial[0]!.env).not.toContain("DYLD_INSERT_LIBRARIES");
  expect(initial[0]!.host).toBe("github.com");
  expect(initial[0]!.path.split(":")).not.toContain(dir);
  settingsToken = undefined;
  now += minute;
  await watcher.poll();
  expect((await calls()).at(-1)?.auth).toBe("env");
  delete env.GH_TOKEN;
  now += minute;
  await watcher.poll();
  const allCalls = await calls();
  expect(allCalls.at(-1)?.auth).toBe("local");
  expect(JSON.stringify(allCalls)).not.toContain("fake-setting");
  expect(JSON.stringify(allCalls)).not.toContain("fake-env");
});

test("shares concurrent polls, slows on idle, backs off on failure and resets on change", async () => {
  const initial = watcher.poll();
  expect(watcher.poll()).toBe(initial);
  await initial;
  expect(watcher.nextPollAt()).toBe(now + minute);
  now += 30 * minute;
  await watcher.poll();
  expect(watcher.nextPollAt()).toBe(now + 5 * minute);
  await writeFixture({ unavailable: true });
  now += 5 * minute;
  await watcher.poll();
  expect(watcher.nextPollAt()).toBe(now + minute);
  now += minute;
  await watcher.poll();
  expect(watcher.nextPollAt()).toBe(now + 2 * minute);
  expect(watcher.snapshot()?.title).toBe(openPr.title);
  const beforePush = await calls();
  watcher.onBranchPush();
  await watcher.poll();
  expect(watcher.nextPollAt()).toBe(now + 2 * minute);
  expect(await calls()).toEqual(beforePush);
  await writeFixture({ open: [link], pr: { ...openPr, title: "Updated" } });
  now += 2 * minute;
  await watcher.poll();
  expect(watcher.snapshot()?.title).toBe("Updated");
  expect(watcher.nextPollAt()).toBe(now + minute);
});

test("retains the last verified snapshot when check statuses are for a different commit", async () => {
  await watcher.poll();
  const verified = watcher.snapshot();
  await writeFixture({ open: [link], pr: { ...openPr, headRefOid: commit, checkHead: head } });
  now += minute;
  await watcher.poll();
  expect(watcher.snapshot()).toEqual(verified);
  expect(watcher.syncError()).toBe("invalid_response");
});

test("does not track an ambiguous or fork PR and stops 24 hours after closing", async () => {
  await writeFixture({ open: [link, { ...link, number: 89 }] });
  await watcher.poll();
  expect(watcher.snapshot()).toBeNull();
  expect((await calls()).some((call) => call.argv.at(-1) === "graphql")).toBe(false);
  await writeFixture({ open: [{ repo: "example/fork", number: 90 }] });
  now += minute;
  await watcher.poll();
  expect(watcher.snapshot()).toBeNull();
  await writeFixture({ closed: [link], pr: { ...openPr, state: "MERGED", closedAt: new Date(now).toISOString() } });
  now += minute;
  await watcher.poll();
  expect(watcher.snapshot()?.state).toBe("MERGED");
  expect(watcher.mergeTarget()).toBeNull();
  const beforeExpiry = await calls();
  now += 1440 * minute;
  await watcher.poll();
  expect(watcher.nextPollAt()).toBeNull();
  expect(await calls()).toEqual(beforeExpiry);
  await writeFixture({ open: [link], pr: openPr });
  watcher.onBranchPush();
  await watcher.poll();
  expect(watcher.snapshot()?.state).toBe("OPEN");
});

test("rejects unsigned, machine-signed, revoked, wrong-method and mismatched commands", async () => {
  await watcher.poll();
  expect(await watcher.merge(watcher.mergeTarget())).toEqual({ status: "unauthorized" });
  expect(await watcher.merge(signed({}, machine))).toEqual({ status: "unauthorized" });
  expect(await watcher.merge(signed({ method: "rebase" }))).toEqual({ status: "unauthorized" });
  for (const overrides of [{ repo: "example/other" }, { number: 89 }, { thread: "other" },
    { expectedHeadSha: commit }, { challenge: "old" }]) {
    expect(await watcher.merge(signed(overrides))).toEqual({ status: "stale" });
  }
  const viewer = createDevice("client");
  devices.append(addEntry(devices, accountSigner(account), joinRequest(viewer, account.account), now));
  const approval = signed({}, viewer);
  devices.append(revokeEntry(devices, accountSigner(account), viewer.device, now));
  expect(await watcher.merge(approval)).toEqual({ status: "unauthorized" });
  expect(await calls()).toHaveLength(2);
});

test("a remote head change invalidates the confirmation before mutation", async () => {
  await watcher.poll();
  const approval = signed();
  await writeFixture({ open: [link], pr: { ...openPr, headRefOid: commit } });
  expect(await watcher.merge(approval)).toEqual({ status: "stale" });
  expect((await calls()).some((call) => call.argv.includes("PUT"))).toBe(false);
});

test("a stale check connection does not change SHA-bound squash revalidation", async () => {
  await watcher.poll();
  const approval = signed();
  await writeFixture({ open: [link], pr: { ...openPr, checkHead: commit } });
  expect(await watcher.merge(approval)).toEqual({ status: "merged", commit });
  expect((await calls()).filter((call) => call.argv.includes("PUT")).map(({ argv }) => argv)).toEqual([
    expect.arrayContaining([`sha=${head}`, "repos/example/pay/pulls/88/merge"]),
  ]);
});

test("one client confirmation only dispatches one SHA-guarded squash", async () => {
  await watcher.poll();
  const approval = signed();
  const merging = watcher.merge(approval);
  expect(await watcher.merge(approval)).toEqual({ status: "busy" });
  expect(await merging).toEqual({ status: "merged", commit });
  expect(await watcher.merge(approval)).toEqual({ status: "stale" });
  const mutations = (await calls()).filter((call) => call.argv.includes("PUT"));
  expect(mutations).toHaveLength(1);
  expect(mutations[0]!.argv.slice(-2)).toEqual(["--", "repos/example/pay/pulls/88/merge"]);
  expect(mutations[0]!.argv).toContain(`sha=${head}`);
  expect(mutations[0]!.argv).toContain("merge_method=squash");
});

test("an ambiguous mutation response is never retried with the same approval", async () => {
  await watcher.poll();
  await writeFixture({ open: [link], pr: openPr, rejectMerge: true });
  const approval = signed();
  expect(await watcher.merge(approval)).toEqual({ status: "indeterminate" });
  expect(await watcher.merge(approval)).toEqual({ status: "stale" });
  expect((await calls()).filter((call) => call.argv.includes("PUT"))).toHaveLength(1);
});


test("rejects relative and missing executables and ignores gh earlier on PATH", async () => {
  expect(() => makeWatcher("./gh")).toThrow("absolute path");
  expect(() => makeWatcher("gh")).toThrow("absolute path");
  expect(resolveGhExecutable(env)).not.toBe(join(dir, "gh"));
  watcher = makeWatcher(join(dir, "missing"));
  await watcher.poll();
  expect(watcher.syncError()).toBe("not_installed");
  expect(watcher.snapshot()).toBeNull();
  expect(await Bun.file(join(dir, "calls.jsonl")).exists()).toBe(false);
});

test.skipIf(!existsSync("/opt/homebrew/bin/gh"))("finds Homebrew gh with a launchd-style PATH", () => {
  expect(resolveGhExecutable({ HOME: dir, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" })).toBe("/opt/homebrew/bin/gh");
  expect(resolveGhExecutable(env)).toBe("/opt/homebrew/bin/gh");
});

test.each([
  [409, "Head branch was modified", "stale"],
  [405, "Pull Request is not mergeable", "conflict"],
  [405, 'Required status check "test" is expected', "checks_required"],
  [405, "Merging is disabled for this repository", "refused"],
  [401, "Bad credentials", "auth"],
  [403, "Resource not accessible by personal access token", "auth"],
  [404, "Not Found", "not_found"],
  [503, "Service Unavailable", "indeterminate"],
] as const)("maps an HTTP %i merge response (%s) to %s", async (status, diagnostic, outcome) => {
  await watcher.poll();
  await writeFixture({ open: [link], pr: openPr, mergeError: { status, diagnostic: `gh: ${diagnostic} (HTTP ${status})` } });
  expect(await watcher.merge(signed())).toEqual({ status: outcome });
});

test("does not report a malformed success response as a completed merge", async () => {
  await watcher.poll();
  await writeFixture({ open: [link], pr: openPr, badMergeOutput: true });
  expect(await watcher.merge(signed())).toEqual({ status: "indeterminate" });
});

test("reports login failure, preserves cached PRs and clears the error after recovery", async () => {
  await watcher.poll();
  now += minute;
  await writeFixture({ listError: { exitCode: 4, diagnostic: "To get started with GitHub CLI, please run: gh auth login" } });
  await watcher.poll();
  expect(watcher.syncError()).toBe("auth_required");
  expect(watcher.snapshot()?.number).toBe(88);
  now += minute;
  await writeFixture({});
  await watcher.poll();
  expect(watcher.syncError()).toBeNull();
  expect(watcher.snapshot()).toBeNull();
});

test.each([
  [403, "API rate limit exceeded", { "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": String(nowAtStart / 1000 + 420) }],
  [429, "Too many requests", { "Retry-After": "420", "X-RateLimit-Remaining": "10" }],
  [429, "Too many requests", { "Retry-After": new Date(nowAtStart + 7 * minute).toUTCString() }],
] as const)("honors HTTP %i rate-limit headers even after a push", async (status, diagnostic, headers) => {
  await writeFixture({ listError: { status, diagnostic, headers } });
  await watcher.poll();
  expect(watcher.syncError()).toBe("rate_limited");
  expect(watcher.nextPollAt()).toBe(nowAtStart + 7 * minute);
  now += 6 * minute;
  watcher.onBranchPush();
  await watcher.poll();
  expect(await calls()).toHaveLength(1);
  now += minute;
  await writeFixture({ open: [link], pr: openPr });
  await watcher.poll();
  expect(watcher.syncError()).toBeNull();
  expect(watcher.snapshot()?.number).toBe(88);
});

test("uses the GraphQL quota reset when the primary rate error has no timing headers", async () => {
  await writeFixture({ open: [link], viewError: { diagnostic: "GraphQL: API rate limit exceeded" },
    graphReset: nowAtStart / 1000 + 3_600 });
  await watcher.poll();
  expect(watcher.syncError()).toBe("rate_limited");
  expect(watcher.nextPollAt()).toBe(nowAtStart + 60 * minute);
  expect((await calls()).at(-1)?.argv.at(-1)).toBe("rate_limit");
});

test("honors retry headers on a GraphQL error returned with HTTP 200", async () => {
  await writeFixture({ open: [link], viewError: { status: 200, diagnostic: "gh: You have exceeded a secondary rate limit",
    headers: { "Retry-After": "240" } } });
  await watcher.poll();
  expect(watcher.syncError()).toBe("rate_limited");
  expect(watcher.nextPollAt()).toBe(now + 4 * minute);
  expect((await calls()).at(-1)?.argv.at(-1)).toBe("graphql");
});

test("backs off after repeated rate limits with no timing headers", async () => {
  await writeFixture({ listError: { status: 429, diagnostic: "secondary rate limit" } });
  await watcher.poll();
  expect(watcher.nextPollAt()).toBe(now + minute);
  now += minute;
  await watcher.poll();
  expect(watcher.nextPollAt()).toBe(now + 2 * minute);
});

test("a merge rate-limit refusal delays the next poll and subsequent merge work", async () => {
  await watcher.poll();
  await writeFixture({ open: [link], pr: openPr, mergeError: {
    status: 403, diagnostic: "secondary rate limit", headers: { "Retry-After": "120" },
  } });
  expect(await watcher.merge(signed())).toEqual({ status: "rate_limited" });
  expect(watcher.nextPollAt()).toBe(now + 2 * minute);
  const original = await calls();
  await watcher.poll();
  expect(await watcher.merge(signed())).toEqual({ status: "rate_limited" });
  expect(await calls()).toEqual(original);
});

test("keeps polling an empty branch, slows after 30 minutes, and detects a PR without a push", async () => {
  await writeFixture({});
  for (let n = 0; n <= 30; n++) {
    expect(watcher.nextPollAt()).toBe(now);
    await watcher.poll();
    expect(watcher.snapshot()).toBeNull();
    const interval = n === 30 ? 5 * minute : minute;
    expect(watcher.nextPollAt()).toBe(now + interval);
    now += interval;
  }
  expect(watcher.syncError()).toBeNull();
  await writeFixture({ open: [link], pr: openPr });
  await watcher.poll();
  expect(watcher.snapshot()?.number).toBe(88);
  expect(watcher.nextPollAt()).toBe(now + minute);
});

test("a push supersedes an in-flight discovery result and preserves failure backoff", async () => {
  await watcher.poll();
  now += minute;
  await writeFixture({ open: [link], pr: { ...openPr, title: "Superseded" }, holdView: true });
  const reading = watcher.poll();
  const entered = Bun.file(join(dir, "view-entered"));
  try {
    for (let i = 0; i < 200 && !await entered.exists(); i++) await Bun.sleep(5);
    expect(await entered.exists()).toBeTrue();
    watcher.onBranchPush();
  } finally {
    await Bun.write(join(dir, "view-release"), "");
    await reading;
  }
  expect(watcher.snapshot()?.title).toBe(openPr.title);
  expect(watcher.nextPollAt()).toBe(now);

  await writeFixture({ listError: { diagnostic: "temporary discovery error" } });
  await watcher.poll();
  const failedCalls = await calls();
  watcher.onBranchPush();
  expect(watcher.nextPollAt()).toBe(now + minute);
  await watcher.poll();
  expect(await calls()).toEqual(failedCalls);
});
