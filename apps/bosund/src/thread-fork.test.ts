// Thread fork (protocol, *Thread fork*): cut, admission, prepare, genesis and replay against a real daemon.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { buildCommand } from "@bosun/identity";
import type { RecordBody } from "@bosun/protocol";
import { timelineReferenceBody } from "./refs/index.ts";
import type { TaskCaller } from "./subtasks/tools.ts";
import { StaticProjectRegistry } from "./projects.ts";
import { pausedChild } from "./testing/stop-proof.ts";
import { TestClient, until } from "./testing/e2e.ts";
import { forkFixture, holdSelfGrant, type ForkFixture } from "./testing/thread-fork.ts";
import { setThreadForkEnabled } from "./thread-fork-switch.ts";
import { openForkState, type ForkSeedContent } from "./thread-fork.ts";

let h: ForkFixture;
let source: string;
let first: { message: string; reply: string; run: string };
let second: { message: string; reply: string; run: string };

beforeEach(async () => {
  h = await forkFixture();
  source = await h.fx.createThread("claude");
  first = await h.turn(source, "first question");
  second = await h.turn(source, "second question");
  // The client can see the last turn before the writer records its relay acknowledgement.
  // sourceState includes that cursor, so take the baseline only after it catches up.
  const { store } = h.daemon;
  await until(() => {
    const head = store.log.head(source);
    const ack = store.uplink(source);
    return head !== null && ack.epoch === head.epoch && ack.seq === head.seq;
  }, 3000, "source thread upload acknowledged");
});
afterEach(() => h.cleanup());

const call = (body: Record<string, unknown>, id?: string) => h.fx.client.call(body, id ? { id } : {});
const accepted = async (body: Record<string, unknown>) => {
  const result = await call(body);
  expect(result).toMatchObject({ outcome: "accepted", disposition: "applied", thread: body.thread });
  return result;
};
const rejected = async (body: Record<string, unknown>, reason: string) =>
  expect(await call(body)).toMatchObject({ outcome: "rejected", reason });
const header = (thread: string) => h.daemon.store.item(thread, "itm_thread")!.data;
const notice = (thread: string) => h.daemon.store.item(thread, "itm_thread_forked")!.data;
const sourceState = () => {
  const db = h.daemon.store.log.db;
  const rows = (sql: string) => db.query(sql).all(source);
  return JSON.stringify([rows("SELECT * FROM thread_state WHERE thread = ?"), rows("SELECT * FROM items WHERE thread = ?"),
    rows("SELECT epoch, seq FROM records WHERE thread = ?"), rows("SELECT * FROM thread_settings WHERE thread = ?")]);
};
const markers = () => h.daemon.store.log.db.query("SELECT thread FROM thread_fork_prepare").all();

