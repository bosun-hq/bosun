import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runArgv } from "../exec.ts";
import { terminalDirectory, verifyTerminalDirectory } from "../terminal/cwd.ts";
import { FileProjectRegistry, projectsFile } from "./registry.ts";
import { makeRepo, writeSession } from "./testkit.ts";

let root: string;
let home: string;
let file: string;
let env: Record<string, string>;
let clock: number;
const now = () => clock;

const open = async () => new FileProjectRegistry(file, { env, now });

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "bosun-registry-")));
  home = join(root, "home");
  mkdirSync(join(home, "work", "pay-gateway"), { recursive: true });
  env = { HOME: home, BOSUN_HOME: join(home, ".bosun"), PATH: process.env.PATH ?? "" };
  file = projectsFile(join(home, ".bosun"));
  clock = 1_000;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("adds a git project with its remote and branch, and persists it 0600", async () => {
  const berth = join(home, "project", "berth");
  await makeRepo(berth, "https://github.com/acme/app.git", "main");
  const reg = await open();
  const added = await reg.add(berth);
  expect(added).toMatchObject({ ok: true, created: true, project: { path: berth, name: "berth", remote: "github.com/acme/app", branch: "main", addedAt: 1_000, lastUsedAt: null, source: "manual" } });
  if (!added.ok) throw new Error("unreachable");
  expect(added.project.id).toBe("prj_berth");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(statSync(join(home, ".bosun")).mode & 0o777).toBe(0o700);
  const again = await open();
  expect(again.list()).toEqual([added.project]);
});

test("adding the same directory twice keeps one registration", async () => {
  const reg = await open();
  const first = await reg.add(join(home, "work", "pay-gateway"), { name: "Pay" });
  const second = await reg.add("~/work/../work/pay-gateway");
  expect(second).toMatchObject({ ok: true, created: false });
  if (!first.ok || !second.ok) throw new Error("unreachable");
  expect(second.project.id).toBe(first.project.id);
  expect(second.project.name).toBe("Pay");
  expect(reg.list()).toHaveLength(1);
});

test("refuses invalid paths and names without writing", async () => {
  const reg = await open();
  expect(await reg.add("work/pay-gateway")).toMatchObject({ ok: false, reason: "not_absolute" });
  expect(await reg.add(join(home, "nope"))).toMatchObject({ ok: false, reason: "not_found" });
  expect(await reg.add(home)).toMatchObject({ ok: false, reason: "too_broad" });
  expect(await reg.add(join(home, "work", "pay-gateway"), { name: "  " })).toMatchObject({ ok: false, reason: "invalid_name" });
  expect(reg.list()).toEqual([]);
  expect(await Bun.file(file).exists()).toBe(false);
  // The CLI resolves a relative path against its working directory.
  expect(await reg.add("pay-gateway", { cwd: join(home, "work") })).toMatchObject({ ok: true, project: { path: join(home, "work", "pay-gateway") } });
});

test("lists by last use, then by name; touch, rename and remove", async () => {
  for (const n of ["alpha", "beta", "gamma"]) mkdirSync(join(home, n));
  const reg = await open();
  const ids: Record<string, string> = {};
  for (const n of ["gamma", "alpha", "beta"]) {
    const r = await reg.add(join(home, n));
    if (!r.ok) throw new Error(r.detail);
    ids[n] = r.project.id;
  }
  expect(reg.list().map((p) => p.name)).toEqual(["alpha", "beta", "gamma"]);
  await reg.touch(ids.gamma!, 5_000);
  await reg.touch(ids.beta!, 6_000);
  expect(reg.list().map((p) => p.name)).toEqual(["beta", "gamma", "alpha"]);
  expect(await reg.rename(ids.alpha!, "Alpha · docs")).toMatchObject({ name: "Alpha · docs" });
  expect(await reg.rename(ids.alpha!, "\u0007")).toBeNull();
  expect(await reg.remove(ids.beta!)).toBe(true);
  expect(await reg.remove(ids.beta!)).toBe(false);
  expect((await open()).list().map((p) => p.name)).toEqual(["gamma", "Alpha · docs"]);
});

test("refresh reads the branch again; problems lists projects that moved", async () => {
  const repo = join(home, "repo");
  await makeRepo(repo, null, "main");
  const reg = await open();
  const r = await reg.add(repo);
  if (!r.ok) throw new Error(r.detail);
  await runArgv(["git", "-C", repo, "checkout", "-q", "-b", "feature"]);
  expect(await reg.refresh(r.project.id)).toMatchObject({ branch: "feature" });
  expect(reg.problems()).toEqual([]);
  rmSync(repo, { recursive: true });
  expect(reg.problems()).toEqual([{ id: r.project.id, reason: "not_found" }]);
});

