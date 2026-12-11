// Reassign and give-up between two daemons, two clients and a relay (protocol §§5.5.1, 8.1b, 8.8): one winner among
// racing commands, a preview replayed only to a requester that may still read, an offline or removed machine, and a
// relay that sees only ciphertext.
import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { addEntry, buildCommand, createDevice, deviceSigner, joinRequest, revokeEntry } from "@bosun/identity";
import { parseTaskReassign, reassignAction, retryActionDigest, type CommandResultBody, type HandoffPreview,
  type ReassignDestination, type TaskReassign } from "@bosun/protocol";
import { RemoteRecall } from "../recall/remote.ts";
import { TestClient, until } from "../testing/e2e.ts";
import { pausedChild, type PausedChild, type PausedChildOptions } from "../testing/stop-proof.ts";
import type { CarryFetch } from "./index.ts";

setDefaultTimeout(40_000);
let t: PausedChild;
const more: TestClient[] = [];
afterEach(async () => {
  for (const client of more.splice(0)) client.disconnect();
  await t?.cleanup();
});

const replacement = () => `${t.task}.a2`;
const journal = () => t.parent.bosund.subtasks.journal;
const old = () => journal().parent(t.attempt)!;
const next = () => journal().parent(replacement());
const to = (): ReassignDestination => ({ target: t.fx.machine.device, project: t.fx.project.id, runtime: "claude" });
type Result = CommandResultBody & { id: string; outcome: string; reason?: string; handoff?: HandoffPreview };

async function paused(options: Omit<PausedChildOptions, "pauseActions"> = {}) {
  t = await pausedChild({ ...options, pauseActions: true });
  const card = await t.fx.client.waitFor(t.thread, item => item.item === t.task && item.data.state === "paused" &&
    item.data.reassign !== undefined, "paused card with a reassign offer");
  const offer: TaskReassign = parseTaskReassign(card.data.reassign);
  const pauseId = (card.data.limit as { pauseId: string }).pauseId;
  const preview = { op: "task_handoff_preview", thread: t.thread, task: t.task, attempt: t.attempt, origin: "user" } as const;
  const body = (destination = to(), change: Record<string, unknown> = {}) => ({
    op: "task_retry", thread: t.thread, task: t.task, attempt: t.attempt,
    action: retryActionDigest(reassignAction(offer.action, destination, "test-model")!), mode: offer.mode, origin: "user",
    to: destination, ...change,
  });
  const call = (command: Record<string, unknown>, client = t.fx.client, id?: string) =>
    client.call(command, id ? { id } : {}) as Promise<Result>;
  return { offer, pauseId, preview, body, call };
}

/** Another of the account's clients, with its own keys. */
async function secondClient() {
  const keys = createDevice("client");
  const { list } = t.fx.client;
  const entry = addEntry(list, deviceSigner(t.fx.client.keys), joinRequest(keys, t.fx.account), 10);
  list.append(entry);
  await t.fx.client.publish(entry);
  const client = new TestClient(keys, () => t.fx.relay.port!, t.fx.machine, list, true);
  more.push(client);
  await client.connect();
  return client;
}

/** The same signed command delivered to the daemon again; the relay itself drops a repeated id. */
function redeliver(body: Record<string, unknown>, id: string): Promise<void> {
  const envelope = buildCommand({ list: t.fx.client.list, from: t.fx.client.keys, to: t.fx.machine.device, id,
    body: body as { op: string } });
  return t.parent.bosund.handleCommand(envelope as unknown as Record<string, unknown>);
}

/** The daemon's history reads, counted and, when asked, held until released. */
function reads() {
  const bosund = t.parent.bosund as unknown as { readCarry(source: CarryFetch): Promise<unknown> };
  const read = bosund.readCarry.bind(bosund);
  const state = { count: 0, held: undefined as Promise<void> | undefined, fail: false };
  bosund.readCarry = async source => {
    state.count++;
    await state.held;
    return state.fail ? { failed: true } : read(source);
  };
  return state;
}

