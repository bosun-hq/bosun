import type { Database } from "bun:sqlite";

/** Rows read from T3's projection tables (schema 102). Payloads stay parsed-but-untyped `Json`. */
export type Json = Record<string, unknown>;

export interface T3Project {
  id: string;
  title: string;
  workspaceRoot: string;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export interface T3Thread {
  id: string;
  projectId: string;
  title: string;
  provider: string;
  runtimeMode: string;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  /** `active_provider_thread_id` column: the provider thread T3 resumes. Authoritative over the payload copy. */
  activeProviderThreadId: string | null;
  payload: Json;
}

export interface T3Item {
  id: string;
  threadId: string;
  runId: string | null;
  providerThreadId: string | null;
  ordinal: number;
  type: string;
  status: string;
  updatedAt: string;
  payload: Json;
}

export interface T3Message {
  id: string;
  threadId: string;
  runId: string | null;
  role: string;
  createdAt: string;
  updatedAt: string;
  payload: Json;
}

export interface T3Run {
  id: string;
  threadId: string;
  ordinal: number;
  status: string;
  requestedAt: string;
  completedAt: string | null;
  payload: Json;
}

export interface T3Subagent {
  id: string;
  threadId: string;
  runId: string | null;
  provider: string;
  childThreadId: string | null;
  origin: string;
  status: string;
  updatedAt: string;
  payload: Json;
}

export interface T3ProviderThread {
  id: string;
  threadId: string;
  provider: string;
  status: string;
  updatedAt: string;
  /** `nativeThreadRef.nativeId`: Claude session id / Codex thread id. */
  nativeId: string | null;
  /** Working directory of the provider session, needed to resume on this machine. */
  cwd: string | null;
}

/** Everything the mapper needs for one thread. */
export interface T3ThreadBundle {
  thread: T3Thread;
  items: T3Item[];
  messages: T3Message[];
  runs: T3Run[];
  subagents: T3Subagent[];
  providerThreads: T3ProviderThread[];
  /** Subagent rows in other threads whose child is this thread (at most one in practice). */
  parentLinks: T3Subagent[];
}

function parse(text: string): Json {
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : {};
  } catch {
    return {};
  }
}

const THREAD_COLS =
  "thread_id, project_id, title, default_provider, runtime_mode, created_at, updated_at, archived_at, active_provider_thread_id, payload_json";
type ThreadRow = {
  thread_id: string;
  project_id: string;
  title: string;
  default_provider: string;
  runtime_mode: string;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  active_provider_thread_id: string | null;
  payload_json: string;
};
type SubagentRow = {
  subagent_id: string;
  thread_id: string;
  run_id: string | null;
  provider: string;
  child_thread_id: string | null;
  origin: string;
  status: string;
  updated_at: string;
  payload_json: string;
};
const SUBAGENT_COLS =
  "subagent_id, thread_id, run_id, provider, child_thread_id, origin, status, updated_at, payload_json";

const toSubagent = (r: SubagentRow): T3Subagent => ({
  id: r.subagent_id,
  threadId: r.thread_id,
  runId: r.run_id,
  provider: r.provider,
  childThreadId: r.child_thread_id,
  origin: r.origin,
  status: r.status,
  updatedAt: r.updated_at,
  payload: parse(r.payload_json),
});

/** Read-only access to a T3 snapshot. Only projection tables are read (the event log is a window, plan §7.10). */
export class T3Source {
  constructor(readonly db: Database) {}

  projects(): T3Project[] {
    return this.db
      .query<
        {
          project_id: string;
          title: string;
          workspace_root: string;
          created_at: string;
          updated_at: string;
          archived_at: string | null;
        },
        []
      >(
        "SELECT project_id, title, workspace_root, created_at, updated_at, archived_at FROM projection_projects WHERE deleted_at IS NULL ORDER BY created_at, project_id",
      )
      .all()
      .map((r) => ({
        id: r.project_id,
        title: r.title,
        workspaceRoot: r.workspace_root,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        archivedAt: r.archived_at,
      }));
  }

  threadIds(): string[] {
    return this.db
      .query<{ thread_id: string }, []>(
        "SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL ORDER BY created_at, thread_id",
      )
      .all()
      .map((r) => r.thread_id);
  }

  deletedThreadCount(): number {
    return (
      this.db
        .query<{ n: number }, []>(
          "SELECT COUNT(*) AS n FROM orchestration_v2_projection_threads WHERE deleted_at IS NOT NULL",
        )
        .get()?.n ?? 0
    );
  }

  /**
   * Change marker for one thread: a SHA-256 digest of every column of every row the mapper reads for
   * it (the thread row, its project, turn items, messages, runs, subagents in and pointing at it,
   * provider threads and the provider sessions they join), in a fixed order. Any mutation of an
   * imported field changes it, including edits to an older row that leave counts and the latest
   * timestamp alone. Unchanged digest = nothing to import; per-item body hashes still decide what a
   * changed thread appends. The digest never stores titles or paths.
   */
  signature(threadId: string): string {
    const queries = [
      "SELECT * FROM orchestration_v2_projection_threads WHERE thread_id = ?1",
      "SELECT p.* FROM projection_projects p JOIN orchestration_v2_projection_threads t ON t.project_id = p.project_id WHERE t.thread_id = ?1",
      "SELECT * FROM orchestration_v2_projection_turn_items WHERE thread_id = ?1 ORDER BY turn_item_id",
      "SELECT * FROM orchestration_v2_projection_messages WHERE thread_id = ?1 ORDER BY message_id",
      "SELECT * FROM orchestration_v2_projection_runs WHERE thread_id = ?1 ORDER BY run_id",
      "SELECT * FROM orchestration_v2_projection_subagents WHERE thread_id = ?1 OR child_thread_id = ?1 ORDER BY subagent_id",
      "SELECT * FROM orchestration_v2_projection_provider_threads WHERE thread_id = ?1 ORDER BY provider_thread_id",
      `SELECT s.* FROM orchestration_v2_projection_provider_sessions s
         JOIN orchestration_v2_projection_provider_threads p ON p.provider_session_id = s.provider_session_id
        WHERE p.thread_id = ?1 ORDER BY s.provider_session_id`,
    ];
    const hasher = new Bun.CryptoHasher("sha256");
    for (const sql of queries) {
      for (const row of this.db.query<unknown[], [string]>(sql).values(threadId)) {
        hasher.update(JSON.stringify(row));
        hasher.update("\n");
      }
      hasher.update("\u0000");
    }
    return hasher.digest("base64url");
  }

