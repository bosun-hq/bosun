import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { parseRecordBody, type RecordBody } from "@bosun/protocol";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { type CliIO, main } from "../cli.ts";
import { SqliteEventLog, parseJsonPayload } from "../eventlog.ts";
import { FIXTURE, createT3Fixture } from "./fixture.ts";
import { type ImportReport, ImportState, type T3ImportSnapshot, importT3, openStateReadOnly } from "./importer.ts";
import { LIMITS, THREAD_ITEM, capText, mapProject, mapThread, stableId } from "./map.ts";
import { type T3Snapshot, UnverifiedSchemaError, checkSchema, openT3Snapshot } from "./snapshot.ts";
import { T3Source } from "./source.ts";

let dir: string;
let t3Path: string;
let writer: Database;
let attachments: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bosun-t3-test-"));
  t3Path = join(dir, "statev2.sqlite");
  writer = createT3Fixture(t3Path);
  attachments = join(dir, "attachments");
  mkdirSync(attachments);
  writeFileSync(join(attachments, `${FIXTURE.attachment}.png`), new Uint8Array([1, 2, 3, 4]));
});

afterEach(() => {
  writer.close();
  rmSync(dir, { recursive: true, force: true });
});

function snapshotDir(): string {
  const d = join(dir, "tmp");
  mkdirSync(d, { recursive: true });
  return d;
}

function mapFixture(threadId: string = FIXTURE.parent) {
  const snap = openT3Snapshot(t3Path, { tmpRoot: snapshotDir() });
  try {
    const src = new T3Source(snap.db);
    const projects = new Map(src.projects().map((p) => [p.id, mapProject(p)]));
    const bundle = src.bundle(threadId);
    if (!bundle) throw new Error("missing bundle");
    return mapThread(bundle, { machine: "dev_test", projects });
  } finally {
    snap.close();
  }
}

const byKind = (bodies: RecordBody[], kind: string) => bodies.filter((b) => b.kind === kind);

// --- snapshot -------------------------------------------------------------------------------

// Scope of the guarantee: T3's data (main file and -wal) is byte-identical afterwards. The -shm
// shared-memory index is SQLite's reader bookkeeping and may change, as with any WAL reader.
test("snapshot sees uncommitted-to-main WAL rows, leaves T3's main and -wal files untouched and cleans up", () => {
  // The fixture writer has wal_autocheckpoint off, so every row so far lives only in the -wal file.
  expect(existsSync(`${t3Path}-wal`)).toBe(true);
  const before = [t3Path, `${t3Path}-wal`].map((p) => readFileSync(p));
  const tmpRoot = snapshotDir();
  const snap = openT3Snapshot(t3Path, { tmpRoot });
  expect(snap.schema).toEqual({ id: 102, name: "ThreadItemCounts" });
  const n = snap.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM orchestration_v2_projection_turn_items").get()?.n;
  expect(n).toBeGreaterThan(10);
  // The copy is read-only and not in WAL mode.
  expect(() => snap.db.run("DELETE FROM projection_projects")).toThrow();
  expect(readdirSync(tmpRoot)).toHaveLength(1);
  snap.close();
  expect(readdirSync(tmpRoot)).toHaveLength(0);
  const after = [t3Path, `${t3Path}-wal`].map((p) => readFileSync(p));
  expect(after[0]?.equals(before[0] as Buffer)).toBe(true);
  expect(after[1]?.equals(before[1] as Buffer)).toBe(true);
});

test("schema gate accepts only verified versions unless --unverified", () => {
  expect(() => checkSchema({ id: 102, name: "x" }, false)).not.toThrow();
  expect(() => checkSchema({ id: 103, name: "x" }, false)).toThrow(UnverifiedSchemaError);
  expect(() => checkSchema({ id: 103, name: "x" }, true)).not.toThrow();
});

test("missing database fails without echoing the path", () => {
  expect(() => openT3Snapshot(join(dir, "secret-name.sqlite"))).toThrow("T3 database not found");
});

// --- mapping --------------------------------------------------------------------------------

test("stable ids are deterministic, prefixed and valid protocol ids", () => {
  const a = stableId("thread", FIXTURE.parent);
  expect(a).toBe(stableId("thread", FIXTURE.parent));
  expect(a).not.toBe(stableId("item", FIXTURE.parent));
  expect(a).toMatch(/^thr_t3[a-z2-7]{26}$/);
  expect(stableId("item", "agent-session:x".repeat(20))).toHaveLength(4 + 2 + 26);
});

test("capText cuts on a UTF-8 boundary", () => {
  const c = capText("é".repeat(10), 5);
  expect(c.truncated).toBe(true);
  expect(c.text).toBe("éé");
  expect(c.bytes).toBe(20);
});