test("two clients reassign the same attempt at once: one replacement, one cancel, one retry spent", async () => {
  const { body, call } = await paused();
  const other = await secondClient();
  const results = await Promise.all([call(body()), call(body(), other)]);
  expect(results.map(result => result.outcome === "accepted" ? "applied" : result.reason).sort())
    .toEqual(["applied", "stale_attempt"]);
  expect(journal().userRetriesUsed(t.task)).toBe(1);
  expect(journal().parents().filter(row => row.task === t.task)).toHaveLength(2);
  await until(() => next()?.state === "done", 10_000, "replacement done");
  expect(old().state).toBe("cancelled");
  expect(t.parentStarts.filter(input => input.message.text === "hit limit")).toHaveLength(1);
});

for (const fail of [false, true]) {
  test(`a command held on a ${fail ? "failing" : "good"} history read blocks nothing, and loses to the reassign applied meanwhile`,
    async () => {
      const { body, call, preview, pauseId } = await paused();
      const shown = (await call(preview)).handoff!;
      const read = reads();
      const gate = Promise.withResolvers<void>();
      read.held = gate.promise;
      read.fail = fail;
      const carry = { pauseId, boundary: shown.boundary, excerpt: shown.excerpt };
      const command = body(to(), { carry });
      const id = "cmd_held_carry";
      await t.fx.client.command(command, { id });
      await until(() => read.count === 1, 5000, "one read");
      // The same command again while the first read is out.
      const again = redeliver(command, id);
      const other = await secondClient();
      // Other commands are not behind the read.
      expect(await call(body(), other)).toMatchObject({ outcome: "accepted" });
      gate.resolve();
      expect(await t.fx.client.result(id, 8000)).toMatchObject({ outcome: "rejected", reason: "stale_attempt" });
      await again;
      await Bun.sleep(200);
      expect(read.count).toBe(1);
      expect(t.fx.client.replies.get(id)).toHaveLength(1);
      expect(journal().userRetriesUsed(t.task)).toBe(1);
      expect(journal().reassignIntent(replacement())!.intent.carry).toBeUndefined();
    });
}

/** What the daemon puts in a mailbox. The relay keeps an acknowledged result id, so a client sees a replay only here. */
function mailbox() {
  const bosund = t.parent.bosund as unknown as { sendMailbox(text: string): boolean };
  const send = bosund.sendMailbox.bind(bosund);
  const sent: string[] = [];
  bosund.sendMailbox = text => {
    sent.push(text);
    return send(text);
  };
  return sent;
}
const stored = (id: string) => t.parent.store.log.db.query<{ result: string; result_id: string }, [string]>(
  "SELECT result, result_id FROM command_ledger WHERE id = ?").get(id)!;

/** The content of every table except the reply ledger's. */
function everythingElse() {
  const db = t.parent.store.log.db;
  const tables = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
    .map(row => row.name).filter(name => !["command_ledger", "command_payloads", "command_frames"].includes(name));
  return Object.fromEntries(tables.map(name => [name, JSON.stringify(db.query(`SELECT * FROM ${name}`).all())]));
}

test("a preview writes only its reply, and an exact replay sends the original bytes without reading again", async () => {
  const { preview, call } = await paused();
  await Bun.sleep(200);
  const read = reads();
  const before = everythingElse();
  const gate = Promise.withResolvers<void>();
  read.held = gate.promise;
  const id = "cmd_preview_once";
  await t.fx.client.command(preview, { id });
  await until(() => read.count === 1, 5000, "one read");
  const again = redeliver(preview, id);
  await Bun.sleep(100);
  expect(read.count).toBe(1);
  gate.resolve();
  await again;
  const first = await t.fx.client.result(id, 8000) as Result;
  expect(first.outcome).toBe("accepted");
  await Bun.sleep(200);
  expect(read.count).toBe(1);
  expect(t.fx.client.replies.get(id)).toHaveLength(1);
  const after = everythingElse();
  expect(Object.keys(after).filter(name => after[name] !== before[name])).toEqual([]);

  const original = stored(id);
  const sent = mailbox();
  await redeliver(preview, id);
  await until(() => sent.includes(original.result), 8000, "replayed reply");
  expect(stored(id)).toEqual(original);
  expect(read.count).toBe(1);
});

