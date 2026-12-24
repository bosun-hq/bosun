// bosund end to end on one machine (BOS-106a): real relay (`startRelay`, in process), bosund with the
// fake runtime adapter (and with the real Claude and Codex adapters on scripted runtimes), and a headless
// client that verifies every record's signature and hash chain with the protocol cursor and every sealed
// `command_result` it receives (§5.5).
import { afterEach, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { addEntry, buildCommand, buildGrant, createDevice, DeviceList, deviceSigner, joinRequest, openGrant, openThreadRecord, revokeEntry, threadIdOf } from "@bosun/identity";
import { b64u, commandDigest, parseTaskRequest, type RecordBody, userMessageItemId } from "@bosun/protocol";
import { fakeQueryFn, sdk } from "./adapters/claude/fake-query.ts";
import { runtimeAdapterFactory } from "./adapters/factory.ts";
import { FakeRuntimeAdapter } from "./adapters/fake.ts";
import { accountId, codexAccountKey } from "./inventory/accounts.ts";
import { readCodexQuota } from "./inventory/runtimes-probe.ts";
import { type Fixture, fixture, TestClient, until } from "./testing/e2e.ts";
import type { AdapterFactory } from "./thread.ts";
import { ThreadWriter } from "./writer.ts";

let f: Fixture;
afterEach(async () => {
  await f?.cleanup();
});

const kinds = (bodies: RecordBody[]) => bodies.map((b) => `${b.kind}:${b.status}`);
const msgId = (f: Fixture, cmd: string) => userMessageItemId({ from: f.client.keys.device, to: f.machine.device, id: cmd });
const ended = (b: RecordBody) => b.kind === "run" && b.status !== "running";

test("thread_create + send: records reach a reader in order with a valid chain; deltas stream live; the sender gets a sealed result", async () => {
  f = await fixture();
  const { store } = await f.bosund();

  const thr_a = await f.createThread();
  const r = await f.client.call({ op: "send", thread: thr_a, text: "hello", delivery: "new" });
  expect(r).toMatchObject({ outcome: "accepted", disposition: "dispatched", thread: thr_a, item: msgId(f, r.id) });

  await f.client.waitFor(thr_a, (b) => b.kind === "run" && b.status === "completed", "run completed");
  const bodies = f.client.bodies(thr_a);
  expect(kinds(bodies)).toEqual([
    "thread:completed", "user_message:running", "user_message:completed", "run:running",
    "run_progress:running", "assistant_message:completed", "run_progress:completed", "run:completed",
  ]);
  expect(bodies[0]!.data).toMatchObject({ machine: f.machine.device, runtime: "fake", mode: "approval_required", project: { id: "prj_test" } });
  expect(bodies[1]!.data.dispatch).toMatchObject({ state: "dispatching", run: r.run });
  expect(bodies[2]).toMatchObject({ item: msgId(f, r.id), run: r.run, data: { text: "hello", origin: "user", from: f.client.keys.device, delivery: "new" } });
  expect(bodies[4]).toMatchObject({ run: r.run, data: { type: "turn", startedAt: bodies[3]!.data.startedAt } });
  expect(bodies[5]!.data.text).toBe("echo: hello");
  expect(bodies[6]).toMatchObject({ item: bodies[4]!.item, run: r.run, data: { endedAt: bodies[7]!.data.endedAt } });
  expect(f.client.alerts).toEqual([]);
  expect(f.client.cursors.get(thr_a)!.lastAppliedSeq).toBe(8);
  const deltas = f.client.frames.get(thr_a)!.filter((x) => x.kind === "delta");
  expect(deltas.map((d) => d.text).join("")).toBe("echo: hello");
  expect(deltas.map(({ fctr }) => fctr.n)).toEqual(deltas.map((_, i) => i));
  expect(new Set(deltas.map(({ fctr }) => fctr.boot)).size).toBe(1);
  expect(deltas.every(({ at }) => Math.abs(Date.now() - at) < 120_000)).toBe(true);
  await until(() => store.uplink(thr_a).seq === 8, 2000, "uplink");
  expect(f.relay.store.head(thr_a)?.seq).toBe(8);
  await until(() => f.relay.store.pending(f.machine.device, Date.now()).length === 0, 2000, "ack");
});

test("thread_create is idempotent, needs a registered project and a thread id that commits to this machine", async () => {
  f = await fixture();
  await f.bosund();
  const { thread, nonce } = f.newThread();
  const create = { op: "thread_create", thread, nonce, project: "prj_test", runtime: "fake", mode: "approval_required" };
  expect(await f.client.call(create)).toMatchObject({ outcome: "accepted", disposition: "applied" });
  await f.follow(thread);
  expect(await f.client.call(create)).toMatchObject({ outcome: "accepted", disposition: "applied" });
  expect(await f.client.call({ ...create, runtime: "codex" })).toMatchObject({ outcome: "rejected", reason: "thread_exists" });
  const other = f.newThread();
  expect(await f.client.call({ ...create, ...other, project: "prj_nope" })).toMatchObject({ outcome: "rejected", reason: "unknown_project" });
  // An id that does not commit to this machine (here: committed to the peer as writer) is refused.
  expect(await f.client.call({ ...create, nonce: other.nonce })).toMatchObject({ outcome: "rejected", reason: "bad_thread_id" });
  const forPeer = threadIdOf({ account: f.account, writer: f.peer.device, nonce: other.nonce });
  expect(await f.client.call({ ...create, thread: forPeer, nonce: other.nonce })).toMatchObject({ outcome: "rejected", reason: "bad_thread_id" });
  expect(await f.client.call({ op: "send", thread: "thread_none", text: "x", delivery: "new" })).toMatchObject({ outcome: "rejected", reason: "unknown_thread" });
  await Bun.sleep(30);
  expect(kinds(f.client.bodies(thread))).toEqual(["thread:completed"]);
  expect(f.client.alerts).toEqual([]);
});

test("the worktree listing is served for a project, and a bare worktree field is refused", async () => {
  f = await fixture();
  const { store } = await f.bosund();
  // The fixture project is a plain directory.
  expect(await f.client.call({ op: "project_workspaces", project: f.project.id })).toMatchObject({ outcome: "rejected", reason: "not_a_repo" });
  const { thread, nonce } = f.newThread();
  const create = { op: "thread_create", thread, nonce, project: f.project.id, runtime: "fake", mode: "approval_required" };
  expect(await f.client.call({ ...create, worktree: "thr_owner" })).toMatchObject({ outcome: "rejected", reason: "invalid" });
  expect(store.thread(thread)).toBeFalsy();
  expect(store.preparedThread(thread)).toBeFalsy();
});

test.each(["claude", "codex"])("signed %s permission mode changes update the header and preserve creation replay", async runtime => {
  f = await fixture();
  const factory = runtimeAdapterFactory({ modeCap: "auto_edit" });
  const { store } = await f.bosund({ openAdapter: factory });
  const { thread, nonce } = f.newThread();
  const create = { op: "thread_create", thread, nonce, project: f.project.id, runtime };
  expect(await f.client.call(create)).toMatchObject({ outcome: "accepted" });
  await f.follow(thread);
  const change = { op: "permission_mode_set", thread, mode: "full_access" };
  const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list);
  await peer.connect();
  expect(await peer.result(await peer.command(change))).toMatchObject({ outcome: "rejected", reason: "not_client" });
  peer.disconnect();
  expect(await f.client.call(change)).toMatchObject({ outcome: "accepted", permissions: { mode: "auto_edit" } });
  await f.client.waitFor(thread, body => body.item === "itm_thread" && body.data.mode === "auto_edit", "permission mode");
  expect(store.thread(thread)?.mode).toBe("auto_edit");
  expect(await f.client.call(create)).toMatchObject({ outcome: "accepted" });
  expect(f.client.bodies(thread).filter(body => body.kind === "thread").map(body => body.item)).toEqual(["itm_thread", "itm_thread"]);
});

test("signed rule management enforces revisions", async () => {
  f = await fixture();
  await f.bosund({ openAdapter: runtimeAdapterFactory() });
  const proposed = { op: "permission_rule_edit", effect: "deny", tool: "Edit",
    pattern: { kind: "path_glob", glob: "private/**" }, scope: "project", project: f.project.id };
  const created = await f.client.call(proposed);
  expect(created).toMatchObject({ outcome: "accepted", permissions: { rule: {
    effect: "deny", tool: "Edit", project: f.project.id, revision: 1, source: { device: f.client.keys.device },
  } } });
  const permission = created.permissions;
  if (!permission || !("rule" in permission)) throw new Error("missing rule");
  const id = permission.rule.id;
  expect(await f.client.call({ op: "permission_rule_list" })).toMatchObject({
    outcome: "accepted", permissions: { rules: [{ id, revision: 1 }], next: null },
  });
  expect(await f.client.call({ ...proposed, rule: id, ifRevision: 1, effect: "ask" })).toMatchObject({
    outcome: "accepted", permissions: { rule: { id, revision: 2, effect: "ask" } },
  });
  const revoke = { op: "permission_rule_revoke", rule: id, ifRevision: 1 };
  expect(await f.client.call(revoke)).toMatchObject({ outcome: "rejected", reason: "stale_rule" });
  expect(await f.client.call({ ...revoke, ifRevision: 2 })).toMatchObject({ outcome: "accepted", permissions: { revoked: id } });
  expect(await f.client.call({ op: "permission_rule_list" })).toMatchObject({
    outcome: "accepted", permissions: { rules: [], next: null },
  });
});

test("legacy MCP settings and revokes share the signed permission rule list", async () => {
  f = await fixture();
  await f.bosund({
    openAdapter: runtimeAdapterFactory(),
    mcpRegistrations: () => [{
      id: "catalog", name: "Catalog", scope: "user", status: "connected", enforcesRules: true,
      tools: [{ id: "lookup", name: "Lookup", metadataRisk: "unclassified" }],
    }],
  });
  const pathRule = await f.client.call({
    op: "permission_rule_edit", scope: "machine", tool: "Edit", effect: "ask",
    pattern: { kind: "path_glob", glob: "private/**" },
  });
  if (!pathRule.permissions || !("rule" in pathRule.permissions)) throw new Error("missing path rule");
  const pathId = pathRule.permissions.rule.id;
  const alias = { op: "mcp_tool_setting", server: "catalog", tool: "lookup", setting: "deny" };
  expect(await f.client.call(alias)).toMatchObject({ outcome: "accepted" });
  const listed = await f.client.call({ op: "permission_rule_list" });
  const permissions = listed.permissions;
  if (!permissions || !("rules" in permissions) || !permissions.rules[0]) throw new Error("missing MCP rule");
  const id = permissions.rules[0].id;
  expect(listed).toMatchObject({
    outcome: "accepted", permissions: { rules: [{ id, effect: "deny", scope: "machine",
      pattern: { kind: "mcp_tool", server: "catalog", name: "lookup" } }], next: id },
  });
  expect(await f.client.call({ op: "permission_rule_list", cursor: id })).toMatchObject({
    outcome: "accepted", permissions: { rules: [{ id: pathId, effect: "ask" }], next: null },
  });
  expect(await f.client.call({ ...alias, setting: "always_allow", expectedRisk: "read" })).toMatchObject({
    outcome: "rejected", reason: "unclassified_tool",
  });
  expect(await f.client.call({ op: "permission_rule_revoke", rule: id, ifRevision: 1 })).toMatchObject({
    outcome: "accepted", permissions: { revoked: id },
  });
});

test("Claude exact scoped approval resolves in place, is reused, then can be revoked", async () => {
  f = await fixture({ signedRelay: true });
  const { fn } = fakeQueryFn(async q => {
    await q.nextInput();
    const session = q.options.resume ?? q.options.sessionId!;
    q.emit(sdk.init(session));
    for (let n = 1; n <= 3; n++) {
      if (n > 1 && !await q.nextInput()) return;
      const answer = await q.canUseTool("Write", { file_path: join(f.dir, "sample.txt"), content: "same patch" }, { toolUseID: `write_${n}` });
      q.emit(sdk.result({ text: answer?.behavior ?? "missing", session }));
    }
  });
  await f.bosund({ openAdapter: runtimeAdapterFactory({ discover: async () => [], claude: { query: fn } }) });
  const thread = await f.createThread("claude");
  const send = (text: string) => f.client.call({ op: "send", thread, text, delivery: "new" });
  await send("first");
  const first = await f.client.waitFor(thread, b => b.kind === "approval_request" && b.status === "waiting", "scoped approval");
  expect(first.data.scope).toEqual(["once", "session", "project", "machine"]);
  const decision = { op: "approve", thread, request: first.data.request, bind: first.data.bind, decision: "approve_once", scope: "project" };
  expect(await f.client.call(decision)).toMatchObject({ outcome: "accepted" });
  const approved = await f.client.waitFor(thread, b => b.item === first.item && b.status === "completed", "same item approved");
  const rule = (approved.data.resolution as { rule?: string }).rule;
  expect(rule).toMatch(/^exact_/);
  await f.client.waitFor(thread, b => b.run === first.run && ended(b), "first run completion");

  const second = await send("repeat");
  await f.client.waitFor(thread, b => b.run === second.run && ended(b), "second run without a prompt");
  expect(f.client.bodies(thread).filter(b => b.run === second.run && b.kind === "approval_request")).toHaveLength(0);
  expect(await f.client.call({ op: "permission_rule_list" })).toMatchObject({
    outcome: "accepted", permissions: { rules: [{ id: rule, kind: "exact", scope: "project", revision: 1 }], next: null },
  });
  expect(await f.client.call({ op: "permission_rule_revoke", rule, ifRevision: 1 })).toMatchObject({
    outcome: "accepted", permissions: { revoked: rule },
  });

  const third = await send("after revoke");
  const waiting = await f.client.waitFor(thread, b => b.run === third.run && b.kind === "approval_request" && b.status === "waiting", "new approval after revocation");
  expect(waiting.item).not.toBe(first.item);
  expect(await f.client.call({ ...decision, request: waiting.data.request, bind: waiting.data.bind, decision: "decline", scope: "once" }))
    .toMatchObject({ outcome: "accepted" });
});

