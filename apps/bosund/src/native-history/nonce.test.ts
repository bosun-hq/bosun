import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { committedAccountKey } from "@bosun/identity";
import { join } from "node:path";
import { SqliteEventLog } from "../eventlog.ts";
import { fixture, until } from "../testing/e2e.ts";
import { T3PublicationQueue } from "../t3/publication.ts";
import { nativeHistoryScope } from "./index.ts";
import { nativeImportNonce } from "./nonce.ts";

const secret = Uint8Array.from({ length: 32 }, (_, index) => index);

test("uses a domain-separated canonical HMAC input truncated to a 16-byte nonce", () => {
  const nonce = nativeImportNonce(secret, "claude", "native-session");
  expect(nonce).toBe("cEu7_VAuFvVxCx3Qf3uqSw");
  expect(nativeImportNonce(secret, "codex", "native-session")).not.toBe(nonce);
  expect(nativeImportNonce(secret, "claude", "other-session")).not.toBe(nonce);
});

test("a native source claim persists its first nonce across key rotation", () => {
  using db = new Database(":memory:");
  const queue = new T3PublicationQueue(db);
  const staged = nativeHistoryScope("account", "machine") + "source-digest";
  queue.claimNativeThread(staged, { key: "a1", secret }, "claude", "native-session");
  const restarted = new T3PublicationQueue(db);
  restarted.claimNativeThread(staged, { key: "a2", secret: new Uint8Array(32) }, "claude", "native-session");
  expect(restarted.nativeThreadBinding(staged)).toEqual({
    account_key: "a1", nonce: "cEu7_VAuFvVxCx3Qf3uqSw", writer_epoch: 0,
  });
});

test("the signed writer publishes native history under exactly its first claimed nonce", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const source = "codex";
    const sessionId = "native-session";
    const accountKey = committedAccountKey(f.account, f.accountMaterial);
    const nonce = nativeImportNonce(accountKey.secret, source, sessionId);
    const staged = nativeHistoryScope(f.account, f.machine.device) + "source-digest";
    const log = new SqliteEventLog(join(f.dir, "state.db"));
    const queue = new T3PublicationQueue(log.db);
    log.db.transaction(() => {
      queue.claimNativeThread(staged, accountKey, source, sessionId);
      queue.request(staged, [{
        item: "itm_thread", kind: "thread", status: "completed", ts: 1,
        data: { machine: f.machine.device, runtime: source, model: null, mode: "read_only",
          readOnly: true, title: "Fixture", cwd: null, group: { kind: "none" }, project: null, archived: false,
          importedFrom: { source, sessionId, createdAt: 1, updatedAt: 1 }, nativeSessions: [] },
      }]);
    })();
    log.close();

    const { identity, store } = await f.bosund({ nativeHistoryEnv: { HOME: f.dir, BOSUN_HOME: f.dir } });
    const thread = identity.threadIdFor(nonce);
    await until(() => store.thread(thread) !== null, 3000, "native thread publication");
    await f.follow(thread);
    await f.client.waitFor(thread, body => body.kind === "thread", "native genesis");
    expect(store.threads().map(t => t.thread)).toEqual([thread]);
    expect(f.client.bodies(thread)[0]?.data.importedFrom).toEqual({ source, sessionId, createdAt: 1, updatedAt: 1 });
  } finally {
    await f.cleanup();
  }
});