test("maps a thread: header with native session, every kind, order and caps", () => {
  const m = mapFixture();
  for (const b of m.bodies) expect(parseRecordBody(b)).toEqual(b);
  const [header] = m.bodies;
  expect(header?.item).toBe(THREAD_ITEM);
  expect(header?.kind).toBe("thread");
  expect(header?.native).toEqual({ provider: "claude", thread: FIXTURE.nativeId });
  expect(header?.data).toMatchObject({
    machine: "dev_test",
    runtime: "claude",
    model: "claude-opus-5-5",
    mode: "full-access",
    title: "Parent thread",
    cwd: "/work/demo",
    project: { id: stableId("project", FIXTURE.project), path: "/work/demo", title: "Demo" },
    importedFrom: { source: "t3", threadId: FIXTURE.parent },
    nativeSessions: [{ provider: "claude", id: FIXTURE.nativeId, cwd: "/work/demo", active: true }],
  });
  expect(header?.data.parent).toBeUndefined();

  expect(m.bodies.map((b) => b.kind)).toEqual([
    "thread", "run", "user_message", "reasoning", "command", "file_change", "tool_call", "tool_call", "task",
    "subagent", "question", "notice", "error", "compaction", "assistant_message", "user_message",
  ]);
  expect(m.stats.skipped).toEqual({ checkpoint: 1 });
  expect(m.stats.unknown).toEqual({ future_kind: 1 });

  const run = byKind(m.bodies, "run")[0];
  expect(run?.item).toBe(stableId("run", FIXTURE.run));
  expect(run?.status).toBe("completed");

  const [user, orphan] = byKind(m.bodies, "user_message");
  expect(user?.run).toBe(run?.item);
  expect(user?.data).toMatchObject({ origin: "user", delivery: "new" });
  expect(user?.data.attachments).toEqual([
    { id: stableId("attachment", FIXTURE.attachment), name: "shot.png", mime: "image/png", size: 4, pending: "upload" },
  ]);
  expect(orphan?.item).toBe(stableId("message", "msg-orphan"));
  expect(m.attachments).toHaveLength(1);

  const cmd = byKind(m.bodies, "command")[0];
  expect(cmd?.data.command).toEqual({ shell: "ls -la | head" });
  expect(cmd?.data.outputTruncated).toBe(true);
  expect(cmd?.data.outputBytes).toBe(70 * 1024);
  expect((cmd?.data.output as string).length).toBe(LIMITS.commandOutput);
  expect(cmd?.native).toEqual({ provider: "claude", thread: FIXTURE.nativeId, item: "toolu_1" });
  expect(m.stats.truncated).toBe(1);

  expect(byKind(m.bodies, "file_change")[0]?.data.changes).toMatchObject([{ path: "src/a.ts", kind: "add" }]);
  expect(byKind(m.bodies, "tool_call").map((b) => [b.data.server, b.data.name])).toEqual([
    ["t3-code", "read_issue"],
    [null, "web_search"],
  ]);

  const task = byKind(m.bodies, "task")[0];
  expect(task?.data).toMatchObject({
    task: stableId("task", "sub-app"),
    childThread: stableId("thread", FIXTURE.child),
    state: "done",
    title: "Delegated work",
    result: "done",
  });
  const sub = byKind(m.bodies, "subagent")[0];
  expect(sub?.status).toBe("interrupted"); // in-flight in T3, not live in Bosun
  expect(sub?.data).toMatchObject({ origin: "native", nativeChild: "toolu_native_1", lastActivity: "Read 3 files" });

  expect(byKind(m.bodies, "question")[0]?.data).toMatchObject({ prompt: "Which?", options: ["A", "B"], answer: { "Which?": "A" } });
  expect(byKind(m.bodies, "notice")[0]?.data).toMatchObject({ code: "t3_monitor" });
  expect(byKind(m.bodies, "error")[0]).toMatchObject({ status: "failed", data: { class: "transport_error", retryable: true } });
});

test("child threads point at their parent and the delegating task", () => {
  const m = mapFixture(FIXTURE.child);
  const header = m.bodies[0];
  expect(header?.data.parent).toEqual({ thread: stableId("thread", FIXTURE.parent), task: stableId("task", "sub-app") });
  expect(header?.native).toEqual({ provider: "claude", thread: FIXTURE.childNativeId });
  const user = byKind(m.bodies, "user_message")[0];
  expect(user?.data).toMatchObject({ origin: "agent", from: stableId("thread", FIXTURE.parent) });
});

// --- import ---------------------------------------------------------------------------------

function captureImport(stateDb: string): T3ImportSnapshot {
  const log = new SqliteEventLog(stateDb);
  try {
    return new ImportState(log.db, true).captureSnapshot(t3Path, { tmpRoot: snapshotDir() });
  } finally {
    log.close();
  }
}

async function runImport(stateDb: string, dryRun = false) {
  const snap = dryRun ? openT3Snapshot(t3Path, { tmpRoot: snapshotDir() }) : captureImport(stateDb);
  try {
    return await importFrom(snap, stateDb, dryRun);
  } finally {
    snap.close();
  }
}