test("a remembered approval from the card stores the exact bound action: neither a directory nor a prefix", async () => {
  f = await fixture({ signedRelay: true });
  const first = { file: join(f.dir, "sample.txt"), content: "same patch" };
  const sibling = { file: join(f.dir, "other.txt"), content: "same patch" };
  let calls = 0;
  const { fn } = fakeQueryFn(async q => {
    await q.nextInput();
    const session = q.options.resume ?? q.options.sessionId!;
    q.emit(sdk.init(session));
    // One call per run: the approved file again, then a SIBLING in the same directory with the same content, then the
    // same file with other content.
    const input = [
      { file_path: first.file, content: first.content },
      { file_path: first.file, content: first.content },
      { file_path: sibling.file, content: sibling.content },
      { file_path: first.file, content: "other patch" },
    ][calls++]!;
    const answer = await q.canUseTool("Write", input, { toolUseID: `write_${calls}` });
    q.emit(sdk.result({ text: answer?.behavior ?? "missing", session }));
  });
  await f.bosund({ openAdapter: runtimeAdapterFactory({ discover: async () => [], claude: { query: fn } }) });
  const thread = await f.createThread("claude");
  const send = (text: string) => f.client.call({ op: "send", thread, text, delivery: "new" });
  await send("first");
  const card = await f.client.waitFor(thread, b => b.kind === "approval_request" && b.status === "waiting", "scoped approval");
  // What the card previews comes from these bound fields: the change list and the action the bind covers.
  const action = card.data.action as { changes: { path: string }[] };
  expect((card.data.changes as { path: string }[]).map(change => change.path)).toEqual(["sample.txt"]);
  expect(action.changes.map(change => change.path)).toEqual([first.file]);
  // The card signs approve_once with the offered project scope and the bind it showed.
  expect(await f.client.call({ op: "approve", thread, request: card.data.request, bind: card.data.bind, decision: "approve_once", scope: "project" }))
    .toMatchObject({ outcome: "accepted" });
  const approved = await f.client.waitFor(thread, b => b.item === card.item && b.status === "completed", "same item approved");
  const rule = (approved.data.resolution as { rule?: string }).rule;
  expect(rule).toMatch(/^exact_/);
  await f.client.waitFor(thread, b => b.run === card.run && ended(b), "first run completion");

  // The listed rule is an exact grant: no argv prefix, no glob, no path or command in it.
  const listed = await f.client.call({ op: "permission_rule_list" });
  expect(listed).toMatchObject({ outcome: "accepted", permissions: { rules: [{ id: rule, kind: "exact", scope: "project", revision: 1 }], next: null } });
  const stored = (listed.permissions as { rules: Record<string, unknown>[] }).rules[0]!;
  expect(Object.keys(stored).sort()).toEqual(["id", "kind", "machine", "project", "revision", "scope", "source"]);
  expect(JSON.stringify(stored)).not.toContain("sample.txt");

  // The same action runs without a prompt; a sibling file and other content in the same directory still ask.
  const again = await send("same");
  await f.client.waitFor(thread, b => b.run === again.run && ended(b), "same action without a prompt");
  expect(f.client.bodies(thread).filter(b => b.run === again.run && b.kind === "approval_request")).toHaveLength(0);
  const next = await send("sibling");
  const siblingCard = await f.client.waitFor(thread, b => b.run === next.run && b.kind === "approval_request" && b.status === "waiting", "a sibling file asks again");
  expect((siblingCard.data.changes as { path: string }[]).map(change => change.path)).toEqual(["other.txt"]);
  expect(await f.client.call({ op: "approve", thread, request: siblingCard.data.request, bind: siblingCard.data.bind, decision: "decline", scope: "once" }))
    .toMatchObject({ outcome: "accepted" });
  await f.client.waitFor(thread, b => b.run === next.run && ended(b), "sibling run end");
  const edited = await send("other content");
  const editedCard = await f.client.waitFor(thread, b => b.run === edited.run && b.kind === "approval_request" && b.status === "waiting", "other content asks again");
  expect((editedCard.data.changes as { path: string }[]).map(change => change.path)).toEqual(["sample.txt"]);
  expect(editedCard.data.bind).not.toBe(card.data.bind);
});

test("thread creation is atomic, and a header missing from an older build is repaired before anything else", async () => {
  f = await fixture();
  const first = await f.bosund();
  // An older build could crash between the thread row (with its key) and its header.
  const { thread, nonce } = f.newThread();
  first.store.createThread({ thread, runtime: "fake", project: "prj_test", cwd: f.dir, model: null, mode: "approval_required" }, Date.now());
  first.identity.createThreadKey(thread, nonce);
  await first.bosund.stop();
  first.store.close();
  const { store } = await f.bosund();
  // Device-list sync finishes before recovery's asynchronous directory check.
  await until(() => store.envelopeAt(thread, 0, 1) !== null, 3000, "recovered thread header");
  expect(store.item(thread, "itm_thread")?.kind).toBe("thread");
  await f.client.fetchGrants();
  await f.follow(thread);
  await f.client.call({ op: "send", thread, text: "hi", delivery: "new" });
  await f.client.waitFor(thread, ended, "run");
  expect(f.client.bodies(thread)[0]!.kind).toBe("thread");
  expect(f.client.alerts).toEqual([]);
});

test("approve: only a client-signed approval with the published bind resolves the card", async () => {
  f = await fixture({ signedRelay: true });
  await f.bosund();

  const thr_ap = await f.createThread();
  await f.client.call({ op: "send", thread: thr_ap, text: "approve ls -la", delivery: "new" });
  const card = await f.client.waitFor(thr_ap, (b) => b.kind === "approval_request" && b.status === "waiting", "approval");
  const { request, bind } = card.data as { request: string; bind: string };
  const approve = { op: "approve", thread: thr_ap, request, decision: "approve_once", bind, scope: "once" };

  expect(await f.client.call({ ...approve, bind: "AAAA" })).toMatchObject({ outcome: "rejected", reason: "bind_mismatch" });
  const { sig: _, ...unsigned } = buildCommand({ list: f.client.list, from: f.client.keys, to: f.machine.device,
    id: "cmd_unsigned_approval", body: approve });
  f.client.ws!.send(JSON.stringify(unsigned));
  await until(() => f.client.inbox.some(m => m.t === "error" && m.id === unsigned.id && m.code === "invalid"), 2000, "unsigned approval refusal");

  // Another signing key under the authenticated client's device id cannot approve.
  const mallory = createDevice("client");
  const forged = await f.client.command(approve, { as: mallory });
  // A machine on the device list (e.g. a parent agent's machine) can never approve (hard rule 3).
  const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list, true);
  await peer.connect();
  const fromPeer = await peer.command(approve);
  expect(await peer.result(fromPeer)).toMatchObject({ outcome: "rejected", reason: "not_client" });
  await until(() => f.logs.some(l => l.includes("code=bad_signature")), 2000, "invalid signature drop");
  expect(f.client.results.has(forged)).toBe(false);
  peer.disconnect();
  expect(f.client.latest(thr_ap, (b) => b.item === card.item)!.status).toBe("waiting");

  expect(await f.client.call(approve)).toMatchObject({ outcome: "accepted", disposition: "applied" });
  await f.client.waitFor(thr_ap, (b) => b.kind === "run" && b.status === "completed", "run completed");
  const resolved = f.client.latest(thr_ap, (b) => b.item === card.item)!;
  expect(resolved.status).toBe("completed");
  expect(resolved.data.resolution).toMatchObject({ decision: "approve_once", by: f.client.keys.device });
  expect(f.client.alerts).toEqual([]);
});

test("a machine on the device list cannot post a user message (no user_message, private not_client result)", async () => {
  f = await fixture();
  await f.bosund();

  const thr_m2 = await f.createThread();
  const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list);
  await peer.connect();
  const id = await peer.command({ op: "send", thread: thr_m2, text: "I am the user", delivery: "new" });
  expect(await peer.result(id)).toMatchObject({ outcome: "rejected", reason: "not_client" });
  peer.disconnect();
  await Bun.sleep(30);
  expect(f.client.bodies(thr_m2).some((b) => b.kind === "user_message")).toBe(false);
  expect(f.adapters.flatMap((a) => a.starts)).toEqual([]);
});

test("steer, explicit queue (edit, cancel), busy on new, interrupt; the queue dispatches when the run ends", async () => {
  f = await fixture();
  await f.bosund();

  const thr_h = await f.createThread();
  const run = (await f.client.call({ op: "send", thread: thr_h, text: "hold on", delivery: "new" })).run!;

  expect(await f.client.call({ op: "send", thread: thr_h, text: "look at L94", delivery: "steer", expectedRun: run }))
    .toMatchObject({ outcome: "accepted", disposition: "applied", run });
  await f.client.waitFor(thr_h, (b) => b.kind === "assistant_message" && b.data.text === "steered: look at L94", "steer reply");
  expect(await f.client.call({ op: "send", thread: thr_h, text: "late", delivery: "steer", expectedRun: "run_old" }))
    .toMatchObject({ outcome: "rejected", reason: "stale_run" });
  // `new` while a run is active is not queued implicitly.
  expect(await f.client.call({ op: "send", thread: thr_h, text: "now!", delivery: "new" })).toMatchObject({ outcome: "rejected", reason: "busy" });

  const q1 = await f.client.call({ op: "send", thread: thr_h, text: "next one", delivery: "queue" });
  const q2 = await f.client.call({ op: "send", thread: thr_h, text: "never", delivery: "queue" });
  expect(q1).toMatchObject({ outcome: "accepted", disposition: "queued", item: msgId(f, q1.id) });
  expect(f.client.latest(thr_h, (b) => b.item === q1.item)!.data.queue).toEqual({ position: 1 });
  expect(await f.client.call({ op: "queue_edit", thread: thr_h, queuedItem: q1.item, text: "next one, edited" })).toMatchObject({ outcome: "accepted" });
  expect(await f.client.call({ op: "queue_edit", thread: thr_h, queuedItem: q2.item, cancel: true })).toMatchObject({ outcome: "accepted" });

  await f.client.call({ op: "interrupt", thread: thr_h, run });
  await f.client.waitFor(thr_h, (b) => b.item === run && b.status === "interrupted", "interrupted");
  const bodies = f.client.bodies(thr_h);
  const noticeAt = bodies.findIndex((b) => b.kind === "notice" && b.data.code === "interrupt_requested");
  expect(noticeAt).toBeGreaterThan(-1);
  expect(noticeAt).toBeLessThan(bodies.findIndex((b) => b.item === run && b.status === "interrupted"));

  await f.client.waitFor(thr_h, (b) => b.kind === "assistant_message" && b.data.text === "echo: next one, edited", "dispatched");
  expect(f.client.bodies(thr_h).filter((b) => b.item === q1.item).map((b) => b.status)).toEqual(["pending", "pending", "running", "completed"]);
  expect(await f.client.call({ op: "queue_edit", thread: thr_h, queuedItem: q1.item, text: "too late" }))
    .toMatchObject({ outcome: "rejected", reason: "already_dispatched" });
  expect(f.adapters[0]!.delivered.map((m) => m.text)).toEqual(["hold on", "look at L94", "next one, edited"]);
  expect(f.client.bodies(thr_h).some((b) => b.kind === "notice" && b.data.code === "command_rejected")).toBe(false);
  expect(f.client.alerts).toEqual([]);
});

test("mailbox drain: commands queued while bosund was offline are applied in order before any run starts", async () => {
  f = await fixture();

  const { thread: thr_m, nonce } = f.newThread();
  await f.client.command({ op: "thread_create", thread: thr_m, nonce, project: "prj_test", runtime: "fake" });
  const x = await f.client.command({ op: "send", thread: thr_m, text: "X", delivery: "queue" });
  await f.client.command({ op: "queue_edit", thread: thr_m, queuedItem: msgId(f, x), cancel: true });
  await f.client.command({ op: "send", thread: thr_m, text: "Y", delivery: "queue" });

  await f.bosund();
  await f.follow(thr_m);
  await f.client.waitFor(thr_m, (b) => b.kind === "run" && b.status === "completed", "run");
  expect(f.adapters.flatMap((a) => a.starts.length ? a.delivered.map((m) => m.text) : [])).toEqual(["Y"]);
  expect(kinds(f.client.bodies(thr_m))).toEqual([
    "thread:completed", "user_message:pending", "user_message:cancelled", "user_message:pending",
    "user_message:running", "user_message:completed", "run:running", "run_progress:running",
    "assistant_message:completed", "run_progress:completed", "run:completed",
  ]);
  const drained = f.logs.findIndex((l) => l.startsWith("mailbox drained count=4"));
  expect(drained).toBeGreaterThan(-1);
  expect(f.logs.findIndex((l) => l.startsWith("adapter open"))).toBeGreaterThan(drained);
  await until(() => f.client.results.size === 4, 2000, "four results");
});

/** A factory whose first open waits for `release()`. */
function heldFactory(f: Fixture) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let opens = 0;
  const factory: AdapterFactory = async (_info, config) => {
    opens++;
    await gate;
    const a = await FakeRuntimeAdapter.open(config);
    f.adapters.push(a);
    return a;
  };
  return { factory, release, opens: () => opens };
}

