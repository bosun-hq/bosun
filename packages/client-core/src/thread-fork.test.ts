import { afterEach, expect, test } from "bun:test";
import { closeSessions, createAccountHarness, until, type Wire } from "./live-session-account.fixture.ts";
import {
  DesktopBridgeDataSource, forkMachine, forkModes, forkOrigin, forkPoints, provenFork,
  type Machine, type NoticeItem, type ThreadSummary, type TimelineItem,
} from "./index.ts";

afterEach(closeSessions);

const user = (id: string, run: string, more: object = {}): TimelineItem => ({ kind: "user", id, md: id, ts: 1, run, opensTurn: true, ...more });
const agent = (id: string, run: string, more: object = {}): TimelineItem => ({ kind: "assistant", id, md: id, ts: 1, run, streaming: false, ...more });

test("offers the messages of turns that have ended, with how much the new thread keeps", () => {
  const { opensTurn: _, ...steer } = user("u1b", "r1") as Extract<TimelineItem, { kind: "user" }>;
  const items = [user("u1", "r1"), steer, agent("a1", "r1"), user("u2", "r2"), agent("a2", "r2", { interrupted: true }), user("u3", "r3"), agent("a3", "r3")];
  const shown = (running: boolean) => [...forkPoints(items, running)].map(([id, { kind, kept }]) => [id, kind, kept]);
  const ended = [["u1", "message", 0], ["a1", "reply", 1], ["u2", "message", 1]];
  expect(shown(true)).toEqual(ended);
  expect(shown(false)).toEqual([...ended, ["u3", "message", 2], ["a3", "reply", 3]]);
});

test("a fork never gets a wider mode than its source or its machine allow", () => {
  const thread = { location: { machineId: "m", projectId: "p", runtimeId: "claude", permissionMode: "auto_edit", workspaceMode: "main" } } as ThreadSummary;
  const machine = { id: "m", online: true, supportsFork: true, permissionCap: "full_access" } as Machine;
  expect(forkModes(thread, machine)).toEqual(["read_only", "approval_required", "auto_edit"]);
  expect(forkModes(thread, { ...machine, permissionCap: "approval_required" })).toEqual(["read_only", "approval_required"]);
  expect(forkMachine(thread, [machine])).toBe(machine);
  expect(forkMachine({ ...thread, imported: true }, [machine])).toBeUndefined();
  expect(forkMachine(thread, [{ ...machine, supportsFork: false }])).toBeUndefined();
});

test("forks a thread in the browser, asks again with the same request, and reads where the new one came from", async () => {
  const h = await createAccountHarness();
  h.header();
  const session = await h.connect(h.phone);
  await until(() => session.connection() === "connected" && Boolean(session.thread(h.thread)));
  h.announce({ threadFork: true });
  await until(() => session.machines().some(m => m.supportsFork));
  h.publish({ item: "itm_u", kind: "user_message", run: "run_1", ts: 5, status: "completed", data: { text: "修登录", origin: "user", delivery: "new" } });
  h.publish({ item: "itm_a", kind: "assistant_message", run: "run_1", ts: 6, status: "completed", data: { markdown: "好了" } });
  h.publish({ item: "itm_c", kind: "compaction", run: "run_1", ts: 7, status: "completed", data: { beforeTokens: 9000, afterTokens: 700 } });
  await until(() => session.thread(h.thread)!.items.length === 3);
  const { items } = session.thread(h.thread)!;
  expect([...forkPoints(items, false).keys()]).toEqual(["itm_u", "itm_a"]);
  expect(items.at(-1)).toMatchObject({ title: "上下文已压缩", body: "上下文从约 9,000 个 token 压缩到 700，原始记录仍可查看。" });

  const sent: Wire[] = [];
  let reply: Wire = { outcome: "rejected", reason: "busy" };
  h.onCommand(envelope => {
    const { ckpt: _, ...body } = h.openBody(envelope);
    if (body.op !== "thread_fork") return;
    sent.push(body);
    h.reply(envelope, reply);
  });
  const ask = () => session.forkThread({ threadId: h.thread, item: "itm_a", mode: "approval_required", workspace: "shared" });
  await expect(ask()).rejects.toMatchObject({ code: "busy" });
  reply = { outcome: "accepted", disposition: "applied" };
  const id = await ask();
  expect(sent[1]).toEqual({
    op: "thread_fork", thread: id, nonce: sent[1]!.nonce, sourceThread: h.thread, item: "itm_a", expectedRuntimeEpoch: 0, method: "context",
    mode: "approval_required", workspace: "shared",
  });
  expect(sent[1]!.nonce).not.toBe(sent[0]!.nonce);
  expect(session.thread(id)!.summary).toMatchObject({ title: "新会话", location: { machineId: h.machine.device, permissionMode: "approval_required" } });

  // The relay refuses a request without the key for good, and the answer can come before the key.
  const asked = () => h.received.filter(({ msg }) => msg.t === "sub" && msg.thread === id).length;
  expect(asked()).toBe(0);
  h.grantThread(id, String(sent[1]!.nonce));
  await until(() => asked() === 1);
});