test("concurrent updates from two instances preserve both changes", async () => {
  const first = await open();
  const second = await open();
  const { ok } = await first.add(join(home, "work", "pay-gateway"));
  expect(ok).toBe(true);
  await Promise.all([first.rename("prj_pay-gateway", "Payments"), second.touch("prj_pay-gateway", 5_000)]);
  expect(first.get("prj_pay-gateway")).toMatchObject({ name: "Payments", lastUsedAt: 5_000 });
});

test("independent processes preserve concurrent registrations and allocate distinct ids", async () => {
  const moduleUrl = new URL("./registry.ts", import.meta.url).href;
  const workers = Array.from({ length: 6 }, (_, i) => {
    const dir = join(home, "work", String(i), "same-name");
    mkdirSync(dir, { recursive: true });
    return Bun.spawn([process.execPath, "-e", `
      import { FileProjectRegistry } from ${JSON.stringify(moduleUrl)};
      const [file, dir] = Bun.argv.slice(1);
      const registry = new FileProjectRegistry(file);
      if (!(await registry.add(dir)).ok) process.exit(1);
    `, "--", file, dir], { env: { ...process.env, ...env }, stdout: "ignore", stderr: "pipe" });
  });
  const outcomes = await Promise.all(workers.map(async (worker) => ({
    code: await worker.exited,
    stderr: await new Response(worker.stderr).text(),
  })));
  expect(outcomes).toEqual(workers.map(() => ({ code: 0, stderr: "" })));
  const stored = (await open()).list();
  expect(stored).toHaveLength(6);
  expect(new Set(stored.map((project) => project.id)).size).toBe(6);
});

test("an in-flight refresh cannot rewrite an ID retired while reading git metadata", async () => {
  const old = join(home, "work", "old");
  const next = join(home, "work", "next");
  await makeRepo(old, "git@github.com:example/old.git", "old-branch");
  await makeRepo(next, "git@github.com:example/next.git", "next-branch");
  const writer = await open();
  await writer.add(old, { id: "prj_shared" });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const reader = new FileProjectRegistry(file, { env, now, run: async (argv, options) => {
    started.resolve();
    await release.promise;
    return runArgv(argv, options);
  } });
  const refreshing = reader.refresh("prj_shared");
  await started.promise;
  try {
    expect(await writer.remove("prj_shared")).toBe(true);
    expect(await writer.add(next, { id: "prj_shared" })).toMatchObject({ ok: false, reason: "invalid_id" });
    expect(reader.resolve("prj_shared")).toBeUndefined();
  } finally {
    release.resolve();
  }
  expect(await refreshing).toBeNull();
  expect(reader.get("prj_shared")).toBeNull();
});

test("does not register a directory that disappears during git discovery", async () => {
  const path = join(home, "work", "pay-gateway");
  const reg = new FileProjectRegistry(file, { env, run: async () => {
    rmSync(path, { recursive: true });
    return { exitCode: 1, stdout: "", stderr: "", timedOut: false };
  } });
  expect(await reg.add(path)).toMatchObject({ ok: false, reason: "not_found" });
  expect(reg.list()).toEqual([]);
});

test("candidate registration checks authority after asynchronous git discovery", async () => {
  const path = join(home, "work", "candidate");
  await makeRepo(path, "git@github.com:example/candidate.git", "main");
  let allowed = true;
  const registry = new FileProjectRegistry(file, { env, run: async (argv, options) => {
    allowed = false;
    return runArgv(argv, options);
  } });
  await expect(registry.addCandidate(path, () => {
    if (!allowed) throw new Error("revoked");
  })).rejects.toThrow("revoked");
  expect(registry.list()).toEqual([]);
});

test("registry migration pins legacy registrations without replacing unverifiable pins", async () => {
  const manual = join(home, "work", "pay-gateway");
  const discovered = join(home, "discovered");
  const replaced = join(home, "replaced");
  const missing = join(home, "missing");
  const alias = join(home, "alias");
  mkdirSync(discovered);
  mkdirSync(replaced);
  symlinkSync(discovered, alias);
  const oldDirectory = terminalDirectory(replaced)!;
  const { path: _, ...oldPin } = oldDirectory;
  renameSync(replaced, join(home, "original"));
  mkdirSync(replaced);
  mkdirSync(join(home, ".bosun"));
  writeFileSync(file, JSON.stringify({ projects: [
    { id: "prj_manual", path: manual },
    { id: "prj_discovered", path: discovered, source: "discovered" },
    { id: "prj_malformed", path: manual, terminalIdentity: { device: 1 } },
    { id: "prj_replaced", path: replaced, terminalIdentity: oldPin },
    { id: "prj_missing", path: missing },
    { id: "prj_alias", path: alias },
  ] }));

  const registry = await open();
  await Promise.all(registry.list().map(project => registry.pinLegacyTerminalProject(project.id)));
  const reread = await open();
  expect(reread.terminalDirectory("prj_manual")).toEqual(terminalDirectory(manual));
  expect(reread.terminalDirectory("prj_discovered")).toEqual(terminalDirectory(discovered));
  expect(reread.terminalDirectory("prj_replaced")).toEqual(oldDirectory);
  expect(verifyTerminalDirectory(oldDirectory)).toBe(false);
  for (const [id, path] of [["prj_malformed", manual], ["prj_missing", missing], ["prj_alias", alias]] as const) {
    expect(reread.resolve(id)).toEqual({ id, path });
    expect(reread.terminalDirectory(id)).toBeUndefined();
    expect(reread.get(id)?.terminalIdentity).toBeNull();
  }

  mkdirSync(missing);
  const migrated = readFileSync(file, "utf8");
  await reread.pinLegacyTerminalProject("prj_missing");
  expect(readFileSync(file, "utf8")).toBe(migrated);
});