/** One import of an already-open snapshot through its own state.db connection. */
async function importFrom(
  snap: T3Snapshot | T3ImportSnapshot,
  stateDb: string,
  dryRun = false,
  source = new T3Source(snap.db),
) {
  const log = new SqliteEventLog(stateDb);
  try {
    return await importT3({
      source,
      schemaVersion: snap.schema.id,
      machine: "dev_test",
      attachmentsDir: attachments,
      dryRun,
      log,
      state: new ImportState(log.db, !dryRun),
      snapshotAt: snap.takenAt,
      ...("generation" in snap ? { snapshotGeneration: snap.generation } : {}),
    });
  } finally {
    log.close();
  }
}

function records(stateDb: string, thread: string): RecordBody[] {
  const log = new SqliteEventLog(stateDb);
  try {
    return log.readRecords(thread, { epoch: 0 }).map((r) => parseRecordBody(parseJsonPayload(r.payload)));
  } finally {
    log.close();
  }
}

test("imports live threads once; a re-run appends nothing", async () => {
  const stateDb = join(dir, "state.db");
  const first = await runImport(stateDb);
  expect(first.threads).toEqual({ total: 2, new: 2, changed: 0, unchanged: 0, deletedSkipped: 1 });
  expect(first.projects).toEqual({ total: 1, new: 1, changed: 0 });
  expect(first.records.appended).toBe(16 + 3);
  expect(first.attachments).toEqual({ referenced: 1, new: 1, found: 1, missing: 0, resolved: 0, unresolved: 0 });
  expect(first.nativeSessions).toEqual({ total: 2, withNativeId: 2 });
  expect(first.items.coverage).toBe(88.24); // 15 of 17: checkpoint skipped, future_kind unknown

  const parent = records(stateDb, stableId("thread", FIXTURE.parent));
  expect(parent).toHaveLength(16);
  expect(parent[0]?.kind).toBe("thread");

  const second = await runImport(stateDb);
  expect(second.records.appended).toBe(0);
  expect(second.threads).toMatchObject({ new: 0, changed: 0, unchanged: 2 });
  expect(second.attachments.new).toBe(0);
  expect(records(stateDb, stableId("thread", FIXTURE.parent))).toHaveLength(16);
});

test("opening pre-watermark bookkeeping migrates both tables and preserves the import", async () => {
  const stateDb = join(dir, "state.db");
  expect((await runImport(stateDb)).records.appended).toBe(19);
  // Recreate the unversioned bookkeeping shape without losing its existing rows or log.
  const legacy = new SqliteEventLog(stateDb);
  legacy.db.run(`
    DROP TABLE IF EXISTS t3_import_state;
    ALTER TABLE t3_import_threads DROP COLUMN snapshot_at;
    ALTER TABLE t3_import_projects DROP COLUMN snapshot_at;
  `);
  legacy.close();

  const previewDb = openStateReadOnly(stateDb)!;
  const original = openT3Snapshot(t3Path, { tmpRoot: snapshotDir() });
  try {
    const preview = await importT3({
      source: new T3Source(original.db),
      schemaVersion: original.schema.id,
      machine: "dev_test",
      attachmentsDir: attachments,
      dryRun: true,
      state: new ImportState(previewDb, false),
    });
    expect(preview.records.appended).toBe(0);
    expect(previewDb.query("SELECT name FROM sqlite_master WHERE name = 't3_import_state'").get()).toBeNull();
  } finally {
    original.close();
    previewDb.close();
  }

  writer.query("UPDATE projection_projects SET title = 'Updated after migration'").run();
  writer.query("UPDATE orchestration_v2_projection_turn_items SET payload_json = json_set(payload_json, '$.text', 'edited') WHERE turn_item_id = 'item-2'").run();
  const changed = await runImport(stateDb);
  expect(changed.projects).toEqual({ total: 1, new: 0, changed: 1 });
  expect(changed.threads).toMatchObject({ new: 0, changed: 2 });
  expect(changed.records.byKind).toEqual({ thread: 2, reasoning: 1 });
  expect((await runImport(stateDb)).records.appended).toBe(0);

  const migrated = new SqliteEventLog(stateDb);
  try {
    expect(migrated.db.query("SELECT version FROM t3_import_state").get()).toEqual({ version: 2 });
    const project = migrated.db.query<{ snapshot_at: number }, []>("SELECT snapshot_at FROM t3_import_projects").get();
    const threads = migrated.db.query<{ snapshot_at: number }, []>("SELECT snapshot_at FROM t3_import_threads").all();
    expect(project!.snapshot_at).toBeGreaterThan(0);
    expect(threads.map((row) => row.snapshot_at)).toEqual([project!.snapshot_at, project!.snapshot_at]);
  } finally {
    migrated.close();
  }
});

