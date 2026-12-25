// Signing out and changing accounts, run against a real Rust daemon: no conversation gets lost, and none is shown
// to an account that it does not belong to.
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { RecordBody } from "@bosun/protocol";
import { fixture, type Fixture, TestClient } from "../../apps/bosund/src/testing/e2e.ts";
import { Daemon, hasRustDaemon, RUST_BOSUND, until } from "./rust-daemon/account-harness.ts";

let daemon: Daemon;
let other: Fixture | undefined;
afterEach(async () => {
  await daemon?.cleanup();
  await other?.cleanup();
  other = undefined;
});

const reply = (text: string) => (body: RecordBody) => body.kind === "assistant_message" && body.status === "completed" && body.data.text === text;
const threads = (client: TestClient) => [...client.keyrings.keys()].filter(id => id.startsWith("thr_"));
const said = (client: TestClient, thread: string) =>
  client.items(thread).filter(body => body.kind === "user_message" || body.kind === "assistant_message").map(body => body.data.text);

function cli(...args: string[]) {
  const run = Bun.spawnSync([RUST_BOSUND, ...args], { env: daemon.env(), timeout: 30_000 });
  return { code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString() };
}

/** The app on this computer, which starts the local account anew if it has no key for the one there. */
async function useLocally(): Promise<TestClient> {
  let status: Record<string, unknown> = {};
  await until(() => existsSync(join(daemon.sockets, "local-relay.sock")), 10_000, "socket");
  status = await daemon.localStatus();
  expect(status.paired).toBe(false);
  return daemon.openLocal({ ...(typeof status.account === "string" && { replace: status.account }) });
}

async function onlyThread(client: TestClient): Promise<string> {
  await until(() => threads(client).length > 0, 15_000, "a conversation");
  expect(threads(client)).toHaveLength(1);
  client.sub(threads(client)[0]!);
  return threads(client)[0]!;
}