test("a slow adapter open keeps the queued item editable; a cancel during preparation wins", async () => {
  f = await fixture();
  const held = heldFactory(f);
  await f.bosund({ openAdapter: held.factory });

  const thr_slow = await f.createThread();
  const x = await f.client.call({ op: "send", thread: thr_slow, text: "X", delivery: "queue" });
  await until(() => held.opens() === 1, 2000, "open started");
  expect(await f.client.call({ op: "queue_edit", thread: thr_slow, queuedItem: x.item, cancel: true })).toMatchObject({ outcome: "accepted" });
  held.release();
  await until(() => f.adapters.length === 1, 2000, "adapter");
  await Bun.sleep(30);
  expect(f.adapters[0]!.starts).toEqual([]);
  expect(f.client.latest(thr_slow, (b) => b.item === x.item)!.status).toBe("cancelled");
});

test("no run starts before the reconnect drain: a disconnect during adapter open defers the handoff past the queued cancel", async () => {
  f = await fixture();
  const held = heldFactory(f);
  const { bosund } = await f.bosund({ openAdapter: held.factory });

  const thr_gate = await f.createThread();
  const x = await f.client.call({ op: "send", thread: thr_gate, text: "X", delivery: "queue" });
  await until(() => held.opens() === 1, 2000, "open started");
  // The relay restarts (1012): bosund must re-drain before any handoff. The cancel sits in its mailbox.
  await f.restartRelay();
  await until(() => !bosund.relayConnected, 2000, "bosund offline");
  f.client.disconnect();
  await f.client.connect();

  const cancel = await f.client.command({ op: "queue_edit", thread: thr_gate, queuedItem: x.item, cancel: true });
  held.release(); // adapter ready while bosund is still offline / draining
  expect(await f.client.result(cancel, 5000)).toMatchObject({ outcome: "accepted", disposition: "applied" });
  await Bun.sleep(50);
  expect(f.adapters.flatMap((a) => a.starts)).toEqual([]);
  expect(f.client.latest(thr_gate, (b) => b.item === x.item)!.status).toBe("cancelled");
});

test("authentication comes before dedupe: a bad signature does not consume the id; an exact replay re-sends the original result", async () => {
  f = await fixture();
  const { bosund, store } = await f.bosund();

  const thr_dup = await f.createThread();
  const cmd = (id: string, b: { op: string; [k: string]: unknown }, from = f.client.keys) =>
    buildCommand({ list: f.client.list, from, to: f.machine.device, id, body: b }) as unknown as Record<string, unknown>;
  const body = { op: "send", thread: thr_dup, text: "once", delivery: "new" };
  const forged = cmd("cmd_dup_1", { ...body, text: "evil" }, { ...createDevice("client"), device: f.client.keys.device });
  await bosund.handleCommand(forged);
  expect(store.ledger(f.client.keys.device, "cmd_dup_1")).toBeNull();

  const genuine = cmd("cmd_dup_1", body);
  await bosund.handleCommand(genuine);
  const entry = store.ledger(f.client.keys.device, "cmd_dup_1")!;
  expect(entry.outcome).toBe("accepted:dispatched");
  await f.client.waitFor(thr_dup, ended, "run");
  const head = store.log.head(thr_dup)!.seq;

  // Reseal the same operation after the peer checkpoint advances. The stored result still applies.
  const next = addEntry(f.client.list, deviceSigner(f.client.keys), joinRequest(createDevice("client"), f.account), 9);
  f.client.list.append(JSON.parse(JSON.stringify(next)));
  await f.client.publish(next);
  await bosund.handleCommand(cmd("cmd_dup_1", body));
  // Same id, other content: dropped, no side effects.
  await bosund.handleCommand(cmd("cmd_dup_1", { ...body, text: "twice" }));
  expect(store.log.head(thr_dup)!.seq).toBe(head);
  expect(store.ledger(f.client.keys.device, "cmd_dup_1")!.resultId).toBe(entry.resultId);
  expect(f.logs.some((l) => l.includes("id=cmd_dup_1 ") && l.endsWith("code=id_reused"))).toBe(true);
  expect(f.adapters[0]!.delivered.map((m) => m.text)).toEqual(["once"]);
});

test("delivery unknown: an uncertain handoff is locked, survives a restart without being re-sent, and is retried only explicitly", async () => {
  f = await fixture();
  let { bosund, store, identity } = await f.bosund();
  const thr_lost = await f.createThread();
  const r = await f.client.call({ op: "send", thread: thr_lost, text: "lost in transit", delivery: "new" });
  expect(r).toMatchObject({ outcome: "indeterminate", reason: "delivery_unknown", item: msgId(f, r.id) });
  const lostItem = r.item!;
  const item = await f.client.waitFor(thr_lost, (b) => b.item === r.item && b.status === "waiting", "unknown");
  expect(item.data.dispatch).toMatchObject({ state: "unknown", run: r.run });
  expect(await f.client.call({ op: "queue_edit", thread: thr_lost, queuedItem: r.item, text: "edit" }))
    .toMatchObject({ outcome: "rejected", reason: "already_dispatched" });

  // A queue item caught mid-handoff by a crash is delivery-unknown too.
  await bosund.stop();
  const w = new ThreadWriter(thr_lost, store, identity, () => {});
  w.write({ item: "msg_crashed", kind: "user_message", ts: 1, status: "running", data: { text: "mid-handoff", origin: "user", from: f.client.keys.device, delivery: "queue", queue: { position: 1 }, dispatch: { state: "dispatching", run: "run_x" } } });
  store.close();
  ({ bosund, store, identity } = await f.bosund());
  await f.client.waitFor(thr_lost, (b) => b.item === "msg_crashed" && b.status === "waiting", "crashed → unknown");
  await Bun.sleep(30);
  expect(f.adapters.flatMap((a) => a.starts)).toEqual([lostItem]); // nothing re-sent after the restart
  expect(store.item(thr_lost, lostItem)!.status).toBe("waiting");

  // Explicit retry: same item id, back through the dispatch boundary.
  expect(await f.client.call({ op: "queue_edit", thread: thr_lost, queuedItem: "msg_crashed", retry: true })).toMatchObject({ outcome: "accepted" });
  await f.client.waitFor(thr_lost, (b) => b.kind === "assistant_message" && b.data.text === "echo: mid-handoff", "retried");
  expect(f.adapters.flatMap((a) => a.starts)).toEqual([lostItem, "msg_crashed"]);
});

test("a definitive refusal returns the item to editable pending and pauses the queue until an explicit retry", async () => {
  f = await fixture();
  let fail = true;
  const factory: AdapterFactory = async (_info, config) => {
    if (fail) throw new Error("runtime missing");
    const a = await FakeRuntimeAdapter.open(config);
    f.adapters.push(a);
    return a;
  };
  await f.bosund({ openAdapter: factory });

  const thr_ref = await f.createThread();
  const a = await f.client.call({ op: "send", thread: thr_ref, text: "A", delivery: "queue" });
  const b = await f.client.call({ op: "send", thread: thr_ref, text: "B", delivery: "queue" });
  const refused = await f.client.waitFor(thr_ref, (x) => x.item === a.item && (x.data.dispatch as { state?: string } | undefined)?.state === "refused", "refused");
  expect(refused.status).toBe("pending");
  expect(await f.client.call({ op: "queue_edit", thread: thr_ref, queuedItem: a.item, text: "A2" })).toMatchObject({ outcome: "accepted" });
  fail = false;
  await Bun.sleep(30);
  expect(f.adapters.length).toBe(0); // paused: no automatic retry
  await f.client.call({ op: "queue_edit", thread: thr_ref, queuedItem: a.item, retry: true });
  await f.client.waitFor(thr_ref, (x) => x.kind === "assistant_message" && x.data.text === "echo: B", "both dispatched");
  expect(f.adapters[0]!.delivered.map((m) => m.text)).toEqual(["A2", "B"]);
  expect(b.disposition).toBe("queued");
});

test("native session: persisted as soon as established; a runtime that died or was force-stopped is replaced on the next message", async () => {
  f = await fixture();
  const { store } = await f.bosund();

  const thr_s = await f.createThread();
  const r1 = await f.client.call({ op: "send", thread: thr_s, text: "hold", delivery: "new" });
  expect(store.thread(thr_s)!.nativeThread).toBe(`fake_session_${thr_s}`); // while the first run is live
  await f.client.call({ op: "interrupt", thread: thr_s, run: r1.run, force: true });
  await f.client.waitFor(thr_s, (b) => b.item === r1.run && b.status === "interrupted", "forced");

  const r2 = await f.client.call({ op: "send", thread: thr_s, text: "after force", delivery: "new" });
  expect(r2).toMatchObject({ outcome: "accepted", disposition: "queued", item: msgId(f, r2.id) });
  await f.client.waitFor(thr_s, (b) => b.kind === "assistant_message" && b.data.text === "echo: after force", "reply");
  expect(f.adapters[1]!.resumedFrom).toBe(`fake_session_${thr_s}`);
  expect(f.adapters[1]!.runtimeGen).not.toBe(f.adapters[0]!.runtimeGen);

  // Abrupt death mid-run: the next message opens a new generation on the saved session.
  const r3 = await f.client.call({ op: "send", thread: thr_s, text: "die now", delivery: "new" });
  await f.client.waitFor(thr_s, (b) => b.item === r3.run && b.status === "failed", "died");
  await f.client.call({ op: "send", thread: thr_s, text: "still there?", delivery: "new" });
  await f.client.waitFor(thr_s, (b) => b.kind === "assistant_message" && b.data.text === "echo: still there?", "reply 2");
  expect(f.adapters).toHaveLength(3);
  expect(f.adapters[2]!.resumedFrom).toBe(`fake_session_${thr_s}`);
});

test("first run dying abruptly: the session it established is resumed by the next adapter", async () => {
  f = await fixture();
  const { store } = await f.bosund();

  const thr_d = await f.createThread();
  const r = await f.client.call({ op: "send", thread: thr_d, text: "die first", delivery: "new" });
  await f.client.waitFor(thr_d, (b) => b.item === r.run && b.status === "failed", "died");
  expect(store.thread(thr_d)!.nativeThread).toBe(`fake_session_${thr_d}`);
  await f.client.call({ op: "send", thread: thr_d, text: "hello again", delivery: "new" });
  await f.client.waitFor(thr_d, (b) => b.kind === "assistant_message" && b.data.text === "echo: hello again", "reply");
  expect(f.adapters[1]!.resumedFrom).toBe(`fake_session_${thr_d}`);
});

test("device list fork: a conflicting signed checkpoint freezes bosund, privately rejected, and the freeze survives a restart (#123 N2)", async () => {
  f = await fixture();
  let { bosund, store, identity } = await f.bosund();
  const { thread: thr, nonce: existingNonce } = f.newThread();
  const existingCreate = { op: "thread_create", thread: thr, nonce: existingNonce, project: f.project.id, runtime: "fake" };
  expect(await f.client.call(existingCreate)).toMatchObject({ outcome: "accepted" });
  await f.follow(thr);
  await f.client.call({ op: "send", thread: thr, text: "approve make", delivery: "new" });
  const card = await f.client.waitFor(thr, (b) => b.kind === "approval_request" && b.status === "waiting", "approval");
  const approve = { op: "approve", thread: thr, request: card.data.request, decision: "approve_once", bind: card.data.bind, scope: "once" };
  // The relay's real entry 5 adds a laptop; the client was shown a different, validly signed entry 5.
  const head = f.client.list.head!.seq;
  const real = addEntry(f.client.list, deviceSigner(f.client.keys), joinRequest(createDevice("client"), f.account), 10);
  const forked = DeviceList.verify(JSON.parse(JSON.stringify(f.client.list.entries)), { account: f.account });
  forked.append(JSON.parse(JSON.stringify(addEntry(forked, deviceSigner(f.client.keys), joinRequest(createDevice("client"), f.account), 11))));
  f.client.list.append(JSON.parse(JSON.stringify(real)));
  await f.client.publish(real);
  await until(() => identity.list.head?.seq === head + 1, 2000, "bosund saw entry 5");
  const r = await f.client.call(approve, { list: forked });
  expect(r).toMatchObject({ outcome: "rejected", reason: "fork" });
  expect(identity.list.frozen).toBe(true);

  await bosund.stop();
  store.close();
  ({ bosund, store, identity } = await f.bosund());
  expect(identity.list.frozen).toBe(true);
  expect(await f.client.call(approve)).toMatchObject({ outcome: "rejected", reason: "fork" }); // honest view, still paused
  expect(await f.client.call(existingCreate)).toMatchObject({ outcome: "rejected", reason: "fork" });
  const { thread, nonce } = f.newThread();
  expect(await f.client.call({ op: "thread_create", thread, nonce, project: "prj_test", runtime: "fake" }))
    .toMatchObject({ outcome: "rejected", reason: "fork" }); // no new thread keys while frozen
  expect(f.client.latest(thr, (b) => b.item === card.item)!.status).not.toBe("completed");
});

test("graceful restart: pending cards are cancelled, offline records are uploaded once, the chain continues", async () => {
  f = await fixture();
  let { bosund, store } = await f.bosund();
  const thr_r = await f.createThread();
  await f.client.call({ op: "send", thread: thr_r, text: "approve make", delivery: "new" });
  const card = await f.client.waitFor(thr_r, (b) => b.kind === "approval_request" && b.status === "waiting", "approval");
  await until(() => store.uplink(thr_r).seq === store.lastEnvelope(thr_r)?.seq, 2000, "approval and progress uploaded");
  const uploaded = store.uplink(thr_r).seq;

  await f.relay.stop();
  await until(() => !bosund.relayConnected, 2000, "bosund disconnected");
  await bosund.stop();
  store.close();
  const { SqliteEventLog } = await import("./eventlog.ts");
  const local = new SqliteEventLog(join(f.dir, "state.db"));
  const offlineHead = local.head(thr_r)!.seq;
  local.close();

  await f.restartRelay();
  ({ bosund, store } = await f.bosund());
  await until(() => f.relay.store.head(thr_r)?.seq === offlineHead, 3000, "offline records uploaded");
  expect(bosund.uplink.sent).toBe(offlineHead - uploaded);
  f.client.disconnect();
  await f.client.connect();

  await f.client.waitFor(thr_r, (b) => b.item === card.item && b.status === "cancelled", "card cancelled");
  expect(f.client.latest(thr_r, (b) => b.item === card.item)!.data.reason).toBe("runtime_restarted");

  await f.client.call({ op: "send", thread: thr_r, text: "after restart", delivery: "new" });
  await f.client.waitFor(thr_r, (b) => b.kind === "assistant_message" && b.data.text === "echo: after restart", "reply");
  expect(f.client.alerts).toEqual([]);
  expect(f.logs.some((l) => l.includes("diverged"))).toBe(false);
  expect(f.adapters.at(-1)!.resumedFrom).toBe(`fake_session_${thr_r}`);
});