test("signed registration rejects a checkout swapped during Git discovery and does not repair a duplicate pin", async () => {
  const path = join(home, "candidate");
  await makeRepo(path, null);
  const original = join(home, "original");
  const registry = new FileProjectRegistry(file, { env, run: async () => {
    renameSync(path, original);
    mkdirSync(path);
    return { exitCode: 1, stdout: "", stderr: "", timedOut: false };
  } });
  expect(await registry.addCandidate(path, () => {})).toBeNull();
  expect(registry.list()).toEqual([]);

  rmSync(path, { recursive: true });
  renameSync(original, path);
  const actual = await open();
  expect(await actual.addCandidate(path, () => {})).toEqual({ id: "prj_candidate", duplicate: false });
  const pinned = actual.terminalDirectory("prj_candidate")!;
  expect(terminalDirectory(path)).toEqual(pinned);
  renameSync(path, original);
  await makeRepo(path, null);
  expect(await actual.addCandidate(path, () => {})).toEqual({ id: "prj_candidate", duplicate: true });
  expect(actual.terminalDirectory("prj_candidate")).toEqual(pinned);
  expect(verifyTerminalDirectory(pinned)).toBe(false);
});

test("a corrupt registry file is an error, not an empty registry", async () => {
  mkdirSync(join(home, ".bosun"), { recursive: true });
  writeFileSync(file, '{"version":1,"projects":[{"id":"x"}]}');
  await expect(open()).rejects.toThrow("projects[0].id is not a project id");
  expect(readFileSync(file, "utf8")).toContain('"id":"x"');
});

test("suggestions come from recent sessions and leave out registered projects", async () => {
  const pay = join(home, "work", "pay-gateway");
  const berth = join(home, "project", "berth");
  mkdirSync(berth, { recursive: true });
  const at = Date.now() - 60_000;
  writeSession(join(home, ".claude", "projects", "-pay", "s1.jsonl"), [{ cwd: pay }], at);
  writeSession(join(home, ".claude", "projects", "-berth", "s2.jsonl"), [{ cwd: berth }], at - 1);
  const reg = await open();
  await reg.add(pay);
  const suggestions = await reg.suggestions({ ignoreRoots: [] });
  expect(suggestions.map((s) => s.path)).toEqual([berth]);
  // Read-only: suggestions register nothing.
  expect(reg.list().map((p) => p.path)).toEqual([pay]);
});

test("refreshProjectDirtyStates and refreshLegacyProjects stop launching git probes once shouldStop flips true", async () => {
  const repoA = join(home, "repo-a");
  const repoB = join(home, "repo-b");
  await makeRepo(repoA, "https://github.com/acme/a.git", "main");
  await makeRepo(repoB, "https://github.com/acme/b.git", "main");

  const seed = await open();
  await seed.add(repoA);
  await seed.add(repoB);

  let stopDirty = false;
  let dirtyRuns = 0;
  const dirtyReg = new FileProjectRegistry(file, {
    env,
    now,
    run: async (argv, options) => {
      dirtyRuns += 1;
      stopDirty = true;
      return runArgv(argv, options);
    },
  });
  await dirtyReg.refreshProjectDirtyStates({ concurrency: 1, shouldStop: () => stopDirty });
  expect(dirtyRuns).toBe(1);

  // Legacy project refresh skips git when stop begins during folder access.
  writeFileSync(file, JSON.stringify({
    version: 1,
    projects: [{ id: "prj_legacy", path: repoA }],
  }));
  let stopLegacy = false;
  let legacyRuns = 0;
  const legacyReg = new FileProjectRegistry(file, {
    env,
    now,
    probeDirectory: async path => {
      stopLegacy = true;
      return { status: "ready", directory: terminalDirectory(path)! };
    },
    run: async (argv, options) => {
      legacyRuns += 1;
      return runArgv(argv, options);
    },
  });
  await legacyReg.refreshLegacyProjects({ shouldStop: () => stopLegacy });
  expect(legacyRuns).toBe(0);
});
