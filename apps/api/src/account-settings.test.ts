import { expect, test } from "bun:test";
import { canonicalBytes, ed25519Sign, sha256 } from "@bosun/crypto";
import { b64u, fromB64u } from "@bosun/protocol";
import { mkdtempSync, rmSync } from "node:fs"; // Bun has no temp-directory helper.
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  accountKey, addEntry, createAccount, createDevice, DeviceList, deviceSigner, genesisEntry, joinRequest, keyActiveEntry, Keyring, revokeEntry,
  entryHash, type DeviceIdentity,
} from "@bosun/identity";
import {
  AccountSettingsProjection, stageAccountSetting, type AccountSettingEnvelope, type AccountSettingField, type AccountSettingsJournal,
} from "@bosun/identity/account-settings";
import { AccountSettingsRelay, PgAccountSettingsRelay } from "./account-settings.ts";
import { Store } from "./store.ts";
import { testPostgresDatabase, testPostgresStore, testPostgresUrl } from "./test-postgres.ts";

const field = "settings.chat.defaultRuntime";
const reply = "settings.chat.defaultReplyTarget";

function setup() {
  const { keys } = createAccount();
  const phone = createDevice("client");
  const machine = createDevice("machine");
  const list = new DeviceList(keys.account);
  list.append(genesisEntry(keys, joinRequest(phone, keys.account), 1));
  const k1 = accountKey({ list, author: phone, at: 2 });
  list.append(k1.entry);
  list.append(addEntry(list, deviceSigner(phone), joinRequest(machine, keys.account), 3));
  const accountKeys = new Keyring(list.account);
  accountKeys.add(k1.material);
  list.append(keyActiveEntry(list, deviceSigner(phone), "k1", 4));
  const ctx = { list, accountKeys };
  const session = (device: DeviceIdentity = phone) => ({ account: list.account, device: device.device });
  const frames = new Map<AccountSettingField, AccountSettingEnvelope>();
  const journal: AccountSettingsJournal = {
    async update({ field }, stage) {
      const frame = stage(frames.get(field));
      frames.set(field, frame);
      return frame;
    },
  };
  const edit = (field: AccountSettingField, value: string | null, wall: number) =>
    stageAccountSetting(ctx, journal, phone, field, { value, hlc: { wall, n: 0, dev: phone.device } });
  return { ctx, edit, journal, list, phone, machine, session };
}

