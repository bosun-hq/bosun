import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteEventLog } from "../eventlog.ts";
import { DaemonStore } from "../store.ts";
import { HttpUsage } from "./http-usage.ts";

const body = { runtime: "all", url: "https://example.invalid", fields: { balance: "balance" }, key: "old-key" };
const applied = { kind: "final", result: { outcome: "accepted", disposition: "applied" } } as const;

function keychain() {
  const values = new Map<string, string>();
  const deletes: string[] = [];
  const vault: typeof Bun.secrets = {
    async get({ name }) { return values.get(name) ?? null; },
    async set({ name, value }) { values.set(name, value); },
    async delete({ name }) { deletes.push(name); return values.delete(name); },
  };
  return { vault, values, deletes };
}

function remove(store: DaemonStore, usage: HttpUsage) {
  usage.remove("source", () => store.recordProgress("client", "remove", "digest", "", applied, 1));
}

test("an interrupted add leaves only its own credential eligible for cleanup", async () => {
  const store = new DaemonStore(new SqliteEventLog(":memory:"));
  const { vault, values, deletes } = keychain();
  const usage = new HttpUsage(store, "account/machine", 100, vault);
  const writing = Promise.withResolvers<void>();
  const set = vault.set;
  vault.set = async options => { await set(options); await writing.promise; };
  try {
    const failed = usage.add("source", body, () => { throw new Error("receipt failed"); });
    await usage.cleanupCredentials();
    expect(deletes).toEqual([]);
    const oldName = [...values.keys()][0]!;
    writing.resolve();
    await expect(failed).rejects.toThrow("receipt failed");
    expect(usage.reports()).toEqual([]);
    await usage.add("source", { ...body, key: "replacement" });
    await usage.cleanupCredentials();
    expect(deletes).toEqual([oldName]);
    expect([...values.values()]).toEqual(["replacement"]);
    expect(store.log.db.query("SELECT * FROM usage_credential_cleanup").all()).toEqual([]);
  } finally { store.close(); }
});

test("a failed removal receipt rolls back the source and cleanup job without touching its credential", async () => {
  const store = new DaemonStore(new SqliteEventLog(":memory:"));
  const db = store.log.db;
  const { vault, values, deletes } = keychain();
  const usage = new HttpUsage(store, "account/machine", 100, vault);
  try {
    await usage.add("source", body);
    db.run(`CREATE TEMP TRIGGER reject_receipt BEFORE INSERT ON command_progress
      BEGIN SELECT RAISE(ABORT, 'receipt failed'); END`);
    expect(() => remove(store, usage)).toThrow("receipt failed");
    expect(store.pendingCommand("client", "remove")).toBeNull();
    expect(db.query("SELECT * FROM usage_credential_cleanup").all()).toEqual([]);
    await usage.cleanupCredentials();
    expect(deletes).toEqual([]);
    expect([...values.values()]).toEqual(["old-key"]);
    expect(usage.reports().map(row => row.id)).toEqual(["source"]);
    expect(() => usage.requestRefresh("source", [])).not.toThrow();
  } finally { store.close(); }
});

