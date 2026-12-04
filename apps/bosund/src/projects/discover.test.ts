import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverProjects, recentSessionDirs } from "./discover.ts";
import { makeRepo, writeSession } from "./testkit.ts";

const NOW = Date.UTC(2026, 10, 25, 12);
const HOUR = 60 * 60 * 1000;

let root: string;
let home: string;
let env: Record<string, string>;
/** The tests' own scratch tree lives in the system temp directory, so they turn the default
 * temp-directory filter off and test it with a root of their own. */
const base = { now: NOW, ignoreRoots: [] as string[] };

const claude = (dir: string, session: string, cwd: string | null, at: number, extra: unknown[] = []) =>
  writeSession(
    join(home, ".claude", "projects", dir, `${session}.jsonl`),
    [{ type: "summary", sessionId: session }, ...extra, { type: "user", cwd, sessionId: session, message: { content: "private prompt" } }],
    at,
  );

const codex = (day: string, session: string, cwd: string, at: number) =>
  writeSession(
    join(home, ".codex", "sessions", day, `rollout-${session}.jsonl`),
    [{ type: "session_meta", payload: { id: session, cwd, git: null } }, { type: "response_item", payload: { content: "private" } }],
    at,
  );

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "bosun-discover-")));
  home = join(root, "home");
  mkdirSync(home, { recursive: true });
  env = { HOME: home, BOSUN_HOME: join(home, ".bosun"), PATH: process.env.PATH ?? "" };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("finds working directories of Claude and Codex sessions, newest first", async () => {
  const pay = join(home, "work", "pay-gateway");
  const berth = join(home, "project", "berth");
  claude("-work-pay-gateway", "s1", pay, NOW - 2 * HOUR);
  claude("-work-pay-gateway", "s2", pay, NOW - 1 * HOUR);
  codex("2026/11/25", "c1", berth, NOW - 3 * HOUR);
  expect(await recentSessionDirs({ ...base, env })).toEqual([
    { path: pay, runtime: "claude", lastUsedAt: NOW - HOUR },
    { path: berth, runtime: "codex", lastUsedAt: NOW - 3 * HOUR },
  ]);
});

test("skips old sessions, records without cwd and ignored roots", async () => {
  const scratch = join(root, "scratch", "t3-thread");
  claude("-old", "s1", join(home, "old"), NOW - 40 * 24 * HOUR);
  claude("-none", "s2", null, NOW - HOUR);
  claude("-scratch", "s3", scratch, NOW - HOUR);
  expect(await recentSessionDirs({ ...base, env, ignoreRoots: [join(root, "scratch")] })).toEqual([]);
});

test("reads only the head of a session file", async () => {
  const pay = join(home, "work", "pay-gateway");
  const filler = Array.from({ length: 50 }, (_, i) => ({ type: "progress", n: i, pad: "x".repeat(100) }));
  claude("-big", "s1", pay, NOW - HOUR, filler);
  expect(await recentSessionDirs({ ...base, env, headBytes: 1024 })).toEqual([]);
  expect(await recentSessionDirs({ ...base, env })).toHaveLength(1);
});

test("caps the number of files read per runtime", async () => {
  for (let i = 0; i < 5; i++) claude(`-p${i}`, `s${i}`, join(home, `p${i}`), NOW - i * HOUR);
  const dirs = await recentSessionDirs({ ...base, env, maxFiles: 2 });
  expect(dirs.map((d) => d.path)).toEqual([join(home, "p0"), join(home, "p1")]);
});

test("missing runtime directories give no suggestions", async () => {
  expect(await recentSessionDirs({ ...base, env })).toEqual([]);
  expect(await discoverProjects({ ...base, env })).toEqual([]);
});

test("honours CLAUDE_CONFIG_DIR and CODEX_HOME", async () => {
  const pay = join(home, "work", "pay-gateway");
  writeSession(join(root, "alt-claude", "projects", "-x", "s.jsonl"), [{ cwd: pay }], NOW - HOUR);
  writeSession(join(root, "alt-codex", "sessions", "2026", "rollout-c.jsonl"), [{ type: "session_meta", payload: { cwd: pay } }], NOW - 2 * HOUR);
  const dirs = await recentSessionDirs({ ...base, env: { ...env, CLAUDE_CONFIG_DIR: join(root, "alt-claude"), CODEX_HOME: join(root, "alt-codex") } });
  expect(dirs.map((d) => d.runtime)).toEqual(["claude", "codex"]);
});