test("upgrading the wall-clock watermark preserves imports and starts a durable generation sequence", async () => {
  const stateDb = join(dir, "state.db");
  expect((await runImport(stateDb)).records.appended).toBe(19);
  const previousWatermark = 1_700_000_000_000;
  const legacy = new SqliteEventLog(stateDb);
  legacy.db.run(`
    ALTER TABLE t3_import_state DROP COLUMN capture_generation;
    ALTER TABLE t3_import_state RENAME COLUMN applied_generation TO snapshot_at;
  `);
  legacy.db.query("UPDATE t3_import_state SET version = 1, snapshot_at = ?").run(previousWatermark);
  legacy.close();

  const readonly = openStateReadOnly(stateDb)!;
  try {
    expect(new ImportState(readonly, false).snapshotWatermark()).toBe(0);
    expect(readonly.query("SELECT version FROM t3_import_state").get()).toEqual({ version: 1 });
  } finally {
    readonly.close();
  }

  const first = captureImport(stateDb);
  const second = captureImport(stateDb);
  try {
    expect(first.generation).toBe(previousWatermark + 1);
    expect(second.generation).toBe(first.generation + 1);
    expect((await importFrom(second, stateDb)).records.appended).toBe(0);
    expect((await importFrom(first, stateDb)).records.appended).toBe(0);
    expect(records(stateDb, stableId("thread", FIXTURE.parent))).toHaveLength(16);
  } finally {
    first.close();
    second.close();
  }
});

test("incremental: only changed and new items are appended as new versions", async () => {
  const stateDb = join(dir, "state.db");
  await runImport(stateDb);
  writer
    .query("UPDATE orchestration_v2_projection_turn_items SET status = 'completed', updated_at = ?, payload_json = json_set(payload_json, '$.text', 'edited') WHERE turn_item_id = 'item-2'")
    .run(new Date(Date.UTC(2026, 10, 21)).toISOString());
  writer
    .query(
      "INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json) VALUES ('item-new', ?, NULL, 99, 'assistant_message', 'completed', ?, ?)",
    )
    .run(FIXTURE.parent, new Date(Date.UTC(2026, 10, 21)).toISOString(), JSON.stringify({ text: "one more" }));
  const report = await runImport(stateDb);
  expect(report.threads).toMatchObject({ new: 0, changed: 1, unchanged: 1 });
  expect(report.records.byKind).toEqual({ reasoning: 1, assistant_message: 1 });
  const parent = records(stateDb, stableId("thread", FIXTURE.parent));
  expect(parent).toHaveLength(18);
  expect(parent.at(-2)).toMatchObject({ item: stableId("item", "item-2"), kind: "reasoning", data: { text: "edited" } });
});

test("a change to only the project or a provider session's cwd re-writes the thread header", async () => {
  const stateDb = join(dir, "state.db");
  await runImport(stateDb);
  const parent = stableId("thread", FIXTURE.parent);

  writer.query("UPDATE projection_projects SET title = 'Renamed', workspace_root = '/work/renamed'").run();
  const r1 = await runImport(stateDb);
  // Both threads belong to the project; nothing but their headers changes.
  expect(r1.records.byKind).toEqual({ thread: 2 });
  expect(r1.projects.changed).toBe(1);
  const h1 = records(stateDb, parent).at(-1);
  expect(h1).toMatchObject({ kind: "thread", data: { project: { title: "Renamed", path: "/work/renamed" } } });

  // The provider session row is joined, not owned by the thread: change only its cwd.
  writer.query("UPDATE orchestration_v2_projection_provider_sessions SET payload_json = json_set(payload_json, '$.cwd', '/work/moved')").run();
  const r2 = await runImport(stateDb);
  expect(r2.records.byKind).toEqual({ thread: 1 });
  const h2 = records(stateDb, parent).at(-1);
  expect(h2?.data).toMatchObject({ cwd: "/work/moved", nativeSessions: [{ cwd: "/work/moved" }] });

  expect((await runImport(stateDb)).records.appended).toBe(0);
});

test("attachments missing at import are resolved by a later run, even if the thread is unchanged", async () => {
  const stateDb = join(dir, "state.db");
  const file = join(attachments, `${FIXTURE.attachment}.png`);
  rmSync(file);
  const first = await runImport(stateDb);
  expect(first.attachments).toMatchObject({ referenced: 1, new: 1, found: 0, missing: 1, resolved: 0, unresolved: 1 });
  const row = () => {
    const log = new SqliteEventLog(stateDb);
    try {
      return log.db
        .query<{ source_path: string | null; sha256: string | null; size: number }, []>("SELECT source_path, sha256, size FROM t3_import_attachments")
        .get();
    } finally {
      log.close();
    }
  };
  expect(row()).toMatchObject({ source_path: null, sha256: null });

  // Still missing: stays unresolved, nothing else happens.
  expect((await runImport(stateDb)).attachments).toMatchObject({ resolved: 0, unresolved: 1 });

  writeFileSync(file, new Uint8Array([9, 8, 7, 6, 5]));
  const dry = await runImport(stateDb, true);
  expect(dry.attachments).toMatchObject({ resolved: 1, unresolved: 0 });
  expect(row()?.sha256).toBeNull(); // dry run wrote nothing
  const fixed = await runImport(stateDb);
  expect(fixed.threads).toMatchObject({ changed: 0, unchanged: 2 });
  expect(fixed.records.appended).toBe(0);
  expect(fixed.attachments).toMatchObject({ resolved: 1, unresolved: 0 });
  expect(row()).toMatchObject({ source_path: file, size: 5 });
  expect(row()?.sha256).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect((await runImport(stateDb)).attachments).toMatchObject({ resolved: 0, unresolved: 0 });
});