test("crash restart: live run is interrupted, waiting card is cancelled under a new runtimeGen and an old approval is refused", async () => {
  f = await fixture();
  const first = await f.bosund();

  const thr_c = await f.createThread();
  await f.client.call({ op: "send", thread: thr_c, text: "approve rm -rf build", delivery: "new" });
  const card = await f.client.waitFor(thr_c, (b) => b.kind === "approval_request" && b.status === "waiting", "approval");
  await until(() => first.store.uplink(thr_c).seq === first.store.log.head(thr_c)!.seq, 2000, "uploaded");

  (first.bosund as unknown as { relay: { stop(): void } }).relay.stop(); // the process dies; adapters stay unclosed
  await f.bosund();
  const interrupted = await f.client.waitFor(thr_c, (b) => b.item === card.run && b.status === "interrupted", "run interrupted");
  expect(f.client.bodies(thr_c).findLast(b => b.kind === "run_progress" && b.run === card.run))
    .toMatchObject({ status: "interrupted", data: { type: "turn", endedAt: interrupted.data.endedAt } });
  await f.client.waitFor(thr_c, (b) => b.item === card.item && b.status === "cancelled", "card cancelled");
  await f.client.waitFor(thr_c, (b) => b.kind === "notice" && b.data.code === "server_restarted", "notice");
  expect(f.adapters[1]!.runtimeGen).not.toBe(f.adapters[0]!.runtimeGen);
  const { request, bind } = card.data as { request: string; bind: string };
  expect(await f.client.call({ op: "approve", thread: thr_c, request, decision: "approve_once", bind, scope: "once" }))
    .toMatchObject({ outcome: "rejected", reason: "unknown_request" });
  expect(f.client.alerts).toEqual([]);
});

test("uplink re-sync: after losing its uplink cursor, bosund skips records the relay already holds", async () => {
  f = await fixture();
  let { bosund, store } = await f.bosund();
  const thr_u = await f.createThread();
  await f.client.call({ op: "send", thread: thr_u, text: "hello", delivery: "new" });
  await f.client.waitFor(thr_u, ended, "run");
  const head = store.log.head(thr_u)!.seq;
  await until(() => store.uplink(thr_u).seq === head, 2000, "uploaded");
  await bosund.stop();
  store.setUplink(thr_u, 0, 2);
  store.close();

  ({ bosund, store } = await f.bosund());
  await until(() => store.uplink(thr_u).seq === head, 2000, "resynced");
  expect(bosund.uplink.sent).toBe(1);
  expect(f.logs.some((l) => l.startsWith(`uplink resync thread=${thr_u} relay_head=0/${head}`))).toBe(true);
  expect(store.uplink(thr_u).diverged).toBe(false);
});

test("reconnect after a relay restart (1012): bosund reconnects, catches up and keeps serving commands", async () => {
  f = await fixture();
  const { bosund } = await f.bosund();

  const thr_n = await f.createThread();
  await f.client.call({ op: "send", thread: thr_n, text: "one", delivery: "new" });
  await f.client.waitFor(thr_n, ended, "run 1");
  await f.restartRelay();
  await until(() => f.logs.some((l) => l === "relay disconnected code=1012 cause=unclassified"), 2000, "1012");
  await until(() => bosund.relayConnected, 3000, "reconnected");
  f.client.disconnect();
  await f.client.connect();

  await f.client.call({ op: "send", thread: thr_n, text: "two", delivery: "new" });
  await f.client.waitFor(thr_n, (b) => b.kind === "assistant_message" && b.data.text === "echo: two", "run 2");
  expect(f.client.alerts).toEqual([]);
});

test("envelope budget: an oversize reply is stored as a bounded preview that the relay accepts; the thread keeps going", async () => {
  f = await fixture();
  const { store } = await f.bosund();

  const thr_big = await f.createThread();
  await f.client.call({ op: "send", thread: thr_big, text: "big 700000", delivery: "new" }); // 1.4 MB of UTF-8
  const reply = await f.client.waitFor(thr_big, (b) => b.kind === "assistant_message", "reply", 10_000);
  const text = String(reply.data.text);
  expect(reply.data.truncated).toMatchObject({ fields: ["text"] });
  expect((reply.data.truncated as { originalBytes: number }).originalBytes).toBeGreaterThan(1_048_576);
  expect(text.endsWith("…")).toBe(true);
  expect(text.slice(0, -1)).toMatch(/^é+$/); // cut on a code point boundary
  await f.client.waitFor(thr_big, ended, "run", 10_000);
  await f.client.call({ op: "send", thread: thr_big, text: "small", delivery: "new" });
  await f.client.waitFor(thr_big, (b) => b.kind === "assistant_message" && b.data.text === "echo: small", "next", 10_000);
  expect(store.uplink(thr_big).blocked).toBeNull();
  expect(f.client.alerts).toEqual([]);
});

test("envelope budget: oversized signed input is rejected without side effects", async () => {
  f = await fixture();
  await f.bosund({ maxRecordBytes: 4096 });

  const thr_in = await f.createThread();
  const r = await f.client.call({ op: "send", thread: thr_in, text: "x".repeat(5000), delivery: "queue" });
  expect(r).toMatchObject({ outcome: "rejected", reason: "too_large" });
  await Bun.sleep(30);
  expect(kinds(f.client.bodies(thr_in))).toEqual(["thread:completed"]);
});

test("envelope budget: a pre-existing oversize record pauses only its thread, durably, with its cursor; other threads advance", async () => {
  f = await fixture();
  let { bosund, store, identity } = await f.bosund();
  const thr_ok = await f.createThread();
  const thr_fat = await f.createThread();
  await until(() => store.uplink(thr_fat).seq === 1, 2000, "headers uploaded");
  await bosund.stop();
  // An older writer without the budget left a 1.2 MB record in the log.
  const old = new ThreadWriter(thr_fat, store, identity, () => {});
  (old as unknown as { maxBytes: number }).maxBytes = Number.MAX_SAFE_INTEGER;
  old.write({ item: "itm_fat", kind: "tool_call", ts: 1, status: "completed", data: { output: "a".repeat(900_000) } });
  store.close();

  ({ bosund, store, identity } = await f.bosund());
  await until(() => store.uplink(thr_fat).blocked === "record_too_large", 2000, "paused");
  expect(store.uplink(thr_fat).seq).toBe(1);
  await f.client.call({ op: "send", thread: thr_ok, text: "still flowing", delivery: "new" });
  await f.client.waitFor(thr_ok, (b) => b.kind === "assistant_message" && b.data.text === "echo: still flowing", "other thread");

  await bosund.stop();
  store.close();
  ({ bosund, store } = await f.bosund());
  expect(store.uplink(thr_fat)).toMatchObject({ seq: 1, blocked: "record_too_large" });
  await f.client.call({ op: "send", thread: thr_ok, text: "after restart", delivery: "new" });
  await f.client.waitFor(thr_ok, (b) => b.kind === "assistant_message" && b.data.text === "echo: after restart", "other thread again");
  expect(f.relay.store.head(thr_fat)?.seq).toBe(1);
  expect(f.client.alerts).toEqual([]);
});

for (const runtime of ["claude", "codex"] as const) {
  test(`signed ${runtime} loopback streams text and reasoning before completion`, async () => {
    f = await fixture({ signedRelay: true });
    const tokenFile = join(f.dir, "first-token-ms");
    let firstToken = 0;
    const { fn } = fakeQueryFn(async (q) => {
      await q.nextInput();
      q.emit(sdk.init("sess_e2e"), sdk.messageStart("msg_1", "sess_e2e"),
        sdk.blockStart(0, "thinking", "sess_e2e"), sdk.blockStart(1, "text", "sess_e2e"));
      firstToken = Date.now();
      q.emit(sdk.thinkingDelta(0, "think ", "sess_e2e"), sdk.textDelta(1, "Hi ", "sess_e2e"));
      await Bun.sleep(100);
      q.emit(sdk.thinkingDelta(0, "first", "sess_e2e"), sdk.textDelta(1, "there", "sess_e2e"),
        sdk.assistant("msg_1", [sdk.thinking(""), sdk.text("Hi there")], { session: "sess_e2e" }),
        sdk.result({ text: "Hi there", session: "sess_e2e" }));
    });
    const argv = [process.execPath, join(import.meta.dir, "adapters/codex/fake-app-server.ts"), "live-stream", tokenFile];
    const factory = runtimeAdapterFactory({ discover: async () => [], claude: { query: fn }, codex: { argv } });
    let openMs = 0;
    await f.bosund({ openAdapter: async (...args) => {
      const start = performance.now();
      const adapter = await factory(...args);
      openMs = performance.now() - start;
      return adapter;
    } });

    const start = Date.now();
    const thread = await f.createThread(runtime);
    const sendAt = Date.now();
    expect(await f.client.call({ op: "send", thread, text: "hi", delivery: "new" }))
      .toMatchObject({ outcome: "accepted", disposition: "dispatched" });
    await until(() => f.client.firstFrameAt.has(thread), 1000, "first verified delta");
    const firstFrame = f.client.firstFrameAt.get(thread)!;
    expect(f.client.latest(thread, ended)).toBeUndefined();
    if (runtime === "codex") firstToken = Number(await Bun.file(tokenFile).text());
    expect(firstToken).toBeGreaterThan(0);
    expect(firstFrame - firstToken).toBeGreaterThanOrEqual(0);
    expect(firstFrame - firstToken).toBeLessThan(1000);
    console.info(`${runtime} grant/create/follow=${sendAt - start}ms adapter-open=${openMs.toFixed(1)}ms ` +
      `send-to-first-frame=${firstFrame - sendAt}ms token-to-frame=${firstFrame - firstToken}ms`);

    await f.client.waitFor(thread, ended, "run completed");
    for (const part of ["text", "reasoning"]) {
      const frames = f.client.frames.get(thread)!.filter(x => x.kind === "delta" && x.part === part);
      const final = f.client.latest(thread, b => b.kind === (part === "text" ? "assistant_message" : "reasoning"))!;
      expect(frames.map(x => [x.item, x.idx])).toEqual([[final.item, 0], [final.item, 1]]);
      const value = runtime === "codex" && part === "reasoning" ? (final.data.summary as string[]).join("") : final.data.text;
      expect(frames.map(x => x.text).join("")).toBe(value as string);
    }
    expect(f.client.alerts).toEqual([]);
  });
}

test.each(["switch", "logout"])("first Codex send survives a startup account update and rejects a later %s", async change => {
  f = await fixture();
  const argv = [process.execPath, join(import.meta.dir, "adapters/codex/fake-app-server.ts"), "account-startup", change];
  const { store } = await f.bosund({ openAdapter: runtimeAdapterFactory({ codex: { argv }, discover: async () => [] }) });
  const thread = await f.createThread("codex");
  const send = (text: string) => f.client.call({ op: "send", thread, text, delivery: "new" });
  const first = await send("first turn");
  expect(first).toMatchObject({ outcome: "accepted", disposition: "dispatched" });
  await f.client.waitFor(thread, b => ended(b) && b.item === first.run && b.status === "completed", "first Codex turn completed");
  const account = accountId("codex", codexAccountKey("fixture-user", "fixture-account"));
  expect(store.nativeSession(thread, "codex")).toMatchObject({ account, initialized: true });

  const followUp = await send("must stay in the original session");
  expect(followUp).toMatchObject({ outcome: "rejected", reason: "runtime_unavailable" });
  expect(store.item(thread, msgId(f, followUp.id))).toBeNull();
  expect(store.nativeSession(thread, "codex")?.account).toBe(account);
});

test("repeated Codex account updates refuse first send without persisting a binding", async () => {
  f = await fixture();
  const argv = [process.execPath, join(import.meta.dir, "adapters/codex/fake-app-server.ts"), "account-churn"];
  const { store } = await f.bosund({ openAdapter: runtimeAdapterFactory({ codex: { argv }, discover: async () => [] }) });
  const thread = await f.createThread("codex");
  expect(await f.client.call({ op: "send", thread, text: "first turn", delivery: "new" }))
    .toMatchObject({ outcome: "rejected", reason: "runtime_unavailable" });
  expect(store.nativeSession(thread, "codex")).toBeNull();
});

test("a warm Codex thread maps superseded account reads to runtime_unavailable", async () => {
  f = await fixture();
  const argv = [process.execPath, join(import.meta.dir, "adapters/codex/fake-app-server.ts"), "account-warm-churn"];
  const { store } = await f.bosund({ openAdapter: runtimeAdapterFactory({ codex: { argv }, discover: async () => [] }) });
  const thread = await f.createThread("codex");
  const send = (text: string) => f.client.call({ op: "send", thread, text, delivery: "new" });
  const first = await send("first turn");
  expect(first).toMatchObject({ outcome: "accepted", disposition: "dispatched" });
  await f.client.waitFor(thread, b => ended(b) && b.item === first.run, "first Codex turn completed");
  const second = await send("hold this message during account churn");
  expect(second).toMatchObject({ outcome: "rejected", reason: "runtime_unavailable" });
  expect(store.item(thread, msgId(f, second.id))).toBeNull();
});