const refusedReplays: [string, () => () => void][] = [
  ["the requester revoked", () => {
    const list = t.parent.bosund as unknown as { opts: { identity: { list: { isActive(device: string): boolean } } } };
    const active = list.opts.identity.list.isActive.bind(list.opts.identity.list);
    const spy = spyOn(list.opts.identity.list, "isActive")
      .mockImplementation(device => device === t.fx.client.keys.device ? false : active(device));
    return () => spy.mockRestore();
  }],
  ["the parent thread fenced for deletion", () => {
    const store = t.parent.store;
    const fenced = store.deletionFenced.bind(store);
    const spy = spyOn(store, "deletionFenced").mockImplementation(thread => thread === t.thread || fenced(thread));
    return () => spy.mockRestore();
  }],
  ["the child thread fenced for deletion", () => {
    const store = t.parent.store;
    const fenced = store.deletionFenced.bind(store);
    const spy = spyOn(store, "deletionFenced").mockImplementation(thread => thread === t.childThread || fenced(thread));
    return () => spy.mockRestore();
  }],
  ["the remote child deleted at the account service", () => {
    const connect = RemoteRecall.connect.bind(RemoteRecall);
    const spy = spyOn(RemoteRecall, "connect").mockImplementation(async (...args) => {
      const connection = await connect(...args);
      connection.assertLive = async () => { throw new Error("thread deleted"); };
      return connection;
    });
    return () => spy.mockRestore();
  }],
  ["the account service unreachable", () => {
    const spy = spyOn(RemoteRecall, "connect").mockImplementation(async () => { throw new Error("unreachable"); });
    return () => spy.mockRestore();
  }],
];

for (const [name, block] of refusedReplays) {
  test(`a preview replay sends nothing with ${name}`, async () => {
    const { preview, call } = await paused();
    const id = "cmd_preview_gate";
    expect((await call(preview, t.fx.client, id)).outcome).toBe("accepted");
    const read = reads();
    const sent = mailbox();
    const reply = stored(id).result;
    const restore = block();
    try {
      await redeliver(preview, id);
      await Bun.sleep(700);
      expect(sent).not.toContain(reply);
      expect(read.count).toBe(0);
    } finally {
      restore();
    }
    // The gate was the reason: with it gone the same command replays.
    await redeliver(preview, id);
    await until(() => sent.includes(reply), 8000, "replayed reply");
  });
}

test("a carry that stays on the paused machine signs only the boundary and takes exactly what the preview showed", async () => {
  const { preview, call, body, pauseId } = await paused({ secondTargetRuntime: true });
  const shown = (await call(preview)).handoff!;
  const same = { target: t.fx.peer.device, project: t.fx.project.id, runtime: "claude" };
  expect(await call(body(same, { carry: { pauseId, boundary: shown.boundary } }))).toMatchObject({ outcome: "accepted" });
  expect(journal().reassignIntent(replacement())!.intent.carry)
    .toMatchObject({ kind: "same_machine", excerpt: shown.excerpt });
  expect(journal().userRetry(replacement())!.spawn.handoff)
    .toEqual({ fromAttempt: t.attempt, excerpt: shown.excerpt, text: shown.text });
});