test("suggestions fold subdirectories into their repository and merge runtimes", async () => {
  const berth = join(home, "project", "berth");
  await makeRepo(berth, "git@github.com:acme/app.git");
  mkdirSync(join(berth, "apps", "api"), { recursive: true });
  const notes = join(home, "notes");
  mkdirSync(notes);
  claude("-berth", "s1", join(berth, "apps", "api"), NOW - HOUR);
  codex("2026/11/25", "c1", berth, NOW - 2 * HOUR);
  claude("-notes", "s2", notes, NOW - 3 * HOUR);
  // Gone since the session: not suggested.
  claude("-gone", "s3", join(home, "gone"), NOW - 30 * 60 * 1000);
  // The home directory itself is too broad to be a project.
  claude("-home", "s4", home, NOW - 10 * 60 * 1000);

  expect(await discoverProjects({ ...base, env })).toEqual([
    { path: berth, name: "berth", remote: "github.com/acme/app", branch: "main", lastUsedAt: NOW - HOUR, runtimes: ["claude", "codex"] },
    { path: notes, name: "notes", remote: null, branch: null, lastUsedAt: NOW - 3 * HOUR, runtimes: ["claude"] },
  ]);
  expect((await discoverProjects({ ...base, env, exclude: [berth] })).map((c) => c.path)).toEqual([notes]);
});

test("ignores temporary directories by default", async () => {
  const tmpProject = join(root, "work");
  mkdirSync(tmpProject);
  claude("-tmp", "s1", tmpProject, NOW - HOUR);
  // `root` sits in the system temp directory, which the default filter drops.
  expect(await recentSessionDirs({ now: NOW, env })).toEqual([]);
});

test("resolves a history alias before filtering its physical directory", async () => {
  const ignored = join(home, "hidden");
  const alias = join(home, "alias");
  mkdirSync(ignored);
  symlinkSync(ignored, alias);
  codex("2026/11/25", "alias", alias, NOW);
  const options = { ...base, env, ignoreRoots: [ignored] };
  expect(await recentSessionDirs(options)).toEqual([]);
  expect(await discoverProjects(options)).toEqual([]);
});

test("deferred and timed-out Git audits do not make fake non-Git candidates or stop other roots", async () => {
  const deferred = join(home, "deferred");
  const blocked = join(home, "blocked");
  const readable = join(home, "readable");
  mkdirSync(deferred);
  mkdirSync(blocked);
  mkdirSync(readable);
  codex("2026/11/25", "deferred", deferred, NOW);
  codex("2026/11/25", "blocked", blocked, NOW);
  codex("2026/11/25", "readable", readable, NOW - HOUR);
  const results = await discoverProjects({ ...base, env, async run(_, options) {
    if (options?.background?.root === deferred) return { deferred: true, exitCode: null, stdout: "", stderr: "", timedOut: false };
    if (options?.background?.root === blocked) return { exitCode: null, stdout: "", stderr: "", timedOut: true };
    return { exitCode: 1, stdout: "", stderr: "", timedOut: false };
  } });
  expect(results.map(candidate => candidate.path)).toEqual([readable]);
});

test("linked Git worktrees never become project candidates", async () => {
  const checkout = join(home, "checkout");
  const linked = join(home, ".t3", "worktrees", "agent-checkout");
  await makeRepo(checkout, null);
  for (const args of [
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-qm", "Initial"],
    ["worktree", "add", "--detach", "--", linked],
  ]) {
    expect(Bun.spawnSync(["git", "-C", checkout, ...args], { stderr: "pipe" }).exitCode).toBe(0);
  }
  claude("-agent", "first", linked, NOW);
  expect(await discoverProjects({ ...base, env, requireGit: true })).toEqual([]);
  codex("2026/11/25", "primary", checkout, NOW - HOUR);
  expect((await discoverProjects({ ...base, env, requireGit: true })).map(project => project.path)).toEqual([checkout]);
});