test("an edit to an older row that keeps the count and the latest timestamp is still imported", async () => {
  const stateDb = join(dir, "state.db");
  await runImport(stateDb);
  // item-3 (the command) is neither the newest row nor does its timestamp move.
  writer
    .query("UPDATE orchestration_v2_projection_turn_items SET payload_json = json_set(payload_json, '$.exitCode', 7) WHERE turn_item_id = 'item-3'")
    .run();
  const report = await runImport(stateDb);
  expect(report.records.byKind).toEqual({ command: 1 });
  const last = records(stateDb, stableId("thread", FIXTURE.parent)).at(-1);
  expect(last).toMatchObject({ item: stableId("item", "item-3"), data: { exitCode: 7 } });
  expect((await runImport(stateDb)).records.appended).toBe(0);
});

test("two concurrent imports of one snapshot into one state.db append each record once", async () => {
  const stateDb = join(dir, "state.db");
  new SqliteEventLog(stateDb).close(); // create the schema up front, as a real home would have it
  const snap = captureImport(stateDb);
  try {
    const [a, b] = await Promise.all([importFrom(snap, stateDb), importFrom(snap, stateDb)]);
    expect((a?.records.appended ?? 0) + (b?.records.appended ?? 0)).toBe(19);
    expect((a?.threads.new ?? 0) + (b?.threads.new ?? 0)).toBe(2);
    expect((a?.attachments.new ?? 0) + (b?.attachments.new ?? 0)).toBe(1);
  } finally {
    snap.close();
  }
  expect(records(stateDb, stableId("thread", FIXTURE.parent))).toHaveLength(16);
  expect(records(stateDb, stableId("thread", FIXTURE.child))).toHaveLength(3);
});

test("an import holding an older snapshot never overwrites a newer one", async () => {
  const stateDb = join(dir, "state.db");
  const older = captureImport(stateDb);
  writer.query("UPDATE orchestration_v2_projection_turn_items SET payload_json = json_set(payload_json, '$.text', 'newer') WHERE turn_item_id = 'item-2'").run();
  writer.query("UPDATE projection_projects SET title = 'Newer'").run();
  const newer = captureImport(stateDb);
  try {
    await importFrom(newer, stateDb);
    const stale = await importFrom(older, stateDb);
    expect(stale.records.appended).toBe(0);
    expect(stale.threads).toMatchObject({ new: 0, changed: 0, unchanged: 2 });
  } finally {
    older.close();
    newer.close();
  }
  const parent = records(stateDb, stableId("thread", FIXTURE.parent));
  const reasoning = parent.filter((r) => r.item === stableId("item", "item-2"));
  expect(reasoning.map((r) => r.data.text)).toEqual(["newer"]);
  expect(parent.filter((r) => r.kind === "thread").map((r) => (r.data.project as { title: string }).title)).toEqual(["Newer"]);
  const log = new SqliteEventLog(stateDb);
  const project = log.db.query<{ data: Uint8Array }, []>("SELECT data FROM t3_import_projects").get();
  log.close();
  expect(JSON.parse(new TextDecoder().decode(project?.data))).toMatchObject({ title: "Newer" });
});

test("a newer no-op import fences a delayed snapshot for all projects and threads", async () => {
  const stateDb = join(dir, "state.db");
  const snapshot = () => captureImport(stateDb);
  const original = snapshot();
  const deletedAt = writer.query<{ deleted_at: string }, [string]>(
    "SELECT deleted_at FROM orchestration_v2_projection_threads WHERE thread_id = ?",
  ).get(FIXTURE.deleted)!.deleted_at;
  const change = (title: string, text: string, deleted: string | null) => {
    writer.query("UPDATE projection_projects SET title = ?").run(title);
    writer.query("UPDATE orchestration_v2_projection_turn_items SET payload_json = json_set(payload_json, '$.text', ?) WHERE turn_item_id = 'item-2'").run(text);
    writer.query("UPDATE orchestration_v2_projection_threads SET deleted_at = ? WHERE thread_id = ?").run(deleted, FIXTURE.deleted);
  };
  change("Transient", "stale reasoning", null);
  const delayed = snapshot();
  change("Demo", "thinking", deletedAt);
  const newer = snapshot();
  try {
    expect((await importFrom(original, stateDb)).records.appended).toBe(19);
    const noop = await importFrom(newer, stateDb);
    expect(noop.records.appended).toBe(0);
    expect(noop.threads.unchanged).toBe(2);

    const stale = await importFrom(delayed, stateDb);
    expect(stale.records.appended).toBe(0);
    expect(stale.projects).toEqual({ total: 1, new: 0, changed: 0 });
    expect(stale.threads).toMatchObject({ total: 3, new: 0, changed: 0, unchanged: 3 });
    expect((await importFrom(delayed, stateDb, true)).records.appended).toBe(0);
  } finally {
    original.close();
    delayed.close();
    newer.close();
  }

  expect(records(stateDb, stableId("thread", FIXTURE.parent))).toHaveLength(16);
  expect(records(stateDb, stableId("thread", FIXTURE.deleted))).toHaveLength(0);
  const log = new SqliteEventLog(stateDb);
  try {
    const project = log.db.query<{ data: Uint8Array }, []>("SELECT data FROM t3_import_projects").get();
    expect(JSON.parse(new TextDecoder().decode(project?.data))).toMatchObject({ title: "Demo" });
    expect(log.db.query("SELECT applied_generation FROM t3_import_state").get()).toEqual({ applied_generation: newer.generation });
  } finally {
    log.close();
  }
});