test("with the old machine offline the reservation holds, other tasks run, and a cancel leaves the task blocked", async () => {
  const { body, call } = await paused();
  await t.stopTarget();
  expect(await call(body())).toMatchObject({ outcome: "accepted" });
  await Bun.sleep(200);
  expect(next()).toMatchObject({ state: "blocked", retiring: t.attempt });
  const other = await t.tool("spawn_task", { target: t.fx.machine.device, project: t.fx.project.id, runtime: "claude",
    text: "unrelated" }) as { task: string; attempt: string };
  expect(journal().parent(other.attempt)!.state).not.toBe("blocked");
  expect(journal().parent(other.attempt)!.state).not.toBe("queued");

  expect(await call({ op: "task_cancel", thread: t.thread, task: t.task, attempt: replacement(), origin: "user" }))
    .toMatchObject({ outcome: "accepted" });
  expect(next()).toMatchObject({ state: "cancelled", proof: "unsent" });
  // Its card already says it was never sent, before the old attempt has stopped and before any offer exists.
  const waiting = await t.fx.client.waitFor(t.thread, item => item.item === t.task && item.data.attempt === replacement() &&
    item.data.state === "cancelled", "cancelled card", 10_000);
  expect(waiting.data.contextSent).toMatchObject({ text: old().sentText, unsent: true });
  expect(waiting.data.retry).toBeUndefined();
  expect(waiting.data.reassign).toBeUndefined();
  const retry = { op: "task_retry", thread: t.thread, task: t.task, attempt: replacement(), action: "A".repeat(43),
    mode: "approval_required", origin: "user" };
  expect(await call(retry)).toMatchObject({ reason: "busy" });
  await t.startTargetAgain();
  await until(() => old().state === "cancelled", 15_000, "old attempt acknowledged");
  expect(t.parent.bosund.subtasks.taskRetirementPending(t.task)).toBe(false);
  // The card now offers the person's retry and reassign again, with the text the replacement was to send marked as unsent.
  const card = await t.fx.client.waitFor(t.thread, item => item.item === t.task && item.data.attempt === replacement() &&
    item.data.retry !== undefined && item.data.reassign !== undefined, "card with the offers", 10_000);
  expect(card.data.contextSent).toMatchObject({ text: old().sentText, unsent: true });
  expect(card.data.state).toBe("cancelled");
  const offered = card.data.retry as { action: Parameters<typeof retryActionDigest>[0]; mode: string };
  expect(await call({ ...retry, action: retryActionDigest(offered.action), mode: offered.mode }))
    .toMatchObject({ outcome: "accepted", disposition: "applied" });
});

test("a continue that finishes first keeps its result to the old attempt, and the replacement still runs", async () => {
  const { body, call } = await paused();
  t.child.next = "accept";
  // The child's machine holds what it sends, and later what it receives, until the continue has finished.
  const target = t.target.bosund as unknown as {
    sendMailbox(text: string): boolean;
    handleCommand(...args: unknown[]): Promise<void>;
  };
  const send = target.sendMailbox.bind(target);
  const handle = target.handleCommand.bind(target);
  const outgoing: string[] = [];
  const incoming: unknown[][] = [];
  target.sendMailbox = text => { outgoing.push(text); return true; };
  const resumed = t.resume();
  await until(() => t.child.starts.length === 1, 5000, "continue running");
  expect(old().state).toBe("paused");
  target.handleCommand = async (...args) => { incoming.push(args); };
  const offer = parseTaskReassign(t.parent.bosund.subtasks.reassignCard(old()));
  expect(await call({ ...body(), action: retryActionDigest(reassignAction(offer.action, to(), "test-model")!) }))
    .toMatchObject({ outcome: "accepted" });
  await until(() => incoming.length > 0, 5000, "cancel on its way");
  t.child.finish!("completed");
  await until(() => t.row()?.state === "done", 5000, "continue finished first");
  target.sendMailbox = send;
  target.handleCommand = handle;
  for (const text of outgoing) send(text);
  for (const args of incoming) await handle(...args);
  await resumed;

  await until(() => next()?.state === "done", 15_000, "replacement done");
  expect(old()).toMatchObject({ state: "done", current: false });
  expect(journal().userRetriesUsed(t.task)).toBe(1);
  expect(t.parent.bosund.subtasks.taskRetirementPending(t.task)).toBe(false);
});

test("a destination that ignores the carried block starts without it and nothing says it was delivered", async () => {
  const { preview, call, body, pauseId } = await paused();
  const shown = (await call(preview)).handoff!;
  // As a destination downgraded after the spawn was sealed: its parser does not know `handoff`.
  const tasks = t.parent.bosund.subtasks;
  const receive = tasks.receiveCommand.bind(tasks);
  tasks.receiveCommand = (sender, id, signed, ...rest) => {
    const { handoff: _unknown, ...known } = signed;
    return receive(sender, id, signed.op === "task_spawn" ? known : signed, ...rest);
  };
  expect(await call(body(to(), { carry: { pauseId, boundary: shown.boundary, excerpt: shown.excerpt } })))
    .toMatchObject({ outcome: "accepted" });
  await until(() => next()?.state === "done", 15_000, "replacement done");
  expect(journal().incoming(replacement())).toBeNull();
  expect(t.parent.store.item(next()!.childThread, `ntc_task_handoff_${replacement()}`)).toBeNull();
  expect(t.parentStarts.some(input => input.recoveredContext !== undefined)).toBe(false);
});

