// The Rust desktop client reads a snapshot that the Rust daemon wrote. Build the daemon first with `cargo build` in
// crates/bosund, or name it in BOSUND_RUST_BIN.
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { buildThreadMeta } from "@bosun/identity";
import { b64u } from "@bosun/protocol";
import { relayUrl } from "../../apps/bosund/src/testing/e2e.ts";
import { Daemon, hasRustDaemon, until } from "./rust-daemon/account-harness.ts";

const root = resolve(import.meta.dir, "../..");

let daemon: Daemon;
afterEach(async () => { await daemon?.cleanup(); });

test.skipIf(!hasRustDaemon)("a new desktop starts at the daemon's snapshot and shows what one that read everything shows", async () => {
  const build = Bun.spawnSync(["cargo", "build", "--locked", "--manifest-path", "apps/desktop/Cargo.toml", "-p", "bosun-client-core", "--example", "thread_view"],
    { cwd: root, stdout: "ignore", stderr: "pipe" });
  if (build.exitCode !== 0) throw new Error(build.stderr.toString());

  daemon = await Daemon.create({ storage: true });
  const { client, account, relay } = daemon.fx;
  daemon.start();
  const thread = await daemon.createThread(client, { workspace: "shared" });
  const say = async (text: string, expected = `ok: ${text}`) => {
    const { run } = await daemon.send(client, thread, text);
    await client.waitFor(thread, body => body.kind === "run" && body.item === run && body.status === "completed", expected, 15_000);
  };
  await say("first question");
  // Too much for one record, so the snapshot goes to the account's storage.
  for (let n = 0; n < 2; n++) await say("LARGE 700000", "a long reply");
  await say("second question");
  const title = buildThreadMeta({ field: "title", value: "Named by a person", hlc: { wall: Date.now(), n: 0, dev: client.keys.device } },
    { list: client.list, keyring: client.keyrings.get(thread)!, author: client.keys, headEpoch: 0 });
  client.ws!.send(JSON.stringify(title));
  await until(() => relay.store.metadata.head(account, thread).seq === 1, 5000, "the title");

  const desktop = await daemon.addClient();
  await until(() => desktop.keyrings.has(thread), 5000, "key for the desktop");
  const viewer = Bun.spawn([resolve(root, "apps/desktop/target/debug/examples/thread_view"),
    relayUrl(relay.port!), account, b64u(desktop.keys.sign.seed), b64u(desktop.keys.box.secretKey), thread],
  { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  try {
    const output = viewer.stdout.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    const view = async (store: string, shows: string) => {
      viewer.stdin.write(`${join(daemon.fx.dir, store)} ${shows}\n`);
      viewer.stdin.flush();
      while (!text.includes("\n")) {
        const { value, done } = await output.read();
        if (done) throw new Error("the desktop client stopped");
        text += value;
      }
      const line = text.slice(0, text.indexOf("\n"));
      text = text.slice(line.length + 1);
      return JSON.parse(line);
    };
    expect((await view("desktop-full", "ok: second question")).summary.title).toBe("Named by a person");

    // A day later.
    const events = <T>(read: (db: Database) => T) => {
      const db = new Database(join(daemon.home, "eventlog.sqlite"));
      try { return read(db); } finally { db.close(); }
    };
    await until(() => events(db => db.query("SELECT 1 FROM uplink_outbox WHERE thread_id = ?").get(thread)) === null, 5000, "confirmed records");
    await daemon.stop();
    events(db => db.run("UPDATE records SET appended_at = appended_at - 90000000 WHERE thread_id = ?", [thread]));
    daemon.start();
    await until(() => Number(relay.store.head(thread, account)!.epoch) === 1, 20_000, "snapshot");
    expect(daemon.storage!.objects.size).toBeGreaterThan(0);
    await say("third question");

    const full = await view("desktop-full", "ok: third question");
    const reopened = await view("desktop-full", "ok: third question");
    // Now only the snapshot has what came before it.
    relay.store.db.run("DELETE FROM records WHERE thread = ? AND epoch = 0", [thread]);
    expect(await view("desktop-new", "ok: third question")).toEqual(full);
    expect(await view("desktop-new", "ok: third question")).toEqual(reopened);
  } finally { viewer.kill(); }
}, 180_000);