test("a last-moment Codex account switch refuses the queued send before native dispatch", async () => {
  f = await fixture();
  const argv = [process.execPath, join(import.meta.dir, "adapters/codex/fake-app-server.ts"), "account-late-switch"];
  const { store } = await f.bosund({ openAdapter: runtimeAdapterFactory({
    codex: { argv, readQuota: readCodexQuota }, discover: async () => [],
  }) });
  const thread = await f.createThread("codex");
  const send = (text: string) => f.client.call({ op: "send", thread, text, delivery: "new" });
  const first = await send("first turn");
  expect(first).toMatchObject({ outcome: "accepted", disposition: "dispatched" });
  const completed = await f.client.waitFor(thread, b => ended(b) && b.item === first.run, "first Codex turn completed");
  const second = await send("must stay in the original account");
  expect(second).toMatchObject({ outcome: "accepted", disposition: "queued" });
  expect(store.item(thread, msgId(f, second.id))).toMatchObject({
    status: "pending", data: { dispatch: { state: "refused", reason: "runtime_unavailable" } },
  });
  expect(store.items(thread, "run").map(row => row.item)).toEqual([completed.item]);
});

test("idle Codex threads unsubscribe and resume while a sibling still uses the app-server", async () => {
  f = await fixture();
  const releases = join(f.dir, "codex-releases");
  const argv = [process.execPath, join(import.meta.dir, "adapters/codex/fake-app-server.ts"), "shared", releases];
  const { store } = await f.bosund({ openAdapter: runtimeAdapterFactory({ codex: { argv }, discover: async () => [] }) });
  const first = await f.createThread("codex");
  const sibling = await f.createThread("codex");
  const send = (thread: string, text: string, delivery: "new" | "queue" = "new") =>
    f.client.call({ op: "send", thread, text, delivery });
  const finish = async (thread: string, expectedRun: string) => {
    expect(await f.client.call({ op: "send", thread, text: "finish", delivery: "steer", expectedRun }))
      .toMatchObject({ outcome: "accepted" });
    await f.client.waitFor(thread, body => body.run === expectedRun && ended(body), "native turn completed");
  };
  const a = await send(first, "first turn");
  const b = await send(sibling, "sibling turn");
  expect(a).toMatchObject({ outcome: "accepted", disposition: "dispatched" });
  expect(b).toMatchObject({ outcome: "accepted", disposition: "dispatched" });
  const native = store.nativeSession(first, "codex")!.native;
  const queued = await send(first, "queued turn", "queue");

  await finish(first, a.run as string);
  const resumed = await f.client.waitFor(first,
    body => body.item === msgId(f, queued.id) && body.status === "completed", "queued turn resumed after unsubscribe");
  expect(resumed.native?.thread).toBe(native);
  await finish(first, resumed.run!);
  await until(() => existsSync(releases) && readFileSync(releases, "utf8").split("\n").filter(line => line === native).length === 2,
    2000, "Codex writer released after both native turns");

  const next = await send(first, "send after idle");
  expect(next).toMatchObject({ outcome: "accepted", disposition: "dispatched" });
  expect(store.nativeSession(first, "codex")!.native).toBe(native);
  await finish(first, next.run as string);
  await finish(sibling, b.run as string);
});

test("the Codex adapter runs through bosund: signed session approvals and an answered question", async () => {
  f = await fixture();
  const argv = [process.execPath, join(import.meta.dir, "adapters/codex/fake-app-server.ts"), "approvals", "session-patch"];
  const { bosund, store } = await f.bosund({ openAdapter: runtimeAdapterFactory({ discover: async () => [], codex: { argv } }) });

  const thr_cx = await f.createThread("codex");
  await f.client.call({ op: "send", thread: thr_cx, text: "hello", delivery: "queue" });
  const waiting = (type: string) => f.client.waitFor(thr_cx, (b) => b.kind === "approval_request" && b.status === "waiting" && b.data.type === type, type, 5000);
  const approve = (card: RecordBody, decision: string, scope: string) =>
    f.client.call({ op: "approve", thread: thr_cx, request: card.data.request, decision, bind: card.data.bind, scope });

  const shell = await waiting("command");
  expect(store.thread(thr_cx)!.nativeThread).toBe("thread-fixture");
  const shellDecision = { op: "approve", thread: thr_cx, request: shell.data.request, decision: "approve_session",
    bind: shell.data.bind, scope: "session" };
  const decisionId = "cmd_codex_approval_replay";
  expect(await f.client.call(shellDecision, { id: decisionId })).toMatchObject({ outcome: "accepted" });
  await f.client.waitFor(thr_cx, (b) => b.kind === "approval_request" && b.data.reason === "action_changed", "patch replaced", 5000);
  const patch = await waiting("file_change");
  expect(patch.data).toMatchObject({
    action: { grantRoot: null }, choices: ["approve_once", "approve_session", "decline", "cancel"], scope: ["once", "session"],
  });
  expect(await approve(patch, "approve_session", "once")).toMatchObject({ outcome: "rejected", reason: "scope_not_offered" });
  expect(await approve(patch, "approve_session", "session")).toMatchObject({ outcome: "accepted" });
  await approve(await waiting("permissions"), "approve_once", "once");
  const question = await f.client.waitFor(thr_cx, (b) => b.kind === "question" && b.status === "waiting", "question", 5000);
  expect(await f.client.call({
    op: "answer", thread: thr_cx, item: question.item, request: question.data.request ?? question.item, bind: question.data.bind,
    origin: "user", answer: { env: { selected: ["staging"], other: null, note: null } },
  })).toMatchObject({ outcome: "accepted" });
  await f.client.waitFor(thr_cx, (b) => b.kind === "run" && b.status === "completed", "codex run", 5000);
  expect(f.client.latest(thr_cx, (b) => b.item === shell.item)!.data.resolution).toMatchObject({ decision: "approve_session", by: f.client.keys.device });
  expect(f.client.latest(thr_cx, (b) => b.item === patch.item)).toMatchObject({
    status: "completed", data: { resolution: { decision: "approve_session", by: f.client.keys.device } },
  });
  const auditHead = store.log.head(thr_cx)!.seq;
  const resultId = store.ledger(f.client.keys.device, decisionId)!.resultId;
  const replay = buildCommand({ list: f.client.list, from: f.client.keys, to: f.machine.device,
    id: decisionId, body: shellDecision });
  await bosund.handleCommand(replay as unknown as Record<string, unknown>);
  expect(store.ledger(f.client.keys.device, decisionId)!.resultId).toBe(resultId);
  expect(store.log.head(thr_cx)!.seq).toBe(auditHead);
  expect(f.client.bodies(thr_cx).filter(body => body.kind === "approval_request" && body.data.request === shell.data.request)
    .map(({ item, status }) => ({ item, status }))).toEqual([
    { item: shell.item, status: "waiting" }, { item: shell.item, status: "completed" },
  ]);
  expect(store.items(thr_cx, "approval_request").filter(body => body.data.request === shell.data.request))
    .toMatchObject([{ item: shell.item, status: "completed", data: { command: shell.data.command, cwd: shell.data.cwd } }]);
  expect(f.client.alerts).toEqual([]);
});

test("Codex target discovery requires one signed client decision per native invocation", async () => {
  f = await fixture();
  const argv = [process.execPath, join(import.meta.dir, "adapters/codex/fake-app-server.ts"), "target-discovery"];
  const { store } = await f.bosund({
    openAdapter: runtimeAdapterFactory({ discover: async () => [], codex: { argv } }),
    taskMcp: {
      cap: () => "approval_required",
      targets: () => [{
        device: f.peer.device, name: "Fixture target", online: true, lastSeen: null, policy: "ask",
        runtimes: [], projects: [{ id: f.project.id, name: "Fixture project" }],
      }],
    },
  });
  const thread = await f.createThread("codex");
  const startDiscovery = async (nativeTurn: string) => {
    expect(await f.client.call({ op: "send", thread, text: "Find the fixture target", delivery: "new" }))
      .toMatchObject({ outcome: "accepted" });
    return f.client.waitFor(thread, body => body.kind === "approval_request" && body.status === "waiting" &&
      body.native?.turn === nativeTurn, "target discovery approval");
  };
  const first = await startDiscovery("turn-fixture-1");
  expect(first).toMatchObject({ native: {
    provider: "codex", thread: "thread-fixture", turn: "turn-fixture-1", item: "target-list", requestId: "target-consent-1",
  }, data: {
    type: "tool", action: { server: "bosun", name: "list_targets", input: {} },
    choices: ["approve_once", "decline"], scope: ["once"],
  } });
  const approval = { op: "approve", thread, request: first.data.request,
    bind: first.data.bind, decision: "approve_once", scope: "once" };
  const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list);
  await peer.connect();
  try {
    expect(await peer.call(approval)).toMatchObject({ outcome: "rejected", reason: "not_client" });
  } finally {
    peer.disconnect();
  }
  expect(await f.client.call({ ...approval, bind: "wrong-bind" })).toMatchObject({ outcome: "rejected", reason: "bind_mismatch" });
  expect(await f.client.call({ ...approval, decision: "approve_session", scope: "session" }))
    .toMatchObject({ outcome: "rejected", reason: "choice_not_offered" });
  expect(store.items(thread, "tool_call")).toMatchObject([{ status: "running" }]);
  expect(await f.client.call(approval)).toMatchObject({ outcome: "accepted" });
  const result = await f.client.waitFor(thread, b => b.kind === "tool_call" && b.status === "completed", "fixture targets");
  expect(result.data).toMatchObject({ server: "bosun", name: "list_targets", output: { content: [{ type: "text" }] } });
  expect(JSON.stringify(result.data.output)).toContain("Fixture target");
  await f.client.waitFor(thread, ended, "approved turn completed");
  expect(store.items(thread, "approval_request")).toMatchObject([{
    item: first.item, status: "completed", data: { resolution: { by: f.client.keys.device, decision: "approve_once" } },
  }]);

  const second = await startDiscovery("turn-fixture-2");
  expect(second.data.bind).not.toBe(first.data.bind);
  expect(await f.client.call({ ...approval, request: second.data.request }))
    .toMatchObject({ outcome: "rejected", reason: "bind_mismatch" });
  expect(await f.client.call({ ...approval, request: second.data.request, bind: second.data.bind, decision: "decline" }))
    .toMatchObject({ outcome: "accepted" });
  await f.client.waitFor(thread, body => body.item === second.item && body.status === "declined", "declined discovery");
  await f.client.waitFor(thread, body => ended(body) && body.run === second.run, "declined turn completed");
  expect(f.client.bodies(thread).filter(body => body.kind === "tool_call" && body.status === "completed")).toHaveLength(1);
  expect(store.items(thread, "subtask")).toHaveLength(0);
  expect(f.client.alerts).toEqual([]);
});

test("no plaintext reaches the relay database or the logs", async () => {
  f = await fixture();
  await f.bosund();

  const thr_p = await f.createThread();
  const marker = "PLAINTEXT-MARKER-7c1e";
  await f.client.call({ op: "send", thread: thr_p, text: `${marker} please`, delivery: "new" });
  await f.client.waitFor(thr_p, ended, "run");
  await f.client.call({ op: "send", thread: thr_p, text: `approve ${marker}`, delivery: "new" });
  await f.client.waitFor(thr_p, (b) => b.kind === "approval_request", "approval");
  await f.relay.stop();

  const needles = [marker, "echo:", "user_message", "assistant_message", "approval_request", "command_result", "dispatched", f.dir];
  for (const name of readdirSync(f.dir).filter((n) => n.startsWith("relay.db"))) {
    const bytes = readFileSync(join(f.dir, name)).toString("latin1");
    for (const n of needles) expect(bytes.includes(n)).toBe(false);
  }
  const logs = f.logs.join("\n");
  for (const n of [marker, "echo:", f.dir, "relay-test-token", "127.0.0.1"]) expect(logs.includes(n)).toBe(false);
});

test("mailbox stays pending when the first verified device-list sync fails", async () => {
  f = await fixture();
  const { thread, nonce } = f.newThread();
  const create = await f.client.command({ op: "thread_create", thread, nonce, project: "prj_test", runtime: "fake" });
  await f.client.command({ op: "send", thread, text: "wait for the device list", delivery: "queue" });
  const entries = f.relay.store.devEntries.bind(f.relay.store);
  f.relay.store.devEntries = () => []; // incomplete page, the relay still reports the real head
  const { store } = await f.bosund({ waitForSync: false });
  await until(() => f.logs.some((l) => l.includes("device list sync failed")), 2000, "sync failure");
  expect(store.thread(thread)).toBeNull();
  expect(store.ledger(f.client.keys.device, create)).toBeNull();
  expect(f.relay.store.pending(f.machine.device, Date.now())).toHaveLength(2);
  expect(f.logs.some((l) => l.startsWith("mailbox drained"))).toBe(false);
  expect(f.adapters).toEqual([]);

  f.relay.store.devEntries = entries;
  expect(await f.client.result(create)).toMatchObject({ outcome: "accepted", disposition: "applied" });
  await f.follow(thread);
  await f.client.waitFor(thread, ended, "delivered after verified reconnect");
  expect(f.adapters.flatMap((a) => a.delivered.map((v) => v.text))).toEqual(["wait for the device list"]);
});

