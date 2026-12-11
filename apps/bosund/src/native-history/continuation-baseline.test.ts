// On a writer that never attaches a worktree, continuation admission answers as the release before attachment did
// (protocol §5.2). The snapshot was written by that release:
//   BOSUN_UPDATE_SNAPSHOT=1 bun test apps/bosund/src/native-history/continuation-baseline.test.ts
import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { commitRepo, continuationHarness } from "../testing/native-continuation.ts";
import { workspaceGit } from "../projects/workspace-git.ts";
import { openContinuation } from "./continuation.ts";

const SNAPSHOT = join(import.meta.dir, "..", "testing", "continuation-baseline.snapshot.json");

test("fresh and replayed continuations match the release before worktree attachment", async () => {
  const h = await continuationHarness();
  const { f, checkout } = h;
  try {
    await h.start();
    const managed = f.newThread();
    expect(await f.client.call({ op: "thread_create", ...managed, project: h.project, runtime: "claude", workspace: "worktree" }))
      .toMatchObject({ outcome: "accepted" });
    await h.stop();

    const worktree = join(f.dir, "worktrees", managed.thread);
    const userTree = join(checkout, "user-tree");
    const added = await workspaceGit(checkout)("worktree", "add", "-q", "-b", "user", "--", userTree);
    expect(added.exitCode).toBe(0);
    const outside = join(f.dir, "outside");
    const nested = join(checkout, "nested-repository");
    await commitRepo(nested);
    const submodule = await workspaceGit(checkout)("-c", "protocol.file.allow=always", "submodule", "add", "-q", "--",
      h.other, "module");
    expect(submodule.exitCode).toBe(0);
    const places = {
      checkout, subdirectory: join(checkout, "sub"), "user-made worktree inside the checkout": userTree,
      "outside every registered location": outside, "managed worktree": worktree,
      "subdirectory of a managed worktree": join(worktree, "sub"), "nested repository": nested,
      submodule: join(checkout, "module"),
    };
    for (const path of Object.values(places)) {
      await mkdir(path, { recursive: true });
      await h.session(path);
    }
    const daemon = await h.start();
    const normalize = (value: unknown, thread: string) => JSON.parse(JSON.stringify(value ?? null)
      .replaceAll(f.dir, "<dir>").replaceAll(managed.thread, "<managed>").replaceAll(thread, "<thread>")
      .replaceAll(h.project, "<project>"));
    const outcomes: Record<string, unknown> = {};
    let n = 0;
    for (const [place, cwd] of Object.entries(places)) {
      for (const method of ["context", "native"] as const) {
        const request = h.request(cwd, method);
        const id = `cmd_baseline_${n++}`;
        const answer = async (commandId: string) => {
          const { outcome, reason, disposition, thread } = await f.client.call(request, { id: commandId });
          return { outcome, reason, disposition, thread };
        };
        const fresh = await answer(id);
        const replay = await answer(id);
        const again = await answer(`${id}_again`);
        const info = daemon.store.thread(request.thread);
        const sealed = daemon.store.importContinuation(request.thread);
        outcomes[`${place}, ${method}`] = normalize({
          fresh, replay, again,
          thread: info && { runtime: info.runtime, project: info.project, cwd: info.cwd, model: info.model, mode: info.mode,
            nativeThread: info.nativeThread },
          prepared: !!daemon.store.preparedThread(request.thread),
          workspace: sealed ? Object.fromEntries(Object.entries(openContinuation(daemon.identity.machine, request.thread, sealed).workspace ?? {})
            .map(([name, directory]) => [name, directory.path])) : null,
        }, request.thread);
      }
    }
    const snapshot = JSON.stringify(outcomes, null, 2) + "\n";
    if (process.env.BOSUN_UPDATE_SNAPSHOT === "1") writeFileSync(SNAPSHOT, snapshot);
    expect(snapshot).toBe(readFileSync(SNAPSHOT, "utf8"));
  } finally {
    await f.cleanup();
  }
}, 60_000);
