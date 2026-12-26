// The app is closed, its mailbox is full, and the daemon has more answers for it than the mailbox holds.
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { Daemon, hasRustDaemon, until } from "./rust-daemon/account-harness.ts";

let daemon: Daemon;
afterEach(() => daemon?.cleanup());

test.skipIf(!hasRustDaemon)("answers that nobody takes are sent rarely, and all of them once the app is back", async () => {
  const count = 600;
  daemon = await Daemon.create();
  const { client } = daemon.fx;
  daemon.start();
  const thread = await daemon.createThread(client);
  await daemon.send(client, thread, "hello");
  client.disconnect();
  await daemon.stop();

  const file = readdirSync(daemon.home, { recursive: true, encoding: "utf8" }).find(path => path.endsWith("commands.sqlite"))!;
  const ledger = () => new Database(join(daemon.home, file));
  const db = ledger();
  const row = db.query<{ sender: string; route: string; result: string }, []>("SELECT sender, route, result FROM command_ledger WHERE result IS NOT NULL LIMIT 1").get()!;
  expect(row.route).toBe("remote");
  const insert = db.prepare("INSERT INTO command_ledger (sender, id, digest, route, done, result_id, result, received_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?)");
  // Earlier versions also saved the answers to lists that a page asked for without end.
  const list = new Bun.CryptoHasher("sha256").update('{"op":"webhook_list"}').digest("base64url");
  db.transaction(() => {
    for (let n = 0; n < count; n++) insert.run(row.sender, `cmd_${n}`, "d", row.route, `res_${n}`, JSON.stringify({ ...JSON.parse(row.result), id: `res_${n}` }), Date.now() - n);
    for (let n = 0; n < 50_000; n++) insert.run(row.sender, `list_${n}`, list, row.route, `lst_${n}`, row.result, Date.now());
  })();
  db.close();
  const unsent = () => {
    using db = ledger();
    return db.query<{ n: number }, []>("SELECT count(*) AS n FROM command_ledger WHERE result_queued = 0 AND result_id LIKE 'res_%'").get()!.n;
  };

  const results = () => daemon.received.filter(text => text.includes('"t":"cmd"') && text.includes('"id":"res_')).length;
  daemon.start();
  // A mailbox takes 256.
  await until(() => unsent() <= count - 250, 40_000, "the mailbox to fill up");
  await Bun.sleep(3_000);
  const before = daemon.received.length;
  await Bun.sleep(10_000);
  expect(daemon.received.length - before).toBeLessThan(15);
  expect(results()).toBeLessThan(290);
  expect(daemon.received.some(text => text.includes('"id":"lst_'))).toBe(false);

  const connected = client.connect();
  client.ws!.addEventListener("message", ({ data }) => {
    const { t, from, id } = JSON.parse(String(data));
    if (t === "cmd") client.ws!.send(JSON.stringify({ v: 0, t: "ack", from, id }));
  });
  await connected;
  await until(() => unsent() === 0, 60_000, "every answer to be taken");
  expect(results()).toBeLessThan(count + 60);
}, 150_000);