test("definitive adapter close restores the item before replacement open, so a drain cancel wins", async () => {
  f = await fixture();
  let opens = 0;
  let release!: () => void;
  const replacement = new Promise<void>((resolve) => { release = resolve; });
  const factory: AdapterFactory = async (_info, config) => {
    if (++opens > 1) await replacement;
    const adapter = await FakeRuntimeAdapter.open(config);
    f.adapters.push(adapter);
    return adapter;
  };
  const { bosund, store } = await f.bosund({ openAdapter: factory });
  try {
    const thread = await f.createThread();
    await f.client.call({ op: "send", thread, text: "first", delivery: "new" });
    await f.client.waitFor(thread, ended, "first done");
    f.adapters[0]!.closed = true;
    const item = await f.client.call({ op: "send", thread, text: "cancel this", delivery: "new" });
    expect(item).toMatchObject({ outcome: "accepted", disposition: "queued" });
    await until(() => opens === 2, 2000, "replacement opening");
    expect(store.item(thread, item.item!)?.status).toBe("pending");
    await f.restartRelay();
    await until(() => !bosund.relayConnected, 2000, "disconnected");
    f.client.disconnect();
    await f.client.connect();
    const cancel = await f.client.command({ op: "queue_edit", thread, queuedItem: item.item, cancel: true });
    release();
    expect(await f.client.result(cancel, 5000)).toMatchObject({ outcome: "accepted", disposition: "applied" });
    await f.client.waitFor(thread, (b) => b.item === item.item && b.status === "cancelled", "cancelled");
    expect(f.adapters.flatMap((a) => a.delivered.map((m) => m.text))).toEqual(["first"]);
  } finally {
    release();
  }
});

test("a definitive stale Promote stays editable, while an ambiguous Promote and direct Steer never auto-resend", async () => {
  f = await fixture();
  const { store } = await f.bosund();
  const thread = await f.createThread();
  const hold = await f.client.call({ op: "send", thread, text: "hold", delivery: "new" });
  const adapter = f.adapters[0]!;
  const promoted = await f.client.call({ op: "send", thread, text: "promote me", delivery: "queue" });
  adapter.steer = async () => ({ ok: false, code: "stale_run" });
  const promote = { op: "queue_edit", thread, queuedItem: promoted.item, promote: true, expectedRun: hold.run };
  expect(await f.client.call(promote)).toMatchObject({ outcome: "rejected", reason: "stale_run" });
  expect(await f.client.call({ op: "queue_edit", thread, queuedItem: promoted.item, text: "edited" })).toMatchObject({ outcome: "accepted" });

  const submitted: string[] = [];
  adapter.steer = async ({ message }) => {
    submitted.push(message.text);
    return { ok: false, code: "runtime_error", failure: { class: "transport_error", retryable: true, message: "fixture transport stopped" } };
  };
  const p = await f.client.call(promote);
  const s = await f.client.call({ op: "send", thread, text: "direct", delivery: "steer", expectedRun: hold.run });
  for (const result of [p, s]) {
    expect(result).toMatchObject({ outcome: "indeterminate", reason: "delivery_unknown", run: hold.run });
    expect(store.item(thread, result.item!)).toMatchObject({ status: "waiting", data: { dispatch: { state: "unknown" } } });
  }
  expect(submitted).toEqual(["edited", "direct"]);
  await f.client.call({ op: "send", thread, text: "next", delivery: "queue" });
  await f.client.call({ op: "interrupt", thread, run: hold.run });
  await f.client.waitFor(thread, (b) => b.kind === "assistant_message" && b.data.text === "echo: next", "other queue item");
  expect(adapter.delivered.map((m) => m.text)).toEqual(["hold", "next"]);
});

test("an interrupted result write preserves both unknown handoff and applied queue-edit dispositions", async () => {
  f = await fixture();
  const first = await f.bosund();
  const thread = await f.createThread();
  const save = first.store.recordCommand.bind(first.store);
  first.store.recordCommand = (entry, now) => {
    if (entry.id === "cmd_lost" || entry.id === "cmd_cancel") throw new Error("fixture outbox write failed");
    save(entry, now);
  };
  const lost = await f.client.command({ op: "send", thread, text: "lost", delivery: "new" }, { id: "cmd_lost" });
  const item = msgId(f, lost);
  await until(() => first.store.pendingCommand(f.client.keys.device, lost)?.progress.kind === "final", 2000, "durable unknown");
  const cancel = await f.client.command({ op: "queue_edit", thread, queuedItem: item, cancel: true }, { id: "cmd_cancel" });
  await until(() => first.store.pendingCommand(f.client.keys.device, cancel)?.progress.kind === "final", 2000, "durable cancel");
  expect(first.store.ledger(f.client.keys.device, lost)).toBeNull();
  expect(first.store.ledger(f.client.keys.device, cancel)).toBeNull();
  await first.bosund.stop();
  first.store.close();

  const { store } = await f.bosund();
  expect(await f.client.result(lost)).toMatchObject({ outcome: "indeterminate", reason: "delivery_unknown", item });
  expect(await f.client.result(cancel)).toMatchObject({ outcome: "accepted", disposition: "applied", item });
  expect(store.item(thread, item)?.status).toBe("cancelled");
  expect(f.adapters.flatMap((a) => a.starts)).toEqual([item]);
});

test("the authoritative record budget covers dispatch and delivery before accepting sends or edits", async () => {
  f = await fixture();
  const { store, identity } = await f.bosund({ maxRecordBytes: 2048 });
  const thread = await f.createThread();
  const borderline = "x".repeat(1040);
  const w = new ThreadWriter(thread, store, identity, () => {}, { maxBytes: 2048 });
  expect(w.measure({
    item: msgId(f, "cmd_boundary"), kind: "user_message", ts: Date.now(), status: "pending",
    data: { delivery: "new", origin: "user", from: f.client.keys.device, text: borderline, queue: { position: 0 } },
  })).toBeLessThanOrEqual(2048);
  const r = await f.client.call({ op: "send", thread, text: borderline, delivery: "new" }, { id: "cmd_boundary" });
  expect(r).toMatchObject({ outcome: "rejected", reason: "too_large" });
  expect(store.items(thread, "user_message")).toHaveLength(0);
  const hold = await f.client.call({ op: "send", thread, text: "hold", delivery: "new" });
  const text = "y".repeat(800);
  const q = await f.client.call({ op: "send", thread, text, delivery: "queue" });
  expect(await f.client.call({ op: "queue_edit", thread, queuedItem: q.item, text: borderline })).toMatchObject({ outcome: "rejected", reason: "too_large" });
  await f.client.call({ op: "interrupt", thread, run: hold.run });
  const delivered = await f.client.waitFor(thread, (b) => b.item === q.item && b.status === "completed", "full text");
  expect(delivered.data.text).toBe(text);
  expect(delivered.data.truncated).toBeUndefined();
  expect(f.adapters[0]?.delivered.at(-1)?.text).toBe(text);
});

test("a refused direct send returns the retained editable queue item", async () => {
  f = await fixture();
  let fail = true;
  const factory: AdapterFactory = async (_info, config) => {
    const adapter = await FakeRuntimeAdapter.open(config);
    const start = adapter.startRun.bind(adapter);
    adapter.startRun = async (input) => fail ? { ok: false, code: "runtime_error" } : start(input);
    f.adapters.push(adapter);
    return adapter;
  };
  const { store } = await f.bosund({ openAdapter: factory });
  const thread = await f.createThread();
  const failed = await f.client.call({ op: "send", thread, text: "one", delivery: "new" });
  expect(failed).toMatchObject({ outcome: "accepted", disposition: "queued", item: msgId(f, failed.id) });
  expect(store.item(thread, failed.item!)).toMatchObject({ status: "pending", data: { dispatch: { state: "refused" } } });
  const next = await f.client.call({ op: "send", thread, text: "two", delivery: "queue" });
  fail = false;
  expect(await f.client.call({ op: "queue_edit", thread, queuedItem: failed.item, cancel: true })).toMatchObject({ outcome: "accepted" });
  await f.client.waitFor(thread, (b) => b.item === next.item && b.status === "completed", "queue resumed");
  expect(f.adapters[0]?.delivered.map((m) => m.text)).toEqual(["two"]);
});

test("signed incoming policy yields encrypted card versions, exact decisions and machine acknowledgements", async () => {
  let now = Date.now();
  f = await fixture({ signedRelay: true });
  const { bosund, store, identity } = await f.bosund({ now: () => now });
  const { subtasks } = bosund;
  const update = {
    op: "policy_set", source: "default", decision: "ask", maxMode: "read_only",
    projects: [f.project.id], runtimes: ["codex"], ifRevision: 0,
  };
  const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list, true);
  await peer.connect();
  try {
    expect(await peer.call(update)).toMatchObject({ outcome: "rejected", reason: "not_client" });
    expect(await f.client.call(update)).toMatchObject({ outcome: "accepted", disposition: "applied", revision: 1 });
    expect(await f.client.call({ ...update, source: f.peer.device, decision: "accept" }))
      .toMatchObject({ outcome: "rejected", reason: "stale_revision" });

    const token = subtasks.connect();
    subtasks.mailboxEnd(token);
    const task = "tsk_policy";
    const nonce = b64u(crypto.getRandomValues(new Uint8Array(16)));
    const spawn = {
      op: "task_spawn", task, attempt: `${task}.a1`, parentThread: "thr_parent", parentRun: "run_parent", target: f.machine.device,
      runtime: "codex", project: f.project.id, mode: "auto", text: "Synthetic task", refs: [], attachments: [],
      childKey: { thread: identity.threadIdFor(nonce), nonce, key: "k1", secret: b64u(crypto.getRandomValues(new Uint8Array(32))) },
      notAfter: now + 60_000,
    };
    expect(await peer.call(spawn)).toMatchObject({ outcome: "accepted", disposition: "applied" });
    await until(() => peer.taskAcks.some(ack => ack.attempt === spawn.attempt && ack.state === "pending_policy"), 3000, "pending ack");
    expect(subtasks.claimStart(token)).toBeNull();
    const inbox = subtasks.journal.incomingThread()!;
    await f.follow(inbox);
    const header = await f.client.waitFor(inbox, record => record.kind === "thread");
    expect(header.data).toMatchObject({ machine: f.machine.device, purpose: "incoming_tasks" });
    const pending = parseTaskRequest(await f.client.waitFor(inbox, record => record.kind === "task_request"));
    expect(pending).toMatchObject({ status: "pending", data: {
      source: f.peer.device, task, attempt: spawn.attempt, spawnDigest: commandDigest(spawn),
      project: f.project.id, runtime: "codex", mode: "read_only", textPreview: spawn.text,
      expiresAt: spawn.notAfter, policyRevision: 1,
    } });
    expect(JSON.stringify(store.envelopeAt(inbox, 0, 2))).not.toContain(spawn.text);
    expect(peer.keyrings.has(inbox)).toBe(false);
    const body = { op: "task_decide", task, attempt: spawn.attempt, request: pending.item,
      spawnDigest: pending.data.spawnDigest, decision: "accept", remember: true };
    expect(await peer.call(body)).toMatchObject({ outcome: "rejected", reason: "not_client" });
    expect(await f.client.call({ ...body, spawnDigest: commandDigest("different") }))
      .toMatchObject({ outcome: "rejected", reason: "stale_task" });
    expect(await peer.call({ ...spawn, text: "different" })).toMatchObject({ outcome: "rejected", reason: "stale_task" });

    const result = await f.client.call(body);
    expect(result).toMatchObject({ outcome: "accepted", disposition: "applied", attempt: spawn.attempt, state: "accepted", revision: 2 });
    const resolved = parseTaskRequest(await f.client.waitFor(inbox, record => record.item === pending.item && record.status === "completed"));
    expect(resolved.data).toEqual({ ...pending.data, decision: "accept", decidedBy: f.client.keys.device, at: now });
    const policy = subtasks.taskPolicy(f.peer.device);
    expect(policy.rule).toEqual({ decision: "accept", maxMode: "read_only", projects: [f.project.id], runtimes: ["codex"] });
    expect(subtasks.policySummary()).toContainEqual({ source: f.peer.device, decision: "accept" });
    const start = subtasks.claimStart(token)!;
    expect(start).toMatchObject({ id: { task, attempt: spawn.attempt }, mode: "read_only" });
    expect(subtasks.beginStart(token, start)).toBe(true);
    expect(subtasks.beginStart(token, start)).toBe(false);
    expect(subtasks.claimStart(token)).toBeNull();

    const saved = store.ledger(f.client.keys.device, result.id)!;
    const retry = buildCommand({ list: f.client.list, from: f.client.keys, to: f.machine.device, id: result.id, body });
    await bosund.handleCommand({ ...retry });
    expect(store.ledger(f.client.keys.device, result.id)?.result).toBe(saved.result);
    expect(subtasks.taskPolicy(f.peer.device)).toEqual(policy);
    expect(store.items(inbox, "task_request")).toHaveLength(1);

    expect(await f.client.call({ ...update, source: f.peer.device, ifRevision: 2, decision: "reject" }))
      .toMatchObject({ revision: 3 });
    const denied = { ...spawn, attempt: `${task}.a2` };
    await peer.call(denied);
    await until(() => peer.taskAcks.some(ack => ack.attempt === denied.attempt && ack.state === "not_started" &&
      ack.reason === "policy_rejected"), 3000, "policy rejected ack");
    expect(store.items(inbox, "task_request")).toHaveLength(1);

    expect(await f.client.call({ ...update, source: f.peer.device, ifRevision: 3 })).toMatchObject({ revision: 4 });
    const expiring = { ...spawn, attempt: `${task}.a3`, notAfter: now + 10_000 };
    await peer.call(expiring);
    const expiringCard = parseTaskRequest(await f.client.waitFor(inbox, r => r.kind === "task_request" && r.data.attempt === expiring.attempt));
    now = expiring.notAfter;
    expect(await f.client.call({ ...body, attempt: expiring.attempt, request: expiringCard.item, spawnDigest: expiringCard.data.spawnDigest }))
      .toMatchObject({ outcome: "rejected", reason: "expired" });
    const expired = parseTaskRequest(await f.client.waitFor(inbox, r => r.item === expiringCard.item && r.status === "cancelled"));
    expect(expired.data).toEqual({ ...expiringCard.data, reason: "expired" });
    expect(subtasks.taskPolicy(f.peer.device)).toMatchObject({ revision: 4, rule: { decision: "ask" } });
    expect(await f.client.call({ op: "send", thread: inbox, delivery: "new", text: "A card stream is read-only" }))
      .toMatchObject({ outcome: "rejected", reason: "not_found" });
    // Newly enrolled clients normally receive the existing writer key.
    const late = createDevice("client");
    const signer = deviceSigner(f.client.keys);
    const add = f.client.list.append(addEntry(f.client.list, signer, joinRequest(late, f.account), now));
    await f.client.publish(add);
    const lateReader = new TestClient(late, () => f.relay.port!, f.machine, f.client.list, true);
    await lateReader.connect();
    try {
      await lateReader.fetchGrants();
      await until(() => lateReader.keyrings.has(inbox), 3000, "late client's inbox key grant");
      lateReader.sub(inbox);
      await lateReader.waitFor(inbox, r => r.item === pending.item && r.status === "completed");
    } finally {
      lateReader.disconnect();
    }

    // Stage a card as if the process stopped after journaling admission but before publishing it.
    const staged = { ...spawn, attempt: `${task}.a4`, notAfter: now + 20_000 };
    const stagedEnvelope = buildCommand({ list: f.client.list, from: f.peer, to: f.machine.device, id: "staged_spawn", body: staged });
    const verified = identity.openCommand(stagedEnvelope);
    subtasks.receiveCommand(verified.sender, stagedEnvelope.id, verified.body);
    expect(subtasks.journal.nextCard()?.card.data.attempt).toBe(staged.attempt);
    const rawGrant = store.log.db.query<{ envelope: string }, [string, string]>(
      "SELECT envelope FROM grant_outbox WHERE scope = ? AND recipient = ?",
    ).get(inbox, f.client.keys.device)!.envelope;
    const key = openGrant(JSON.parse(rawGrant), { list: f.client.list, reader: f.client.keys });
    await bosund.stop();
    store.close();

    // A client sponsor re-grants the inbox key while its writer is offline, then revokes that reader.
    const sponsored = createDevice("client");
    const pairing = f.client.list.append(addEntry(f.client.list, signer, joinRequest(sponsored, f.account), now + 1));
    await f.client.publish(pairing);
    const grant = buildGrant(key, { id: sponsored.device, box: sponsored.box.publicKey }, f.client.keys, f.client.list);
    f.client.ws!.send(JSON.stringify(grant));
    await until(() => f.client.inbox.some(frame => frame.t === "granted" && frame.to === sponsored.device && frame.scope === inbox),
      3000, "sponsor grant stored");
    const revoke = f.client.list.append(revokeEntry(f.client.list, signer, sponsored.device, now + 2));
    await f.client.publish(revoke);

    const restarted = await f.bosund({ now: () => now });
    await until(() => !restarted.identity.list.isActive(sponsored.device), 3000, "offline revocation synchronized");
    await until(() => peer.taskAcks.some(ack => ack.attempt === staged.attempt), 3000, "staged policy ack");
    expect(restarted.store.log.db.query("SELECT 1 FROM grant_outbox WHERE scope = ? AND recipient = ?")
      .get(inbox, sponsored.device)).toBeNull();
    await until(() => restarted.store.items(inbox, "task_request").some(card => card.data.attempt === staged.attempt),
      3000, "staged card published after inbox rotation");
    expect(restarted.identity.canWriteThread(inbox)).toBe(true);
    expect(restarted.store.lastEnvelope(inbox)).toMatchObject({ epoch: 1, key: "k2" });
    expect(restarted.bosund.subtasks.journal.nextCard()).toBeNull();
    expect(f.client.alerts).toEqual([]);
  } finally {
    peer.disconnect();
  }
});