test("recovering the relay preserves monotonic replacement, cursor and exact retries", async () => {
  const s = setup();
  const dir = mkdtempSync(join(tmpdir(), "bosun-acct-"));
  const path = join(dir, "relay.db");
  let store = new Store(path);
  const relay = () => new AccountSettingsRelay(store.db, () => s.list);
  try {
    const older = await s.edit(field, "claude", 10);
    const reset = await s.edit(field, null, 11);
    const conflict = await stageAccountSetting(s.ctx, {
      async update(_id, stage) { return stage(older); },
    }, s.phone, field, { value: "codex", hlc: { wall: 12, n: 0, dev: s.phone.device } });
    const first = relay().append(s.session(), JSON.stringify(older));
    const { rev, ...rest } = reset;
    const alternateOrder = JSON.stringify({ rev, ...rest });
    const latest = relay().append(s.session(), alternateOrder);
    expect(latest.status).toBe("stored");
    expect(latest.cursor).not.toBe(first.cursor);
    store.db.close();
    store = new Store(path);
    const restarted = relay();

    expect(() => restarted.append(s.session(), JSON.stringify(older))).toThrow(expect.objectContaining({ code: "stale" }));
    expect(() => restarted.append(s.session(), JSON.stringify(conflict))).toThrow(expect.objectContaining({ code: "conflict" }));
    expect(() => restarted.append(s.session(), JSON.stringify({ ...older, rev: 10 }))).toThrow(expect.objectContaining({ code: "bad_signature" }));
    expect(() => restarted.append(s.session(), JSON.stringify(reset))).toThrow(expect.objectContaining({ code: "conflict" }));
    expect(restarted.append(s.session(), alternateOrder)).toEqual({ ...latest, status: "duplicate" });
    for (const malformed of [
      JSON.stringify(reset, null, 2),
      alternateOrder.replace('"rev":2', '"rev":2.0'),
      alternateOrder.replace('"rev":2', '"rev":1,"rev":2'),
      alternateOrder.replace('"acct"', '"\\u0061cct"'),
    ]) {
      expect(() => restarted.append(s.session(), malformed)).toThrow(expect.objectContaining({ code: "invalid" }));
    }
    expect(restarted.page(s.session(), first.cursor, 1)).toEqual({
      rows: [{ cursor: latest.cursor, envelope: alternateOrder }], next: latest.cursor, more: false,
    });
    expect(restarted.page(s.session(), latest.cursor).rows).toEqual([]);
    const fresh = new AccountSettingsProjection(s.ctx, () => 20);
    for (const row of restarted.page(s.session()).rows) fresh.receive(row.envelope);
    expect(fresh.snapshot().get(field)?.value).toBeNull();
  } finally {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("catch-up uses the verified account and places post-page replacements at newer cursors", async () => {
  const one = setup();
  const two = setup();
  const lists = new Map([[one.list.account, one.list], [two.list.account, two.list]]);
  const store = new Store(":memory:");
  try {
    const relay = new AccountSettingsRelay(store.db, (id) => lists.get(id)!);
    const first = await one.edit(field, "codex", 10);
    const second = await one.edit(reply, "thread", 11);
    const other = await two.edit(field, "dsh", 10);
    relay.append(one.session(), JSON.stringify(first));
    relay.append(one.session(), JSON.stringify(second));
    relay.append(two.session(), JSON.stringify(other));
    expect(() => relay.append(two.session(), JSON.stringify(first))).toThrow(expect.objectContaining({ code: "wrong_account" }));
    expect(() => relay.append(one.session(one.machine), JSON.stringify(first))).toThrow(expect.objectContaining({ code: "wrong_author" }));
    expect(() => relay.page({ account: one.list.account, device: two.phone.device })).toThrow(expect.objectContaining({ code: "unknown_device" }));
    expect(() => relay.page(one.session(), "corrupt")).toThrow(expect.objectContaining({ code: "invalid" }));
    expect(relay.page(two.session()).rows.map((row) => row.envelope)).toEqual([JSON.stringify(other)]);

    const page = relay.page(one.session(), undefined, 1);
    expect(page.more).toBe(true);
    expect(page.rows.map((row) => row.envelope)).toEqual([JSON.stringify(first)]);
    const update = await one.edit(field, null, 12);
    const { cursor } = relay.append(one.session(), JSON.stringify(update));
    const rest = relay.page(one.session(), page.next);
    expect(rest.rows.map((row) => row.envelope)).toEqual([second, update].map((frame) => JSON.stringify(frame)));
    expect(rest.next).toBe(cursor);
  } finally {
    store.db.close();
  }
});

test("rotation pauses writes, rejects the old key at cutover and keeps old rows for checked migration", async () => {
  const s = setup();
  const store = new Store(":memory:");
  try {
    const relay = new AccountSettingsRelay(store.db, () => s.list);
    const first = await s.edit(field, null, 10);
    const unmigrated = await s.edit(reply, "subtask", 11);
    const pending = await s.edit(field, null, 12);
    relay.append(s.session(), JSON.stringify(first));
    relay.append(s.session(), JSON.stringify(unmigrated));

    s.list.append(revokeEntry(s.list, deviceSigner(s.phone), s.machine.device, 13));
    expect(() => relay.append(s.session(), JSON.stringify(pending))).toThrow(expect.objectContaining({ code: "rotation_pending" }));
    expect(() => relay.page(s.session(s.machine))).toThrow(expect.objectContaining({ code: "revoked_device" }));
    const k2 = accountKey({ list: s.list, author: s.phone, at: 14 });
    s.list.append(k2.entry);
    s.ctx.accountKeys.add(k2.material);
    expect(() => relay.append(s.session(), JSON.stringify(pending))).toThrow(expect.objectContaining({ code: "rotation_pending" }));

    s.list.append(keyActiveEntry(s.list, deviceSigner(s.phone), "k2", 15));
    expect(() => relay.append(s.session(), JSON.stringify(pending))).toThrow(expect.objectContaining({ code: "stale_key" }));
    const migrated = await stageAccountSetting(s.ctx, s.journal, s.phone, field);
    relay.append(s.session(), JSON.stringify(migrated));
    const retained = relay.page(s.session()).rows.map((row) => row.envelope);
    expect(retained).toEqual([first, unmigrated, migrated].map((frame) => JSON.stringify(frame)));
    const fresh = new AccountSettingsProjection(s.ctx, () => 20);
    for (const envelope of retained) fresh.receive(envelope);
    expect(fresh.snapshot().get(field)).toMatchObject({ value: null, hlc: { wall: 12 } });
    expect(fresh.snapshot().get(reply)?.value).toBe("subtask");
  } finally {
    store.db.close();
  }
});


test("quota counts active-key rows only and keeps an unmigrated reset readable past eight rotations", async () => {
  const s = setup();
  const store = new Store(":memory:");
  try {
    const relay = new AccountSettingsRelay(store.db, () => s.list);
    const reset = await s.edit(field, null, 10);
    const original = relay.append(s.session(), JSON.stringify(reset));
    // Seed opaque unrelated slots at the quota boundary so the test exercises real writes without 4,095 signatures.
    const fillKey = (key: string, start: number) => {
      store.db.run(`
        WITH RECURSIVE slots(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM slots WHERE i < 4095)
        INSERT INTO account_settings (account, key, slot, author, rev, cursor, envelope)
        SELECT ?, ?, 'fixture-' || i, ?, 1, ? + i, '{}' FROM slots
      `, [s.list.account, key, s.phone.device, start]);
      store.db.run("UPDATE account_settings_heads SET cursor = ? WHERE account = ?", [start + 4095, s.list.account]);
    };
    fillKey("k1", 1);
    const olderKeyExtra = await s.edit(reply, "thread", 11);
    expect(() => relay.append(s.session(), JSON.stringify(olderKeyExtra))).toThrow(expect.objectContaining({ code: "quota" }));

    for (let n = 2; n <= 10; n++) {
      const at = 10 + n * 2;
      const key = accountKey({ list: s.list, author: s.phone, at });
      s.list.append(key.entry);
      s.ctx.accountKeys.add(key.material);
      s.list.append(keyActiveEntry(s.list, deviceSigner(s.phone), key.material.key, at + 1));
    }
    const unrelated = await s.edit(reply, "subtask", 21);
    expect(unrelated).toMatchObject({ key: "k10", rev: 1 });
    expect(relay.append(s.session(), JSON.stringify(unrelated)).status).toBe("stored");
    fillKey("k10", 4097);

    const migrated = await stageAccountSetting(s.ctx, s.journal, s.phone, field);
    expect(migrated).toMatchObject({ key: "k10", rev: 1 });
    expect(() => relay.append(s.session(), JSON.stringify(migrated))).toThrow(expect.objectContaining({ code: "quota" }));
    expect(await stageAccountSetting(s.ctx, s.journal, s.phone, field)).toEqual(migrated);
    const stillReadable = relay.page(s.session(), undefined, 1);
    expect(stillReadable.rows).toEqual([{ cursor: original.cursor, envelope: JSON.stringify(reset) }]);
    const fresh = new AccountSettingsProjection(s.ctx, () => 22);
    fresh.receive(stillReadable.rows[0]!.envelope);
    expect(fresh.snapshot().get(field)?.value).toBeNull();

    const replacement = await s.edit(reply, "thread", 22);
    expect(relay.append(s.session(), JSON.stringify(replacement)).status).toBe("stored");
  } finally {
    store.db.close();
  }
});


test("an active author cannot reuse an opaque old-key slot to bypass revision checks", async () => {
  const s = setup();
  const store = new Store(":memory:");
  try {
    const relay = new AccountSettingsRelay(store.db, () => s.list);
    await s.edit(field, "codex", 10);
    const reset = await s.edit(field, null, 11);
    relay.append(s.session(), JSON.stringify(reset));
    const key = accountKey({ list: s.list, author: s.phone, at: 12 });
    s.list.append(key.entry);
    s.ctx.accountKeys.add(key.material);
    s.list.append(keyActiveEntry(s.list, deviceSigner(s.phone), key.material.key, 13));

    const migrated = await stageAccountSetting(s.ctx, s.journal, s.phone, field);
    const { ct, sig: _sig, ...header } = migrated;
    for (const [rev, code] of [[1, "stale"], [2, "conflict"], [3, "conflict"]] as const) {
      const reused = { ...header, slot: reset.slot, rev };
      const sig = b64u(ed25519Sign(s.phone.sign.seed, sha256(canonicalBytes(reused), fromB64u(ct))));
      expect(() => relay.append(s.session(), JSON.stringify({ ...reused, ct, sig })))
        .toThrow(expect.objectContaining({ code }));
    }
    expect(relay.page(s.session()).rows.map(({ envelope }) => envelope)).toEqual([JSON.stringify(reset)]);
    expect(relay.append(s.session(), JSON.stringify(migrated)).status).toBe("stored");
  } finally {
    store.db.close();
  }
});

test.skipIf(!testPostgresUrl)("PostgreSQL serializes exact settings retries and preserves cursor on reconnect", async () => {
  const db = await testPostgresDatabase(testPostgresUrl!);
  const s = setup();
  try {
    const older = JSON.stringify(await s.edit(field, "codex", 10));
    const newer = JSON.stringify(await s.edit(field, null, 11));
    const store = await testPostgresStore(db.url);
    let firstCursor: string;
    let nextCursor: string;
    try {
      for (const entry of s.list.entries) {
        await store.devAppend(s.list.account, entry.seq, entryHash(entry), JSON.stringify(entry), entry.at);
      }
      const relay = new PgAccountSettingsRelay(store.db);
      const attempts = await Promise.all([relay.append(s.session(), older), relay.append(s.session(), older)]);
      expect(attempts.map(result => result.status).sort()).toEqual(["duplicate", "stored"]);
      expect(attempts[1].cursor).toBe(attempts[0].cursor);
      firstCursor = attempts[0].cursor;
      nextCursor = (await relay.append(s.session(), newer)).cursor;
    } finally {
      await store.close();
    }
    const reopened = await testPostgresStore(db.url);
    try {
      const relay = new PgAccountSettingsRelay(reopened.db);
      await expect(relay.append(s.session(), older)).rejects.toMatchObject({ code: "stale" });
      expect((await relay.append(s.session(), newer)).status).toBe("duplicate");
      expect(await relay.page(s.session(), firstCursor, 1)).toEqual({
        rows: [{ cursor: nextCursor, envelope: newer }], next: nextCursor, more: false,
      });
    } finally {
      await reopened.close();
    }
  } finally {
    await db.close();
  }
});