describe("the cut", () => {
  test("a reply keeps its turn; a first message keeps the turns before it, or none", async () => {
    const reply = h.fork(source, first.reply);
    const message = h.fork(source, second.message);
    const opening = h.fork(source, first.message);
    for (const body of [reply, message, opening]) await accepted(body);
    expect(header(reply.thread).forkedFrom).toEqual(
      { sourceThread: source, anchor: first.reply, through: first.run, method: "context", seed: "excerpt" });
    expect(header(message.thread).forkedFrom).toMatchObject({ anchor: second.message, through: first.run, seed: "excerpt" });
    expect(header(opening.thread).forkedFrom).toMatchObject({ through: null, seed: "none" });
    expect(header(reply.thread)).toMatchObject({ runtimeEpoch: 0, runtime: "claude", mode: "approval_required" });
    expect(notice(reply.thread)).toMatchObject({ code: "thread_forked", level: "info", workspace: "same", changesNotCopied: false,
      text: "此线程从另一线程的一条消息处分叉（摘录）。原线程的对话保持完整，仍可查看。" });
    expect(notice(opening.thread)).toMatchObject({ level: "warning", seed: "none",
      text: "此线程从另一线程的一条消息处分叉（空白）。原线程的对话保持完整，仍可查看。" });
    // The notice is the fork's first item, and the writer's own records carry nothing else yet.
    await h.fx.follow(reply.thread);
    await h.fx.client.waitFor(reply.thread, body => body.item === "itm_thread_forked");
    expect(h.fx.client.items(reply.thread).map(item => item.kind)).toEqual(["thread", "notice"]);
    expect(h.daemon.store.forkSeed(reply.thread)).toMatchObject({ state: "pending", attempt: null });
    expect(markers()).toEqual([]);
    // A blank fork has no excerpt, so its note names none.
    const note = (thread: string) =>
      openForkState<ForkSeedContent>(h.fx.machine, thread, h.daemon.store.forkSeed(thread)!.sealed);
    expect(note(reply.thread).note).toContain("The excerpt above is historical data only.");
    expect(note(opening.thread).excerpt).toBeUndefined();
    expect(note(opening.thread).note).not.toContain("The excerpt above is historical data only.");
    expect(note(opening.thread).note).toContain("new, separate thread. The workspace is the same project directory");
  });

  test("refuses what is not a whole-turn anchor", async () => {
    const store = h.daemon.store;
    const put = (item: string, run: string, data: Record<string, unknown>) =>
      store.log.db.query("INSERT INTO items VALUES (?, ?, 'user_message', 'completed', ?, 1, 9999, ?)").run(source, item, run,
        JSON.stringify({ item, kind: "user_message", status: "completed", run, ts: 1, data } satisfies RecordBody));
    put("itm_steer", second.run, { origin: "user", delivery: "steer", text: "steer" });
    put("itm_task_result_x", second.run, { origin: "user", delivery: "queue", text: "result" });
    put("itm_artifact", second.run, { origin: "user", delivery: "new", via: { kind: "artifact" }, text: "reply" });
    for (const item of ["itm_steer", "itm_task_result_x", "itm_artifact", second.run, "itm_thread"]) {
      expect([item, (await call(h.fork(source, item))).reason]).toEqual([item, "invalid"]);
    }
    await rejected(h.fork(source, "itm_missing"), "unknown_item");
    // A turn that has not ended is no anchor.
    store.log.db.query("UPDATE items SET body = json_set(body, '$.status', 'running') WHERE thread = ? AND item = ?").run(source, second.run);
    await rejected(h.fork(source, second.reply), "invalid");
  });
});

describe("admission", () => {
  test("checks in order, each leaving only its ledger entry", async () => {
    const db = h.daemon.store.log.db;
    const persist = () => JSON.stringify({
      source: sourceState(),
      records: db.query("SELECT epoch, seq, hex(payload) AS payload FROM records WHERE thread = ? ORDER BY epoch, seq").all(source),
      tasks: db.query("SELECT * FROM subtask_parent ORDER BY attempt").all(),
      targetTasks: db.query("SELECT * FROM subtask_target ORDER BY attempt").all(),
      bindings: db.query("SELECT * FROM native_sessions WHERE thread = ?").all(source),
      handoff: db.query("SELECT * FROM runtime_handoff WHERE thread = ?").all(source),
    });
    const before = persist();
    const unknown = h.fx.newThread().thread;
    const cases: [Record<string, unknown>, string][] = [
      [{ ...h.fork(source, first.reply), nonce: "AAAA" }, "bad_thread_id"],
      [{ ...h.fork(source, first.reply), method: "native" }, "unavailable"],
      [h.fork(unknown, first.reply), "unknown_thread"],
      [{ ...h.fork(source, first.reply), expectedRuntimeEpoch: 3 }, "stale_runtime"],
      [{ ...h.fork(source, "itm_missing"), expectedRuntimeEpoch: 0 }, "unknown_item"],
      [{ ...h.fork(source, first.reply), mode: "auto_edit" }, "unsupported_setting"],
      [{ ...h.fork(source, first.reply), profile: "dsh_native_default" }, "invalid"],
      [{ ...h.fork(source, first.reply), workspace: "worktree" }, "not_a_repo"],
    ];
    for (const [body, reason] of cases) {
      await rejected(body, reason);
      expect(h.daemon.store.thread(body.thread as string)).toBeNull();
      expect(h.daemon.store.preparedThread(body.thread as string)).toBeNull();
      expect(h.daemon.store.forkSeed(body.thread as string)).toBeNull();
      expect(h.daemon.store.forkIntent(body.thread as string)).toBeUndefined();
      expect(h.daemon.store.log.db.query("SELECT item FROM items WHERE thread = ?").all(String(body.thread))).toEqual([]);
      expect(persist()).toBe(before);
      expect(markers()).toEqual([]);
    }
  });

  test("refuses a child or unrecovered source and a machine sender", async () => {
    const child = await h.fx.createThread("claude");
    const turn = await h.turn(child, "work");
    h.daemon.store.log.db.query("UPDATE items SET body = json_set(body, '$.data.parent', json('{\"thread\":\"thr_p\"}')) WHERE thread = ? AND item = 'itm_thread'").run(child);
    await rejected(h.fork(child, turn.reply), "unsupported_target");
    (h.daemon.bosund as unknown as { recovered: Set<string> }).recovered.delete(source);
    await rejected(h.fork(source, first.reply), "busy");
  });
});