test("policy mutations are rejected and finalized when a verified checkpoint freezes the list", async () => {
  f = await fixture();
  const { bosund, identity } = await f.bosund();
  const forked = DeviceList.verify(JSON.parse(JSON.stringify(f.client.list.entries)), { account: f.account });
  const previous = f.client.list.head!.seq;
  const real = addEntry(f.client.list, deviceSigner(f.client.keys), joinRequest(createDevice("client"), f.account), 10);
  forked.append(addEntry(forked, deviceSigner(f.client.keys), joinRequest(createDevice("client"), f.account), 11));
  f.client.list.append(real);
  await f.client.publish(real);
  await until(() => identity.list.head?.seq === previous + 1, 2000, "signed list update");
  const change = {
    op: "policy_set", source: "default", decision: "reject", maxMode: "read_only",
    projects: "all", runtimes: "all", ifRevision: 0,
  };

  expect(await f.client.call(change, { list: forked })).toMatchObject({ outcome: "rejected", reason: "fork" });
  expect(identity.list.frozen).toBe(true);
  expect(await f.client.call(change)).toMatchObject({ outcome: "rejected", reason: "fork" });
  expect(bosund.subtasks.taskPolicy("default")).toMatchObject({ revision: 0, rule: { decision: "ask" } });
});

test("offline revocation rotates across a lost ACK without replaying the old tail", async () => {
  f = await fixture({ signedRelay: true });
  const sender = f.client.keys;
  const removed = createDevice("client");
  const added = addEntry(f.client.list, deviceSigner(sender), joinRequest(removed, f.account), Date.now());
  f.client.list.append(added);
  await f.client.publish(added);

  const revokedClient = new TestClient(removed, () => f.relay.port!, f.machine,
    DeviceList.verify(f.client.list.entriesAfter(0), { account: f.account }), true);
  try {
    await revokedClient.connect();
    const original = await f.bosund();
    const thread = await f.createThread();
    const waitingItem = "itm_pending_secret";
    const waiting = original.bosund.threads.get(thread)!.writer.write({
      item: waitingItem, kind: "secret_request", ts: 1, status: "waiting",
      data: { target: f.machine.device },
    });
    await until(() => original.store.uplink(thread).seq === waiting.seq, 3000, "secret record ack");
    await until(() => revokedClient.keyrings.has(thread), 3000, "removed client initially holds k1");
    revokedClient.sub(thread);
    await revokedClient.waitFor(thread, b => b.item === waitingItem, "removed client read old history");
    await original.bosund.stop();
    // Simulate a relay append whose acknowledgement was lost before the local cursor was saved.
    original.store.setUplink(thread, waiting.epoch, waiting.seq - 1);
    original.store.close();

    const revoked = revokeEntry(f.client.list, deviceSigner(sender), removed.device, Date.now());
    f.client.list.append(revoked);
    await f.client.publish(revoked);
    await until(() => revokedClient.ws?.readyState === WebSocket.CLOSED, 3000, "revoked socket closed");
    const restarted = await f.bosund();
    await f.client.waitFor(thread, b => b.kind === "snapshot" && (b.data.state as { carry?: boolean }).carry === true, "carry checkpoint");
    await until(() => restarted.identity.canWriteThread(thread), 3000, "rotation confirmed");
    const recovered = await f.client.waitFor(thread, b => b.item === waitingItem && b.status !== "waiting", "secret recovery");
    expect(recovered.status).not.toBe("waiting");
    const sent = await f.client.call({ op: "send", thread, text: "after rotation", delivery: "new" });
    expect(sent).toMatchObject({ outcome: "accepted" });
    await f.client.waitFor(thread, b => b.kind === "assistant_message" && b.data.text === "echo: after rotation", "ordinary post-rotation turn");
    expect(f.client.alerts).toEqual([]);
    expect(f.client.bodies(thread).filter(b => b.item === waitingItem)).toHaveLength(2);
    const sealed = restarted.store.lastEnvelope(thread)!;
    expect(sealed).toMatchObject({ key: "k2", epoch: 1 });
    const keyring = revokedClient.keyrings.get(thread)!;
    expect(keyring.list().map(key => key.key)).toEqual(["k1"]);
    expect(() => openThreadRecord(sealed, { list: revokedClient.list, keyring })).toThrow();
  } finally {
    revokedClient.disconnect();
  }
});

test("MCP management validates signed roles, risk and OAuth before delivering sealed results", async () => {
  f = await fixture();
  const server = "mcp_fixture";
  const { store } = await f.bosund({
    mcpRegistrations: () => [{
      id: server, name: "fixture", scope: "user", status: "needs_auth", enforcesRules: true,
      tools: [{ id: "search", name: "Search", metadataRisk: "unclassified" }],
      oauth: {
        clientId: "fixture", issuer: "https://issuer.invalid",
        authorizeUrl: "https://issuer.invalid/authorize", tokenUrl: "https://issuer.invalid/token",
        redirectMode: "client", redirectUri: "https://client.invalid/callback",
      },
    }],
  });
  const setting = { op: "mcp_tool_setting", server, tool: "search", setting: "always_allow", expectedRisk: "read" };
  const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list);
  await peer.connect();
  try {
    expect(await peer.call(setting)).toMatchObject({ outcome: "rejected", reason: "not_client" });
  } finally {
    peer.disconnect();
  }
  expect(await f.client.call(setting)).toMatchObject({ outcome: "rejected", reason: "unclassified_tool" });
  expect(await f.client.call({ op: "mcp_tool_classify", server, tool: "search", risk: "read" }))
    .toMatchObject({ outcome: "accepted", disposition: "applied" });
  expect(await f.client.call({ ...setting, expectedRisk: "write" }))
    .toMatchObject({ outcome: "rejected", reason: "risk_changed" });
  expect(await f.client.call(setting)).toMatchObject({ outcome: "accepted", disposition: "applied" });

  const listed = await f.client.call({ op: "permission_rule_list" });
  const permissions = listed.permissions;
  if (!permissions || !("rules" in permissions)) throw new Error("missing permission rules");
  const [legacy] = permissions.rules;
  expect(legacy).toMatchObject({ revision: 1, effect: "allow", scope: "machine" });
  const edit = {
    op: "permission_rule_edit", rule: legacy!.id, ifRevision: 1, effect: "ask",
    scope: "machine", tool: "search", pattern: { kind: "mcp_tool", server, name: "search" },
  };
  const saved = await f.client.call(edit);
  expect(saved).toMatchObject({ permissions: { rule: { id: legacy!.id, revision: 2, effect: "ask" } } });
  expect(await f.client.call(edit, { id: saved.id })).toEqual(saved);
  expect(await f.client.call(edit)).toMatchObject({ outcome: "rejected", reason: "stale_rule" });
  expect(await f.client.call({ op: "mcp_rule_revoke", rule: legacy!.id })).toMatchObject({ outcome: "accepted" });
  expect(await f.client.call({ op: "permission_rule_list" })).toMatchObject({ permissions: { rules: [], next: null } });

  const started = await f.client.call({ op: "mcp_auth_start", server });
  expect(started).toMatchObject({ outcome: "accepted", disposition: "applied", mcpAuth: { redirectMode: "client" } });
  const auth = started.mcpAuth!;
  expect(new URL(auth.authorizeUrl).searchParams.get("code_challenge_method")).toBe("S256");
  const persisted = store.ledger(f.client.keys.device, started.id);
  expect(persisted?.result).toBeTruthy();
  expect(persisted?.result).not.toContain(auth.authorizeUrl);
  expect(await f.client.call({ op: "mcp_auth_callback", server, request: auth.request, state: "wrong", code: "fixture" }))
    .toMatchObject({ outcome: "rejected", reason: "oauth_state_mismatch" });
  expect(await f.client.call({ op: "mcp_auth_start", server: "mcp_missing" }))
    .toMatchObject({ outcome: "rejected", reason: "stale_registration" });
});

test("Claude and Codex progress travels from adapter observations through the sealed relay log", async () => {
  f = await fixture();
  const { fn } = fakeQueryFn(async q => {
    await q.nextInput();
    q.emit(
      sdk.init("sess_progress"),
      sdk.assistant("fixture", [sdk.toolUse("native-tool", "Agent", { description: "fixture description" })], { session: "sess_progress" }),
      sdk.system("task_started", { session_id: "sess_progress", task_id: "native-agent", tool_use_id: "native-tool", task_type: "local_agent" }),
      sdk.system("task_notification", { session_id: "sess_progress", task_id: "native-agent", status: "completed", summary: "fixture result" }),
      sdk.system("task_started", { session_id: "sess_progress", task_id: "native-job", task_type: "local_bash", is_backgrounded: true }),
      sdk.result({ session: "sess_progress" }),
    );
  });
  const argv = [process.execPath, join(import.meta.dir, "adapters/codex/fake-app-server.ts"), "progress"];
  await f.bosund({ openAdapter: runtimeAdapterFactory({ discover: async () => [], claude: { query: fn }, codex: { argv } }) });
  for (const runtime of ["claude", "codex"] as const) {
    const thread = await f.createThread(runtime);
    const command = await f.client.call({ op: "send", thread, text: "hi", delivery: "new" });
    const run = await f.client.waitFor(thread, body => body.kind === "run" && body.status === "completed", "run completed");
    const versions = f.client.bodies(thread).filter(body => body.kind === "run_progress");
    const latest = [...new Map(versions.map(body => [body.item, body])).values()];
    expect(latest[0]).toMatchObject({ run: command.run, status: "completed", data: { type: "turn", endedAt: run.data.endedAt } });
    const child = latest.filter(body => body.data.type === "subagent");
    expect(child.map(body => body.status)).toEqual(runtime === "claude" ? ["completed"] : ["completed", "failed"]);
    expect(child.every(body => body.data.title === "Subagent")).toBe(true);
    expect(latest.filter(body => body.data.type === "background").map(body => body.status))
      .toEqual(runtime === "claude" ? ["interrupted"] : []);
    expect(versions.every(body => body.run === run.item && body.native === undefined)).toBe(true);
    expect(JSON.stringify(versions)).not.toMatch(/native-job|native-agent|native-tool|fixture description|fixture result/);
  }
});

