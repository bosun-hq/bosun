// User retries of subtasks that run in their own worktree (protocol §§8.4.1, 8.8), through a daemon on a real
// repository.
import { expect, test } from "bun:test";
import { fixture, until } from "../testing/e2e.ts";
import {
  childTurn, providerFailure, scriptedAdapters, spawnWorktreeChild, taskCard, worktreeTasks,
} from "../testing/worktree-tasks.ts";

test("an ordinary spawn with an uppercase full base starts at that commit and offers no retry", async () => {
  const f = await fixture({ signedRelay: true });
  const adapters = scriptedAdapters();
  try {
    const { bosund, store, thread, parentTurn, commit } = await worktreeTasks(f, adapters);
    const { task, attempt } = await spawnWorktreeChild(f, parentTurn, { workspace: "worktree", base: commit.toUpperCase() });
    const running = await taskCard(f, thread, task, card => card.data.state === "running", "running child");
    const turn = await childTurn(adapters, running);
    expect(bosund.subtasks.journal.target(attempt)).toMatchObject({ isolated: { base: commit.toUpperCase() } });
    const row = store.log.db.query<{ data: string }, [string]>("SELECT data FROM isolated_workspaces WHERE id = ?")
      .get(running.data.childThread as string)!;
    expect(JSON.parse(row.data)).toMatchObject({ requestedBase: commit.toUpperCase(), baseCommit: commit });
    turn.finish({ status: "failed", failure: providerFailure });
    const failed = await taskCard(f, thread, task, card => card.data.state === "failed", "failed child");
    await Bun.sleep(100);
    expect(f.client.latest(thread, record => record.item === task)!.data.retry).toBeUndefined();
    expect(failed.data.retry).toBeUndefined();
    await until(() => !!bosund.subtasks.parent(task)?.outcome, 3_000, "settled");
  } finally {
    await f.cleanup();
  }
}, 30_000);