test("a newer claim stops an import already mapping an older thread", async () => {
  const stateDb = join(dir, "state.db");
  const current = captureImport(stateDb);
  writer.query("UPDATE orchestration_v2_projection_turn_items SET payload_json = json_set(payload_json, '$.text', 'stale reasoning') WHERE turn_item_id = 'item-2'").run();
  const stale = captureImport(stateDb);
  writer.query("UPDATE orchestration_v2_projection_turn_items SET payload_json = json_set(payload_json, '$.text', 'thinking') WHERE turn_item_id = 'item-2'").run();
  const newer = captureImport(stateDb);
  const source = new T3Source(stale.db);
  const bundle = source.bundle.bind(source);
  let newerImport: Promise<ImportReport> | undefined;
  source.bundle = (threadId) => {
    const result = bundle(threadId);
    // The stale writer has already claimed the project phase and read the thread. Let the
    // newer no-op claim the watermark before the stale writer enters its thread transaction.
    newerImport ??= importFrom(newer, stateDb);
    return result;
  };

  try {
    await importFrom(current, stateDb);
    const delayed = await importFrom(stale, stateDb, false, source);
    expect(newerImport).toBeDefined();
    expect((await newerImport!).records.appended).toBe(0);
    expect(delayed.records.appended).toBe(0);
    expect(records(stateDb, stableId("thread", FIXTURE.parent))).toHaveLength(16);
  } finally {
    current.close();
    stale.close();
    newer.close();
  }
});

test("a second destination connection cannot capture while the first is about to read T3", () => {
  const stateDb = join(dir, "state.db");
  const a = new SqliteEventLog(stateDb);
  const b = new SqliteEventLog(stateDb);
  const first = new ImportState(a.db, true);
  const second = new ImportState(b.db, true);
  b.db.run("PRAGMA busy_timeout = 0");
  const tmpRoot = snapshotDir();
  const clock = spyOn(Date, "now").mockImplementationOnce(() => {
    // openT3Snapshot samples the wall clock before its SQLite read. A must already hold the
    // destination lock at this point, so B cannot slip a capture between the stamp and read.
    expect(() => second.captureSnapshot(t3Path, { tmpRoot })).toThrow(/database is locked/);
    return 1000;
  });
  let snapshotA: T3ImportSnapshot | undefined;
  let snapshotB: T3ImportSnapshot | undefined;
  try {
    snapshotA = first.captureSnapshot(t3Path, { tmpRoot });
    snapshotB = second.captureSnapshot(t3Path, { tmpRoot });
    expect(snapshotA.takenAt).toBe(1000);
    expect(snapshotB.generation).toBe(snapshotA.generation + 1);
  } finally {
    clock.mockRestore();
    snapshotA?.close();
    snapshotB?.close();
    a.close();
    b.close();
  }
});

for (const [scenario, bTime] of [["reversed timestamps", 1015], ["tied timestamps", 1000]] as const) {
  test(`capture order keeps a delayed older SQLite copy out after a no-op (${scenario})`, async () => {
    const stateDb = join(dir, "state.db");
    const edit = (title: string, reasoning: string) => {
      writer.query("UPDATE projection_projects SET title = ?").run(title);
      writer.query("UPDATE orchestration_v2_projection_turn_items SET payload_json = json_set(payload_json, '$.text', ?) WHERE turn_item_id = 'item-2'").run(reasoning);
    };
    const clock = spyOn(Date, "now");
    let seed: T3ImportSnapshot | undefined;
    let older: T3ImportSnapshot | undefined;
    let newer: T3ImportSnapshot | undefined;
    try {
      edit("Newer", "newer reasoning");
      clock.mockReturnValue(985);
      seed = captureImport(stateDb);

      edit("Older", "stale reasoning");
      clock.mockReturnValue(1000);
      let resumeA!: () => void;
      const pauseA = new Promise<void>((resolve) => { resumeA = resolve; });
      const captureA = (async () => {
        const startedAt = Date.now();
        await pauseA;
        clock.mockReturnValue(startedAt);
        return captureImport(stateDb);
      })();

      // A has started but not read the source. B captures the older committed contents.
      clock.mockReturnValue(bTime);
      older = captureImport(stateDb);
      edit("Newer", "newer reasoning");
      resumeA();
      newer = await captureA;
      expect(seed.takenAt).toBe(985);
      expect(older.takenAt).toBe(bTime);
      expect(newer.takenAt).toBe(1000);
      expect(newer.generation).toBeGreaterThan(older.generation);

      expect((await importFrom(seed, stateDb)).records.appended).toBe(19);
      expect((await importFrom(newer, stateDb)).records.appended).toBe(0);
      expect((await importFrom(older, stateDb)).records.appended).toBe(0);

      const parent = records(stateDb, stableId("thread", FIXTURE.parent));
      expect(parent.filter((row) => row.item === stableId("item", "item-2")).map((row) => row.data.text)).toEqual(["newer reasoning"]);
      expect(parent.filter((row) => row.kind === "thread").map((row) => row.data.project)).toEqual([
        expect.objectContaining({ title: "Newer" }),
      ]);
      const log = new SqliteEventLog(stateDb);
      try {
        const project = log.db.query<{ data: Uint8Array }, []>("SELECT data FROM t3_import_projects").get();
        expect(JSON.parse(new TextDecoder().decode(project?.data))).toMatchObject({ title: "Newer" });
        expect(log.db.query("SELECT applied_generation FROM t3_import_state").get()).toEqual({ applied_generation: newer.generation });
      } finally {
        log.close();
      }
    } finally {
      clock.mockRestore();
      seed?.close();
      older?.close();
      newer?.close();
    }
  });
}