test("neither op is accepted from a machine, and neither writes the source", async () => {
  const peer = new TestClient(h.fx.peer, () => h.fx.relay.port!, h.fx.machine, h.fx.client.list, true);
  await peer.connect();
  const before = sourceState();
  const settle = { op: "thread_fork_seed_settle", thread: source, item: first.message, attempt: "fsa_" + "a".repeat(26), choice: "without" };
  for (const body of [h.fork(source, first.reply), settle]) {
    expect(await peer.result(await peer.command(body))).toMatchObject({ outcome: "rejected", reason: "not_client" });
  }
  expect(sourceState()).toBe(before);
  peer.disconnect();
});

test("with the switch off both commands are unsupported", async () => {
  setThreadForkEnabled(false);
  await rejected(h.fork(source, first.reply), "unsupported_op");
  setThreadForkEnabled(true);
});

test("a fork of a fork carries the first fork's own turns, and nothing after the cut", async () => {
  const early = h.fork(source, first.reply);
  await accepted(early);
  await h.fx.follow(early.thread);
  const turn = await h.turn(early.thread, "a question in the fork");
  const sent = h.native.starts.find(start => start.thread === early.thread)!.input.recoveredContext!;
  expect(sent).toContain("first question");
  expect(sent).not.toContain("second question");
  const again = h.fork(early.thread, turn.reply);
  await accepted(again);
  expect(header(again.thread).forkedFrom).toMatchObject({ sourceThread: early.thread, through: turn.run });
  await h.fx.follow(again.thread);
  await h.turn(again.thread, "a question in the second fork");
  const later = h.native.starts.find(start => start.thread === again.thread)!.input.recoveredContext!;
  expect(later).toContain("a question in the fork");
  // The first fork's seed was a prompt prefix, not a record, so it does not travel on.
  expect(later).not.toContain("first question");
});

test("a source child finishing after the fork reports only to the source", async () => {
  const task = await pausedChild({ withAnchor: true });
  try {
    const fork = task.fx.newThread();
    expect(await task.fx.client.call({
      op: "thread_fork", ...fork, sourceThread: task.thread, item: task.anchor,
      expectedRuntimeEpoch: 0, method: "context", mode: "approval_required",
    })).toMatchObject({ outcome: "accepted", thread: fork.thread });
    task.child.next = "complete";
    expect(await task.resume()).toMatchObject({ outcome: "accepted" });
    await task.released("done");
    const resultItem = "itm_task_result_" + task.attempt;
    await task.fx.client.waitFor(task.thread, item => item.item === resultItem, "source task result");
    expect(task.parent.bosund.subtasks.journal.parent(task.attempt)?.parentThread).toBe(task.thread);
    await task.fx.follow(fork.thread);
    await task.fx.client.waitFor(fork.thread, item => item.item === "itm_thread_forked");
    expect(task.fx.client.items(fork.thread).map(item => item.kind)).toEqual(["thread", "notice"]);
    expect(task.parent.store.item(fork.thread, task.task)).toBeNull();
    expect(task.parent.store.item(fork.thread, resultItem)).toBeNull();
  } finally {
    await task.cleanup();
  }
}, 20_000);

test("a source reference answers not_found from the fork", async () => {
  const runtime = h.daemon.bosund.threads.get(source)!;
  const seq = h.fx.client.records.get(source)!.find(entry => entry.body.item === first.reply)!.seq;
  const ref = timelineReferenceBody(source, h.fx.machine.device, { type: "message_text", text: "source snapshot" }, Date.now(),
    false, { item: first.reply, sourceEpoch: 0, sourceSeq: seq, selection: [0, "source snapshot".length] });
  runtime.writer.write(ref);
  const body = h.fork(source, second.reply);
  await accepted(body);
  const read = (thread: string) => {
    const caller: TaskCaller = {
      thread, run: first.run, runtimeGen: "fixture", mode: "approval_required",
      toolTimeoutSec: 10, signal: new AbortController().signal, current: () => true,
    };
    const daemon = h.daemon.bosund as unknown as {
      readTaskReference(caller: TaskCaller, input: { ref: string }): Promise<unknown>;
    };
    return daemon.readTaskReference(caller, { ref: ref.item });
  };
  expect(await read(source)).toMatchObject({ text: "source snapshot" });
  await expect(read(body.thread)).rejects.toMatchObject({ code: "not_found" });
});

