// A machine with many threads gives and changes their keys when a device joins or leaves. All devices of an account
// share the relay's message rate, so a machine that sent everything at once would cut the others off.
import { afterEach, expect, test } from "bun:test";
import { Daemon, hasRustDaemon } from "./rust-daemon/account-harness.ts";

const THREADS = 60;
let daemon: Daemon | undefined;
afterEach(async () => { await daemon?.stop(); });

test.skipIf(!hasRustDaemon)("keys of many threads leave room for the account's other devices, and a new thread goes first", async () => {
  daemon = await Daemon.create();
  const { client } = daemon.fx;
  const sent: { at: number; type: string }[] = [];
  const keep = daemon.received.push.bind(daemon.received);
  daemon.received.push = text => {
    sent.push({ at: performance.now(), type: JSON.parse(text!).t });
    return keep(text!);
  };
  daemon.start();
  await client.connect();
  for (let n = 0; n < THREADS; n++) await daemon.createThread(client);
  const removed = await daemon.addClient();
  await daemon.addClient();
  const grants = () => sent.filter(message => message.type === "grant").length;
  const all = async (count: number) => {
    for (const deadline = Date.now() + 30_000; grants() < count; await Bun.sleep(20)) {
      if (Date.now() > deadline) throw new Error(`${grants()} of ${count} grants`);
    }
  };
  // Three clients read every thread. After the removal, two of them and the machine get a new key for each.
  await Bun.sleep(3_000);
  sent.length = 0;
  await daemon.removeClient(removed);
  await Bun.sleep(200);
  await daemon.createThread(client);
  // It did not wait for the keys of the other threads, however slow this machine is.
  expect(grants()).toBeLessThan(THREADS * 3);
  await all(THREADS * 3);
  const bulk = sent.filter(message => message.type === "grant" || message.type === "rec");
  const busiest = Math.max(...bulk.map(({ at }) => bulk.filter(other => other.at >= at && other.at < at + 1_000).length));
  expect(busiest).toBeLessThan(110);
  expect(daemon.log()).not.toContain("too many messages");
}, 120_000);