test("mixed runtimes: the projection's active provider thread wins; ambiguous history pins nothing", () => {
  const T = (min: number) => new Date(Date.UTC(2026, 10, 22, 10, min)).toISOString();
  const thread = (id: string, active: string | null) =>
    writer
      .query(
        "INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, runtime_mode, active_provider_thread_id, created_at, updated_at, payload_json) VALUES (?, ?, 'Mixed', 'claudeAgent', 'full-access', ?, ?, ?, '{}')",
      )
      .run(id, FIXTURE.project, active, T(0), T(9));
  const session = (id: string, provider: string, cwd: string) =>
    writer
      .query("INSERT INTO orchestration_v2_projection_provider_sessions (provider_session_id, provider, status, updated_at, payload_json) VALUES (?, ?, 'stopped', ?, ?)")
      .run(id, provider, T(1), JSON.stringify({ cwd }));
  const pt = (id: string, threadId: string, provider: string, nativeId: string, sessionId: string, at: number) =>
    writer
      .query(
        "INSERT INTO orchestration_v2_projection_provider_threads (provider_thread_id, thread_id, provider, provider_session_id, status, updated_at, payload_json) VALUES (?, ?, ?, ?, 'idle', ?, ?)",
      )
      .run(id, threadId, provider, sessionId, T(at), JSON.stringify({ nativeThreadRef: { nativeId } }));
  session("ps-claude", "claudeAgent", "/work/claude");
  session("ps-codex", "codex", "/work/codex");

  // Active id only in the column (not in the payload); a newer, stopped Codex session exists.
  thread("thread-mixed", "pt-claude");
  pt("pt-claude", "thread-mixed", "claudeAgent", "claude-native-1", "ps-claude", 2);
  pt("pt-codex", "thread-mixed", "codex", "codex-native-1", "ps-codex", 5);
  const mixed = mapFixture("thread-mixed").bodies[0];
  expect(mixed?.native).toEqual({ provider: "claude", thread: "claude-native-1" });
  expect(mixed?.data).toMatchObject({
    runtime: "claude",
    cwd: "/work/claude",
    nativeSessions: [
      { provider: "claude", id: "claude-native-1", active: true },
      { provider: "codex", id: "codex-native-1", active: false },
    ],
  });

  // No active id and two sessions: ambiguous, so no automatic resume.
  thread("thread-ambiguous", null);
  pt("pt-a1", "thread-ambiguous", "claudeAgent", "claude-a1", "ps-claude", 2);
  pt("pt-a2", "thread-ambiguous", "claudeAgent", "claude-a2", "ps-claude", 3);
  const ambiguous = mapFixture("thread-ambiguous").bodies[0];
  expect(ambiguous?.native).toBeUndefined();
  expect((ambiguous?.data.nativeSessions as unknown[]).length).toBe(2);

  // No active id, one session but from another runtime than the thread's: no automatic resume.
  thread("thread-foreign", null);
  pt("pt-f1", "thread-foreign", "codex", "codex-f1", "ps-codex", 2);
  expect(mapFixture("thread-foreign").bodies[0]?.native).toBeUndefined();
});

test("the active provider thread column is part of the change signature", async () => {
  const stateDb = join(dir, "state.db");
  await runImport(stateDb);
  writer
    .query(
      "INSERT INTO orchestration_v2_projection_provider_threads (provider_thread_id, thread_id, provider, status, updated_at, payload_json) VALUES ('pt-0003', ?, 'claudeAgent', 'idle', ?, ?)",
    )
    .run(FIXTURE.parent, new Date(Date.UTC(2026, 10, 20, 9)).toISOString(), JSON.stringify({ nativeThreadRef: { nativeId: "older-native" } }));
  // The payload still names pt-0001; the column (authoritative) moves to the new row.
  await runImport(stateDb);
  writer.query("UPDATE orchestration_v2_projection_threads SET active_provider_thread_id = 'pt-0003' WHERE thread_id = ?").run(FIXTURE.parent);
  const report = await runImport(stateDb);
  expect(report.records.byKind).toEqual({ thread: 1 });
  expect(records(stateDb, stableId("thread", FIXTURE.parent)).at(-1)?.native).toEqual({ provider: "claude", thread: "older-native" });
});

