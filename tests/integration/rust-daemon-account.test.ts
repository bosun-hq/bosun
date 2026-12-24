// Threads, commands and account sync, run against a real Rust daemon. Build it first with `cargo build` in
// crates/bosund, or name it in BOSUND_RUST_BIN.
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildPortMessage, openPortMessage, signActivityKey, type PushDelivery } from "@bosun/identity";
import { b64u, buildMeta, matchesForkNotice, parseForkedFrom, parseGitHubPreviewReply, type GitHubPage, type GitHubPreviewOp,
  type GitHubPreviewRequest, type RecordBody } from "@bosun/protocol";
import { LiveDevelopmentPorts } from "../../apps/client/src/data/live-development-ports.ts";
import type { VerifiedServerSnapshot } from "../../apps/client/src/data/server-discovery.ts";
import type { TestClient } from "../../apps/bosund/src/testing/e2e.ts";
import { Daemon, hasRustDaemon, RUST_BOSUND, until } from "./rust-daemon/account-harness.ts";

let daemon: Daemon;
afterEach(async () => { await daemon?.cleanup(); });

const reply = (text: string) => (body: RecordBody) => body.kind === "assistant_message" && body.status === "completed" && body.data.text === text;

describe.skipIf(!hasRustDaemon)("Rust daemon in an account", () => {
  test("a repeated command returns the saved result, also after a restart", async () => {
    daemon = await Daemon.create();
    const { client } = daemon.fx;
    daemon.start();
    const thread = await daemon.createThread(client);
    const body = { op: "send", thread, text: "once", delivery: "new" };
    const sent: string[] = [];
    const ws = client.ws!;
    const write = ws.send.bind(ws);
    ws.send = (text: string) => { sent.push(text); write(text); };
    const first = await client.call(body, { id: "cmd_once", resultTimeoutMs: 15_000 });
    await client.waitFor(thread, reply("ok: once"), "reply", 15_000);
    await until(() => unacknowledged(daemon) === 0, 5000, "acknowledged mailbox");

    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      await daemon.stop(signal);
      deliverAgain(daemon, "cmd_once", sent.find(text => text.includes("cmd_once"))!);
      client.replies.delete("cmd_once");
      daemon.start();
      await until(() => unacknowledged(daemon) === 0, 15_000, "acknowledged again");
    }
    expect(daemon.prompts().filter(prompt => prompt.includes("once"))).toHaveLength(1);
    expect(client.items(thread).filter(item => item.kind === "user_message")).toHaveLength(1);
    expect(client.results.get("cmd_once")).toMatchObject({ outcome: first.outcome, item: first.item! });
    expect(client.alerts).toEqual([]);
  }, 60_000);

  test("a device that opens a thread in the middle of a reply sees all of it", async () => {
    daemon = await Daemon.create();
    const { client } = daemon.fx;
    daemon.start();
    const thread = await daemon.createThread(client);
    await daemon.send(client, thread, `STREAM ${JSON.stringify([Array.from({ length: 40 }, (_, n) => `part ${n} `), 200])}`);
    await client.waitFor(thread, body => body.kind === "assistant_message" && String(body.data.text).length > 0, "checkpoint", 10_000);

    // A device joins the account now. It gets the key of the thread and the reply so far.
    const late = await daemon.addClient();
    await until(() => late.keyrings.has(thread), 5000, "thread key for the new device");
    late.sub(thread);
    const snapshot = () => late.frames.get(thread)!.find(frame => frame.kind === "delta_snapshot");
    await until(() => snapshot() !== undefined, 5000, "snapshot");
    const { item, part, through, text } = snapshot()!;
    expect(part).toBe("text");
    const sent = client.frames.get(thread)!.filter(frame => frame.kind === "delta" && frame.item === item && Number(frame.idx) <= Number(through));
    expect(String(text)).toBe(sent.map(frame => frame.text).join(""));
    const unfinished = late.items(thread).find(body => body.kind === "assistant_message")!;
    expect(unfinished.status).toBe("running");
    expect(String(text)).toStartWith(String(unfinished.data.text));

    // Killed in the middle of the reply: it ends as interrupted and keeps its text.
    await daemon.stop("SIGKILL");
    daemon.start();
    const settled = await late.waitFor(thread, body => body.item === item && body.status === "interrupted", "settled reply", 15_000);
    expect(String(settled.data.text).length).toBeGreaterThan(0);
    await daemon.send(client, thread, "after");
    await late.waitFor(thread, reply("ok: after"), "next reply", 15_000);
    expect(late.alerts).toEqual([]);
  }, 60_000);

  test("a reply too large for the relay is shortened and the thread goes on", async () => {
    daemon = await Daemon.create();
    const { client } = daemon.fx;
    daemon.start();
    const thread = await daemon.createThread(client);
    await daemon.send(client, thread, "LARGE 1500000");
    const large = await client.waitFor(thread, body => body.kind === "assistant_message" && body.status === "completed", "large reply", 15_000);
    expect(large.data).toMatchObject({ truncated: { fields: ["text"], originalBytes: expect.any(Number) } });
    expect(String(large.data.text)).toEndWith("x…");
    expect(String(large.data.text).length).toBeGreaterThan(500_000);
    await daemon.send(client, thread, "next");
    await client.waitFor(thread, reply("ok: next"), "next reply", 15_000);
    expect(client.alerts).toEqual([]);
  }, 60_000);

  test("a fork starts from the turns before its message, and never sends them twice unasked", async () => {
    daemon = await Daemon.create();
    const { client } = daemon.fx;
    daemon.start();
    const source = await daemon.createThread(client);
    for (const text of ["first question", "second question"]) {
      const { run } = await daemon.send(client, source, text);
      await client.waitFor(source, body => body.kind === "run" && body.item === run && body.status === "completed", text, 15_000);
    }
    const message = (text: string) => client.items(source).find(body => body.kind === "user_message" && body.data.text === text)!.item;
    const fork = { op: "thread_fork", sourceThread: source, item: message("second question"), expectedRuntimeEpoch: 0, method: "context", mode: "full_access" };

    const thread = await daemon.createThread(client, fork);
    const header = await client.waitFor(thread, body => body.kind === "thread", "header", 5000);
    const origin = parseForkedFrom(header.data.forkedFrom)!;
    expect(origin).toMatchObject({ sourceThread: source, anchor: fork.item, seed: "excerpt" });
    const card = await client.waitFor(thread, body => body.item === "itm_thread_forked", "card", 5000);
    expect(matchesForkNotice(card.data, origin)).toBe(true);
    expect(card.data).toMatchObject({ level: "info", workspace: "same", changesNotCopied: false });

    // The first turn hangs without a word when the daemon dies.
    const sent = await daemon.send(client, thread, "SILENT");
    await until(() => daemon.prompts().length === 3, 10_000, "first turn");
    expect(daemon.prompts()[2]).toContain("<bosun_fork_context>\n[\"User: first question\",\"Assistant: ok: first question\"]\n</bosun_fork_context>");
    expect(daemon.prompts()[2]).not.toContain("second question");
    await daemon.stop("SIGKILL");
    daemon.start();
    const open = await client.waitFor(thread, body => body.data.code === "fork_seed_uncertain", "question", 15_000);
    expect(open.data.item).toBe(sent.item!);
    await Bun.sleep(500);
    expect(daemon.prompts()).toHaveLength(3);
    const settle = { op: "thread_fork_seed_settle", thread, item: open.data.item, attempt: open.data.attempt, choice: "resend" };
    expect(await client.call(settle, { resultTimeoutMs: 15_000 })).toMatchObject({ outcome: "accepted" });
    expect(await client.call(settle, { resultTimeoutMs: 15_000 })).toMatchObject({ outcome: "rejected" });
    await until(() => daemon.prompts().length === 4, 10_000, "the message again");
    expect(daemon.prompts()[3]).toBe(daemon.prompts()[2]!);
    expect(new Set(daemon.nativeThreads().slice(2)).size).toBe(2);

    // Before the first message there is nothing to carry.
    const blank = await daemon.createThread(client, { ...fork, item: message("first question") });
    await daemon.send(client, blank, "hello");
    await client.waitFor(blank, body => body.kind === "assistant_message" && body.status === "completed", "reply", 15_000);
    expect(parseForkedFrom(client.items(blank)[0]!.data.forkedFrom)).toMatchObject({ seed: "none", through: null });
    expect(daemon.prompts().at(-1)).toStartWith("This conversation was forked");
    await daemon.send(client, blank, "more");
    await client.waitFor(blank, reply("ok: more"), "second reply", 15_000);

    // A fork of a thread in a worktree goes on in the project, from a reply, with its turn.
    const worktree = await daemon.createThread(client, { workspace: "worktree" });
    await daemon.send(client, worktree, "in a worktree");
    const answer = await client.waitFor(worktree, reply("ok: in a worktree"), "reply", 15_000);
    await client.waitFor(worktree, body => body.kind === "run" && body.status === "completed", "end", 5000);
    const moved = await daemon.createThread(client, { ...fork, sourceThread: worktree, item: answer.item });
    const told = await client.waitFor(moved, body => body.item === "itm_thread_forked", "card", 5000);
    expect(told.data).toMatchObject({ seed: "excerpt", workspace: "checkout", changesNotCopied: false });
    expect(client.alerts).toEqual([]);
  }, 60_000);

  test("settings a model lacks are refused, and the same settings again change nothing", async () => {
    daemon = await Daemon.create();
    const { client } = daemon.fx;
    daemon.start();
    const thread = await daemon.createThread(client);
    const change = (patch: object) => client.call({ op: "thread_settings", thread, ...patch }, { resultTimeoutMs: 15_000 });
    // The models are known once the daemon has asked the runtime.
    while ((await change({ model: "no-such-model" })).outcome === "accepted") await Bun.sleep(100);
    expect(await change({ effort: "max" })).toMatchObject({ outcome: "rejected", reason: "unsupported_setting" });
    expect(await change({ model: "gpt-test", effort: "high" })).toMatchObject({ outcome: "accepted" });
    const seen = client.bodies(thread).length;
    expect(await change({ effort: "high" })).toMatchObject({ outcome: "accepted" });
    await daemon.send(client, thread, "hello");
    await client.waitFor(thread, reply("ok: hello"), "reply", 15_000);
    expect(client.bodies(thread).slice(seen).filter(body => body.data.code === "settings_changed")).toEqual([]);
    const next = await daemon.createThread(client);
    expect((await client.waitFor(next, body => body.kind === "thread", "header", 5000)).data).toMatchObject({ model: "gpt-test", effort: "low" });

    // A running turn is stopped by an interrupt, never by a new session.
    const { run } = await daemon.send(client, thread, "WAIT");
    await until(() => daemon.prompts().length === 2, 10_000, "running turn");
    expect(await client.call({ op: "session_restart", thread })).toMatchObject({ outcome: "rejected", reason: "busy" });
    expect(await client.call({ op: "interrupt", thread, run })).toMatchObject({ outcome: "accepted" });
    expect(client.alerts).toEqual([]);
  }, 60_000);

  test("the file of an artifact is renewed when the daemon connects", async () => {
    daemon = await Daemon.create();
    const { client } = daemon.fx;
    daemon.start();
    const thread = await daemon.createThread(client);
    await daemon.send(client, thread, "hello");
    await client.waitFor(thread, reply("ok: hello"), "reply", 15_000);
    await daemon.stop();
    const blob = b64u(new Uint8Array(32).fill(7));
    using events = new Database(join(daemon.home, "eventlog.sqlite"));
    const [last] = events.query<{ epoch: number; seq: number }, [string]>(
      "SELECT epoch, seq FROM records WHERE thread_id = ? ORDER BY epoch DESC, seq DESC LIMIT 1").all(thread);
    events.run(`UPDATE records SET payload_json = json_set(payload_json, '$.kind', 'artifact', '$.item', 'art_x', '$.data.blob', ?)
      WHERE thread_id = ? AND epoch = ? AND seq = ?`, [blob, thread, last!.epoch, last!.seq]);
    const renewal = () => daemon.received.find(text => text.includes('"blob_touch"'));
    daemon.start();
    await until(() => renewal() !== undefined, 15_000, "renewal");
    expect(JSON.parse(renewal()!)).toMatchObject({ t: "blob_touch", blobs: [blob] });
  }, 60_000);

  for (const paired of [true, false]) test(`an agent cannot publish from an archived thread, ${paired ? "with" : "without"} an account`, async () => {
    daemon = await Daemon.create({ paired });
    daemon.start();
    const client = paired ? daemon.fx.client : await daemon.openLocal();
    const thread = await daemon.createThread(client);
    writeFileSync(join(daemon.project, "page.html"), "<h1>hi</h1>");
    const publish = async () => {
      const cli = Bun.spawn([RUST_BOSUND, "artifact", "push", "page.html"],
        { cwd: daemon.project, env: { ...daemon.env(), BOSUN_THREAD_ID: thread }, stdout: "pipe", stderr: "pipe" });
      return await new Response(cli.stdout).text() + await new Response(cli.stderr).text();
    };
    let wall = Date.now();
    const archive = (value: boolean) => {
      const { device, sign } = client.keys;
      const { key, secret } = client.keyrings.get(thread)!.current!;
      const update = { field: "archived" as const, value, hlc: { wall: wall++, n: 0, dev: device } };
      client.ws!.send(JSON.stringify(buildMeta({ thread, key: { id: key, key: secret }, author: { deviceId: device, signingSeed: sign.seed }, update })));
    };
    const refusal = "Archived threads cannot publish artifacts.";
    archive(true);
    while (!(await publish()).includes(refusal)) await Bun.sleep(50);
    archive(false);
    while ((await publish()).includes(refusal)) await Bun.sleep(50);
    await daemon.send(client, thread, "hello");
    await client.waitFor(thread, reply("ok: hello"), "reply", 15_000);
    expect(client.alerts).toEqual([]);
  }, 60_000);

  test("the pull request of a branch stays current in its thread and is merged as confirmed", async () => {
    daemon = await Daemon.create();
    const { client } = daemon.fx;
    const git = (...args: string[]) => expect(Bun.spawnSync(["git", ...args], { cwd: daemon.project }).exitCode).toBe(0);
    git("remote", "add", "origin", "https://github.com/acme/app.git");
    const pr = join(daemon.dir, "pr.json");
    const head = "a".repeat(40);
    const show = (change: object) => writeFileSync(pr, JSON.stringify({ number: 7, title: "Change", url: "https://github.com/acme/app/pull/7",
      state: "OPEN", isDraft: false, headRefName: "main", headRefOid: head, baseRefName: "trunk", closedAt: null, mergeStateStatus: "CLEAN",
      reviewDecision: null, latestReviews: [], statusCheckRollup: [], ...change }));
    show({});
    writeFileSync(join(daemon.dir, "bin/gh"), `#!/bin/sh
case "$*" in
  "pr view 7"*) cat ${pr} ;;
  *merge_method=squash*) echo "$*" >> ${pr}.merges; printf 'HTTP/2 200 OK\n\n{"merged":true,"sha":"${"b".repeat(40)}"}' ;;
  *state=open*) printf 'HTTP/2 200 OK\n\n[{"number":7,"head":{"ref":"main","repo":{"full_name":"Acme/app"}}}]' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
    daemon.start();
    const thread = await daemon.createThread(client);
    await daemon.send(client, thread, "hello");
    const notice = (state: string) => (body: RecordBody) => body.data.code === "pr_snapshot" && (body.data.snapshot as { state?: string })?.state === state;
    expect((await client.waitFor(thread, notice("OPEN"), "pull request", 15_000)).item).toBe("itm_pr_snapshot");

    const target = async () => {
      const { id } = await client.call({ op: "pr.mergeTarget", thread }, { resultTimeoutMs: 15_000 });
      return client.replies.get(id)![0]!.body.pr as Record<string, unknown>;
    };
    const confirmed = await target();
    expect(confirmed).toMatchObject({ op: "pr.merge", thread, repo: "acme/app", number: 7, method: "squash", expectedHeadSha: head });
    expect(await client.call({ ...confirmed, challenge: "guess" }, { resultTimeoutMs: 15_000 })).toMatchObject({ outcome: "rejected", reason: "stale" });
    // The branch moved after the user looked.
    show({ headRefOid: "c".repeat(40) });
    expect(await client.call(confirmed, { resultTimeoutMs: 15_000 })).toMatchObject({ outcome: "rejected", reason: "stale" });
    expect(existsSync(`${pr}.merges`)).toBe(false);
    show({});
    expect(await client.call(await target(), { resultTimeoutMs: 15_000 })).toMatchObject({ outcome: "accepted" });
    expect(readFileSync(`${pr}.merges`, "utf8").trim().split("\n")).toHaveLength(1);
    expect(client.alerts).toEqual([]);
  }, 60_000);

  test("a client pages through a linked issue on GitHub", async () => {
    daemon = await Daemon.create();
    const { client } = daemon.fx;
    const mode = join(daemon.dir, "mode");
    const at = "2026-11-27T00:00:00Z";
    const issue = { number: 10, title: "Fixture", body: "text", state: "OPEN", author: { login: "someone" }, createdAt: at, updatedAt: at };
    const comments = (count: number) => JSON.stringify(Array.from({ length: count }, (_, index) =>
      ({ node_id: `c${count}-${index}`, body: "comment", user: { login: "someone" }, created_at: at })));
    writeFileSync(mode, "ok");
    writeFileSync(join(daemon.dir, "bin/gh"), `#!/bin/sh
mode=$(cat ${mode})
[ "$1" = auth ] && { [ $mode = out ] && exit 1; [ $mode = other ] && echo other || echo token; exit 0; }
[ $mode = limited ] && { printf 'HTTP/2 429 Too Many\\nRetry-After: 90\\n\\n{}'; exit 1; }
printf 'HTTP/2 200 OK\\n\\n'
case "$*" in
  *"-- graphql") echo '${JSON.stringify({ data: { repository: { nameWithOwner: "Fixture/Repo", issue } } })}' ;;
  *"comments?per_page=25&page=1") echo '${comments(25)}' ;;
  *"comments?per_page=25&page=2") echo '${comments(2)}' ;;
  *) echo '[]' ;;