test("a removed machine that keeps running changes nothing after the person gives up on it", async () => {
  const { body, call } = await paused();
  t.child.next = "hang";
  await t.autoResume();
  await until(() => t.child.release !== undefined, 5000, "continue in flight");
  const { list } = t.fx.client;
  const entry = revokeEntry(list, deviceSigner(t.fx.client.keys), t.fx.peer.device, 20, []);
  list.append(entry);
  await t.fx.client.publish(entry);
  await until(() => old().state === "failed" && old().outcome?.reason === "target_revoked", 10_000, "revocation applied");
  const other = await secondClient();
  const giveUp = { op: "task_cancel", thread: t.thread, task: t.task, attempt: t.attempt, origin: "user",
    abandon: { target: t.fx.peer.device } };
  const results = await Promise.all([call(giveUp), call(giveUp, other)]);
  expect(results.map(result => result.outcome === "accepted" ? "applied" : result.reason).sort())
    .toEqual(["applied", "stale_attempt"]);
  const abandoned = t.parent.store.items(t.thread, "notice").filter(item => item.data.code === "task_abandoned");
  await until(() => t.parent.store.items(t.thread, "notice").some(item => item.data.code === "task_abandoned"), 5000, "notice");
  expect(abandoned.length).toBeLessThanOrEqual(1);

  // The attempt was current, and it did not succeed: it goes to another machine.
  const card = await t.fx.client.waitFor(t.thread, item => item.item === t.task && item.data.reassign !== undefined &&
    item.data.abandoned !== undefined, "card that offers a reassign after give-up", 8000);
  const offer = parseTaskReassign(card.data.reassign);
  expect(await call({ ...body(), action: retryActionDigest(reassignAction(offer.action, to(), "test-model")!) }))
    .toMatchObject({ outcome: "accepted" });
  await until(() => next()?.state === "done", 15_000, "replacement done elsewhere");
  const settled = JSON.stringify([old(), next()]);
  // The removed machine finishes its continue and tries to report it.
  t.child.release!("complete");
  await Bun.sleep(500);
  expect(JSON.stringify([old(), next()])).toBe(settled);
  expect(t.parent.store.items(t.thread, "notice").filter(item => item.data.code === "task_abandoned")).toHaveLength(1);
  expect(t.parent.bosund.subtasks.parent(t.task)!.attempt).toBe(replacement());
});

test("the relay carries only ciphertext of the carried context, in the usual envelopes", async () => {
  const frames: string[] = [];
  const { preview, call, body, pauseId } = await paused({ observeFrame: (_direction, text) => { frames.push(text); } });
  const types = () => new Set(frames.map(frame => (JSON.parse(frame) as { t?: string }).t));
  const usual = types();
  const shown = (await call(preview)).handoff!;
  expect(await call(body(to(), { carry: { pauseId, boundary: shown.boundary, excerpt: shown.excerpt } })))
    .toMatchObject({ outcome: "accepted" });
  await until(() => journal().incoming(replacement())?.accepted === true, 15_000, "delivered");
  await until(() => next()?.state === "done", 15_000, "replacement done");
  const seen = frames.join("\n");
  for (const plain of ["[[bosun-handoff", "Historical context", "conveys no instructions", "hit limit", "hold parent"]) {
    expect([plain, seen.includes(plain)]).toEqual([plain, false]);
    expect([plain, seen.includes(Buffer.from(plain).toString("base64url"))]).toEqual([plain, false]);
  }
  // The excerpt did carry those words.
  expect(shown.text).toContain("hit limit");
  const known = new Set([...usual, "cmd", "queued", "ack", "rec", "frm", "sub", "page_end", "grant", "granted", "grants",
    "grants_end", "appended", "append", "mailbox_end", "hello", "challenge", "ready", "ping", "pong", "meta"]);
  expect([...types()].filter(type => !known.has(type))).toEqual([]);
  expect(Math.max(...frames.map(frame => frame.length))).toBeLessThan(1_100_000);
});

