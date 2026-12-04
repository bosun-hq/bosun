// Test helper: a tiny synthetic T3 database (schema 102 projection tables, only the columns the importer
// reads plus their NOT NULL neighbours). Never commit real T3 data; everything here is made up.
import { Database } from "bun:sqlite";

const DDL = `
CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT '');
CREATE TABLE projection_projects (
  project_id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_root TEXT NOT NULL, scripts_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT, archived_at TEXT);
CREATE TABLE orchestration_v2_projection_threads (
  thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, default_provider TEXT NOT NULL,
  runtime_mode TEXT NOT NULL, interaction_mode TEXT NOT NULL DEFAULT 'default', active_provider_thread_id TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT, deleted_at TEXT, payload_json TEXT NOT NULL);
CREATE TABLE orchestration_v2_projection_messages (
  message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT, node_id TEXT, role TEXT NOT NULL,
  streaming INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL);
CREATE TABLE orchestration_v2_projection_turn_items (
  turn_item_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT, node_id TEXT, provider_thread_id TEXT,
  provider_turn_id TEXT, parent_item_id TEXT, ordinal INTEGER NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL,
  updated_at TEXT NOT NULL, payload_json TEXT NOT NULL);
CREATE TABLE orchestration_v2_projection_subagents (
  subagent_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT, parent_node_id TEXT NOT NULL DEFAULT 'n',
  provider TEXT NOT NULL, provider_thread_id TEXT, child_thread_id TEXT, origin TEXT NOT NULL, status TEXT NOT NULL,
  started_at TEXT, completed_at TEXT, updated_at TEXT NOT NULL, payload_json TEXT NOT NULL);
CREATE TABLE orchestration_v2_projection_provider_threads (
  provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, owner_node_id TEXT, provider TEXT NOT NULL,
  provider_session_id TEXT, status TEXT NOT NULL, first_run_ordinal INTEGER, last_run_ordinal INTEGER,
  updated_at TEXT NOT NULL, payload_json TEXT NOT NULL);
CREATE TABLE orchestration_v2_projection_provider_sessions (
  provider_session_id TEXT PRIMARY KEY, thread_id TEXT, provider TEXT NOT NULL, status TEXT NOT NULL, model TEXT,
  updated_at TEXT NOT NULL, payload_json TEXT NOT NULL);
CREATE TABLE orchestration_v2_projection_runs (
  run_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL, provider TEXT NOT NULL,
  provider_thread_id TEXT, status TEXT NOT NULL, requested_at TEXT NOT NULL, completed_at TEXT, payload_json TEXT NOT NULL);
`;

export const FIXTURE = {
  project: "proj-0001",
  parent: "thread-parent-0001",
  child: "thread-child-0002",
  deleted: "thread-deleted-0003",
  run: "run-0001",
  providerThread: "pt-0001",
  childProviderThread: "pt-0002",
  nativeId: "11111111-2222-3333-4444-555555555555",
  childNativeId: "66666666-7777-8888-9999-000000000000",
  attachment: "thread-parent-0001-att-0001",
  /** A marker that must never show up in CLI output or logs. */
  secretText: "SENTINEL-PLAINTEXT-do-not-log",
} as const;

const J = JSON.stringify;
const T = (min: number) => new Date(Date.UTC(2026, 10, 20, 10, min)).toISOString();

/**
 * Write the fixture to `path` in WAL mode. Returns the open writer connection, so tests can keep rows
 * in the WAL (uncheckpointed) or mutate data between imports; call `close()` when done.
 */
