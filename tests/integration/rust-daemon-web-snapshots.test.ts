// A new browser opens a long thread of a real Rust daemon. Build one first with `cargo build` in crates/bosund, or
// name it in BOSUND_RUST_BIN.
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { relayUrl, type TestClient } from "../../apps/bosund/src/testing/e2e.ts";
import { MemoryDeviceKeyStore, MemoryLocalStore, saveDeviceKeys, WebLiveSession } from "../../packages/client-core/src/index.ts";
import { Daemon, hasRustDaemon, until } from "./rust-daemon/account-harness.ts";

let daemon: Daemon;
const sessions: WebLiveSession[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) session.close();
  await daemon?.cleanup();
});

/** The web app on a device of the account, and the positions of the records that the relay sent it. */
async function browser(device: TestClient, thread: string, localStore = new MemoryLocalStore()) {
  const keyStore = new MemoryDeviceKeyStore();
  await saveDeviceKeys(keyStore, device.keys);
  const records: { epoch: number; seq: number }[] = [];
  const session = new WebLiveSession({
    relayUrl: relayUrl(daemon.fx.relay.port!), accountId: daemon.fx.account, keyStore, localStore, allowInsecureLoopback: true,
    initialDeviceEntries: device.list.entries,
    openSocket(url) {
      const socket = new WebSocket(url);
      socket.addEventListener("message", ({ data }) => {
        const { t, thread: of, epoch, seq } = JSON.parse(String(data));
        if (t === "rec" && of === thread) records.push({ epoch, seq });
      });
      return socket;
    },
  });
  sessions.push(session);
  await session.start();
  await session.waitForAuth();
  return { session, records, localStore };
}

const ended = (session: WebLiveSession, thread: string, text: string) => () => {
  const shown = session.thread(thread);
  return shown?.summary.running === false && shown.items.some(item => item.kind === "assistant" && !item.streaming && item.md === `ok: ${text}`);
};

describe.skipIf(!hasRustDaemon)("a new browser and a long thread of a Rust daemon", () => {
  for (const [place, storage, threadDelete] of [
    ["in the record", false, true], ["in the account's storage", true, true], ["in the storage of an account without deletion", true, false],
  ] as const) {
    test(`it starts at the snapshot, with the state ${place}`, async () => {
      daemon = await Daemon.create({ storage: true, threadDelete });
      const { client, account, relay } = daemon.fx;
      daemon.start();
      const thread = await daemon.createThread(client, { workspace: "shared", mode: "approval_required" });
      const first = (await browser(await daemon.addClient(), thread)).session;
      const say = async (text: string) => {
        await first.sendMessage(thread, text);
        await until(ended(first, thread, text), 15_000, text);
      };
      await until(() => first.thread(thread) !== undefined, 10_000, "the thread");
      await say("first question");
      if (storage) {
        // Replies that do not fit into one record together.
        for (let n = 0; n < 2; n++) await daemon.send(client, thread, `LARGE ${700_000 + n}`);
        await until(() => first.thread(thread)!.items.filter(item => item.kind === "assistant" && item.md.length >= 700_000).length === 2, 15_000, "large replies");
      }
      await first.sendMessage(thread, "ASK");
      await until(() => first.thread(thread)!.summary.waiting.includes("approval"), 10_000, "the approval");
      await first.queueMessage(thread, "queued question");
      const approval = first.thread(thread)!.items.find(item => item.kind === "approval")!;
      await first.approve(thread, approval.id, "approve_once");
      await until(ended(first, thread, "queued question"), 15_000, "the queued message");
      await first.setThreadPinned(thread, true);
      await first.markThreadRead(thread);

      // A day later.
      const events = <T>(use: (db: Database) => T) => {
        using db = new Database(join(daemon.home, "eventlog.sqlite"));
        db.run("PRAGMA busy_timeout = 5000");
        return use(db);
      };
      await until(() => events(db => db.query("SELECT 1 FROM uplink_outbox WHERE thread_id = ?").get(thread)) === null, 5000, "confirmed records");
      await daemon.stop();
      events(db => db.run("UPDATE records SET appended_at = appended_at - 90000000 WHERE thread_id = ?", [thread]));
      daemon.start();
      await until(() => Number(relay.store.head(thread, account)!.epoch) === 1, 20_000, "the snapshot");
      expect(daemon.storage!.objects.size > 0).toBe(storage);
      await say("after the snapshot");

      const device = await daemon.addClient();
      const fresh = await browser(device, thread);
      await until(ended(fresh.session, thread, "after the snapshot"), 15_000, "the whole thread");
      await until(() => fresh.session.thread(thread)!.summary.pinned === true, 5000, "the pin");
      expect(fresh.records[0]).toEqual({ epoch: 1, seq: 1 });
      expect(fresh.records.every(({ epoch }) => epoch === 1)).toBe(true);
      const view = (session: WebLiveSession) => {
        const { items, queued, changedFiles, fileDiffs, summary } = session.thread(thread)!;
        // The first browser says "this device" where the new one names another.
        const shown = items.map(item => item.kind === "approval" && item.receipt ? { ...item, receipt: { ...item.receipt, by: "" } } : item);
        return { items: shown, queued, changedFiles, fileDiffs, summary: { ...summary, archived: summary.archived ?? false } };
      };
      expect(view(fresh.session)).toEqual(view(first));

      // Both go on.
      await fresh.session.sendMessage(thread, "from the new browser");
      for (const session of [fresh.session, first]) await until(ended(session, thread, "from the new browser"), 15_000, "a reply");
      expect(view(fresh.session).items).toEqual(view(first).items);

      // After a restart it reads on from there.
      fresh.session.close();
      await say("while it was closed");
      const last = fresh.records.at(-1)!;
      const again = await browser(device, thread, fresh.localStore);
      await until(ended(again.session, thread, "while it was closed"), 15_000, "the missed reply");
      expect(again.records[0]).toEqual({ epoch: 1, seq: last.seq + 1 });
      expect(view(again.session).items).toEqual(view(first).items);
    }, 90_000);
  }
});
