// The stages of a task on two machines: commits come back, are confirmed and merged, and the next stage starts from them.
// Build a daemon first with `cargo build` in crates/bosund, or name it in BOSUND_RUST_BIN.
import { cpSync, existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type Step, run } from "./rust-daemon/scripted-codex.ts";
import { hasRustDaemon, type Machine, twoMachines, until } from "./rust-daemon/harness.ts";

const git = (dir: string, ...args: string[]) => {
  const done = Bun.spawnSync(["git", ...args], { cwd: dir });
  if (done.exitCode) throw new Error(`git ${args.join(" ")} in ${dir}: ${done.stderr}`);
  return done.stdout.toString().trim();
};
const has = (dir: string, commit: string) => Bun.spawnSync(["git", "cat-file", "-e", `${commit}^{commit}`], { cwd: dir }).exitCode === 0;
const commit = (file: string, text: string): Step => ({ sh: `echo ${text} > ${file}; git add -A; git commit -qm "add ${file}"; git rev-parse HEAD` });

describe.skipIf(!hasRustDaemon)("stages on two machines", () => {
  let t: Awaited<ReturnType<typeof twoMachines>>;
  let source: Machine, target: Machine, parent: string, project: string;

  beforeEach(async () => {
    t = await twoMachines({ target: { trustedAutoAccept: true, taskPolicyDefaultDecision: "accept" }, files: true });
    ({ source, target } = t);
    // Both machines have a clone of the same repository.
    rmSync(join(target.project, ".git"), { recursive: true });
    cpSync(join(source.project, ".git"), join(target.project, ".git"), { recursive: true });
    git(target.project, "reset", "-q", "--hard");
    source.start();
    target.start();
    await target.client.connect();
    parent = await source.createThread("full_access", { workspace: "worktree" });
    project = await target.projectId();
    await target.createThread();
    await until(() => target.log().includes("cached codex model catalog"), 10_000, "target catalog");
    await Bun.sleep(700);
  }, 60_000);
  afterEach(async () => { await t?.cleanup(); });

  const job = (text: string, extra: Record<string, unknown> = {}) => ({ target: target.device.device, project, runtime: "codex", text, ...extra });
  const spawn = async (...tasks: object[]): Promise<string[]> => {
    await source.send(parent, run({ call: "spawn_tasks", args: { tasks } }, { say: "spawned" }));
    await until(() => source.tools("spawn_tasks").length === 1, 20_000, "spawn_tasks");
    const { result } = source.tools("spawn_tasks")[0]!;
    if (!result.tasks) throw new Error(JSON.stringify(result));
    return result.tasks.map((task: any) => task.task);
  };
  const card = (task: string) => source.client.latest(parent, r => r.kind === "task" && r.data.task === task)!.data as any;
  const reaches = async (task: string, state: string, ms = 30_000) => {
    const at = () => (source.client.latest(parent, r => r.kind === "task" && r.data.task === task)?.data as any)?.integration?.state;
    await until(() => at() === state, ms, `${task} ${state}`).catch(error => { throw new Error(`${error}, but it is ${at()}`); });
    return card(task);
  };
  const done = (task: string, ms = 40_000) =>
    source.waitFor(parent, r => r.kind === "task" && r.data.task === task && r.data.state === "done", `${task} done`, ms);
  const tree = (machine: Machine, thread: string) => join(machine.dir, "bosun/worktrees", thread);
  /** The parent's branch moves on, so the merge makes a commit that the target cannot have. */
  const ownCommit = async () => {
    const here = tree(source, parent);
    await Bun.write(join(here, "own"), "mine\n");
    git(here, "add", "-A");
    git(here, "-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-qm", "own");
    return git(here, "rev-parse", "HEAD");
  };
  const merge = async (task: string) => {
    const { attempt, integration: { head, target: branch } } = card(task);
    return source.client.call({ op: "task_integrate", thread: parent, task, attempt, action: "merge", head, target: branch, origin: "user" },
      { resultTimeoutMs: 20_000 });
  };
  const toldMerged = (child: string, head: string) => {
    const row = join(target.dir, "bosun/worktree-cleanup", `${child}.json`);
    return until(() => existsSync(row) && JSON.parse(readFileSync(row, "utf8")).integration?.head === head, 20_000, "the target knows of the merge");
  };
  const news = (task: string, words: string) => source.prompts().filter(p => p.includes(`[integration of ${task}]`) && p.includes(words));
  const refs = (dir: string) => git(dir, "for-each-ref", "--format=%(refname)", "refs/bosun");

  test("commits come back, are merged once confirmed, and the next stage starts from them there", async () => {
    const [build, next] = await spawn(
      job(run(commit("cache", "two"), { say: "built ${out}" }), { clientKey: "build", integrate: true }),
      job(run({ sh: "cat cache own; git rev-parse HEAD" }, { say: "saw ${out}" }), { clientKey: "next", dependsOn: ["build"], isolation: "worktree" }),
    ) as [string, string];
    const here = tree(source, parent);
    const { integration, childThread } = await reaches(build, "confirm");
    const there = tree(target, childThread);
    const head = git(there, "rev-parse", "HEAD");
    expect(integration).toMatchObject({ head, target: `refs/heads/bosun/${parent}`, files: [{ path: "cache", added: 1, removed: 0 }], added: 1, removed: 0 });
    expect(existsSync(join(here, "cache"))).toBe(false);
    expect(card(next).state).toBe("blocked");

    const own = await ownCommit();
    expect(await merge(build)).toMatchObject({ outcome: "accepted" });
    const { merged } = (await reaches(build, "merged")).integration;
    expect(git(here, "rev-parse", "HEAD")).toBe(merged);
    expect(git(here, "log", "-1", "--format=%P")).toBe(`${own} ${head}`);
    expect(git(here, "show", "HEAD:cache")).toBe("two");
    expect(git(here, "status", "--porcelain")).toBe("");

    expect((await done(next)).data.result).toEqual({ summary: `saw two\nmine\n${merged}` });
    expect(git(tree(target, card(next).childThread), "rev-parse", "HEAD")).toBe(merged);
    await toldMerged(childThread, head);
    await until(() => news(build, "is merged into your branch").length === 1, 15_000, "the parent hears of it");
    // Nothing stays that only served the way between the machines.
    await until(() => refs(target.project) === "" && refs(source.project) === "", 10_000, "refs are gone").catch(() => {});
    expect([refs(source.project), refs(target.project)]).toEqual(["", ""]);
    expect(target.prompts().length).toBe(2);
  }, 120_000);

  test("a machine that is away gets the merge and the next stage once, when it is back", async () => {
    const [build, next] = await spawn(
      job(run(commit("cache", "two"), { say: "built" }), { clientKey: "build", integrate: true }),
      job(run({ sh: "cat cache own; git rev-parse HEAD" }, { say: "saw ${out}" }), { clientKey: "next", dependsOn: ["build"], isolation: "worktree" }),
    ) as [string, string];
    const here = tree(source, parent);
    const { childThread, integration: { head } } = await reaches(build, "confirm");
    await ownCommit();
    await target.stop("SIGKILL");
    // What was fetched is enough, also after a restart.
    await source.stop("SIGKILL");
    source.start();
    source.client.disconnect();
    await source.client.connect();
    await Bun.sleep(1500);
    expect(await merge(build)).toMatchObject({ outcome: "accepted" });
    const { merged } = (await reaches(build, "merged")).integration;
    expect(git(here, "show", "HEAD:cache")).toBe("two");
    await until(() => card(next).reason === "sending_commits", 15_000, "the next stage waits for its commit");
    expect(has(target.project, merged)).toBe(false);
    // Both daemons stop while the commit is under way.
    await source.stop("SIGKILL");
    source.start();
    await Bun.sleep(1000);
    target.start();
    expect((await done(next, 90_000)).data.result).toEqual({ summary: `saw two\nmine\n${merged}` });
    await toldMerged(childThread, head);
    await Bun.sleep(1500);
    expect(git(here, "rev-parse", "HEAD")).toBe(merged);
    expect(target.prompts().length).toBe(2);
    expect(news(build, "is merged into your branch").length).toBe(1);
  }, 180_000);

  test("commits that could not be handed over are asked for again", async () => {
    // The daemon finds no repository there when the first question comes.
    const [build] = await spawn(
      job(run(commit("cache", "two"), { sh: "mv .git .away" }, { say: "built" }), { integrate: true }),
    ) as [string];
    await done(build);
    await until(() => source.log().includes("another machine did not hand over its commits"), 20_000, "the refusal");
    expect(card(build).integration.state).toBe("working");
    const there = tree(target, card(build).childThread);
    await target.stop("SIGKILL");
    renameSync(join(there, ".away"), join(there, ".git"));
    target.start();
    const { integration } = await reaches(build, "confirm", 100_000);
    expect(integration.head).toBe(git(there, "rev-parse", "HEAD"));
    expect(await merge(build)).toMatchObject({ outcome: "accepted" });
    await reaches(build, "merged");
    expect(git(tree(source, parent), "show", "HEAD:cache")).toBe("two");
    // Without other commits in between there is nothing to join.
    expect(git(tree(source, parent), "rev-parse", "HEAD")).toBe(integration.head);
    expect(target.prompts().length).toBe(1);
  }, 180_000);
});
