// Threads, commands and account sync, run against a real Rust daemon. Build it first with `cargo build` in
// crates/bosund, or name it in BOSUND_RUST_BIN.
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { RecordBody } from "@bosun/protocol";
import type { TestClient } from "../../apps/bosund/src/testing/e2e.ts";
import { Daemon, hasRustDaemon, until } from "./rust-daemon/account-harness.ts";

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