test("the desktop app keeps the request of a fork that got no answer, and trusts a notice only with the header behind it", async () => {
  const source = "thr_" + "a".repeat(26);
  const lineage = { sourceThread: source, anchor: "itm_a", through: "run_1", method: "context", seed: "excerpt" };
  const calls: Wire[] = [];
  let answer: Wire = { ok: false, code: "delivery_unknown" };
  const summary = { machineId: "dev_a", machineName: "A", runtime: "claude", permissionMode: "auto_edit", workspaceMode: "main_dir", updatedAtMs: 1 };
  const notice = (data: object) => ({ kind: "notice", id: "itm_thread_forked", tone: "info", text: "", ts_ms: 1, data: { code: "thread_forked", ...data } });
  const detail = (id: string, forkedFrom: unknown, timeline: unknown[], turns = {}) => ({ summary: { ...summary, id, title: id, forkedFrom }, timeline, queuedMessages: [], turns });
  const bridge = new DesktopBridgeDataSource({ baseUrl: "http://127.0.0.1:1", token: "t", client: "bosun-desktop" }, {
    state: { machines: [], threads: [], projects: [], subtasks: [] },
    threadDetails: {
      thr_f: detail("thr_f", lineage, [notice({ ...lineage, changesNotCopied: true })]),
      [source]: detail(source, undefined, [
        { kind: "user_message", id: "itm_u", text: "修登录", ts_ms: 1 }, { kind: "assistant_message", id: "itm_a", markdown: "好了", ts_ms: 2 },
      ], { itm_u: { run: "run_1", opens: true }, itm_a: { run: "run_1" } }),
    },
  } as never, { fetchImpl: async (_, init) => { calls.push(JSON.parse(String(init?.body))); return Response.json(answer); } });
  expect([...forkPoints(bridge.thread(source)!.items, false).keys()]).toEqual(["itm_u", "itm_a"]);
  const fork = bridge.thread("thr_f")!;
  const said = (fork.items[0] as NoticeItem).fork;
  expect(provenFork(said, fork.summary.forkedFrom)).toMatchObject({ code: "thread_forked", changesNotCopied: true });
  expect(provenFork(said, { ...fork.summary.forkedFrom!, anchor: "itm_other" })).toBeUndefined();
  expect(forkOrigin(fork.summary, [bridge.thread(source)!.summary])).toMatchObject({ title: `从「${source}」分叉`, anchor: "itm_a" });

  const ask = () => bridge.forkThread({ threadId: source, item: "itm_a", mode: "auto_edit", workspace: "worktree" });
  await expect(ask()).rejects.toMatchObject({ code: "delivery_unknown" });
  answer = { ok: true, outcome: { kind: "threadCreated", threadId: "thr_new" } };
  expect(await ask()).toBe("thr_new");
  expect(calls[0]).toMatchObject({ kind: "forkThread", thread: source, item: "itm_a", workspace: "worktree" });
  expect(calls[1]).toEqual(calls[0]!);
});

test("the desktop app shows a switch of runtimes from the record of the daemon", () => {
  const id = "thr_" + "b".repeat(26);
  const data = {
    code: "runtime_switched", runtimeEpoch: 1, from: { runtime: "codex", model: "gpt", effort: "max", mode: "auto_edit" },
    to: { runtime: "agy", model: "gemini-4-carbon", effort: null, mode: "auto_edit" },
  };
  const summary = { machineId: "dev_a", machineName: "A", runtime: "agy", permissionMode: "auto_edit", workspaceMode: "main_dir", updatedAtMs: 1, id, title: id };
  const bridge = new DesktopBridgeDataSource({ baseUrl: "http://127.0.0.1:1", token: "t", client: "bosun-desktop" }, {
    state: { machines: [], threads: [], projects: [], subtasks: [] },
    threadDetails: { [id]: { summary, timeline: [{ kind: "notice", id: "ntc_s", tone: "info", text: "", ts_ms: 7, data }], queuedMessages: [], turns: {} } },
  } as never, {});
  expect(bridge.thread(id)!.items).toMatchObject([{ kind: "notice", id: "ntc_s", ts: 7, title: "换到 Antigravity", change: { kind: "runtime", epoch: 1 } }]);
});