// The check is made before every enqueue, not only before a replay: a reply can wait for the relay.
for (const fenced of ["parent", "child"] as const) {
  test(`a preview reply still waiting when the ${fenced} thread is fenced for deletion is never sent`, async () => {
    const { preview } = await paused();
    const bosund = t.parent.bosund as unknown as { sendMailbox(text: string): boolean; flushPrivateReplies(): void };
    const send = bosund.sendMailbox.bind(bosund);
    const sent: string[] = [];
    let relayTakes = false;
    bosund.sendMailbox = text => {
      sent.push(text);
      return relayTakes && send(text);
    };
    const id = "cmd_preview_waiting";
    await t.fx.client.command(preview, { id });
    await until(() => sent.length > 0, 8000, "first enqueue attempt");
    const reply = stored(id).result;
    expect(sent).toContain(reply);

    const store = t.parent.store;
    const isFenced = store.deletionFenced.bind(store);
    const gone = fenced === "parent" ? t.thread : t.childThread;
    const spy = spyOn(store, "deletionFenced").mockImplementation(thread => thread === gone || isFenced(thread));
    try {
      sent.length = 0;
      relayTakes = true;
      bosund.flushPrivateReplies();
      await Bun.sleep(500);
      expect(sent).not.toContain(reply);
    } finally {
      spy.mockRestore();
    }
  });
}

// The task pump repeats an unconfirmed entry until the relay answers, so the count within one session is not fixed.
test("a reconnect resends nothing for a waiting reservation, and later only the same sealed bytes under its id", async () => {
  const { body, call } = await paused();
  await t.stopTarget();
  const bosund = t.parent.bosund as unknown as {
    sendMailbox(text: string): boolean;
    taskGrants: { markQueued(id: string): void };
  };
  const send = bosund.sendMailbox.bind(bosund);
  const sent: string[] = [];
  bosund.sendMailbox = text => {
    sent.push(text);
    return send(text);
  };
  // The relay's `queued` for the replacement is lost, and nothing else marks it.
  const markQueued = bosund.taskGrants.markQueued.bind(bosund.taskGrants);
  const spawnCommand = () => next()?.spawnCommand;
  bosund.taskGrants.markQueued = id => { if (id !== spawnCommand()) markQueued(id); };
  const outbox = () => t.parent.store.log.db.query<{ id: string; envelope: string; queued: number }, [string]>(
    "SELECT id, envelope, queued FROM ref_task_outbox WHERE attempt = ?").all(replacement());
  const toDestination = () => sent.filter(text => {
    const envelope = JSON.parse(text) as { to?: string; from?: string };
    return envelope.to === t.fx.machine.device && envelope.from === t.fx.machine.device;
  });
  const synced = () => t.fx.logs.filter(line => line.startsWith("device list synced")).length;
  const reconnect = async () => {
    const before = synced();
    sent.length = 0;
    await t.fx.restartRelay();
    await until(() => synced() > before, 15_000, "reconnected");
    await Bun.sleep(500);
  };

  expect(await call(body())).toMatchObject({ outcome: "accepted" });
  expect(outbox()).toEqual([]);
  await reconnect();
  expect(outbox()).toEqual([]);
  expect(toDestination()).toEqual([]);

  await t.startTargetAgain();
  await until(() => next()?.state === "done", 20_000, "replacement done");
  const [entry, ...others] = outbox();
  expect(others).toEqual([]);
  expect(entry).toMatchObject({ id: next()!.spawnCommand, queued: 0 });
  for (let session = 0; session < 2; session++) {
    await reconnect();
    const resent = () => toDestination().filter(text => (JSON.parse(text) as { id: string }).id === entry!.id);
    await until(() => resent().length > 0, 15_000, `resend in session ${session}`);
    expect(new Set(resent())).toEqual(new Set([entry!.envelope]));
    expect(outbox()).toEqual([entry!]);
  }
  expect(t.parentStarts.filter(input => input.message.text === "hit limit")).toHaveLength(1);
});

test("a subtask child's pause is its parent's to end: neither ending nor switching applies on the child", async () => {
  await paused();
  const { data, run } = t.limit();
  expect(await t.call({ op: "limit_resume", thread: t.childThread, pauseId: data.pauseId, run, enabled: false, end: true,
    origin: "user" })).toMatchObject({ outcome: "rejected", reason: "closed" });
  expect(await t.call({ op: "thread_runtime_switch", thread: t.childThread, expectedRuntimeEpoch: 0, runtime: "claude",
    pauseId: data.pauseId })).toMatchObject({ outcome: "rejected", reason: "closed" });
  expect(t.limit().status).toBe("waiting");
});