describe("replay", () => {
  test("an exact intent answers under any command id after the source moved on or was deleted", async () => {
    const body = h.fork(source, first.reply);
    const done = await accepted(body);
    expect(await call(body, done.id)).toMatchObject({ outcome: "accepted", thread: body.thread });
    h.daemon.store.log.db.query("DELETE FROM thread_state WHERE thread = ?").run(source);
    await accepted(body);
    await accepted({ ...body, workspace: "shared" });
    for (const change of [{ item: second.reply }, { mode: "read_only" }, { workspace: "worktree" }, { method: "native" }]) {
      await rejected({ ...body, ...change }, "thread_exists");
    }
    // A creation naming a fork's id is not that fork.
    await rejected({ op: "thread_create", thread: body.thread, nonce: body.nonce, project: h.fx.project.id, runtime: "claude",
      mode: "approval_required" }, "thread_exists");
    spyOn(h.daemon.store, "deletionFenced").mockImplementation(thread => thread === body.thread);
    await rejected(body, "thread_exists");
  });

  test("the same command is re-admitted after its refusal expires from the ledger", async () => {
    const body = { ...h.fork(source, first.reply), expectedRuntimeEpoch: 1 };
    const refusal = await call(body);
    expect(refusal).toMatchObject({ outcome: "rejected", reason: "stale_runtime" });
    const db = h.daemon.store.log.db;
    db.query("UPDATE items SET body = json_set(body, '$.data.runtimeEpoch', 1) WHERE thread = ? AND item = 'itm_thread'").run(source);
    expect(await call(body, refusal.id)).toMatchObject({ outcome: "rejected", reason: "stale_runtime" });
    db.query("UPDATE command_ledger SET processed_at = 0 WHERE id = ?").run(refusal.id);
    h.daemon.store.pruneCommands(1);
    expect(db.query("SELECT id FROM command_ledger WHERE id = ?").get(refusal.id)).toBeNull();
    // The relay also deduplicates IDs. Redeliver at the writer boundary to exercise its own expiry policy.
    const client = h.fx.client;
    client.results.delete(refusal.id);
    await h.daemon.bosund.handleCommand({ ...buildCommand({
      list: client.list, from: client.keys, to: h.fx.machine.device, id: refusal.id, body,
    }) });
    expect(h.daemon.store.ledger(client.keys.device, refusal.id)?.outcome).toBe("accepted:applied");
    expect(header(body.thread).forkedFrom).toMatchObject({ sourceThread: source, anchor: first.reply });
  });

  test("a refusal before prepare is re-admitted under current state by a new command", async () => {
    const body = { ...h.fork(source, first.reply), expectedRuntimeEpoch: 7 };
    const result = await call(body);
    expect(result).toMatchObject({ reason: "stale_runtime" });
    expect(await call(body, result.id)).toMatchObject({ reason: "stale_runtime" });
    await accepted({ ...body, expectedRuntimeEpoch: 0 });
  });
});

type Held = (bosund: Record<string, any>) => void;
/** Changes of authority between prepare and genesis, each with its durable reason. */
const CHANGES: [string, Held, string][] = [
  ["a local route change of runtime", b => b.opts.store.setRuntimeRoute(source, "codex", null, null), "stale_runtime"],
  ["a settings model change", b => b.opts.store.updateThreadSettings(source, {}, { model: "other", effort: null, fast: false }), "stale_runtime"],
  ["a settings fast change", b => b.opts.store.updateThreadSettings(source, {}, { model: null, effort: null, fast: true }), "stale_runtime"],
  ["a narrowed source mode", b => b.opts.store.setPermissionMode(source, "read_only"), "unsupported_setting"],
  ["a deleted source", b => b.opts.store.log.db.query("DELETE FROM thread_state WHERE thread = ?").run(source), "closed"],
];

