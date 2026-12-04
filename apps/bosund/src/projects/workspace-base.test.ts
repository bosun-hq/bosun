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