describe.skipIf(!hasRustDaemon)("signing a machine out", () => {
  for (const how of ["app", "command", "interrupted command", "interrupted command of an older version"] as const) {
    test(`keeps the conversations of the account usable here (${how})`, async () => {
      daemon = await Daemon.create();
      const { client } = daemon.fx;
      daemon.start();
      const thread = await daemon.createThread(client, { workspace: "shared" });
      await daemon.send(client, thread, "in the account");
      await client.waitFor(thread, reply("ok: in the account"), "reply", 15_000);
      await until(() => client.items(thread).some(body => body.kind === "run" && body.status === "completed"), 5000, "end");

      if (how === "app") {
        await daemon.signOut();
      } else if (how === "command") {
        const signedOut = cli("sign-out");
        expect(signedOut).toMatchObject({ code: 0 });
        expect(signedOut.out).toContain(daemon.home);
        daemon.start();
      } else {
        // The marker is written first. The process that wrote it died there.
        await daemon.stop("SIGKILL");
        const marker = how === "interrupted command" ? { version: 2, mode: "keep", newDevice: false } : { version: 1 };
        await Bun.write(join(daemon.home, "enrollment-wipe.json"), JSON.stringify(marker) + "\n");
        daemon.start();
      }

      let local = await useLocally();
      const kept = await onlyThread(local);
      expect(kept).not.toBe(thread);
      await local.waitFor(kept, reply("ok: in the account"), "the conversation", 15_000);
      expect(said(local, kept)).toEqual(said(client, thread));
      const header = local.items(kept).find(body => body.kind === "thread")!;
      expect(header.data).toMatchObject({ title: "in the account", project: { id: daemon.projectId } });

      // It goes on here, in the same session of the runtime, and the account hears nothing of it.
      await daemon.send(local, kept, "signed out");
      await local.waitFor(kept, reply("ok: signed out"), "reply without an account", 15_000);
      expect(new Set(daemon.nativeThreads()).size).toBe(1);
      await daemon.stop("SIGKILL");
      daemon.start();
      local.disconnect();
      await until(() => existsSync(join(daemon.sockets, "local-relay.sock")), 10_000, "socket");
      await local.connect();
      await daemon.send(local, kept, "after a restart");
      await local.waitFor(kept, reply("ok: after a restart"), "reply after a restart", 15_000);
      expect(threads(local)).toEqual([kept]);
      expect(said(client, thread)).toHaveLength(2);

      // Back in the same account, the one conversation there has all of it, and there is no second one.
      await daemon.pair();
      await client.waitFor(thread, reply("ok: after a restart"), "what was said meanwhile", 20_000);
      expect(said(client, thread)).toEqual(said(local, kept));
      await daemon.send(client, thread, "back");
      await client.waitFor(thread, reply("ok: back"), "reply in the account", 15_000);
      expect(threads(client)).toEqual([thread]);
      expect(new Set(daemon.nativeThreads()).size).toBe(1);

      await daemon.signOut();
      local.disconnect();
      await local.connect();
      await local.waitFor(kept, reply("ok: back"), "the newest reply on the machine", 15_000);
      expect(said(local, kept)).toEqual(said(client, thread));
      expect(threads(local)).toEqual([kept]);
      expect([...client.alerts, ...local.alerts]).toEqual([]);
    }, 120_000);
  }

  test("a turn that runs is stopped and its text stays", async () => {
    daemon = await Daemon.create();
    const { client } = daemon.fx;
    daemon.start();
    const thread = await daemon.createThread(client);
    await daemon.send(client, thread, `STREAM ${JSON.stringify([Array.from({ length: 100 }, (_, n) => `part ${n} `), 100])}`);
    await client.waitFor(thread, body => body.kind === "assistant_message" && String(body.data.text).length > 0, "checkpoint", 10_000);
    await daemon.signOut();
    const local = await useLocally();
    const kept = await onlyThread(local);
    const answer = await local.waitFor(kept, body => body.kind === "assistant_message" && body.status !== "running", "settled reply", 15_000);
    expect(String(answer.data.text)).toStartWith("part 0 ");
    await until(() => local.items(kept).filter(body => body.kind === "run").every(body => body.status !== "running"), 5000, "end of the run");
    await daemon.send(local, kept, "hello");
    await local.waitFor(kept, body => body.kind === "assistant_message" && String(body.data.text).endsWith("hello"), "reply", 15_000);
    expect(local.alerts).toEqual([]);
  }, 60_000);

  test("another account gets nothing of the first one, and nothing is deleted", async () => {
    daemon = await Daemon.create({ paired: false });
    const first = daemon.fx.client;
    daemon.start();
    // Made here before the account, and so copied to it.
    let local = await daemon.openLocal();
    const before = await daemon.createThread(local, { workspace: "shared" });
    await daemon.send(local, before, "before the account");
    await local.waitFor(before, reply("ok: before the account"), "reply", 15_000);
    await daemon.pair();
    const own = await daemon.createThread(first, { workspace: "shared" });
    await daemon.send(first, own, "for the first account");
    await first.waitFor(own, reply("ok: for the first account"), "reply", 15_000);
    await until(() => threads(first).length === 2, 10_000, "the copy");
    await daemon.signOut();
    local.disconnect();
    await local.connect();
    await until(() => threads(local).length === 2, 15_000, "both conversations here");

    other = await fixture({ activatedAccountKey: true, signedRelay: true, deletionFixture: true });
    const second = new TestClient(other.client.keys, () => other!.relay.port!, daemon.fx.machine, other.client.list, true);
    await daemon.pair(other);
    await second.connect();
    const mine = await daemon.createThread(second, { workspace: "shared" });
    await daemon.send(second, mine, "for the second account");
    await second.waitFor(mine, reply("ok: for the second account"), "reply", 15_000);
    await second.fetchGrants();
    expect(threads(second)).toEqual([mine]);

    await daemon.signOut(other);
    local.disconnect();
    await local.connect();
    await until(() => threads(local).length === 3, 15_000, "all conversations here");
    for (const thread of threads(local)) local.sub(thread);
    for (const text of ["before the account", "for the first account", "for the second account"]) {
      await until(() => threads(local).some(thread => said(local, thread).includes(`ok: ${text}`)), 10_000, text);
    }

    // The first account takes up where it was.
    await daemon.pair();
    await daemon.send(first, own, "again");
    await first.waitFor(own, reply("ok: again"), "reply", 15_000);
    await first.fetchGrants();
    expect(threads(first)).toHaveLength(2);
    expect([...first.alerts, ...second.alerts, ...local.alerts]).toEqual([]);
  }, 120_000);

  test("a machine that its account removed comes back as a new device with its conversations", async () => {
    daemon = await Daemon.create();
    const { client, machine } = daemon.fx;
    daemon.start();
    const thread = await daemon.createThread(client);
    await daemon.send(client, thread, "hello");
    await client.waitFor(thread, reply("ok: hello"), "reply", 15_000);
    await daemon.removeClient({ keys: machine } as TestClient);
    await until(() => {
      using db = new Database(join(daemon.home, "local-relay.db"), { readonly: true });
      const refused = db.query("SELECT 1 FROM local_relay_state WHERE k = 'account_refused_device'").get();
      return refused !== null || daemon.knownDevices() === client.list.entries.length;
    }, 15_000, "the removal");
    expect(cli("sign-out")).toMatchObject({ code: 0 });
    daemon.start();
    await until(() => existsSync(join(daemon.sockets, "local-relay.sock")), 10_000, "socket");
    const status = await daemon.localStatus();
    expect(status.device).not.toBe(machine.device);
    using events = new Database(join(daemon.home, "eventlog.sqlite"), { readonly: true });
    expect(events.query<{ n: number }, [string]>("SELECT count(*) AS n FROM records WHERE thread_id = ?").get(thread)!.n).toBeGreaterThan(3);
  }, 60_000);

  test("only a confirmed command erases", async () => {
    daemon = await Daemon.create();
    const { client } = daemon.fx;
    daemon.start();
    const thread = await daemon.createThread(client);
    await daemon.send(client, thread, "hello");
    await client.waitFor(thread, reply("ok: hello"), "reply", 15_000);
    expect(cli("sign-out", "--erase-conversations")).toMatchObject({ code: 2 });
    expect(existsSync(join(daemon.home, "eventlog.sqlite"))).toBe(true);
    expect(cli("sign-out", "--erase-conversations", "--yes")).toMatchObject({ code: 0 });
    expect(existsSync(join(daemon.home, "eventlog.sqlite"))).toBe(false);
  }, 60_000);
});