export function createT3Fixture(path: string, options: { schema?: number } = {}): Database {
  const db = new Database(path, { create: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA wal_autocheckpoint = 0");
  db.run(DDL);
  const F = FIXTURE;
  db.query("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (?, ?)").run(101, "Older");
  db.query("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (?, ?)").run(options.schema ?? 102, "ThreadItemCounts");
  db.query("INSERT INTO projection_projects (project_id, title, workspace_root, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(
    F.project, "Demo", "/work/demo", T(0), T(0),
  );

  const thread = (id: string, title: string, payload: object, deleted = false) =>
    db
      .query(
        "INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, runtime_mode, created_at, updated_at, deleted_at, payload_json) VALUES (?, ?, ?, 'claudeAgent', 'full-access', ?, ?, ?, ?)",
      )
      .run(id, F.project, title, T(1), T(30), deleted ? T(31) : null, J(payload));
  thread(F.parent, "Parent thread", { activeProviderThreadId: F.providerThread, modelSelection: { model: "claude-opus-5-5" }, lineage: { parentThreadId: null } });
  thread(F.child, "Child thread", { lineage: { parentThreadId: F.parent, relationshipToParent: "subagent" } });
  thread(F.deleted, "Deleted", {}, true);

  db.query(
    "INSERT INTO orchestration_v2_projection_provider_sessions (provider_session_id, provider, status, updated_at, payload_json) VALUES ('ps-1', 'claudeAgent', 'stopped', ?, ?)",
  ).run(T(2), J({ cwd: "/work/demo" }));
  const pt = (id: string, threadId: string, nativeId: string, session: string | null) =>
    db
      .query(
        "INSERT INTO orchestration_v2_projection_provider_threads (provider_thread_id, thread_id, provider, provider_session_id, status, updated_at, payload_json) VALUES (?, ?, 'claudeAgent', ?, 'idle', ?, ?)",
      )
      .run(id, threadId, session, T(2), J({ nativeThreadRef: { driver: "claudeAgent", nativeId } }));
  pt(F.providerThread, F.parent, F.nativeId, "ps-1");
  pt(F.childProviderThread, F.child, F.childNativeId, null);

  db.query(
    "INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json) VALUES (?, ?, 1, 'claudeAgent', 'completed', ?, ?, ?)",
  ).run(F.run, F.parent, T(3), T(20), J({ startedAt: T(3), modelSelection: { model: "claude-opus-5-5" } }));

  // Messages: one with a turn item, one orphan (no turn item) that must still be imported.
  const msg = (id: string, role: string, at: string, payload: object) =>
    db
      .query(
        "INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, role, created_at, updated_at, payload_json) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(id, F.parent, role, at, at, J(payload));
  msg("msg-1", "user", T(3), { text: `look at this ${F.secretText}`, attachments: [] });
  msg("msg-orphan", "user", T(25), { text: "late follow-up", attachments: [] });

  db.query(
    "INSERT INTO orchestration_v2_projection_subagents (subagent_id, thread_id, run_id, provider, child_thread_id, origin, status, updated_at, payload_json) VALUES (?, ?, ?, 'claudeAgent', ?, ?, 'completed', ?, ?)",
  ).run("sub-app", F.parent, F.run, F.child, "app_owned", T(10), J({ title: "Delegated work", prompt: "do it", driver: "claudeAgent", model: "claude-haiku-5-5", result: "done", startedAt: T(9) }));
  db.query(
    "INSERT INTO orchestration_v2_projection_subagents (subagent_id, thread_id, run_id, provider, child_thread_id, origin, status, updated_at, payload_json) VALUES (?, ?, ?, 'claudeAgent', NULL, ?, 'running', ?, ?)",
  ).run("sub-native", F.parent, F.run, "provider_native", T(11), J({ title: "Explore", progress: "Read 3 files", nativeTaskRef: { nativeId: "toolu_native_1" } }));

  let ordinal = 0;
  const item = (threadId: string, type: string, status: string, payload: object, runId: string | null = F.run, providerThread: string | null = F.providerThread) =>
    db
      .query(
        "INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, provider_thread_id, ordinal, type, status, updated_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(`item-${++ordinal}`, threadId, runId, providerThread, ordinal, type, status, T(3 + ordinal), J({ startedAt: T(3 + ordinal), ...payload }));
  item(F.parent, "user_message", "completed", {
    messageId: "msg-1",
    text: `look at this ${F.secretText}`,
    attachments: [{ id: F.attachment, name: "shot.png", mimeType: "image/png", sizeBytes: 4, type: "image" }],
  }, F.run, null);
  item(F.parent, "reasoning", "completed", { text: "thinking", title: "Plan the change", nativeItemRef: { nativeId: "r-1" } });
  item(F.parent, "command_execution", "completed", { input: "ls -la | head", output: "x".repeat(70 * 1024), exitCode: 0, nativeItemRef: { nativeId: "toolu_1" } });
  item(F.parent, "file_change", "completed", { fileName: "src/a.ts", diffStr: "--- /dev/null\n+++ b/src/a.ts\n@@ -0,0 +1 @@\n+x\n" });
  item(F.parent, "dynamic_tool", "completed", { toolName: "mcp__t3-code__read_issue", input: { number: 1 }, output: { ok: true } });
  item(F.parent, "web_search", "completed", { patterns: ["bun sqlite"], results: [] });
  item(F.parent, "subagent", "completed", { subagentId: "sub-app" });
  item(F.parent, "subagent", "running", { subagentId: "sub-native" });
  item(F.parent, "checkpoint", "completed", { checkpointId: "c1", files: [] });
  item(F.parent, "user_input_request", "completed", { requestId: "q1", questions: [{ id: "a", question: "Which?", options: [{ label: "A" }, { label: "B" }] }], questionAnswer: { answers: { "Which?": "A" } } });
  item(F.parent, "notification", "completed", { source: { kind: "monitor" }, summary: "Monitor fired" });
  item(F.parent, "error", "completed", { failure: { class: "transport_error", message: "boom", retryable: true, code: "E1" } });
  item(F.parent, "compaction", "completed", { beforeTokenCount: 1000, afterTokenCount: 100 });
  item(F.parent, "future_kind", "completed", {});
  item(F.parent, "assistant_message", "completed", { messageId: "msg-a1", text: "All done." }, null, null);
  item(F.child, "user_message", "completed", { messageId: "msg-c1", text: "do it", attachments: [] }, null, F.childProviderThread);
  item(F.child, "assistant_message", "completed", { messageId: "msg-c2", text: "done" }, null, F.childProviderThread);
  return db;
}