test("committed removal survives a restart and retries a locked keychain without deleting a replacement", async () => {
  const home = mkdtempSync(join(tmpdir(), "bosun-usage-remove-"));
  const path = join(home, "state.db");
  const { vault, values, deletes } = keychain();
  let store = new DaemonStore(new SqliteEventLog(path));
  try {
    const first = new HttpUsage(store, "account/machine", 100, vault);
    await first.add("source", body);
    const oldName = [...values.keys()][0]!;
    remove(store, first);
    expect(deletes).toEqual([]);
    store.close(); // Stop after SQLite committed, before any post-commit work.
    store = new DaemonStore(new SqliteEventLog(path));
    const db = store.log.db;
    expect(store.pendingCommand("client", "remove")?.progress).toEqual(applied);
    const usage = new HttpUsage(store, "account/machine", 100, vault);
    expect(usage.reports()).toEqual([]);
    expect(() => usage.requestRefresh("source", [])).toThrow();
    await new HttpUsage(store, "other/machine", 100, vault).cleanupCredentials();
    expect(deletes).toEqual([]);
    const erase = vault.delete;
    vault.delete = async () => { throw new Error("locked"); };
    await expect(usage.cleanupCredentials()).rejects.toThrow("locked");
    expect(usage.reports()).toEqual([]);
    expect(db.query("SELECT * FROM usage_credential_cleanup").all()).toHaveLength(1);
    expect(values.get(oldName)).toBe("old-key");
    await usage.add("source", { ...body, key: "replacement" });
    vault.delete = erase;
    await Promise.all([usage.cleanupCredentials(), usage.cleanupCredentials()]);
    expect(deletes).toEqual([oldName]);
    expect([...values.values()]).toEqual(["replacement"]);
    expect(db.query("SELECT * FROM usage_credential_cleanup").all()).toEqual([]);
    expect(usage.reports().map(row => row.id)).toEqual(["source"]);
  } finally {
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("retry after keychain deletion handles legacy private URLs and an already missing credential", async () => {
  const store = new DaemonStore(new SqliteEventLog(":memory:"));
  const db = store.log.db;
  const { vault, values, deletes } = keychain();
  const usage = new HttpUsage(store, "account/machine", 100, vault);
  try {
    const legacy = "account/machine/source";
    values.set(legacy, JSON.stringify({ url: body.url + "/?token=private", key: "" }));
    db.query("INSERT INTO usage_sources VALUES (?,?,?,?,?,0)").run("account/machine", "source", "all",
      JSON.stringify({ url: body.url, header: "Authorization", fields: body.fields, keyed: false, privateUrl: true }),
      JSON.stringify({ id: "source", runtime: "all", host: "example.invalid", values: {} }));
    remove(store, usage);
    db.run(`CREATE TEMP TRIGGER reject_cleanup BEFORE DELETE ON usage_credential_cleanup
      BEGIN SELECT RAISE(ABORT, 'ack failed'); END`);
    await expect(usage.cleanupCredentials()).rejects.toThrow("ack failed");
    expect(values.has(legacy)).toBe(false);
    expect(usage.reports()).toEqual([]);
    db.run("DROP TRIGGER reject_cleanup");
    const url = body.url + "/?token=new-private";
    await usage.add("source", { ...body, url, key: "" });
    expect(JSON.stringify(db.query("SELECT * FROM usage_credential_cleanup").all())).not.toContain("token=");
    expect(JSON.stringify(db.query("SELECT * FROM usage_sources").all())).not.toContain("token=");
    await usage.cleanupCredentials();
    expect(deletes).toEqual([legacy, legacy]);
    expect([...values.values()]).toEqual([JSON.stringify({ url, key: "" })]);
    expect(db.query("SELECT * FROM usage_credential_cleanup").all()).toEqual([]);
  } finally { store.close(); }
});

test("a late refresh cannot publish into or release a replacement source's active read", async () => {
  const store = new DaemonStore(new SqliteEventLog(":memory:"));
  const { vault, values } = keychain();
  const usage = new HttpUsage(store, "account/machine", 100, vault);
  const old = Promise.withResolvers<string | null>();
  const current = Promise.withResolvers<string | null>();
  const reads: string[] = [];
  vault.get = async ({ name }) => {
    reads.push(name);
    return reads.length === 1 ? old.promise : current.promise;
  };
  try {
    await usage.add("source", body);
    const first = usage.refresh(1, []);
    remove(store, usage);
    await usage.add("source", { ...body, key: "new-key" });
    const second = usage.refresh(2, []);
    old.resolve(null);
    await first;
    expect(usage.reports()[0]?.error).toBeUndefined();
    expect(reads.map(name => values.get(name))).toEqual(["old-key", "new-key"]);
    usage.requestRefresh("source", []);
    const third = usage.refresh(3, []);
    current.resolve(null);
    await Promise.all([second, third]);
    expect(reads).toHaveLength(2);
    expect(usage.reports()[0]?.error).toBeDefined();
  } finally { store.close(); }
});
