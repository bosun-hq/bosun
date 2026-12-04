import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeRemote, readGit } from "./git.ts";
import { makeRepo } from "./testkit.ts";

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "bosun-git-")));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("normalizes SSH, scp-style and HTTPS remotes to host/owner/repo", () => {
  expect(normalizeRemote("git@github.com:acme/app.git")).toBe("github.com/acme/app");
  expect(normalizeRemote("https://github.com/acme/app.git")).toBe("github.com/acme/app");
  expect(normalizeRemote("https://github.com/acme/app")).toBe("github.com/acme/app");
  expect(normalizeRemote("ssh://git@GitHub.com:22/acme/app.git/")).toBe("github.com/acme/app");
  expect(normalizeRemote("git+ssh://git@gitlab.example.com/group/sub/repo.git")).toBe("gitlab.example.com/group/sub/repo");
});

test("drops credentials embedded in a remote URL", () => {
  expect(normalizeRemote("https://x-access-token:ghp_secret@github.com/acme/app.git")).toBe("github.com/acme/app");
  expect(normalizeRemote("https://ghp_secret@github.com/acme/app.git")).toBe("github.com/acme/app");
});

test("local and malformed remotes give null", () => {
  expect(normalizeRemote("/srv/git/berth.git")).toBeNull();
  expect(normalizeRemote("../berth")).toBeNull();
  expect(normalizeRemote("file:///srv/git/berth.git")).toBeNull();
  expect(normalizeRemote("")).toBeNull();
  expect(normalizeRemote("https://github.com/")).toBeNull();
  expect(normalizeRemote("https://github.com/acme/../berth")).toBeNull();
  expect(normalizeRemote("https://github.com/acme/%E0")).toBeNull();
});

test("reads the top level, remote and branch of a work tree", async () => {
  const repo = join(root, "berth");
  await makeRepo(repo, "https://token@github.com/acme/app.git", "feature/x");
  mkdirSync(join(repo, "src", "deep"), { recursive: true });
  expect(await readGit(join(repo, "src", "deep"))).toEqual({ root: repo, remote: "github.com/acme/app", branch: "feature/x" });
});

test("a repository without remotes has a null remote; a plain directory is not git", async () => {
  const repo = join(root, "scratch");
  await makeRepo(repo, null);
  expect(await readGit(repo)).toEqual({ root: repo, remote: null, branch: "main" });
  const plain = join(root, "plain");
  mkdirSync(plain);
  expect(await readGit(plain)).toBeNull();
});

test("runs git by argv with prompts disabled", async () => {
  const calls: { argv: readonly string[]; env: Record<string, string | undefined> | undefined }[] = [];
  await readGit("/some/where", async (argv, options) => {
    calls.push({ argv, env: options?.env });
    return { exitCode: 128, stdout: "", stderr: "", timedOut: false };
  });
  expect(calls).toHaveLength(1);
  expect(calls[0]!.argv).toEqual(["git", "-C", "/some/where", "rev-parse", "--show-toplevel"]);
  expect(calls[0]!.env?.GIT_TERMINAL_PROMPT).toBe("0");
});
