// The desktop app next to the daemon of the same account: it uses the daemon's socket along with the account relay.
import { afterEach, describe, expect, test } from "bun:test";
import { createDevice } from "@bosun/identity";
import type { RecordBody } from "@bosun/protocol";
import { fixture, type Fixture, type TestClient } from "../../apps/bosund/src/testing/e2e.ts";
import { Daemon, hasRustDaemon, LocalClient, until } from "./rust-daemon/account-harness.ts";

let daemon: Daemon;
let other: Fixture | undefined;
afterEach(async () => {
  await daemon?.cleanup();
  await other?.cleanup();
  other = undefined;
});

const reply = (text: string) => (body: RecordBody) => body.kind === "assistant_message" && body.status === "completed" && body.data.text === text;
const isOpen = (client: TestClient) => client.ws?.readyState === WebSocket.OPEN;
const refusal = (client: TestClient, id: string) => client.inbox.find(message => message.t === "error" && message.id === id)?.code;
/** Two connections of one device also get each other's results. */
const alerts = (client: TestClient) => client.alerts.filter(alert => alert !== "result:invalid");

/** The app over the socket, reading `thread`. */
async function direct(thread: string, client = daemon.fx.client) {
  const app = await daemon.openDirect(client);
  await until(() => app.keyrings.has(thread), 5000, "thread key");
  app.sub(thread);
  return app;
}

describe.skipIf(!hasRustDaemon)("the app next to the daemon of its account", () => {
  test("reads and writes over the socket what the account relay also has", async () => {
    daemon = await Daemon.create();
    const { client } = daemon.fx;
    daemon.start();
    const thread = await daemon.createThread(client);
    await daemon.send(client, thread, "by the relay");
    await client.waitFor(thread, reply("ok: by the relay"), "reply", 15_000);

    const app = await direct(thread);
    await app.waitFor(thread, reply("ok: by the relay"), "what was there before", 5000);
    await daemon.send(app, thread, 'STREAM [["one ", "two ", "three"], 60]');
    await app.waitFor(thread, reply("one two three"), "reply over the socket", 15_000);
    await client.waitFor(thread, reply("one two three"), "reply over the relay", 15_000);
    expect(app.frames.get(thread)!.length).toBeGreaterThan(0);

    // Both ways have the same records, so an app that uses both drops every second one.
    await until(() => app.records.get(thread)!.length === client.records.get(thread)!.length, 5000, "all records");
    expect(app.records.get(thread)).toEqual(client.records.get(thread)!);

    // One command that takes both ways is done once.
    const twice = { op: "send", thread, text: "twice", delivery: "new" };
    const [here, there] = await Promise.all([app.call(twice, { id: "cmd_twice", resultTimeoutMs: 15_000 }), client.call(twice, { id: "cmd_twice", resultTimeoutMs: 15_000 })]);
    expect(here.item).toBe(there.item!);
    await client.waitFor(thread, reply("ok: twice"), "reply", 15_000);
    expect(daemon.prompts().filter(prompt => prompt.includes("twice"))).toHaveLength(1);
    expect([...alerts(app), ...alerts(client)]).toEqual([]);
  }, 60_000);

  test("goes on without the relay, also after a restart, and the account gets it later", async () => {
    daemon = await Daemon.create();
    const { client } = daemon.fx;
    daemon.start();
    const thread = await daemon.createThread(client);
    await daemon.send(client, thread, "before");
    await client.waitFor(thread, reply("ok: before"), "reply", 15_000);
    let app = await direct(thread);
    let created = "";

    await daemon.fx.restartRelay(async () => {
      client.disconnect();
      await daemon.send(app, thread, "offline");
      await app.waitFor(thread, reply("ok: offline"), "reply without the relay", 15_000);

      await daemon.stop("SIGKILL");
      daemon.start();
      app = await direct(thread);
      await app.waitFor(thread, reply("ok: offline"), "what was said before the restart", 5000);
      await daemon.send(app, thread, "after a restart");
      await app.waitFor(thread, reply("ok: after a restart"), "reply after a restart", 15_000);
      created = await daemon.createThread(app);
      await daemon.send(app, created, "a new one");
      await app.waitFor(created, reply("ok: a new one"), "reply in a new thread", 15_000);
    });

    await client.connect();
    await client.waitFor(thread, reply("ok: after a restart"), "the reply at the account", 30_000);
    await client.fetchGrants();
    await until(() => client.keyrings.has(created), 5000, "the key of the new thread");
    client.sub(created);
    await client.waitFor(created, reply("ok: a new one"), "the new thread at the account", 15_000);
    // The daemon sends what it kept a little at a time, the latest thread first.
    await until(() => client.records.get(thread)!.length === app.records.get(thread)!.length, 5000, "the last records");
    expect(client.records.get(thread)).toEqual(app.records.get(thread)!);

    // The daemon is back at the relay, and the app stays connected here.
    await daemon.send(client, thread, "all are back");
    await app.waitFor(thread, reply("ok: all are back"), "reply to the relay's message", 15_000);
    expect(new Set(daemon.nativeThreads()).size).toBe(2);
    expect(alerts(app)).toEqual([]);
  }, 90_000);

  test("is only for devices of the account and ends with it", async () => {
    daemon = await Daemon.create();
    const { client, machine, peer } = daemon.fx;
    daemon.start();
    const thread = await daemon.createThread(client);
    const app = await direct(thread);
    const second = await daemon.addClient();
    await until(() => daemon.knownDevices() === client.list.entries.length, 5000, "the device list");
    const secondApp = await daemon.openDirect(second);

    // A key that the account does not know.
    const path = `${daemon.sockets}/local-relay.sock`;
    const stranger = new LocalClient(path, createDevice("client"), machine, client.list);
    await expect(stranger.connect()).rejects.toThrow("mailbox_end");
    // An account that this machine is not in.
    other = await fixture({ signedRelay: true, activatedAccountKey: true, deletionFixture: true });
    const foreign = new LocalClient(path, other.client.keys, machine, other.client.list);
    await expect(foreign.connect()).rejects.toThrow("mailbox_end");
    // Another machine's commands take the relay.
    const elsewhere = new LocalClient(path, client.keys, peer, app.list);
    await elsewhere.connect();
    await expect(elsewhere.command({ op: "thread_archive", thread }, { id: "cmd_elsewhere", queueTimeoutMs: 500 })).rejects.toThrow("queued");
    expect(refusal(elsewhere, "cmd_elsewhere")).toBe("unavailable");

    await daemon.removeClient(second);
    await until(() => !isOpen(secondApp), 5000, "the removed app to be disconnected");
    await expect(secondApp.connect()).rejects.toThrow();
    expect(isOpen(app)).toBe(true);

    await daemon.signOut();
    await until(() => !isOpen(app), 5000, "the app to be disconnected");
    await expect(app.connect()).rejects.toThrow();
  }, 90_000);
});