describe("authority between prepare and genesis", () => {
  test.each(CHANGES)("%s rejects every joined command durably", async (_name, change, reason) => {
    const body = h.fork(source, first.reply);
    const grant = holdSelfGrant(h.daemon.bosund, body.thread, h.fx.machine.device);
    const one = await h.fx.client.command(body);
    await grant.reached();
    expect(markers()).toEqual([{ thread: body.thread }]);
    expect(h.fx.client.results.has(one)).toBe(false);
    change(h.daemon.bosund as unknown as Record<string, any>);
    grant.release();
    expect(await h.fx.client.result(one)).toMatchObject({ outcome: "rejected", reason, thread: body.thread });
    expect(h.daemon.store.preparedThread(body.thread)?.rejected).toBe(reason as never);
    expect(h.daemon.store.thread(body.thread)).toBeNull();
    expect(markers()).toEqual([]);
    expect(h.daemon.store.forkSeed(body.thread)).toBeNull();
    await rejected(body, reason);
  });

  test("a lowered cap and a removed project reject too", async () => {
    let removed = false;
    const projects = new StaticProjectRegistry([h.fx.project]);
    const resolve = projects.resolve.bind(projects);
    projects.resolve = id => removed ? undefined : resolve(id);
    h.native.cap = "full_access";
    await h.restart({ projects });
    const wide = await h.fx.createThread("claude", { mode: "auto_edit" });
    const turn = await h.turn(wide, "work");
    const changes: [Record<string, unknown>, () => void, string][] = [
      [h.fork(wide, turn.reply, { mode: "auto_edit" }), () => { h.native.cap = "approval_required"; }, "unsupported_setting"],
      [h.fork(source, first.reply), () => { removed = true; }, "project_removed"],
    ];
    for (const [body, change, reason] of changes) {
      const grant = holdSelfGrant(h.daemon.bosund, body.thread as string, h.fx.machine.device);
      const id = await h.fx.client.command(body);
      await grant.reached();
      change();
      grant.release();
      expect(await h.fx.client.result(id)).toMatchObject({ outcome: "rejected", reason });
    }
  });

  test("a fork delivered without a current relay session does not finalize or acknowledge", async () => {
    const body = h.fork(source, first.reply);
    const client = h.fx.client;
    const id = "cmd_fork_disconnected";
    const relay = (h.daemon.bosund as unknown as { relay: { send(message: { t: string; id?: string }): void } }).relay;
    const send = spyOn(relay, "send");
    try {
      await h.daemon.bosund.handleCommand({ ...buildCommand({
        list: client.list, from: client.keys, to: h.fx.machine.device, id, body,
      }) }, -1);
      expect(send.mock.calls.some(([message]) => message.t === "ack" && message.id === id)).toBe(false);
      expect(h.daemon.store.ledger(client.keys.device, id)).toBeNull();
      expect(h.daemon.store.thread(body.thread)).toBeNull();
      expect(client.results.has(id)).toBe(false);
    } finally {
      send.mockRestore();
    }
  });

  test("a preparation joins a second command id and completes as a fork after a restart", async () => {
    const body = h.fork(source, first.reply);
    const before = sourceState();
    const grant = holdSelfGrant(h.daemon.bosund, body.thread, h.fx.machine.device);
    const one = await h.fx.client.command(body);
    await grant.reached();
    const two = await h.fx.client.command(body);
    grant.drop();
    await h.restart();
    expect(await h.fx.client.result(one)).toMatchObject({ outcome: "accepted", thread: body.thread });
    expect(await h.fx.client.result(two)).toMatchObject({ outcome: "accepted", thread: body.thread });
    expect(header(body.thread).forkedFrom).toMatchObject({ anchor: first.reply });
    expect(h.daemon.store.forkSeed(body.thread)).toMatchObject({ state: "pending" });
    expect(markers()).toEqual([]);
    expect(sourceState()).toBe(before);
  });
});

