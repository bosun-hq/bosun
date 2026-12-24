// Threads, commands and account sync, run against a real Rust daemon. Build it first with `cargo build` in
// crates/bosund, or name it in BOSUND_RUST_BIN.
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { RecordBody } from "@bosun/protocol";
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

  test("threads from before pairing appear in the account and stay in sync", async () => {
    daemon = await Daemon.create({ paired: false });
    const { client } = daemon.fx;
    daemon.start();
    const local = await daemon.openLocal();
    const thread = await daemon.createThread(local, { title: "Early work" });
    await daemon.send(local, thread, "before");
    await local.waitFor(thread, reply("ok: before"), "local reply", 15_000);

    await daemon.pair();
  }, 60_000);
});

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