  thread(threadId: string): T3Thread | null {
    const r = this.db
      .query<ThreadRow, [string]>(`SELECT ${THREAD_COLS} FROM orchestration_v2_projection_threads WHERE thread_id = ?`)
      .get(threadId);
    if (!r) return null;
    return {
      id: r.thread_id,
      projectId: r.project_id,
      title: r.title,
      provider: r.default_provider,
      runtimeMode: r.runtime_mode,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      archivedAt: r.archived_at,
      activeProviderThreadId: r.active_provider_thread_id,
      payload: parse(r.payload_json),
    };
  }

  bundle(threadId: string): T3ThreadBundle | null {
    const thread = this.thread(threadId);
    if (!thread) return null;
    const items = this.db
      .query<
        {
          turn_item_id: string;
          thread_id: string;
          run_id: string | null;
          provider_thread_id: string | null;
          ordinal: number;
          type: string;
          status: string;
          updated_at: string;
          payload_json: string;
        },
        [string]
      >(
        "SELECT turn_item_id, thread_id, run_id, provider_thread_id, ordinal, type, status, updated_at, payload_json FROM orchestration_v2_projection_turn_items WHERE thread_id = ? ORDER BY ordinal, turn_item_id",
      )
      .all(threadId)
      .map((r) => ({
        id: r.turn_item_id,
        threadId: r.thread_id,
        runId: r.run_id,
        providerThreadId: r.provider_thread_id,
        ordinal: r.ordinal,
        type: r.type,
        status: r.status,
        updatedAt: r.updated_at,
        payload: parse(r.payload_json),
      }));
    const messages = this.db
      .query<
        {
          message_id: string;
          thread_id: string;
          run_id: string | null;
          role: string;
          created_at: string;
          updated_at: string;
          payload_json: string;
        },
        [string]
      >(
        "SELECT message_id, thread_id, run_id, role, created_at, updated_at, payload_json FROM orchestration_v2_projection_messages WHERE thread_id = ? ORDER BY created_at, message_id",
      )
      .all(threadId)
      .map((r) => ({
        id: r.message_id,
        threadId: r.thread_id,
        runId: r.run_id,
        role: r.role,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        payload: parse(r.payload_json),
      }));
    const runs = this.db
      .query<
        {
          run_id: string;
          thread_id: string;
          ordinal: number;
          status: string;
          requested_at: string;
          completed_at: string | null;
          payload_json: string;
        },
        [string]
      >(
        "SELECT run_id, thread_id, ordinal, status, requested_at, completed_at, payload_json FROM orchestration_v2_projection_runs WHERE thread_id = ? ORDER BY ordinal, run_id",
      )
      .all(threadId)
      .map((r) => ({
        id: r.run_id,
        threadId: r.thread_id,
        ordinal: r.ordinal,
        status: r.status,
        requestedAt: r.requested_at,
        completedAt: r.completed_at,
        payload: parse(r.payload_json),
      }));
    const subagents = this.db
      .query<SubagentRow, [string]>(
        `SELECT ${SUBAGENT_COLS} FROM orchestration_v2_projection_subagents WHERE thread_id = ? ORDER BY subagent_id`,
      )
      .all(threadId)
      .map(toSubagent);
    const parentLinks = this.db
      .query<SubagentRow, [string]>(
        `SELECT ${SUBAGENT_COLS} FROM orchestration_v2_projection_subagents WHERE child_thread_id = ? ORDER BY updated_at, subagent_id`,
      )
      .all(threadId)
      .map(toSubagent);
    const providerThreads = this.db
      .query<
        {
          provider_thread_id: string;
          thread_id: string;
          provider: string;
          status: string;
          updated_at: string;
          payload_json: string;
          session_json: string | null;
        },
        [string]
      >(
        `SELECT p.provider_thread_id, p.thread_id, p.provider, p.status, p.updated_at, p.payload_json,
                s.payload_json AS session_json
           FROM orchestration_v2_projection_provider_threads p
           LEFT JOIN orchestration_v2_projection_provider_sessions s ON s.provider_session_id = p.provider_session_id
          WHERE p.thread_id = ? ORDER BY p.updated_at, p.provider_thread_id`,
      )
      .all(threadId)
      .map((r) => {
        const payload = parse(r.payload_json);
        const ref = payload.nativeThreadRef as Json | undefined;
        const nativeId = typeof ref?.nativeId === "string" && ref.nativeId.length > 0 ? ref.nativeId : null;
        const session = r.session_json ? parse(r.session_json) : {};
        return {
          id: r.provider_thread_id,
          threadId: r.thread_id,
          provider: r.provider,
          status: r.status,
          updatedAt: r.updated_at,
          nativeId,
          cwd: typeof session.cwd === "string" ? session.cwd : null,
        };
      });
    return { thread, items, messages, runs, subagents, providerThreads, parentLinks };
  }
}