test("dry run writes nothing and reports the same counts", async () => {
  const stateDb = join(dir, "state.db");
  const dry = await runImport(stateDb, true);
  expect(dry.dryRun).toBe(true);
  expect(dry.records.appended).toBe(19);
  const log = new SqliteEventLog(stateDb);
  expect(log.stats()).toEqual({ threads: 0, records: 0 });
  log.close();
  const real = await runImport(stateDb);
  expect({ ...real, dryRun: true }).toEqual(dry);
});

// --- CLI ------------------------------------------------------------------------------------

function cliIO(): CliIO & { stdout: () => string; stderr: () => string } {
  let out = "";
  let err = "";
  return {
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    env: { BOSUN_HOME: join(dir, "bosun"), HOME: join(dir, "home"), PATH: "" },
    run: async () => ({ exitCode: 1, stdout: "", stderr: "", timedOut: false }),
    platform: "darwin",
    stdout: () => out,
    stderr: () => err,
  };
}

test("bosun import t3 --dry-run prints counts only and creates no state", async () => {
  const io = cliIO();
  const code = await main(["import", "t3", "--dry-run", "--db", t3Path, "--attachments", attachments], io);
  expect(io.stderr()).toBe("");
  expect(code).toBe(0);
  expect(io.stdout()).toContain("dry run, nothing written");
  expect(io.stdout()).toContain("threads     2 (new 2");
  expect(io.stdout()).not.toContain(FIXTURE.secretText);
  expect(io.stdout()).not.toContain("/work/demo");
  expect(io.stdout()).not.toContain(dir);
  expect(existsSync(join(dir, "bosun"))).toBe(false);
});

test("bosun import t3 reports only bounded item-type keys", async () => {
  const longestToken = "a".repeat(64);
  const invalid = [FIXTURE.secretText, "/private/example", "type\n", "a".repeat(65), "", new Uint8Array([49])];
  const types = [...invalid, longestToken, "runtime:task.v2-kind", "__proto__", "constructor"];
  const insert = writer.query(
    "INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json) VALUES (?, ?, ?, ?, 'completed', ?, '{}')",
  );
  for (const [i, type] of types.entries()) {
    insert.run(`report-key-${i}`, i % 2 === 0 ? FIXTURE.parent : FIXTURE.child, 200 + i, type, new Date().toISOString());
  }

  const io = cliIO();
  expect(await main(["import", "t3", "--dry-run", "--json", "--db", t3Path], io)).toBe(0);
  const { items } = JSON.parse(io.stdout()) as ImportReport;
  const expected: [string, number][] = [
    ["__proto__", 1], [longestToken, 1], ["constructor", 1], ["future_kind", 1],
    ["other", invalid.length], ["runtime:task.v2-kind", 1],
  ];
  expect(items.skipped).toEqual({ checkpoint: 1 });
  expect(Object.entries(items.unknown).sort()).toEqual(expected.sort());
  expect(io.stdout()).not.toContain(FIXTURE.secretText);
  expect(io.stdout()).not.toContain("/private/example");
});

test("bosun import t3 imports, then a re-run imports nothing new", async () => {
  const io = cliIO();
  expect(await main(["import", "t3", "--json", "--db", t3Path, "--attachments", attachments], io)).toBe(0);
  const first = JSON.parse(io.stdout()) as { records: { appended: number } };
  expect(first.records.appended).toBe(19);
  const io2 = cliIO();
  expect(await main(["import", "t3", "--json", "--db", t3Path, "--attachments", attachments], io2)).toBe(0);
  expect((JSON.parse(io2.stdout()) as { records: { appended: number } }).records.appended).toBe(0);
  expect(io.stdout() + io2.stdout()).not.toContain(FIXTURE.secretText);
});

test("bosun import t3 exits 2 on an unverified schema", async () => {
  writer.close();
  rmSync(t3Path);
  rmSync(`${t3Path}-wal`, { force: true });
  rmSync(`${t3Path}-shm`, { force: true });
  writer = createT3Fixture(t3Path, { schema: 103 });
  const io = cliIO();
  expect(await main(["import", "t3", "--dry-run", "--db", t3Path], io)).toBe(2);
  expect(io.stderr()).toContain("T3 schema 103");
  const write = cliIO();
  expect(await main(["import", "t3", "--db", t3Path], write)).toBe(2);
  expect(existsSync(join(dir, "bosun"))).toBe(false);
  const io2 = cliIO();
  expect(await main(["import", "t3", "--dry-run", "--unverified", "--db", t3Path], io2)).toBe(0);
});

test("bosun import rejects other sources", async () => {
  const io = cliIO();
  expect(await main(["import", "codex"], io)).toBe(2);
});
