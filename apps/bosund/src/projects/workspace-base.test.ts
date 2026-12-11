import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runArgv } from "../exec.ts";
import { makeRepo } from "./testkit.ts";
import { resolveWorkspaceBase, workspacePrMergeTime } from "./workspace-base.ts";

test("workspace bases resolve to immutable commits and preserve integration refs", async () => {
  const root = mkdtempSync(join(tmpdir(), "bosun-workspace-base-"));
  try {
    const cwd = join(root, "repo");
    expect(await resolveWorkspaceBase(root, undefined)).toEqual({ error: "not_a_repo" });
    await makeRepo(cwd, null);
    const created = await runArgv([
      "git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
      "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "Base",
    ], { cwd });
    expect(created.exitCode).toBe(0);
    const commit = (await runArgv(["git", "rev-parse", "HEAD"], { cwd })).stdout.trim();
    for (const ref of [undefined, "main", "refs/heads/main"]) {
      expect(await resolveWorkspaceBase(cwd, ref)).toEqual({ commit, ref: "refs/heads/main" });
    }
    expect(await resolveWorkspaceBase(cwd, commit)).toEqual({ commit, ref: null });
    for (const ref of ["--help", "/etc/passwd", "main~0", "main^{tree}", "missing", "main\0suffix", ""]) {
      expect(await resolveWorkspaceBase(cwd, ref)).toEqual({ error: "invalid_base" });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a Git timeout is a transient workspace base failure", async () => {
  expect(await resolveWorkspaceBase("/fixture", undefined, async () =>
    ({ exitCode: null, stdout: "", stderr: "", timedOut: true }))).toEqual({ error: "unavailable" });
});

test("squash-merge evidence covers only the exact saved head and base", () => {
  const head = "a".repeat(40);
  const branch = "bosun/thread";
  const repo = "owner/project";
  const pr = { state: "MERGED", repo, headBranch: branch, headSha: head, baseBranch: "main", closedAt: 123 } as const;
  expect(workspacePrMergeTime(pr, repo, branch, head, "refs/heads/main")).toBe(123);
  expect(workspacePrMergeTime(pr, repo, branch, "b".repeat(40), "refs/heads/main")).toBeNull();
  expect(workspacePrMergeTime(pr, repo, branch, head, "refs/heads/other")).toBeNull();
  expect(workspacePrMergeTime({ ...pr, state: "CLOSED" }, repo, branch, head, "refs/heads/main")).toBeNull();
});

async function fixtureGit(cwd: string, ...args: string[]): Promise<string> {
  const result = await runArgv([
    "git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", ...args,
  ], { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
  if (result.exitCode !== 0) throw new Error(`fixture git ${args[0]}: ${result.stderr}`);
  return result.stdout.trim();
}

test("a full object id base ignores replacement refs", async () => {
  const root = mkdtempSync(join(tmpdir(), "bosun-workspace-base-"));
  try {
    const cwd = join(root, "repo");
    await makeRepo(cwd, null);
    await fixtureGit(cwd, "commit", "--allow-empty", "-qm", "Requested");
    const requested = await fixtureGit(cwd, "rev-parse", "HEAD");
    await fixtureGit(cwd, "commit", "--allow-empty", "-qm", "Substitute");
    const substitute = await fixtureGit(cwd, "rev-parse", "HEAD");
    await fixtureGit(cwd, "replace", requested, substitute);
    expect(await resolveWorkspaceBase(cwd, requested)).toEqual({ commit: requested, ref: null });
    expect(await resolveWorkspaceBase(cwd, requested.toUpperCase())).toEqual({ commit: requested, ref: null });

    // An id with no object of its own must not resolve through its replacement.
    const missing = requested.replace(/^./, c => c === "0" ? "1" : "0");
    await fixtureGit(cwd, "update-ref", `refs/replace/${missing}`, substitute);
    expect(await resolveWorkspaceBase(cwd, missing)).toEqual({ error: "invalid_base" });

    // An annotated tag id still names the commit it points at.
    await fixtureGit(cwd, "tag", "-a", "-m", "Release", "release", requested);
    const tag = await fixtureGit(cwd, "rev-parse", "refs/tags/release");
    expect(await resolveWorkspaceBase(cwd, tag)).toEqual({ commit: requested, ref: null });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const FORMATS = ["sha1", "sha256"] as const;
const WIDTH = { sha1: 40, sha256: 64 } as const;

/** A repository of `format` with two commits, `first` then `second`, and `second` checked out on main. */
async function formatRepo(format: typeof FORMATS[number], run: (f: { cwd: string; first: string; second: string }) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "bosun-workspace-base-"));
  try {
    const cwd = join(root, "repo");
    await fixtureGit(root, "init", "-q", "-b", "main", `--object-format=${format}`, cwd);
    await fixtureGit(cwd, "commit", "--allow-empty", "-qm", "First");
    const first = await fixtureGit(cwd, "rev-parse", "HEAD");
    await fixtureGit(cwd, "commit", "--allow-empty", "-qm", "Second");
    const second = await fixtureGit(cwd, "rev-parse", "HEAD");
    expect(first).toHaveLength(WIDTH[format]);
    await run({ cwd, first, second });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const refused = { error: "invalid_base" } as const;

for (const format of FORMATS) {
  const other = format === "sha1" ? "sha256" : "sha1";

  test(`a ref named like an id of the other width never stands in for an object (${format})`, async () => {
    await formatRepo(format, async ({ cwd, first, second }) => {
      const name = "ab".repeat(WIDTH[other] / 2);
      await fixtureGit(cwd, "tag", "-a", "-m", "Named like an id", name, first);
      expect(await resolveWorkspaceBase(cwd, name)).toEqual(refused);
      expect(await resolveWorkspaceBase(cwd, name.toUpperCase())).toEqual(refused);
      await fixtureGit(cwd, "tag", "-f", "-a", "-m", "Moved", name, second);
      expect(await resolveWorkspaceBase(cwd, name)).toEqual(refused);

      await fixtureGit(cwd, "tag", "-d", name);
      await fixtureGit(cwd, "tag", name, first);
      expect(await resolveWorkspaceBase(cwd, name)).toEqual(refused);
      await fixtureGit(cwd, "tag", "-d", name);
      await fixtureGit(cwd, "branch", name, first);
      expect(await resolveWorkspaceBase(cwd, name)).toEqual(refused);
    });
  });

  test(`a ref with the repository's width and no such object is refused (${format})`, async () => {
    await formatRepo(format, async ({ cwd, first }) => {
      const name = "cd".repeat(WIDTH[format] / 2);
      for (const [kind, ref] of [["branch", name], ["tag", name]] as const) {
        await fixtureGit(cwd, kind, ref, first);
        expect(await resolveWorkspaceBase(cwd, name)).toEqual(refused);
        expect(await resolveWorkspaceBase(cwd, name.toUpperCase())).toEqual(refused);
        await fixtureGit(cwd, kind, "-d", ...(kind === "branch" ? ["-f"] : []), ref);
      }
      await fixtureGit(cwd, "tag", "-a", "-m", "Annotated", name, first);
      expect(await resolveWorkspaceBase(cwd, name)).toEqual(refused);
    });
  });

  test(`ids in either case start at the commit they name, through tag chains (${format})`, async () => {
    await formatRepo(format, async ({ cwd, first, second }) => {
      await fixtureGit(cwd, "tag", "-a", "-m", "Inner", "inner", first);
      const inner = await fixtureGit(cwd, "rev-parse", "refs/tags/inner");
      await fixtureGit(cwd, "tag", "-a", "-m", "Outer", "outer", inner);
      const outer = await fixtureGit(cwd, "rev-parse", "refs/tags/outer");
      for (const [id, commit] of [[first, first], [second, second], [inner, first], [outer, first]] as const) {
        expect(id).toHaveLength(WIDTH[format]);
        expect(await resolveWorkspaceBase(cwd, id)).toEqual({ commit, ref: null });
        expect(await resolveWorkspaceBase(cwd, id.toUpperCase())).toEqual({ commit, ref: null });
      }
    });
  });

  test(`a tree or blob id is refused and a replacement ref is ignored (${format})`, async () => {
    await formatRepo(format, async ({ cwd, first, second }) => {
      await Bun.write(join(cwd, "file.txt"), "content");
      await fixtureGit(cwd, "add", "--", "file.txt");
      const blob = await fixtureGit(cwd, "rev-parse", ":file.txt");
      const tree = await fixtureGit(cwd, "write-tree");
      expect(await resolveWorkspaceBase(cwd, blob)).toEqual(refused);
      expect(await resolveWorkspaceBase(cwd, tree)).toEqual(refused);
      await fixtureGit(cwd, "replace", first, second);
      expect(await resolveWorkspaceBase(cwd, first)).toEqual({ commit: first, ref: null });
    });
  });
}

test("a shorter id never resolves by abbreviation in a SHA-256 repository", async () => {
  await formatRepo("sha256", async ({ cwd, first }) => {
    await fixtureGit(cwd, "tag", "-a", "-m", "Release", "release", first);
    const tag = await fixtureGit(cwd, "rev-parse", "refs/tags/release");
    for (const id of [first.slice(0, 40), tag.slice(0, 40)]) {
      expect(await resolveWorkspaceBase(cwd, id)).toEqual(refused);
      expect(await resolveWorkspaceBase(cwd, id.toUpperCase())).toEqual(refused);
    }
  });
});

test("a Git that fails while checking an object id or ref is a transient failure", async () => {
  const id = "a".repeat(40);
  const reply = (stdout: string, exitCode: number | null = 0) =>
    ({ exitCode, stdout, stderr: "", timedOut: exitCode === null });
  for (const failing of [`${id}^{object}`, "cat-file", `${id}^{commit}`]) {
    expect(await resolveWorkspaceBase("/fixture", id, async argv => {
      if (argv.includes("--is-inside-work-tree")) return reply("true\n");
      if (argv.includes(failing)) return reply("", null);
      if (argv.includes("cat-file")) return reply("commit\n");
      return reply(id + "\n");
    })).toEqual({ error: "unavailable" });
  }
  expect(await resolveWorkspaceBase("/fixture", undefined, async argv => {
    if (argv.includes("--is-inside-work-tree")) return reply("true\n");
    if (argv.includes("symbolic-ref")) return reply("", null);
    return reply(id + "\n");
  })).toEqual({ error: "unavailable" });
  for (const failing of ["check-ref-format", "--symbolic-full-name", "refs/heads/main^{commit}"]) {
    expect(await resolveWorkspaceBase("/fixture", "main", async argv => {
      if (argv.includes("--is-inside-work-tree")) return reply("true\n");
      if (argv.includes(failing)) return reply("", null);
      if (argv.includes("--symbolic-full-name")) return reply("refs/heads/main\n");
      if (argv.includes("check-ref-format")) return reply("");
      return reply(id + "\n");
    })).toEqual({ error: "unavailable" });
  }
});
