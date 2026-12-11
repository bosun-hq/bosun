// A full object id base (protocol §5.11) through both `thread_create` worktree paths.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { WORKSPACE_ITEM } from "@bosun/protocol";
import { runArgv } from "../exec.ts";
import { StaticProjectRegistry } from "../projects.ts";
import { fixture, type Fixture } from "../testing/e2e.ts";
import { makeRepo } from "./testkit.ts";

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await runArgv([
    "git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", ...args,
  ], { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
  if (result.exitCode !== 0) throw new Error(`fixture git ${args[0]}: ${result.stderr}`);
  return result.stdout.trim();
}

async function setup(f: Fixture) {
  const repo = join(f.dir, "repo");
  await makeRepo(repo, null);
  await git(repo, "commit", "--allow-empty", "-qm", "Pinned");
  const commit = await git(repo, "rev-parse", "HEAD");
  await git(repo, "tag", "-a", "-m", "Release", "release", commit);
  const tag = await git(repo, "rev-parse", "refs/tags/release");
  // A tag whose name has the width of the other object format, which only a ref lookup resolves.
  const wrong = "ab".repeat(32);
  await git(repo, "tag", "-a", "-m", "Named like an id", wrong, commit);
  await git(repo, "commit", "--allow-empty", "-qm", "Later");
  await f.bosund({ projects: new StaticProjectRegistry([{ id: f.project.id, path: repo }]) });
  return { commit, tag, wrong };
}

function createBody(f: Fixture, base: string) {
  const { thread, nonce } = f.newThread();
  return { op: "thread_create", thread, nonce, project: f.project.id, runtime: "fake", mode: "approval_required",
    workspace: "worktree", base };
}

for (const [path, signedRelay] of [["without a relay pin", false], ["grant first", true]] as const) {
  test(`thread_create ${path} pins the commit an uppercase id names and refuses a wrong-width ref name`, async () => {
    const f = await fixture({ signedRelay });
    try {
      const { commit, tag, wrong } = await setup(f);
      for (const base of [commit.toUpperCase(), tag.toUpperCase()]) {
        const body = createBody(f, base);
        const first = await f.client.call(body);
        expect(first).toMatchObject({ outcome: "accepted" });
        await f.follow(body.thread);
        const view = await f.client.waitFor(body.thread, record => record.item === WORKSPACE_ITEM, "workspace", 5_000);
        expect(view.data.baseCommit).toBe(commit);
        const replies = f.client.replies.get(first.id)!.length;
        await f.client.command(body, { id: first.id });
        await Bun.sleep(200);
        // The same command id returns the saved result and creates nothing further.
        for (const reply of f.client.replies.get(first.id)!.slice(replies)) expect(reply.body.outcome).toBe("accepted");
        expect(f.client.items(body.thread).filter(record => record.item === WORKSPACE_ITEM)).toHaveLength(1);
      }
      const refused = createBody(f, wrong);
      expect(await f.client.call(refused)).toMatchObject({ outcome: "rejected", reason: "invalid_base" });
    } finally {
      await f.cleanup();
    }
  }, 30_000);
}