esac
`, { mode: 0o755 });
    daemon.start();
    const thread = await daemon.createThread(client);
    const ask = async (op: GitHubPreviewOp, more: object = {}) => {
      const body = { op, kind: "issue", repo: "fixture/repo", number: 10, thread, expiresAt: Date.now() + 60_000, ...more };
      const { id } = await client.call(body as GitHubPreviewRequest, { resultTimeoutMs: 15_000 });
      const reply = client.replies.get(id)![0]!.body;
      return { reason: reply.reason, ...parseGitHubPreviewReply(reply, op) };
    };
    const { snapshot } = (await ask("github.preview")).githubPreview!;
    const page = (cursor: string | null, more: object = {}) => ask("github.previewPage", { section: "comments", snapshot, cursor, ...more });
    const first = (await page(null)).githubPreview as GitHubPage;
    expect(first.items).toHaveLength(25);
    const second = (await page(first.next)).githubPreview as GitHubPage;
    expect(second).toMatchObject({ next: null, truncated: false, fetchedAt: first.fetchedAt });
    expect(second.items).toHaveLength(2);
    expect((await page("r3")).reason).toBe("stale");
    expect((await page(null, { number: 11 })).reason).toBe("stale");
    // Another account signed in on this computer.
    writeFileSync(mode, "other");
    expect((await page(null)).reason).toBe("stale");
    writeFileSync(mode, "out");
    expect((await ask("github.preview")).reason).toBe("gh_not_logged_in");
    writeFileSync(mode, "limited");
    const limited = await ask("github.preview");
    expect(limited.reason).toBe("rate_limited");
    expect(limited.retryAt!).toBeGreaterThan(Date.now() + 60_000);
    expect(client.alerts).toEqual([]);
  }, 60_000);

  test("a reference to a message is still there after a restart", async () => {
    daemon = await Daemon.create();
    const { client } = daemon.fx;
    daemon.start();
    const thread = await daemon.createThread(client);
    await daemon.send(client, thread, "quote me");
    await client.waitFor(thread, reply("ok: quote me"), "reply", 15_000);
    const at = client.bodies(thread).findIndex(reply("ok: quote me"));
    const captured = await client.call({ op: "capture_ref", thread, epoch: 0, sourceEpoch: 0, sourceSeq: at + 1,
      item: client.bodies(thread)[at]!.item, type: "message_text", selection: [4, 9] });
    expect(captured).toMatchObject({ outcome: "accepted", thread });
    await daemon.stop("SIGKILL");
    daemon.start();
    const read = await client.call({ op: "read_ref", ref: captured.item }, { resultTimeoutMs: 15_000 });
    expect(client.replies.get(read.id)![0]!.body).toMatchObject({ outcome: "accepted", reference: { text: "quote" } });
  }, 60_000);

  test("works with a development relay that takes a shared token", async () => {
    daemon = await Daemon.create({ sharedToken: true });
    const { client } = daemon.fx;
    daemon.start();
    const thread = await daemon.createThread(client);
    await daemon.send(client, thread, "hello");
    await client.waitFor(thread, reply("ok: hello"), "reply", 15_000);
    await daemon.stop();
    rmSync(join(daemon.home, "relay-token"));
    const refused = Bun.spawnSync([RUST_BOSUND, "run"], { env: { ...daemon.env(), BOSUN_SHARED_TOKEN_RELAY: "1" }, timeout: 15_000 });
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr.toString()).toContain("relay token missing: set BOSUN_RELAY_TOKEN or write BOSUN_HOME/relay-token");
  }, 60_000);

  test("a client previews the web server of a thread's agent", async () => {
    daemon = await Daemon.create();
    daemon.extraEnv = { BOSUN_DEV_PORTS: "1" };
    const { client } = daemon.fx;
    daemon.start();
    const thread = await daemon.createThread(client);
    const other = await daemon.createThread(client);
    await daemon.send(client, thread, "SERVE WAIT");
    const ports = new LiveDevelopmentPorts({
      current: () => client.ws?.readyState === WebSocket.OPEN,
      send: (scope, id, body) => { client.ws!.send(buildPortMessage(client.list, client.keys, scope.machineId, body, id)); return true; },
      open: async (raw, invalid, badHint) => openPortMessage(raw, client.list, client.keys, invalid, badHint),
      previews: () => true,
    });
    client.ws!.addEventListener("message", (event: MessageEvent) => {
      const raw = JSON.parse(String(event.data));
      if (raw.t === "device_direct") void ports.receive(raw);
    });
    const target = { threadId: thread, machineId: daemon.fx.machine.device };
    let snapshot: VerifiedServerSnapshot | undefined;
    let unwatch = ports.watch(target, value => { snapshot = value; });
    try {
      await until(() => snapshot?.listeners.length === 1, 15_000, "the listener of the thread");
      expect(await ports.preview(target, snapshot!.listeners[0]!)).toMatch(/^HTTP\/1\.[01] 200 OK\n\nBosun HTTP fixture$/);
      unwatch();
      snapshot = undefined;
      unwatch = ports.watch({ ...target, threadId: other }, value => { snapshot = value; });
      await until(() => snapshot !== undefined, 5000, "the other thread's list");
      expect(snapshot!.listeners).toEqual([]);
    } finally {
      unwatch();
      await client.call({ op: "interrupt", thread });
    }
  }, 60_000);

  test("a relay that forgot devices gets nothing until it knows them again", async () => {
    daemon = await Daemon.create();
    const { client } = daemon.fx;
    daemon.start();
    const thread = await daemon.createThread(client);
    await daemon.addClient();
    await until(() => daemon.knownDevices() === client.list.entries.length, 5000, "the new device");
    await daemon.stop();
    const seq = client.list.entries.length;
    const forgotten = relayDb(daemon, db => {
      const row = db.query("SELECT * FROM devlist WHERE account = ? AND seq = ?").get(client.list.account, seq);
      db.run("DELETE FROM devlist WHERE account = ? AND seq = ?", [client.list.account, seq]);
      return row as Record<string, string>;
    });
    daemon.start();
    await until(() => daemon.log().includes("contradicts the known one"), 15_000, "the refusal");
    void client.call({ op: "send", thread, text: "waits", delivery: "new" }).catch(() => {});
    await Bun.sleep(500);
    expect(daemon.prompts()).toEqual([]);
    await daemon.stop();
    relayDb(daemon, db => db.run(`INSERT INTO devlist (${Object.keys(forgotten)}) VALUES (${Object.keys(forgotten).map(() => "?")})`, Object.values(forgotten)));
    daemon.start();
    await client.waitFor(thread, reply("ok: waits"), "reply once the list is back", 15_000);
  }, 60_000);

  test("phones hear about work, questions and the end of it", async () => {
    const delivered: PushDelivery[] = [];
    daemon = await Daemon.create({ push: {
      capabilities: { apns: true, fcm: false, web: false }, deliver: async delivery => { delivered.push(delivery); return "accepted"; },
    } });
    const { client, account } = daemon.fx;
    const key = b64u(client.keys.box.publicKey);
    client.ws!.send(JSON.stringify({ v: 0, t: "push_register", notification: "11", update: "33",
      activity: { token: "22", ...signActivityKey(account, client.keys, key, Date.now()) } }));
    daemon.start();
    const thread = await daemon.createThread(client, { mode: "approval_required" });
    await daemon.send(client, thread, "ASK");
    const card = await client.waitFor(thread, body => body.kind === "approval_request" && body.status === "waiting", "approval", 15_000);
    await until(() => delivered.some(one => one.kind === "approval"), 5000, "notification");
    await until(() => delivered.some(one => one.kind === "activity" && one.event === "update"), 5000, "activity");
    const { request, bind } = card.data;
    expect(await client.call({ op: "approve", thread, item: card.item, request, bind, decision: "approve_once", scope: "once" })).toMatchObject({ outcome: "accepted" });
    await client.waitFor(thread, reply("ok: ASK"), "reply", 15_000);
    await until(() => delivered.some(one => one.kind === "activity" && one.event === "end"), 10_000, "end of the activity");
    expect(delivered.filter(one => one.kind === "approval")).toHaveLength(1);
    const progress = client.bodies(thread).filter(body => body.kind === "run_progress").map(body => [body.status, body.data.waitingFor]);
    expect(progress).toEqual([["running", undefined], ["waiting", "approval"], ["running", undefined], ["completed", undefined]]);
    expect(client.alerts).toEqual([]);
  }, 60_000);

  test("a thread at the usage limit goes on after a restart when the user asks", async () => {
    daemon = await Daemon.create();
    const { client } = daemon.fx;
    daemon.start();
    const thread = await daemon.createThread(client);
    await daemon.send(client, thread, "LIMIT");
    const limit = await client.waitFor(thread, body => body.kind === "limit", "pause", 15_000);
    expect(limit).toMatchObject({ status: "waiting", data: { autoResume: false, window: { kind: "five_hour" } } });
    expect(limit.data.resetAt).toBeGreaterThan(Date.now());
    expect(await daemon.send(client, thread, "afterwards")).toMatchObject({ disposition: "queued" });

    await daemon.stop();
    daemon.start();
    const resume = { op: "limit_resume", thread, pauseId: limit.data.pauseId, run: limit.run!, enabled: true, now: true, origin: "user" };
    expect(await client.call(resume, { resultTimeoutMs: 15_000 })).toMatchObject({ outcome: "accepted", disposition: "dispatched" });
    await client.waitFor(thread, reply("ok: afterwards"), "the queued message", 15_000);
    expect(client.items(thread).find(body => body.kind === "limit")!.status).toBe("completed");
    expect(daemon.prompts().map(prompt => prompt.slice(0, 8))).toEqual(["LIMIT", "Continue", "afterwar"]);
    expect(client.alerts).toEqual([]);
  }, 60_000);

  test("threads from before pairing appear in the account and stay in sync", async () => {
    daemon = await Daemon.create({ paired: false });
    const { client } = daemon.fx;
    daemon.start();
    const local = await daemon.openLocal();
    const thread = await daemon.createThread(local, { workspace: "shared" });
    await daemon.send(local, thread, "before");
    await local.waitFor(thread, reply("ok: before"), "local reply", 15_000);

    await daemon.pair();
    const copy = await accountCopy(client, thread);
    await client.waitFor(copy, reply("ok: before"), "earlier reply", 15_000);
    expect(shape(client, copy)).toEqual(shape(local, thread));
    expect(client.items(copy)[0]!.data).toEqual(local.items(thread)[0]!.data);
    expect(client.items(copy)[0]!.data).toMatchObject({ title: "before", branch: "main", project: { id: daemon.projectId, path: daemon.project } });

    // From the account to the machine, and from the machine to the account.
    const sent = await daemon.send(client, copy, "from the account");
    expect(sent.thread).toBe(copy);
    await client.waitFor(copy, reply("ok: from the account"), "account reply", 15_000);
    await local.waitFor(thread, reply("ok: from the account"), "account reply on the machine", 15_000);
    await daemon.send(local, thread, "from the machine");
    await client.waitFor(copy, reply("ok: from the machine"), "machine reply in the account", 15_000);
    expect(client.frames.get(copy)!.length).toBeGreaterThan(0);
    expect(daemon.prompts()).toHaveLength(3);

    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      await daemon.stop(signal);
      daemon.start();
      await daemon.send(client, copy, signal);
      await client.waitFor(copy, reply(`ok: ${signal}`), "reply after a restart", 20_000);
    }
    local.disconnect();
    await local.connect();
    await local.waitFor(thread, reply("ok: SIGKILL"), "everything on the machine", 15_000);
    await until(() => client.bodies(copy).length === local.bodies(thread).length, 5000, "the same records");
    expect(shape(client, copy)).toEqual(shape(local, thread));

    // A thread made on the machine later is in the account as well.
    const later = await daemon.createThread(local, { workspace: "shared" });
    await accountCopy(client, later, copy);

    const deleted = await client.call({ op: "thread_delete", thread: copy, expiresAt: Date.now() + 60_000 });
    expect(deleted).toMatchObject({ outcome: "accepted", thread: copy });
    await until(() => relayDb(daemon, db => db.query("SELECT 1 FROM thread_deletion_journal WHERE thread = ?").get(copy)) !== null, 5000, "deletion in the account");
    await daemon.stop();
    daemon.start();
    expect(await client.call({ op: "send", thread: copy, text: "gone", delivery: "new" }, { resultTimeoutMs: 15_000 })).toMatchObject({ outcome: "rejected" });
    expect(client.alerts).toEqual([]);
  }, 120_000);
});

describe.skipIf(!hasRustDaemon)("Rust daemon after a device was removed from the account", () => {
  for (const kind of ["thread of the account", "copy of a local thread"] as const) {
    test(`a ${kind} gets a new key and stays readable for the others`, async () => {
      const copied = kind === "copy of a local thread";
      daemon = await Daemon.create({ paired: !copied });
      const { client } = daemon.fx;
      daemon.start();
      let thread: string;
      if (copied) {
        const local = await daemon.openLocal();
        const original = await daemon.createThread(local);
        await daemon.pair();
        thread = await accountCopy(client, original);
      } else thread = await daemon.createThread(client);
      await daemon.send(client, thread, "shared");
      await client.waitFor(thread, reply("ok: shared"), "first reply", 15_000);
      const removed = await daemon.addClient();
      await until(() => removed.keyrings.has(thread), 5000, "key for the second device");

      await daemon.removeClient(removed);
      await client.waitFor(thread, body => body.kind === "snapshot", "new epoch", 5000);
      await daemon.send(client, thread, "private");
      await client.waitFor(thread, reply("ok: private"), "reply under the new key", 15_000);
      expect(removed.keyrings.get(thread)!.has("k2")).toBe(false);
      await until(() => client.frames.get(thread)!.length > 1, 5000, "frames under the new key");

      const read = await client.call({ op: "fs.readFile", thread, epoch: 1, path: "README.md" }, { resultTimeoutMs: 10_000 });
      expect(read).toMatchObject({ outcome: "accepted", thread });

      await daemon.stop("SIGKILL");
      daemon.start();
      await daemon.send(client, thread, "again");
      await client.waitFor(thread, reply("ok: again"), "reply after a restart", 15_000);
      expect(client.items(thread).filter(body => body.kind === "snapshot")).toHaveLength(1);
      const added = await daemon.addClient();
      await until(() => added.keyrings.get(thread)?.has("k1") === true && added.keyrings.get(thread)!.has("k2"), 5000, "keys for a new device");
      added.sub(thread);
      await added.waitFor(thread, reply("ok: again"), "the whole history", 5000);
      expect(added.bodies(thread)).toEqual(client.bodies(thread));
      expect([...client.alerts, ...added.alerts]).toEqual([]);
    }, 60_000);
  }
});

/** The account's copy of a thread that was made on the machine. */
async function accountCopy(client: TestClient, local: string, ...known: string[]): Promise<string> {
  let copy: string | undefined;
  await until(() => {
    copy = [...client.keyrings.keys()].find(id => id.startsWith("thr_") && id !== local && !known.includes(id));
    return copy !== undefined;
  }, 15_000, "key of the copy");
  client.sub(copy!);
  await client.waitFor(copy!, body => body.kind === "thread", "header of the copy", 15_000);
  return copy!;
}

const shape = (client: TestClient, thread: string) =>
  client.bodies(thread).map(body => [body.item, body.kind, body.status]);

/** Commands to the machine that it has not acknowledged. */
function unacknowledged(d: Daemon): number {
  return relayDb(d, db => db.query<{ n: number }, [string]>(
    "SELECT count(*) AS n FROM mailbox WHERE recipient = ? AND acked_at IS NULL").get(d.fx.machine.device)!.n);
}

/** What the relay does when the acknowledgement of a command never reached it. */
function deliverAgain(d: Daemon, id: string, envelope: string): void {
  relayDb(d, db => db.run("UPDATE mailbox SET acked_at = NULL, delivered_at = NULL, envelope = ? WHERE id = ?", [envelope, id]));
}

function relayDb<T>(d: Daemon, use: (db: Database) => T): T {
  using db = new Database(join(d.fx.dir, "relay.db"));
  db.run("PRAGMA busy_timeout = 2000");
  return use(db);
}
