// Rolling back (protocol §8.8): at every point that releases a fork fence, an older release opens the store and runs
// what it would run. "Older" is simulated twice (a build without the names, and one from before named fences, both with
// thread fork off), and the same states are given to a real older binary when BOSUN_PRE_FENCE_BINARY names one. The
// simulation runs this checkout's code under the older build's admission rules; only the real binary runs older code.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { LOCAL_STATE_VERSION } from "./eventlog.ts";
import { presentFences } from "./local-fences.ts";
import { preMechanismBuild, setTestBuild, type TestBuild } from "./testing/local-fences.ts";
import { forkFixture, holdSelfGrant, type ForkFixture } from "./testing/thread-fork.ts";
import { purgeThreadLocal } from "./thread-deletion-local.ts";
import { setThreadForkEnabled } from "./thread-fork-switch.ts";

const PRE_FENCE_BINARY = process.env.BOSUN_PRE_FENCE_BINARY;
const OLDER: [string, TestBuild][] = [
  ["a build without the names", { fences: [], release: "1.0.0" }],
  ["a build before named fences", preMechanismBuild()],
];

let h: ForkFixture;
let source: string;
let anchor: string;
const homes: string[] = [];

beforeEach(async () => {
  h = await forkFixture();
  source = await h.fx.createThread("claude");
  anchor = (await h.turn(source, "work to fork from")).reply;
});
afterEach(async () => {
  setTestBuild(undefined);
  setThreadForkEnabled(true);
  await h.cleanup();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const state = () => {
  const db = new Database(join(h.fx.dir, "state.db"), { readonly: true });
  try {
    return {
      version: db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version,
      names: presentFences(db).map(row => row.name),
    };
  } finally { db.close(); }
};

const until = async (condition: () => boolean, what: string) => {
  for (let i = 0; i < 600 && !condition(); i++) await Bun.sleep(5);
  if (!condition()) throw new Error("timeout waiting for " + what);
};

async function fork() {
  const body = h.fork(source, anchor);
  expect(await h.fx.client.call(body)).toMatchObject({ outcome: "accepted" });
  await h.fx.follow(body.thread);
  return body.thread;
}

/** The real older binary opens a copy of the store in a throwaway home, with no service and no relay. */
async function olderBinary(expected: "opens" | "refuses") {
  if (!PRE_FENCE_BINARY) return;
  const home = mkdtempSync(join(tmpdir(), "bosun-fork-older-"));
  homes.push(home);
  chmodSync(home, 0o700);
  const live = new Database(join(h.fx.dir, "state.db"));
  try { live.run(`VACUUM INTO '${join(home, "state.db")}'`); } finally { live.close(); }
  // VACUUM INTO does not carry the version.
  const copy = new Database(join(home, "state.db"));
  try { copy.run(`PRAGMA user_version = ${state().version}`); } finally { copy.close(); }
  const child = Bun.spawn([PRE_FENCE_BINARY, "status", "--json"], {
    env: { PATH: process.env.PATH!, HOME: home, BOSUN_HOME: home }, stdout: "pipe", stderr: "pipe",
  });
  const [code, err] = [await child.exited, await new Response(child.stderr).text()];
  if (expected === "opens") expect([code, err]).toEqual([0, ""]);
  else {
    expect(code).not.toBe(0);
    expect(err).toContain(`state.db schema ${LOCAL_STATE_VERSION} is newer than this bosun`);
  }
}

/** Run `operation` against a daemon of an older build on the same store, then return to this build. */
async function older(build: TestBuild, operation: () => Promise<void>) {
  setTestBuild(build);
  setThreadForkEnabled(false);
  try {
    await h.restart();
    await operation();
  } finally {
    setTestBuild(undefined);
    setThreadForkEnabled(true);
    await h.restart();
  }
}

const send = async (thread: string, text: string) =>
  expect(await h.fx.client.call({ op: "send", thread, text, delivery: "new" })).toMatchObject({ outcome: "accepted" });
const turnEnds = (thread: string, replies: number) => until(() =>
  h.daemon.store.items(thread, "assistant_message", "completed").length >= replies, "reply");

describe.each(OLDER)("rolled back to %s", (_name, build) => {
  test("after genesis and a live receipt: recovery, a send, a session restart and a runtime switch", async () => {
    const thread = await fork();
    // Genesis released the preparation; the seed still holds the store.
    expect(state()).toEqual({ version: LOCAL_STATE_VERSION, names: ["thread_fork_seed"] });
    await olderBinary("refuses");
    await send(thread, "first message");
    await until(() => !h.daemon.store.forkSeed(thread), "receipt");
    expect(state().names).toEqual([]);
    await olderBinary("opens");
    await older(build, async () => {
      await send(thread, "on the older build");
      await turnEnds(thread, 2);
      expect(h.native.starts.at(-1)!.input.recoveredContext ?? "").not.toContain("bosun_fork_context");
      expect(await h.fx.client.call({ op: "session_restart", thread })).toMatchObject({ outcome: "accepted" });
      expect(await h.fx.client.call({ op: "thread_runtime_switch", thread, runtime: "codex", expectedRuntimeEpoch: 0 }))
        .toMatchObject({ outcome: "accepted" });
      await send(thread, "after the switch");
      await turnEnds(thread, 3);
    });
  }, 30_000);

  test("after a rejection by a refused grant: recovery, a replay and local deletion", async () => {
    const body = h.fork(source, anchor);
    spyOn(h.daemon.bosund as unknown as { waitForSelfGrant(thread: string): Promise<string> }, "waitForSelfGrant")
      .mockResolvedValue("unavailable");
    expect(await h.fx.client.call(body)).toMatchObject({ outcome: "rejected", reason: "unavailable" });
    expect(state().names).toEqual([]);
    await olderBinary("opens");
    await older(build, () => rejectedPreparation(body, "unavailable"));
  }, 30_000);

  test("after a rejection by revalidation: recovery, a replay and local deletion", async () => {
    const body = h.fork(source, anchor);
    const grant = holdSelfGrant(h.daemon.bosund, body.thread, h.fx.machine.device);
    const id = await h.fx.client.command(body);
    await grant.reached();
    expect(state().names).toEqual(["thread_fork_prepared"]);
    await olderBinary("refuses");
    h.daemon.store.setPermissionMode(source, "read_only");
    grant.release();
    expect(await h.fx.client.result(id)).toMatchObject({ outcome: "rejected", reason: "unsupported_setting" });
    expect(state().names).toEqual([]);
    await olderBinary("opens");
    await older(build, () => rejectedPreparation(body, "unsupported_setting"));
  }, 30_000);

  /** The rejected row stays as `thread_create` leaves one: skipped by recovery, answered on replay, removed with the id. */
  async function rejectedPreparation(body: { thread: string; nonce: string }, reason: string) {
    expect(h.daemon.store.preparedThread(body.thread)?.rejected).toBe(reason as never);
    expect(h.daemon.store.thread(body.thread)).toBeNull();
    const replay = await h.fx.client.call({ op: "thread_create", thread: body.thread, nonce: body.nonce, project: h.fx.project.id,
      runtime: "claude", mode: "approval_required" });
    expect(replay.outcome).toBe("rejected");
    expect([reason, "thread_exists"]).toContain(replay.reason!);
    purgeThreadLocal(h.daemon.store, h.daemon.identity, body.thread, undefined, () => {});
    expect(h.daemon.store.preparedThread(body.thread)).toBeNull();
  }

  test("after a confirmed receipt: recovery and a send", async () => {
    const thread = await fork();
    h.native.confirms = true;
    h.native.next.push("silent");
    await h.fx.client.command({ op: "send", thread, text: "first message", delivery: "new" });
    await until(() => h.daemon.store.forkSeed(thread)?.state === "attempted" && h.native.starts.some(s => s.thread === thread), "attempt");
    expect(state().names).toEqual(["thread_fork_seed"]);
    await olderBinary("refuses");
    await h.crash();
    await until(() => !h.daemon.store.forkSeed(thread), "confirmed receipt");
    expect(state().names).toEqual([]);
    await olderBinary("opens");
    await older(build, async () => {
      await send(thread, "on the older build");
      await turnEnds(thread, 1);
    });
  }, 30_000);

  test("after `without` on a combined attempt: recovery, then a send that resumes the kept session", async () => {
    const thread = await fork();
    expect(await h.fx.client.call({ op: "thread_runtime_switch", thread, runtime: "codex", expectedRuntimeEpoch: 0 }))
      .toMatchObject({ outcome: "accepted" });
    h.native.next.push("unknown");
    await h.fx.client.command({ op: "send", thread, text: "first message", delivery: "new" });
    await until(() => h.daemon.store.forkSeed(thread)?.state === "uncertain", "uncertain");
    await olderBinary("refuses");
    const row = h.daemon.store.forkSeed(thread)!;
    const kept = h.daemon.store.nativeSession(thread, "codex")!;
    expect(await h.fx.client.call({ op: "thread_fork_seed_settle", thread, item: row.item, attempt: row.attempt, choice: "without" }))
      .toMatchObject({ outcome: "accepted" });
    expect(state().names).toEqual([]);
    await olderBinary("opens");
    await older(build, async () => {
      expect(h.daemon.store.runtimeHandoff(thread)).toBeNull();
      await send(thread, "on the older build");
      await turnEnds(thread, 1);
      expect(h.native.opens.findLast(open => open.thread === thread)!.config.resume).toBe(kept.native);
      expect(h.daemon.store.nativeSession(thread, "codex")!.handoffUncertain).toBeUndefined();
    });
  }, 30_000);

  test("an orphaned fork intent is removed on re-upgrade and cannot answer a fenced replay", async () => {
    const command = h.fork(source, anchor);
    expect(await h.fx.client.call(command)).toMatchObject({ outcome: "accepted" });
    await h.fx.follow(command.thread);
    await send(command.thread, "settle the fork seed");
    await until(() => !h.daemon.store.forkSeed(command.thread), "receipt");
    await older(build, async () => {
      const db = h.daemon.store.log.db;
      expect(h.daemon.store.forkIntent(command.thread)).toBeDefined();
      // The older release can remove the thread but knows nothing about its fork intent.
      db.query("DELETE FROM thread_state WHERE thread = ?").run(command.thread);
      expect(h.daemon.store.forkIntent(command.thread)).toBeDefined();
    });
    expect(h.daemon.store.forkIntent(command.thread)).toBeUndefined();
    const fenced = h.daemon.store.deletionFenced.bind(h.daemon.store);
    const fence = spyOn(h.daemon.store, "deletionFenced").mockImplementation(id => id === command.thread || fenced(id));
    try {
      expect(await h.fx.client.call(command)).toMatchObject({ outcome: "rejected", reason: "thread_exists" });
    } finally {
      fence.mockRestore();
    }
  }, 30_000);

  test("after permanent deletion: deletion recovery and workspace cleanup", async () => {
    const thread = await fork();
    expect(state().names).toEqual(["thread_fork_seed"]);
    purgeThreadLocal(h.daemon.store, h.daemon.identity, thread, undefined, () => {});
    expect(state().names).toEqual([]);
    expect(h.daemon.store.forkIntent(thread)).toBeUndefined();
    await olderBinary("opens");
    await older(build, async () => {
      // Startup ran deletion recovery and the workspace sweep; the source is untouched and usable.
      await send(source, "after the deletion");
      await turnEnds(source, 2);
    });
  }, 30_000);
});

test("the real older binary is exercised when one is named", () => {
  expect(!PRE_FENCE_BINARY || existsSync(PRE_FENCE_BINARY)).toBe(true);
});
