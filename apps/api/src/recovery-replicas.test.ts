import { afterEach, describe, expect, test } from "bun:test";
import { canonicalize } from "@bosun/crypto";
import {
  accountKey, createAccount, createDevice, createRecoveryReplacement, DeviceList, entryHash, genesisEntry, joinRequest, recoveryRotateEntry,
} from "@bosun/identity";
import { b64u } from "@bosun/protocol";
import { sql } from "drizzle-orm";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PgStore } from "./pg-store.ts";
import { initializeRecoveryCheckpointLedger, RotationPersistence } from "./recovery-checkpoints.ts";
import { testPostgresDatabase, testPostgresStore, testPostgresUrl } from "./test-postgres.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const work of cleanup.splice(0).reverse()) await work(); });

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "bosun-witness-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const database = await testPostgresDatabase(testPostgresUrl!);
  cleanup.push(() => database.close());
  const store = await testPostgresStore(database.url);
  cleanup.push(() => store.close());
  const path = join(dir, "witness.sqlite");
  initializeRecoveryCheckpointLedger(path);
  return { dir, url: database.url, store, path };
}

/** A new account with two rotations that compete for the same position. */
async function rotations(store: PgStore) {
  const { keys: current } = createAccount();
  const { account } = current;
  const author = createDevice("client");
  const list = new DeviceList(account);
  list.append(genesisEntry(current, joinRequest(author, account), 1));
  list.append(accountKey({ list, author, at: 2 }).entry);
  await store.db.execute(sql`INSERT INTO relay_accounts ("accountId","userId","createdAt") VALUES (${account}, ${account}, 0)`);
  for (const entry of list.entries) await store.devAppend(account, entry.seq, entryHash(entry), canonicalize(entry), entry.at);
  return [0, 1].map(() => {
    const entry = recoveryRotateEntry(list, { current, replacement: createRecoveryReplacement(account).keys, author, at: 3 });
    return { entry, hash: entryHash(entry), envelope: canonicalize(entry) };
  }) as [{ entry: ReturnType<typeof recoveryRotateEntry>; hash: Uint8Array; envelope: string }, { entry: ReturnType<typeof recoveryRotateEntry>; hash: Uint8Array; envelope: string }];
}

describe.skipIf(!testPostgresUrl)("a recovery witness shared by replicas", () => {
  test("two processes rotate accounts while others verify the same file", async () => {
    const f = await fixture();
    const accounts = await Promise.all(Array.from({ length: 24 }, () => rotations(f.store)));
    const workers = [0, 1].map(async index => {
      const input = join(f.dir, `${index}.json`);
      await Bun.write(input, JSON.stringify(accounts.map(pair => ({ ...pair[index]!, hash: b64u(pair[index]!.hash) }))));
      const child = Bun.spawn([process.execPath, new URL("test-witness-worker.ts", import.meta.url).pathname, f.url, f.path, input],
        { stdout: "pipe", stderr: "pipe" });
      const [output, errors, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      if (code) throw new Error(errors);
      return JSON.parse(output) as { results: string[]; checks: number };
    });
    const [a, b] = await Promise.all(workers) as [{ results: string[]; checks: number }, { results: string[]; checks: number }];
    expect(a.checks + b.checks).toBeGreaterThan(2);
    for (let i = 0; i < accounts.length; i++) expect([a.results[i], b.results[i]].sort()).toEqual(["seq_conflict", "stored"]);
    const restarted = new RotationPersistence(f.store, f.path, true);
    await restarted.verify();
    expect(restarted.available).toBe(true);
    restarted.close();
  }, 60_000);

  test("an unknown commit is settled, a missing one blocks other rotations until it is repeated", async () => {
    const f = await fixture();
    const [landed] = await rotations(f.store), [lost, other] = await rotations(f.store);
    let outcome: "after" | "instead" | undefined;
    // Stands for a connection that fails around COMMIT.
    const failing = new Proxy(f.store, {
      get(target, name) {
        if (name === "recoveryAppend" && outcome) return async (write: Parameters<PgStore["recoveryAppend"]>[0], witness: Parameters<PgStore["recoveryAppend"]>[1]) => {
          if (outcome === "after") { await target.recoveryAppend(write, witness); throw new Error("connection lost"); }
          return target.recoveryAppend(write, (next, previous) => { witness(next, previous); throw new Error("connection lost"); });
        };
        const value = Reflect.get(target, name);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const replica = new RotationPersistence(failing, f.path, true), peer = new RotationPersistence(f.store, f.path, true);
    await replica.verify();
    await peer.verify();
    outcome = "after";
    expect(await replica.commit(landed.entry, landed.hash, landed.envelope, 3)).toBe("stored");
    outcome = "instead";
    await expect(replica.commit(lost.entry, lost.hash, lost.envelope, 3)).rejects.toThrow("connection lost");
    outcome = undefined;
    // Neither replica stops, but nobody can store something else in place of what the witness has seen.
    expect(replica.available).toBe(true);
    await expect(peer.commit(other.entry, other.hash, other.envelope, 3)).rejects.toThrow("Recovery witness disagrees");
    expect(peer.available).toBe(true);
    await expect(new RotationPersistence(f.store, f.path, true).verify()).rejects.toThrow("Recovery witness disagrees");
    expect(await peer.commit(lost.entry, lost.hash, lost.envelope, 3)).toBe("stored");
    const restarted = new RotationPersistence(f.store, f.path, true);
    await restarted.verify();
    for (const persistence of [replica, peer, restarted]) persistence.close();
  });
});