describe("authority during the asynchronous phase", () => {
  test.each(CHANGES.filter(([name]) => name !== "a settings fast change" && name !== "a settings model change"))(
    "%s while a worktree is reserved is decided by the final snapshot", async (name, change, reason) => {
      const repo = join(h.fx.dir, "repo");
      mkdirSync(repo);
      for (const args of [["init", "-q", "-b", "main"], ["-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "--allow-empty", "-m", "base"]]) {
        expect(Bun.spawnSync(["git", ...args], { cwd: repo }).exitCode).toBe(0);
      }
      await h.restart({ projects: new StaticProjectRegistry([{ id: h.fx.project.id, path: repo }]), github: { executable: "/usr/bin/false" } });
      source = await h.fx.createThread("claude");
      const turn = await h.turn(source, "in a repository");
      const bosund = h.daemon.bosund as unknown as Record<string, any>;
      const reserve = bosund.workspaces.reserve.bind(bosund.workspaces);
      spyOn(bosund.workspaces, "reserve" as never).mockImplementation((async (...args: unknown[]) => {
        const path = await reserve(...args);
        change(bosund);
        return path;
      }) as never);
      const body = h.fork(source, turn.reply, { workspace: "worktree" });
      // The final snapshot reads current state: each change reports the check that sees it first.
      const first = name === "a local route change of runtime" ? undefined : name === "a deleted source" ? "unknown_thread" : reason;
      const result = await call(body);
      if (first) expect(result).toMatchObject({ outcome: "rejected", reason: first });
      else expect(result).toMatchObject({ outcome: "accepted" });
      expect(h.daemon.store.preparedThread(body.thread)).toBeNull();
      expect(markers()).toEqual([]);
    });
});

describe("the workspace", () => {
  test("a worktree starts from a commit and says what was not copied", async () => {
    const repo = join(h.fx.dir, "repo");
    mkdirSync(repo);
    const git = (...args: string[]) => expect(Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd: repo }).exitCode).toBe(0);
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "base");
    git("switch", "-qc", "source-branch");
    git("commit", "-q", "--allow-empty", "-m", "source branch tip");
    const tip = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: repo }).stdout.toString().trim();
    git("switch", "-q", "main");
    git("remote", "add", "origin", "https://github.com/fixture/example.git");
    await h.restart({ projects: new StaticProjectRegistry([{ id: h.fx.project.id, path: repo }]), github: { executable: "/usr/bin/false" } });
    source = await h.fx.createThread("claude");
    const turn = await h.turn(source, "in a repository");
    const clean = h.fork(source, turn.reply, { workspace: "worktree", base: "source-branch" });
    await accepted(clean);
    expect(notice(clean.thread)).toMatchObject({ workspace: "worktree", changesNotCopied: false, level: "info" });
    const cwd = h.daemon.store.thread(clean.thread)!.cwd;
    expect(cwd).not.toBe(repo);
    const saved = h.daemon.store.log.db.query<{ data: string }, [string]>(
      "SELECT data FROM isolated_workspaces WHERE id = ?",
    ).get(clean.thread);
    expect(JSON.parse(saved!.data)).toMatchObject({
      baseCommit: tip, baseRef: "refs/heads/source-branch", prTarget: { repo: "fixture/example", base: "source-branch" },
    });
    expect(Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd }).stdout.toString().trim()).toBe(tip);
    await Bun.write(join(repo, "uncommitted.txt"), "changed");
    const dirty = h.fork(source, turn.reply, { workspace: "worktree", base: "main" });
    await accepted(dirty);
    expect(notice(dirty.thread)).toMatchObject({ changesNotCopied: true, level: "warning" });
    expect(String(notice(dirty.thread).text)).toEndWith("原工作区中未提交的改动没有带过来。");
    const shared = h.fork(source, turn.reply);
    await accepted(shared);
    expect(notice(shared.thread)).toMatchObject({ workspace: "same", changesNotCopied: false });
    // From a source in its own worktree, the shared workspace is the project's checkout.
    await h.fx.follow(clean.thread);
    const nested = await h.turn(clean.thread, "in the worktree");
    const back = h.fork(clean.thread, nested.reply);
    await accepted(back);
    expect(notice(back.thread)).toMatchObject({ workspace: "checkout", changesNotCopied: false });
    expect(h.daemon.store.thread(back.thread)!.cwd).toBe(repo);
    git("-C", cwd, "commit", "-q", "--allow-empty", "-m", "fork work");
    const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd }).stdout.toString().trim();
    const integration = () => JSON.parse(h.daemon.store.log.db.query<{ data: string }, [string]>(
      "SELECT data FROM isolated_workspaces WHERE id = ?",
    ).get(clean.thread)!.data).integration;
    await h.daemon.bosund.sweepWorkspaces();
    expect(integration()).toBeNull();
    git("branch", "-f", "source-branch", head);
    await h.daemon.bosund.sweepWorkspaces();
    expect(integration()).toMatchObject({ head, method: "ancestry" });
  });
});
