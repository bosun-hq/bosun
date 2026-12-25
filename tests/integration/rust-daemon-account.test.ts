// Threads, commands and account sync, run against a real Rust daemon. Build it first with `cargo build` in
// crates/bosund, or name it in BOSUND_RUST_BIN.
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { openBlob, type BlobReference } from "@bosun/crypto";
import { buildPortMessage, buildThreadMeta, openPortMessage, openThreadRecord, readDiscoveredProjects, readNativeImportReport, readRuntimeSummaries, signActivityKey, stageThreadMetaProofs, threadIdOf, type PushDelivery } from "@bosun/identity";
import {
  b64u, buildMeta, EMPTY_META_CURSOR, matchesForkNotice, parseForkedFrom, parseGitHubPreviewReply, sealMetaCheckpointPart, signMetaCheckpoint, SnapshotProjection, stageSnapshot,
  type GitHubPage, type GitHubPreviewOp, type GitHubPreviewRequest, type RecordBody,
} from "@bosun/protocol";
import { BlobTransfer } from "@bosun/crypto/blob-transfer";
import { claudeNativeFork } from "../../apps/bosund/src/adapters/claude/native-fork.ts";
import { relayUrl } from "../../apps/bosund/src/testing/e2e.ts";
import type { TestClient } from "../../apps/bosund/src/testing/e2e.ts";
import { importProjectChange, projectedContinuation, projectedImport, resolveImportedResume } from "../../apps/client/src/data/t3.ts";
import { LiveDevelopmentPorts } from "../../apps/client/src/data/live-development-ports.ts";
import type { VerifiedServerSnapshot } from "../../apps/client/src/data/server-discovery.ts";
import { Daemon, hasRustDaemon, RUST_BOSUND, until } from "./rust-daemon/account-harness.ts";
import { liveClient } from "./rust-daemon/live-client.ts";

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

  test("many replies at once stay within the message limit of the relay", async () => {
    daemon = await Daemon.create();
    const { client } = daemon.fx;
    daemon.start();
    const threads = [];
    for (let i = 0; i < 12; i++) threads.push(await daemon.createThread(client));
    const words = Array.from({ length: 100 }, (_, i) => `${i} `);
    await Promise.all(threads.map(thread => daemon.send(client, thread, `STREAM ${JSON.stringify([words, 20])}`)));
    await Promise.all(threads.map(thread => client.waitFor(thread, reply(words.join("")), "reply", 20_000)));
    expect(daemon.log().match(/remote relay authenticated/g)).toHaveLength(1);
    const live = daemon.received.filter(text => text.includes('"t":"frm"'));
    expect(live.length).toBeGreaterThan(threads.length * 5);
    expect(live.length).toBeLessThan(threads.length * words.length / 2);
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
    // The agent is told what it had written, before the message.
    const next = await late.waitFor(thread, body => body.kind === "assistant_message" && body.status === "completed" && String(body.data.text).endsWith("after"), "next reply", 15_000);
    expect(String(next.data.text)).toContain("part 0");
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

  test("a thread is only given to a runtime that is there and signed in", async () => {
    daemon = await Daemon.create();
    const { client } = daemon.fx;
    daemon.start();
    await until(() => daemon.inventory()?.runtimes !== undefined, 15_000, "inventory");
    const thread = await daemon.createThread(client);
    const withClaude = () => daemon.createThread(client, { runtime: "claude" });
    const change = () => client.call({ op: "thread_runtime_switch", thread, runtime: "claude", expectedRuntimeEpoch: 0 }, { resultTimeoutMs: 15_000 });
    const claude = (status: string) => {
      const script = `#!/bin/sh\n[ "$1" = --version ] && echo "2.1.0 (Claude Code)" || echo '${status}'\n`;
      writeFileSync(join(daemon.dir, "bin/claude"), script, { mode: 0o755 });
    };
    await expect(withClaude()).rejects.toThrow('"runtime_unavailable"');
    expect(await change()).toMatchObject({ outcome: "rejected", reason: "runtime_unavailable" });
    claude('{"loggedIn":false,"authMethod":"none"}');
    await expect(withClaude()).rejects.toThrow('"runtime_unavailable"');
    // The daemon hears about none of this, and an answer it can't read is no reason to refuse.
    claude("no answer");
    await withClaude();
    claude('{"loggedIn":true,"authMethod":"claude.ai"}');
    expect(await change()).toMatchObject({ outcome: "accepted" });
  }, 60_000);

  test("clients see how full the context of each thread is", async () => {
    daemon = await Daemon.create();
    const { client } = daemon.fx;
    daemon.start();
    const full = await daemon.createThread(client);
    const other = await daemon.createThread(client);
    await daemon.send(client, full, "CONTEXT 900");
    await client.waitFor(full, reply("ok: CONTEXT 900"), "reply", 15_000);
    await daemon.send(client, other, "CONTEXT 20");
    const shown = () => {
      const rows = readRuntimeSummaries(daemon.inventory()?.runtimes, Date.now());
      return rows?.find(row => row.id === "codex")?.contextUsages?.map(({ threadId, used, size }) => [threadId, used, size]);
    };
    const both = [[other, 20, 1000], [full, 900, 1000]];
    await until(() => shown()?.length === 2, 15_000, "both readings");
    expect(shown()).toEqual(both);
    await daemon.stop();
    daemon.received.length = 0;
    daemon.start();
    await until(() => daemon.inventory() !== undefined, 15_000, "inventory after a restart");
    expect(shown()).toEqual(both);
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

  for (const kind of ["thread of the account", "copy of a local thread"] as const) {
    test(`a new device starts at the snapshot of a ${kind}`, async () => {
      const copied = kind === "copy of a local thread";
      daemon = await Daemon.create({ paired: !copied, storage: true });
      const { client, account } = daemon.fx;
      daemon.start();
      let thread: string;
      if (copied) {
        const local = await daemon.openLocal();
        const original = await daemon.createThread(local, { workspace: "shared" });
        await daemon.pair();
        thread = await accountCopy(client, original);
      } else thread = await daemon.createThread(client, { workspace: "shared" });
      const say = async (text: string, expected = `ok: ${text}`) => {
        const { run } = await daemon.send(client, thread, text);
        await client.waitFor(thread, body => body.kind === "assistant_message" && String(body.data.text).startsWith(expected), text, 15_000);
        await client.waitFor(thread, body => body.kind === "run" && body.item === run && body.status === "completed", "end", 5000);
      };
      await say("first question");
      // Replies that do not fit into one record together go to the account's storage.
      if (!copied) for (let n = 0; n < 2; n++) await say("LARGE 700000", "xxx");
      const title = buildThreadMeta({ field: "title", value: "Named by a person", hlc: { wall: Date.now(), n: 0, dev: client.keys.device } },
        { list: client.list, keyring: client.keyrings.get(thread)!, author: client.keys, headEpoch: 0 });
      client.ws!.send(JSON.stringify(title));
      await until(() => daemon.fx.relay.store.metadata.head(account, thread).seq === 1, 5000, "the title");

      // A day later.
      const epoch = () => Number(daemon.fx.relay.store.head(thread, account)!.epoch);
      const nextSnapshot = async () => {
        await until(() => events(daemon, db => db.query("SELECT 1 FROM uplink_outbox WHERE thread_id = ?").get(thread)) === null, 5000, "confirmed records");
        await daemon.stop();
        events(daemon, db => db.run("UPDATE records SET appended_at = appended_at - 90000000 WHERE thread_id = ?", [thread]));
        const before = epoch();
        daemon.start();
        await until(() => epoch() === before + 1, 20_000, "snapshot");
      };
      await nextSnapshot();
      const opener = await client.waitFor(thread, body => body.kind === "snapshot", "snapshot", 5000);
      const state = opener.data.state as { inline?: unknown[]; parts?: BlobReference[] };
      expect(Array.isArray(copied ? state.inline : state.parts)).toBe(true);

      // The same records give the same items here.
      const context = { list: client.list, keyring: client.keyrings.get(thread)! };
      const envelopes = daemon.fx.relay.store.db.query<{ envelope: string }, [string]>(
        "SELECT envelope FROM records WHERE thread = ? ORDER BY epoch, seq").all(thread).map(row => openThreadRecord(JSON.parse(row.envelope), context));
      const written = envelopes.pop()!;
      const projection = new SnapshotProjection(thread);
      for (const record of envelopes) await projection.apply(record);
      if (!written.supported) throw new Error("unreadable snapshot");
      const staged = await stageSnapshot(written, {
        async download(part) {
          const [, bytes] = [...daemon.storage!.objects].find(([key]) => key.includes(part.blob))!;
          return openBlob(part, bytes);
        },
      }, raws => stageThreadMetaProofs(raws, context, 1));
      expect(staged).toEqual({ items: projection.items(), proofs: [title] });

      // A second one after more work, with what was said since and the title.
      await say("second question");
      await nextSnapshot();
      await say("third question");
      const added = await daemon.addClient();
      await until(() => added.keyrings.has(thread), 5000, "key for the new device");
      const fresh = await liveClient(added.keys, account, relayUrl(daemon.fx.relay.port!));
      try {
        await until(() => fresh.items(thread).some(reply("ok: third question")), 15_000, "the whole thread");
        const records = fresh.records(thread);
        expect(records[0]).toMatchObject({ epoch: 2, seq: 1 });
        expect(records.length).toBeLessThan(client.bodies(thread).length / 2);
        const content = (bodies: RecordBody[]) => bodies.filter(body => body.kind !== "snapshot");
        await until(() => fresh.items(thread).length >= content(client.items(thread)).length, 5000, "all items");
        const sorted = (bodies: RecordBody[]) => content(bodies).sort((a, b) => a.item < b.item ? -1 : 1);
        expect(sorted(fresh.items(thread))).toEqual(sorted(client.items(thread)));
        const deadline = Date.now() + 5000;
        const named = async () => (await fresh.live.threadMeta(thread)).fields.title?.value;
        while (await named() !== "Named by a person" && Date.now() < deadline) await Bun.sleep(20);
        expect(await named()).toBe("Named by a person");
        expect(fresh.issues).toEqual([]);
      } finally { fresh.stop(); }
      expect(client.alerts).toEqual([]);
    }, 90_000);
  }

  test("a snapshot has the metadata that clients replaced by a checkpoint", async () => {
    daemon = await Daemon.create({ storage: true });
    const { client, account, relay } = daemon.fx;
    daemon.start();
    const thread = await daemon.createThread(client);
    const context = { list: client.list, keyring: client.keyrings.get(thread)!, author: client.keys, headEpoch: 0 };
    const hlc = { wall: Date.now(), n: 0, dev: client.keys.device };
    const [title, pinned] = [buildThreadMeta({ field: "title", value: "Kept", hlc }, context), buildThreadMeta({ field: "pinned", value: true, hlc }, context)];
    const send = (message: object) => { client.ws!.send(JSON.stringify(message)); return true; };
    const base = () => relay.store.metadata.head(account, thread);
    send(title);
    await until(() => base().seq === 1, 5000, "the title");
    const key = context.keyring.current!;
    const { part, ciphertext } = sealMetaCheckpointPart([title], key.secret);
    const transfer = new BlobTransfer(relayUrl(relay.port!), message => send({ ...message, thread }), fetch, { allowInsecureLoopback: true });
    client.ws!.addEventListener("message", event => transfer.receive(JSON.parse(String(event.data))));
    await transfer.uploadCiphertext(part.blob, ciphertext);
    send(signMetaCheckpoint({ v: 0, t: "meta_checkpoint", account, thread, from: EMPTY_META_CURSOR, base: base(),
      author: client.keys.device, ckpt: client.list.checkpoint(), key: key.key, parts: [part] }, client.keys.sign.seed));
    await until(() => client.inbox.some(message => message.t === "meta_checkpoint_stored"), 5000, "the checkpoint");
    const [id, at] = [b64u(crypto.getRandomValues(new Uint8Array(16))), base()];
    const answer = (t: string) => until(() => client.inbox.some(message => message.t === t && message.id === id), 5000, t);
    send({ v: 0, t: "sub", thread, epoch: 0, after: client.cursors.get(thread)!.lastAppliedSeq, metaResume: { id, after: at, compact: true, reject: true } });
    await answer("meta_page_end");
    send({ v: 0, t: "meta_page_ack", thread, id, next: at });
    await answer("meta_live");
    send({ v: 0, t: "meta_publish", thread, id, since: at, envelope: JSON.stringify(pinned) });
    await until(() => base().seq === 2, 5000, "the later change");

    await daemon.stop();
    events(daemon, db => db.run("UPDATE records SET appended_at = 0 WHERE thread_id = ?", [thread]));
    daemon.start();
    const opener = await client.waitFor(thread, body => body.kind === "snapshot", "snapshot", 20_000);
    expect(opener.data.meta).toEqual({ inline: [title, pinned] });
    expect(client.alerts).toEqual([]);
  }, 60_000);

  test("conversations from outside Bosun appear once the person allows it, and can only be read", async () => {
    daemon = await Daemon.create();
    const { client, machine, account } = daemon.fx;
    const codex = codexSession(daemon, ["what is this", "a project"]);
    claudeSession(daemon, ["and in Claude", "the same project"]);
    codexSession(daemon, ["still open", "yes"], { minutesAgo: 1 });
    codexSession(daemon, ["from a thread", "of Bosun"], { originator: "Bosun" });
    daemon.start();
    await until(() => existsSync(join(daemon.sockets, "native-history.sock")) && daemon.inventory() !== undefined, 15_000, "inventory");
    expect(daemon.inventory()).toMatchObject({ machineSettings: { nativeImportConsent: false } });
    expect(daemon.inventory()!.nativeImport).toBeUndefined();
    const own = { v: 0, account, device: machine.device };
    const set = (enabled: boolean, by: object = own) => daemon.ask("native-history.sock", { ...by, t: "native_history_set", enabled });
    expect(await set(true, { ...own, account: "acct_other" })).toEqual({ v: 0, t: "native_history_error", reason: "invalid" });
    expect(await daemon.ask("native-history.sock", { v: 0, t: "native_history_get" })).toEqual({ ...own, t: "native_history_status", enabled: false });
    expect(client.keyrings.size).toBe(0);

    expect(await set(true)).toEqual({ ...own, t: "native_history_status", enabled: true });
    await until(() => client.keyrings.size === 2, 15_000, "imported threads");
    await until(() => daemon.inventory()!.nativeImport !== undefined, 10_000, "report");
    expect(daemon.inventory()).toMatchObject({ machineSettings: { nativeImportConsent: true } });
    expect(readNativeImportReport(daemon.inventory()!.nativeImport)).toMatchObject({
      groups: [{ project: daemon.projectId, sessions: 2 }], overflow: 0, candidateMatched: 0, skipped: 2, errors: 0,
    });
    const said = (thread: string) => client.items(thread).filter(item => item.kind.endsWith("_message")).map(item => item.data.text);
    const threads = [...client.keyrings.keys()];
    for (const thread of threads) client.sub(thread);
    await until(() => threads.every(thread => said(thread).length === 2), 5000, "history");
    const thread = threads.find(thread => said(thread)[0] === "what is this")!;
    const other = threads.find(id => id !== thread)!;
    expect(said(thread)).toEqual(["what is this", "a project"]);
    expect(said(other)).toEqual(["and in Claude", "the same project"]);
    const header = client.items(thread).find(item => item.kind === "thread")!;
    expect(header.data).toMatchObject({ title: "what is this", readOnly: true, group: { kind: "project", id: daemon.projectId } });
    expect(projectedImport(header, false, machine.device).imported).toBeTruthy();
    expect(resolveImportedResume(header)).toMatchObject({ session: { provider: "codex", nativeThreadId: codex.id, cwd: daemon.project } });
    expect(resolveImportedResume(client.items(other).find(item => item.kind === "thread")!)).toMatchObject({ session: { provider: "claude" } });
    for (const command of [{ op: "send", text: "more", delivery: "new" }, { op: "settings", effort: "low" }]) {
      expect(await client.call({ ...command, thread })).toMatchObject({ outcome: "rejected", reason: "read_only_thread" });
    }
    expect(await client.call({ op: "thread_delete", thread: other, expiresAt: Date.now() + 60_000 }, { resultTimeoutMs: 15_000 })).toMatchObject({ outcome: "accepted" });

    // The person went on in the terminal.
    codex.add(["and now", "still the same"]);
    await daemon.stop();
    daemon.start();
    await until(() => said(thread).length === 4, 20_000, "the rest");
    expect(said(thread)).toEqual(["what is this", "a project", "and now", "still the same"]);
    await until(() => readNativeImportReport(daemon.inventory()!.nativeImport)?.groups[0]?.sessions === 1, 10_000, "report after a deletion");
    expect(client.alerts).toEqual([]);
  }, 90_000);

  test("a conversation from outside Bosun moves to its project when that is added", async () => {
    daemon = await Daemon.create();
    const { client, machine, account } = daemon.fx;
    const elsewhere = join(daemon.dir, "elsewhere");
    mkdirSync(elsewhere);
    Bun.spawnSync(["git", "init", "-q"], { cwd: elsewhere });
    codexSession(daemon, ["where am I", "elsewhere"], { cwd: elsewhere });
    daemon.start();
    const candidate = () => readDiscoveredProjects(daemon.inventory()?.discovered)?.[0]?.candidate;
    await until(() => candidate() !== undefined, 20_000, "proposed project");
    await allowImports(daemon, account, machine.device);
    await until(() => client.keyrings.size === 1, 15_000, "imported thread");
    const [thread] = client.keyrings.keys();
    client.sub(thread!);
    await until(() => client.items(thread!).length === 3, 5000, "history");
    expect(client.items(thread!)[0]!.data.group).toEqual({ kind: "candidate", candidate: candidate() });
    const added = await client.call({ op: "project_add", candidate: candidate() }, { resultTimeoutMs: 15_000 });
    expect(added).toMatchObject({ outcome: "accepted" });
    const change = await client.waitFor(thread!, body => body.data.code === "import_project_changed", "project", 40_000);
    expect(importProjectChange(change)).toBe(String((added as { project?: string }).project));
  }, 90_000);

  test("an imported conversation goes on in a new thread that knows its history", async () => {
    daemon = await Daemon.create();
    const { client, machine, account } = daemon.fx;
    codexSession(daemon, ["remember the <blue> door", "I will"]);
    daemon.start();
    await allowImports(daemon, account, machine.device);
    await until(() => client.keyrings.size === 1, 15_000, "imported thread");
    const [sourceThread] = client.keyrings.keys();
    const body = { op: "thread_continue_import", project: daemon.projectId, sourceThread, method: "context" };
    // This Codex is not the version whose sessions can be branched.
    await expect(daemon.createThread(client, { ...body, method: "native" })).rejects.toThrow('"unavailable"');
    const nonce = b64u(crypto.getRandomValues(new Uint8Array(16)));
    const thread = threadIdOf({ account, writer: machine.device, nonce });
    const again = { ...body, thread, nonce };
    for (let times = 0; times < 2; times++) expect(await client.call(again)).toMatchObject({ outcome: "accepted", thread });
    await until(() => client.keyrings.has(thread), 5000, "thread key grant");
    client.sub(thread);
    expect(await client.call({ ...again, method: "native" })).toMatchObject({ outcome: "rejected", reason: "thread_exists", thread });
    await until(() => client.items(thread).length > 0, 5000, "header");
    const header = client.items(thread)[0]!;
    expect(projectedContinuation(header, thread as never, machine.device as never)).toEqual({ continuedFrom: { threadId: sourceThread, method: "context" } } as never);
    expect(header.data.mode).toBe("approval_required");

    await daemon.send(client, thread, "which door");
    await client.waitFor(thread, body => body.kind === "assistant_message" && body.status === "completed", "reply", 15_000);
    await daemon.send(client, thread, "thanks");
    await until(() => daemon.prompts().length === 2, 15_000, "second turn");
    const [first, second] = daemon.prompts();
    expect(first).toContain("remember the \\u003cblue\\u003e door");
    expect(first).toContain("historical context only");
    expect(first).toEndWith("which door");
    expect(second).toBe("thanks");
    expect(client.items(thread).filter(item => item.kind === "user_message").map(item => item.data.text)).toEqual(["which door", "thanks"]);
  }, 90_000);

  test("a Codex session from the terminal goes on natively and stays as it was there", async () => {
    daemon = await Daemon.create();
    const { client, machine, account } = daemon.fx;
    writeFileSync(join(daemon.dir, ".codex/version"), "0.172.0");
    mkdirSync(join(daemon.dir, ".codex/thread-writer-locks"));
    writeFileSync(join(daemon.dir, ".codex/thread-writer-locks/.coordination.lock"), "");
    const source = codexSession(daemon, ["from the terminal", "yes"]);
    daemon.start();
    await allowImports(daemon, account, machine.device);
    await until(() => client.keyrings.size === 1 && daemon.log().includes("cached codex model catalog"), 20_000, "import and models");
    const [sourceThread] = client.keyrings.keys();
    const before = readFileSync(source.path, "utf8");
    const thread = await daemon.createThread(client, { op: "thread_continue_import", project: daemon.projectId, sourceThread, method: "native" });
    await daemon.send(client, thread, "go on");
    await client.waitFor(thread, reply("ok: go on"), "reply", 20_000);
    const [session] = daemon.nativeThreads();
    expect(session).not.toBe(source.id);
    const branch = readFileSync(source.path.replace(source.id, session!), "utf8");
    expect(JSON.parse(branch.split("\n")[0]!).payload.forked_from_id).toBe(source.id);
    expect(readFileSync(source.path, "utf8")).toBe(before);

    await daemon.stop();
    daemon.start();
    await daemon.send(client, thread, "and on");
    await client.waitFor(thread, reply("ok: and on"), "reply after a restart", 20_000);
    expect(daemon.nativeThreads()).toEqual([session!, session!]);
  }, 90_000);

  // The daemon branches nothing while any Claude Code runs on the computer.
  test.skipIf(claudeRuns())("a Claude session from the terminal goes on natively and stays as it was there", async () => {
    daemon = await Daemon.create();
    const { client, machine, account } = daemon.fx;
    const claude = join(daemon.dir, "bin/claude");
    writeFileSync(claude, `#!/bin/sh\nexec ${process.execPath} ${join(import.meta.dir, "rust-daemon/scripted-claude.ts")} ${daemon.dir} "$@"\n`, { mode: 0o755 });
    const source = claudeSession(daemon, ["from the <terminal> é", "yes"]);
    daemon.start();
    await allowImports(daemon, account, machine.device);
    await until(() => client.keyrings.size === 1, 20_000, "import");
    const [sourceThread] = client.keyrings.keys();
    const before = readFileSync(source.path, "utf8");
    const thread = await daemon.createThread(client, { op: "thread_continue_import", project: daemon.projectId, sourceThread, method: "native" });
    await until(() => client.items(thread).length > 0, 5000, "header");
    expect(projectedContinuation(client.items(thread)[0]!, thread as never, machine.device as never))
      .toEqual({ continuedFrom: { threadId: sourceThread, method: "native" } } as never);
    expect(readdirSync(dirname(source.path))).toHaveLength(1);
    await daemon.send(client, thread, "go on");
    await client.waitFor(thread, reply("ok: go on"), "reply", 20_000);
    expect(readFileSync(source.path, "utf8")).toBe(before);

    // The TypeScript daemon would take the same branch, and the Agent SDK writes the same rows.
    const provider = claudeNativeFork({ CLAUDE_CONFIG_DIR: join(daemon.dir, ".claude") }, claude, async () => null, async () => true);
    const { files } = await provider.scan(daemon.project, Date.now());
    const [branch, ...more] = [...files.values()].filter(file => file.session !== source.id);
    expect(more).toEqual([]);
    const text = readFileSync(branch!.path, "utf8");
    const marker = JSON.parse(text.trimEnd().split("\n").at(-1)!).customTitle;
    const pin = { highWater: 2, prefixDigest: new Bun.CryptoHasher("sha256").update(before).digest("hex") };
    const snapshot = await provider.source(files.get(source.id)!, source.id, daemon.project, pin);
    expect(await provider.matches(branch!, snapshot, source.id, marker)).toBe(true);
    const sdk = join(daemon.dir, "sdk");
    mkdirSync(sdk);
    const copy = await provider.fork(snapshot, source.id, daemon.project, sdk, marker, async () => {});
    expect(rowsOf(text)).toEqual(rowsOf(readFileSync(join(sdk, `${copy}.jsonl`), "utf8")));

    await daemon.stop();
    daemon.start();
    await daemon.send(client, thread, "and on");
    await client.waitFor(thread, reply("ok: and on"), "reply after a restart", 20_000);
    expect(resumed(daemon)).toEqual([branch!.session, branch!.session]);
    expect(client.alerts).toEqual([]);
  }, 90_000);

  // The TypeScript daemon still offers only the text of such a session.
  test.skipIf(claudeRuns())("a file that Claude Code really wrote goes on natively", async () => {
    daemon = await Daemon.create();
    const { client, machine, account } = daemon.fx;
    writeFileSync(join(daemon.dir, "bin/claude"), `#!/bin/sh\nexec ${process.execPath} ${join(import.meta.dir, "rust-daemon/scripted-claude.ts")} ${daemon.dir} "$@"\n`, { mode: 0o755 });
    const rows = readFileSync(join(import.meta.dir, "../../crates/bosund/tests/fixtures/claude-2.1.358/terminal.jsonl"), "utf8")
      .replaceAll("/fixture/project", daemon.project).trimEnd().split("\n").map(line => JSON.parse(line));
    const directory = join(daemon.dir, ".claude/projects", daemon.project.replace(/[^a-zA-Z0-9]/g, "-"));
    const source = sessionFile(join(directory, `${rows[0].sessionId}.jsonl`), row => JSON.parse(row), rows.map(row => JSON.stringify(row)));
    daemon.start();
    await allowImports(daemon, account, machine.device);
    await until(() => client.keyrings.size === 1, 20_000, "import");
    const [sourceThread] = client.keyrings.keys();
    const before = readFileSync(source.path, "utf8");
    const thread = await daemon.createThread(client, { op: "thread_continue_import", project: daemon.projectId, sourceThread, method: "native" });
    await daemon.send(client, thread, "go on");
    await client.waitFor(thread, reply("ok: go on"), "reply", 20_000);
    expect(readFileSync(source.path, "utf8")).toBe(before);
    const [session] = resumed(daemon);
    const branch = readFileSync(join(directory, `${session}.jsonl`), "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
    const told = (rows: any[]) => rows.filter(row => ["user", "assistant", "system", "attachment"].includes(row.type)).map(row => row.message ?? row.attachment ?? row.subtype);
    expect(told(branch)).toEqual(told(rows));
  }, 90_000);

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

  for (const kind of ["thread of the account", "copy of a local thread"] as const) {
    test(`a daemon that was off writes nothing more to a ${kind} with the old key`, async () => {
      const copied = kind === "copy of a local thread";
      daemon = await Daemon.create({ paired: !copied });
      const { client } = daemon.fx;
      daemon.start();
      const local = copied ? await daemon.openLocal() : undefined;
      const original = await daemon.createThread(local ?? client);
      if (copied) await daemon.pair();
      const thread = copied ? await accountCopy(client, original) : original;
      const removed = await daemon.addClient();
      await until(() => removed.keyrings.has(thread), 5000, "key for the second device");
      await daemon.send(client, thread, "shared");
      await client.waitFor(thread, reply("ok: shared"), "first reply", 15_000);
      await daemon.send(client, thread, "WAIT");
      await until(() => daemon.prompts().length === 2, 10_000, "turn");
      const run = () => client.items(thread).findLast(body => body.kind === "run")!;
      await until(() => run().status === "running", 5000, "run");
      await daemon.stop("SIGKILL");
      const withOldKey = () => events(daemon, db => db.query<{ n: number }, [string]>(
        "SELECT count(*) AS n FROM records WHERE thread_id = ? AND epoch = 0").get(thread)!.n);
      const before = withOldKey();
      await daemon.removeClient(removed);

      daemon.start();
      await until(() => run().status !== "running", 15_000, "end of the run");
      expect(withOldKey()).toBe(before);
      await daemon.send(client, thread, "later");
      await client.waitFor(thread, reply("ok: later"), "reply", 15_000);
      expect(client.items(thread).filter(body => body.kind === "snapshot")).toHaveLength(1);
      expect(client.alerts).toEqual([]);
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

function events<T>(d: Daemon, use: (db: Database) => T): T {
  using db = new Database(join(d.home, "eventlog.sqlite"));
  db.run("PRAGMA busy_timeout = 2000");
  return use(db);
}

function relayDb<T>(d: Daemon, use: (db: Database) => T): T {
  using db = new Database(join(d.fx.dir, "relay.db"));
  db.run("PRAGMA busy_timeout = 2000");
  return use(db);
}

async function allowImports(daemon: Daemon, account: string, device: string) {
  await until(() => existsSync(join(daemon.sockets, "native-history.sock")), 15_000, "history socket");
  expect(await daemon.ask("native-history.sock", { v: 0, t: "native_history_set", account, device, enabled: true })).toMatchObject({ enabled: true });
}

/** Session files as the two programs write them when somebody uses them in a terminal. `said` alternates. */
function sessionFile(path: string, line: (text: string, fromUser: boolean, at: number) => object, said: string[], minutesAgo = 20, head: object[] = []) {
  mkdirSync(dirname(path), { recursive: true });
  const lines = () => (existsSync(path) ? readFileSync(path, "utf8").split("\n").length - 1 : 0);
  const write = (row: object) => appendFileSync(path, JSON.stringify(row) + "\n");
  const add = (said: string[]) => {
    said.forEach((text, n) => { write(line(text, n % 2 === 0, lines())); });
    const at = new Date(Date.now() - minutesAgo * 60_000);
    utimesSync(path, at, at);
  };
  head.forEach(write);
  add(said);
  return { path, add };
}

function codexSession(daemon: Daemon, said: string[], { cwd = daemon.project, minutesAgo, originator = "codex_cli_rs" }: {
  cwd?: string; minutesAgo?: number; originator?: string;
} = {}) {
  const id = crypto.randomUUID();
  const timestamp = new Date(Date.now() - 3_600_000).toISOString();
  const head = { timestamp, ordinal: 0, type: "session_meta", payload: { id, timestamp, cwd, originator, history_mode: "paginated" } };
  const path = join(daemon.dir, `.codex/sessions/2026/01/02/rollout-2026-01-02T03-04-05-${id}.jsonl`);
  return { id, ...sessionFile(path, (message, fromUser, ordinal) => ({ timestamp, ordinal, type: "event_msg",
    payload: { type: fromUser ? "user_message" : "agent_message", message } }), said, minutesAgo, [head]) };
}

function claudeSession(daemon: Daemon, said: string[]) {
  const id = crypto.randomUUID();
  const timestamp = new Date(Date.now() - 3_600_000).toISOString();
  let parentUuid: string | null = null;
  const directory = daemon.project.replace(/[^a-zA-Z0-9]/g, "-");
  return { id, ...sessionFile(join(daemon.dir, `.claude/projects/${directory}/${id}.jsonl`), (content, fromUser) => {
    const [type, uuid] = [fromUser ? "user" : "assistant", crypto.randomUUID()];
    const row = { parentUuid, isSidechain: false, type, message: { role: type, content }, uuid, timestamp, entrypoint: "cli", cwd: daemon.project, sessionId: id };
    parentUuid = uuid;
    return row;
  }, said) };
}

function claudeRuns(): boolean {
  return Bun.spawnSync(["/bin/ps", "-axo", "comm="]).stdout.toString().split("\n").some(line => basename(line.trim()) === "claude");
}

/** The sessions that the turns of the scripted Claude went on in. */
function resumed(daemon: Daemon): string[] {
  return readFileSync(daemon.turnsLog, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line).resume);
}

/** The lines of a branch, without the ids and times that every branch has its own of. */
function rowsOf(text: string): string[] {
  const rows = text.trimEnd().split("\n").map(line => JSON.parse(line));
  rows.forEach((row, n) => { text = text.replaceAll(row.uuid, `row-${n}`); });
  return text.replaceAll(rows[0].sessionId, "session").replaceAll(rows.at(-1).timestamp, "now").split("\n");
}
