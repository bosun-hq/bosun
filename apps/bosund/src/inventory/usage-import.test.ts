import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InventoryService, inventoryPaths, type UsageSources } from "./index.ts";

let root: string;
let logs: string;
let sources: UsageSources;
let inventory: InventoryService;
const at = Date.parse("2026-11-22T12:00:00Z");

function open(sources: UsageSources, now = at) {
  return new InventoryService({ paths: inventoryPaths(root), sources, timeZone: "UTC", now: () => now });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bosun-import-"));
  logs = join(root, "logs");
  cpSync(join(import.meta.dir, "fixtures"), logs, { recursive: true });
  sources = { claudeProjects: [join(logs, "claude", "projects")], codexSessions: [join(logs, "codex", "sessions")] };
  inventory = open(sources);
});

afterEach(() => {
  inventory.close();
  rmSync(root, { force: true, recursive: true });
});

test("only selected sources are accessed or aggregated, including on legacy databases", async () => {
  expect(await inventory.cachedUsage()).toBeUndefined();
  expect(await inventory.importUsage(["dsh", "__proto__"])).toBeUndefined();
  expect((await inventory.refreshUsage())?.rows.some(row => row.runtime === "claude")).toBeTrue();
  expect(await inventory.cachedUsage()).toBeUndefined();
  const db = new Database(inventoryPaths(root).usageDb);
  try {
    db.run("DELETE FROM meta WHERE key = 'claudeCopies'");
    Object.defineProperty(sources, "claudeProjects", { get() { throw new Error("disabled source"); } });
    const first = inventory.importUsage(["codex"]);
    const second = inventory.importUsage(["codex", "codex"]);
    const result = await first;
    expect(await second).toBe(result);
    expect(result?.rows.length).toBeGreaterThan(0);
    expect(result?.rows.every(row => row.runtime === "codex" && row.project === "unknown")).toBeTrue();
    expect(result?.publicModels?.days.every(row => row.runtime === "codex")).toBeTrue();
    expect(result?.extended?.rows.every(row => row.runtime === "codex" && !row.thread)).toBeTrue();
    expect(db.query("SELECT 1 FROM meta WHERE key = 'claudeCopies'").get()).toBeNull();
  } finally { db.close(); }
});

test("a restart restores cached Claude/Codex aggregates without opening a history source, and never imports agy/opencode/grok private DBs", async () => {
  inventory.close();
  const agy = new Database(join(logs, "conversation.db"));
  agy.run("CREATE TABLE steps(metadata BLOB)");
  agy.run("INSERT INTO steps VALUES (?)", [Uint8Array.of(10, 2, 8, 60, 74, 9, 16, 10, 24, 2, 40, 5, 58, 1, 65)]);
  agy.close();
  inventory = open(sources);
  // Antigravity private DBs and hidden runtimes (opencode, grok) are strictly off-limits in V1.
  expect(await inventory.importUsage(["agy", "opencode", "grok"])).toBeUndefined();
  const history = await inventory.importUsage(["claude", "codex"]);
  expect(history?.rows.length).toBeGreaterThan(0);
  expect(history?.rows.every(row => row.runtime === "claude" || row.runtime === "codex")).toBe(true);
  inventory.close();
  rmSync(logs, { recursive: true });
  inventory = open(new Proxy({}, { get() { throw new Error("unexpected scan"); } }));
  expect(await inventory.cachedUsage()).toEqual(history);
});

test("a failed import keeps the last complete snapshot and allows retry", async () => {
  const history = await inventory.importUsage(["claude"]);
  expect(history?.rows.length).toBeGreaterThan(0);
  const db = new Database(inventoryPaths(root).usageDb);
  try {
    db.run("CREATE TRIGGER fail BEFORE UPDATE OF value ON meta WHEN NEW.key='import-v1' BEGIN SELECT RAISE(ABORT, 'private path'); END");
    await expect(inventory.importUsage(["codex"])).rejects.toThrow("Local usage import failed");
    db.run("DROP TRIGGER fail");
  } finally { db.close(); }
  inventory.close();
  inventory = open(sources);
  expect(await inventory.cachedUsage()).toEqual(history);
  expect((await inventory.importUsage(["codex"]))?.rows[0]?.runtime).toBe("codex");
});

test("corrupt files outside Claude/Codex sources are ignored and never affect a cached snapshot", async () => {
  inventory.close();
  inventory = open(sources);
  const selected = ["claude", "opencode", "agy", "grok"];
  const history = await inventory.importUsage(selected);
  expect(history?.rows.some(row => row.runtime === "claude")).toBe(true);
  for (const path of [join(logs, "conversation.db"), join(logs, "usage.json")]) {
    writeFileSync(path, "corrupt");
    expect(await inventory.importUsage(selected)).toEqual(history);
    expect(await inventory.cachedUsage()).toEqual(history);
    rmSync(path);
  }
});

test("unsupported runtime ids alongside Claude do not block a first import", async () => {
  inventory.close();
  inventory = open(sources);
  const history = await inventory.importUsage(["claude", "opencode", "agy", "grok"]);
  expect(history?.rows.some(row => row.runtime === "claude")).toBeTrue();
});

test("an unreadable snapshot never triggers an automatic replay", async () => {
  const db = new Database(inventoryPaths(root).usageDb);
  try {
    db.run("INSERT INTO meta VALUES ('import-v1', '{')");
    expect(await inventory.cachedUsage()).toBeUndefined();
    expect(db.query("SELECT 1 FROM files").get()).toBeNull();
    expect((await inventory.importUsage(["claude"]))?.rows[0]?.runtime).toBe("claude");
  } finally { db.close(); }
});

test("live account observations survive a contended import WAL", async () => {
  const db = new Database(inventoryPaths(root).usageDb);
  try {
    db.run("BEGIN IMMEDIATE");
    const task = inventory.importUsage(["claude"]);
    const account = "acct_" + "a".repeat(26);
    inventory.noteClaudeUsageAccount({ session: "s", message: "m", account, startedAt: 1 });
    db.run("COMMIT");
    await task;
    expect(db.query("SELECT account FROM claude_request_accounts").get()).toEqual({ account });
  } finally { db.close(); }
});

test("closing the inventory cancels a pending worker", async () => {
  const task = inventory.importUsage(["claude"]);
  inventory.close();
  expect(await task).toBeUndefined();
  expect(await inventory.cachedUsage()).toBeUndefined();
});