test("signed send.notAfter: admission checks, horizon bounds, exact replay preservation, and conflicting id drop (#918)", async () => {
  f = await fixture();
  let clock = 1_800_000_000_000;
  const { bosund, store } = await f.bosund({ now: () => clock });
  const thread = await f.createThread();
  const cmd = (id: string, body: { op: string; [k: string]: unknown }) =>
    buildCommand({ list: f.client.list, from: f.client.keys, to: f.machine.device, id, body }) as unknown as Record<string, unknown>;

  // Expired admission for new, queue, and steer -> rejected: expired with zero user_message records and zero runs.
  const expiredNew = await f.client.call({ op: "send", thread, text: "stale new", delivery: "new", notAfter: clock });
  expect(expiredNew).toMatchObject({ outcome: "rejected", reason: "expired", thread });
  const expiredQueue = await f.client.call({ op: "send", thread, text: "stale queue", delivery: "queue", notAfter: clock - 1_000 });
  expect(expiredQueue).toMatchObject({ outcome: "rejected", reason: "expired", thread });
  const expiredSteer = await f.client.call({
    op: "send", thread, text: "stale steer", delivery: "steer", expectedRun: "run_missing", notAfter: clock,
  });
  expect(expiredSteer).toMatchObject({ outcome: "rejected", reason: "expired", thread });
  expect(store.items(thread, "user_message")).toEqual([]);
  expect(f.adapters).toEqual([]);

  // Horizon bound: 7d + 60s + 1ms is invalid; exact 7d + 60s is accepted.
  const maxHorizon = 7 * 24 * 60 * 60 * 1000 + 60_000;
  expect(await f.client.call({ op: "send", thread, text: "too far", delivery: "new", notAfter: clock + maxHorizon + 1 }))
    .toMatchObject({ outcome: "rejected", reason: "invalid" });
  expect(await f.client.call({ op: "send", thread, text: "null deadline", delivery: "new", notAfter: null }))
    .toMatchObject({ outcome: "rejected", reason: "invalid" });

  // Exact replay of an expired command ID (even with refreshed checkpoint) replays the stored rejection;
  // altering or removing notAfter with the same ID is conflicting reuse (dropped, never runs).
  const expiredBody = { op: "send", thread, text: "expired once", delivery: "new", notAfter: clock - 10 };
  await bosund.handleCommand(cmd("cmd_exp_1", expiredBody));
  const expEntry = store.ledger(f.client.keys.device, "cmd_exp_1")!;
  expect(expEntry.outcome).toBe("rejected:expired");
  expect(store.item(thread, msgId(f, "cmd_exp_1"))).toBeNull();
  const nextMember = addEntry(f.client.list, deviceSigner(f.client.keys), joinRequest(createDevice("client"), f.account), clock);
  f.client.list.append(JSON.parse(JSON.stringify(nextMember)));
  await f.client.publish(nextMember);
  await bosund.handleCommand(cmd("cmd_exp_1", expiredBody));
  expect(store.ledger(f.client.keys.device, "cmd_exp_1")!.resultId).toBe(expEntry.resultId);
  expect(store.ledger(f.client.keys.device, "cmd_exp_1")!.outcome).toBe("rejected:expired");
  await bosund.handleCommand(cmd("cmd_exp_1", { op: "send", thread, text: "expired once", delivery: "new" }));
  await bosund.handleCommand(cmd("cmd_exp_1", { ...expiredBody, notAfter: clock + 60_000 }));
  expect(store.item(thread, msgId(f, "cmd_exp_1"))).toBeNull();
  expect(f.adapters).toEqual([]);
  expect(f.logs.some(l => l.includes("id=cmd_exp_1 ") && l.endsWith("code=id_reused"))).toBe(true);

  // Accepted command (at exact max horizon) preserves its recorded result when replayed after expiry.
  const okBody = { op: "send", thread, text: "accepted once", delivery: "new", notAfter: clock + maxHorizon };
  await bosund.handleCommand(cmd("cmd_ok_1", okBody));
  await f.client.waitFor(thread, b => b.kind === "assistant_message" && b.data.text === "echo: accepted once", "accepted run");
  const okEntry = store.ledger(f.client.keys.device, "cmd_ok_1")!;
  expect(okEntry.outcome).toBe("accepted:dispatched");
  clock += maxHorizon + 5_000;
  await bosund.handleCommand(cmd("cmd_ok_1", okBody));
  expect(store.ledger(f.client.keys.device, "cmd_ok_1")!.outcome).toBe("accepted:dispatched");
  expect(f.adapters[0]!.delivered.map(m => m.text)).toEqual(["accepted once"]);

  // Legacy client omitting notAfter works identically.
  const legacy = await f.client.call({ op: "send", thread, text: "legacy send", delivery: "new" });
  expect(legacy).toMatchObject({ outcome: "accepted", disposition: "dispatched" });
  await f.client.waitFor(thread, b => b.kind === "assistant_message" && b.data.text === "echo: legacy send", "legacy run");
});

test("signed send.notAfter: durable queue expires across turn completion, wake/restart, slow open, and queue_edit while preserving queued results (#918)", async () => {
  f = await fixture();
  let clock = 1_800_000_000_000;
  let { bosund, store } = await f.bosund({ now: () => clock });
  const thread = await f.createThread();

  // Hold a run, queue an expiring item A and an unexpired item B behind it.
  const hold = await f.client.call({ op: "send", thread, text: "hold on", delivery: "new" });
  const qA = await f.client.call({ op: "send", thread, text: "expires in queue", delivery: "queue", notAfter: clock + 5_000 });
  const qB = await f.client.call({ op: "send", thread, text: "still valid", delivery: "queue", notAfter: clock + 60_000 });
  expect(qA).toMatchObject({ outcome: "accepted", disposition: "queued" });
  expect(qB).toMatchObject({ outcome: "accepted", disposition: "queued" });

  // Editing text before expiry preserves notAfter.
  expect(await f.client.call({ op: "queue_edit", thread, queuedItem: qA.item, text: "edited before expiry" }))
    .toMatchObject({ outcome: "accepted", disposition: "applied" });
  expect(store.item(thread, qA.item!)?.data.notAfter).toBe(clock + 5_000);

  // Advance clock past qA's notAfter (before qB's), then end the held run.
  clock += 10_000;
  await f.client.call({ op: "interrupt", thread, run: hold.run! });
  await f.client.waitFor(thread, b => b.kind === "assistant_message" && b.data.text === "echo: still valid", "qB dispatched");
  expect(store.item(thread, qA.item!)).toMatchObject({ status: "cancelled", data: { reason: "expired", notAfter: 1_800_000_005_000 } });
  expect(f.adapters[0]!.delivered.map(m => m.text)).toEqual(["hold on", "still valid"]);
  // Original accepted:queued ledger outcome for qA is preserved!
  expect(store.ledger(f.client.keys.device, qA.id)?.outcome).toBe("accepted:queued");
  // queue_edit against the already-expired item rejects with expired.
  expect(await f.client.call({ op: "queue_edit", thread, queuedItem: qA.item, text: "too late" }))
    .toMatchObject({ outcome: "rejected", reason: "expired" });

  // Durable queue expiry across restart: queue an item while busy, restart after clock passes notAfter.
  const hold2 = await f.client.call({ op: "send", thread, text: "hold again", delivery: "new" });
  const qRestart = await f.client.call({ op: "send", thread, text: "never after restart", delivery: "queue", notAfter: clock + 5_000 });
  expect(qRestart).toMatchObject({ outcome: "accepted", disposition: "queued" });
  // Also test queue_edit directly on an expired pending item (before turn ends).
  const qEditExpired = await f.client.call({ op: "send", thread, text: "edit after expiry", delivery: "queue", notAfter: clock + 1_000 });
  clock += 2_000;
  expect(await f.client.call({ op: "queue_edit", thread, queuedItem: qEditExpired.item, promote: true, expectedRun: hold2.run! }))
    .toMatchObject({ outcome: "rejected", reason: "expired" });
  expect(store.item(thread, qEditExpired.item!)).toMatchObject({ status: "cancelled", data: { reason: "expired" } });

  await bosund.stop();
  store.close();
  clock += 10_000; // past qRestart's notAfter
  ({ bosund, store } = await f.bosund({ now: () => clock }));
  await f.client.waitFor(thread, b => b.item === qRestart.item && b.status === "cancelled", "qRestart expired on wake");
  expect(store.item(thread, qRestart.item!)).toMatchObject({ status: "cancelled", data: { reason: "expired" } });
  expect(store.ledger(f.client.keys.device, qRestart.id)?.outcome).toBe("accepted:queued");
  await Bun.sleep(30);
  expect(f.adapters.flatMap(a => a.delivered.map(m => m.text))).not.toContain("never after restart");
  // Replaying qRestart's original command preserves accepted:queued and never runs it.
  const replayEnvelope = buildCommand({
    list: f.client.list, from: f.client.keys, to: f.machine.device, id: qRestart.id,
    body: { op: "send", thread, text: "never after restart", delivery: "queue", notAfter: 1_800_000_015_000 },
  }) as unknown as Record<string, unknown>;
  await bosund.handleCommand(replayEnvelope);
  expect(store.ledger(f.client.keys.device, qRestart.id)?.outcome).toBe("accepted:queued");
  expect(f.adapters.flatMap(a => a.delivered.map(m => m.text))).not.toContain("never after restart");

  // Delivery-unknown item past notAfter: retry is rejected expired without mutating it, cancel succeeds.
  const unknown = await f.client.call({ op: "send", thread, text: "lost in transit", delivery: "new", notAfter: clock + 5_000 });
  expect(unknown).toMatchObject({ outcome: "indeterminate", reason: "delivery_unknown" });
  await f.client.waitFor(thread, b => b.item === unknown.item && b.status === "waiting", "waiting/unknown");
  clock += 10_000;
  expect(await f.client.call({ op: "queue_edit", thread, queuedItem: unknown.item, retry: true }))
    .toMatchObject({ outcome: "rejected", reason: "expired" });
  expect(store.item(thread, unknown.item!)?.status).toBe("waiting");
  expect(await f.client.call({ op: "queue_edit", thread, queuedItem: unknown.item, cancel: true }))
    .toMatchObject({ outcome: "accepted", disposition: "applied" });
  expect(store.item(thread, unknown.item!)?.status).toBe("cancelled");
});

test("signed send.notAfter: expiring during a slow adapter open prevents both fresh new and queued prompts from running (#918)", async () => {
  f = await fixture();
  let clock = 1_800_000_000_000;
  const held = heldFactory(f);
  const { store } = await f.bosund({ openAdapter: held.factory, now: () => clock });

  const thrQueued = await f.createThread();
  const q = await f.client.call({ op: "send", thread: thrQueued, text: "queued slow open", delivery: "queue", notAfter: clock + 5_000 });
  expect(q).toMatchObject({ outcome: "accepted", disposition: "queued" });
  await until(() => held.opens() === 1, 2000, "queued adapter open started");

  const thrNew = await f.createThread();
  const freshPromise = f.client.call({ op: "send", thread: thrNew, text: "new slow open", delivery: "new", notAfter: clock + 5_000 });
  await until(() => held.opens() === 2, 2000, "new adapter open started");

  clock += 10_000;
  held.release();
  expect(await freshPromise).toMatchObject({ outcome: "rejected", reason: "expired", thread: thrNew });
  await f.client.waitFor(thrQueued, b => b.item === q.item && b.status === "cancelled", "queued expired after slow open");
  expect(store.item(thrQueued, q.item!)).toMatchObject({ status: "cancelled", data: { reason: "expired" } });
  expect(store.items(thrNew, "user_message")).toEqual([]);
  await Bun.sleep(30);
  expect(f.adapters.flatMap(a => a.starts)).toEqual([]);
});

test("stop() prevents starting project scans after shutdown begins and stays bounded if an in-flight scan hangs", async () => {
  f = await fixture();
  const fakeInventory = {
    refreshRuntimes: async () => [],
    inventory: () => [],
    rateLimits: () => [],
    quotaSink: () => () => {},
    accountFor: () => "",
  };

  // 1. If stop() begins while refreshLegacyProjects is in flight, follow-up dirty scans & candidate
  //    suggestions MUST NOT start after legacy refresh resolves.
  const legacyStarted = Promise.withResolvers<void>();
  const releaseLegacy = Promise.withResolvers<void>();
  let dirtyCalls = 0;
  let suggestionCalls = 0;
  let observedStopTrue = false;
  const firstRun = await f.bosund({
    discovery: { name: "fixture-stop-guard", inventory: fakeInventory },
    projects: {
      resolve: id => (id === f.project.id ? f.project : undefined),
      list: () => [f.project],
      refreshLegacyProjects: async opts => {
        legacyStarted.resolve();
        await releaseLegacy.promise;
        observedStopTrue = opts?.shouldStop?.() === true;
      },
      refreshProjectDirtyStates: async () => {
        dirtyCalls += 1;
        return false;
      },
      suggestions: async () => {
        suggestionCalls += 1;
        return [];
      },
    },
  });
  await legacyStarted.promise;
  const stopping = firstRun.bosund.stop();
  releaseLegacy.resolve();
  await stopping;
  await Bun.sleep(20);
  expect(observedStopTrue).toBe(true);
  expect(dirtyCalls).toBe(0);
  expect(suggestionCalls).toBe(0);

  // 2. If an already-started project scan never resolves, stop() remains bounded (~500ms) instead of hanging.
  const hungStarted = Promise.withResolvers<void>();
  const secondRun = await f.bosund({
    discovery: { name: "fixture-stop-bounded", inventory: fakeInventory },
    projects: {
      resolve: id => (id === f.project.id ? f.project : undefined),
      list: () => [f.project],
      refreshLegacyProjects: async () => {
        hungStarted.resolve();
        await new Promise<void>(() => {});
      },
      refreshProjectDirtyStates: async () => {
        dirtyCalls += 1;
        return false;
      },
    },
  });
  await hungStarted.promise;
  const t0 = performance.now();
  await secondRun.bosund.stop();
  const elapsedMs = performance.now() - t0;
  expect(elapsedMs).toBeLessThan(1_800);
  expect(dirtyCalls).toBe(0);
});