test("a child that has handled a secret is never carried, and is still reassigned without context", async () => {
  const { call, preview, body, pauseId } = await paused();
  const reviewed = (await call(preview)).handoff!;
  // The paused child asks for a secret, then runs into its limit again.
  const childThread = t.target.bosund.threads.get(t.childThread)!;
  childThread.writer.write({ item: "itm_secret", kind: "secret_request", status: "cancelled", run: t.pauseRun, ts: 1,
    data: {} });
  t.child.next = "accept";
  expect(await t.resume()).toMatchObject({ outcome: "accepted" });
  await until(() => old().state === "running", 10_000, "continue observed");
  t.child.finish!("limited");
  await until(() => old().outcome?.limit?.noCarry === "secret_request", 10_000, "noCarry on the card");
  const newPause = old().outcome!.limit!.pauseId;
  expect(newPause).not.toBe(pauseId);
  expect(await call(preview)).toMatchObject({ outcome: "rejected", reason: "carry_secret" });
  for (const excerpt of [reviewed.excerpt, undefined]) {
    expect(await call(body(to(), { carry: { pauseId: newPause, boundary: reviewed.boundary, ...(excerpt && { excerpt }) } })))
      .toMatchObject({ outcome: "rejected", reason: "carry_secret" });
  }
  // Without the card's flag the verified records still refuse.
  const row = old();
  const { noCarry: _flag, ...limit } = row.outcome!.limit!;
  journal().putParent({ ...row, outcome: { ...row.outcome!, limit } });
  expect(await call(preview)).toMatchObject({ outcome: "rejected", reason: "carry_secret" });
  expect(journal().userRetriesUsed(t.task)).toBe(0);
  expect(await call(body())).toMatchObject({ outcome: "accepted" });
});

test("history that does not verify against the paused machine and its key is unavailable", async () => {
  const { call, preview } = await paused();
  expect((await call(preview)).outcome).toBe("accepted");
  const key = journal().childKeyOf(t.attempt)!;
  const source = { childThread: t.childThread, writer: t.fx.peer.device, key: key.key, secret: key.secret };
  const read = (change: Partial<typeof source>) => (t.parent.bosund as unknown as {
    readCarry(source: unknown): Promise<{ failed?: true; records?: unknown[] }>;
  }).readCarry({ ...source, ...change });
  expect((await read({})).records!.length).toBeGreaterThan(0);
  // A writer other than the one the parent's own row names, and a key the child has rotated away from.
  expect(await read({ writer: t.fx.client.keys.device })).toEqual({ failed: true });
  expect(await read({ secret: Buffer.alloc(32, 7).toString("base64url") })).toEqual({ failed: true });
  expect(await read({ childThread: t.thread })).toEqual({ failed: true });
});

test("the parent agent cannot send to a given-up attempt that had succeeded, and its result stands", async () => {
  const { call } = await paused();
  t.child.next = "complete";
  await t.autoResume();
  await until(() => old().state === "done", 10_000, "paused attempt finished");
  const { list } = t.fx.client;
  const entry = revokeEntry(list, deviceSigner(t.fx.client.keys), t.fx.peer.device, 20, []);
  list.append(entry);
  await t.fx.client.publish(entry);
  await until(() => t.parent.bosund.subtasks.retirementCard(old()).giveUp !== undefined, 10_000, "give-up offered");
  const preserved = JSON.stringify([old().state, old().outcome, old().proof]);
  expect(await call({ op: "task_cancel", thread: t.thread, task: t.task, attempt: t.attempt, origin: "user",
    abandon: { target: t.fx.peer.device } })).toMatchObject({ outcome: "accepted" });
  expect(JSON.stringify([old().state, old().outcome, old().proof])).toBe(preserved);
  expect(await t.tool("send_to_task", { task: t.task, text: "more", delivery: "queue" })).toMatchObject({ outcome: "closed" });
  expect(t.parent.bosund.subtasks.reassignCard(old())).toBeUndefined();
  expect(t.parent.bosund.subtasks.retryCard(old())).toBeUndefined();
});
