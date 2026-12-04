import { canonicalBytes } from "@bosun/crypto";
import { parseRecordBody, type RecordBody } from "@bosun/protocol";
import type { Env } from "../config.ts";
import type { ProjectRegistry } from "../projects.ts";
import type { DaemonStore } from "../store.ts";
import { isImportSuppressed } from "../eventlog.ts";
import { T3PublicationQueue } from "../t3/publication.ts";
import { nativeHistoryScope, readNativeHistory, type NativeHistoryDiagnostic, type NativeHistorySession } from "./index.ts";
import { isPickedHistoryPath, isScratchHistoryPath, pickedHistoryHeader, resolveNativeHistoryGroup, type NativeHistoryGroupingInputs } from "./project.ts";
import type { NativeImportAccountKey } from "./nonce.ts";

const MAX_INDICES_PER_SCAN = 1_000;
const MAX_IMPORT_RECORDS = 10_000;
const REGROUP_BATCH = 16;
const decoder = new TextDecoder();

function ungroupedImportCwd(header: RecordBody | undefined, machine: string): string | undefined {
  if (header?.item !== "itm_thread" || header.kind !== "thread" || header.status !== "completed" ||
      header.data.machine !== machine || header.data.readOnly !== true || header.data.project !== null) return;
  const { group, cwd } = header.data;
  if (typeof group === "object" && group && "kind" in group && group.kind === "none" && typeof cwd === "string") return cwd;
}

export function nativeHistoryStagedId(scope: string, session: Pick<NativeHistorySession, "source" | "sessionId">): string {
  const hash = new Bun.CryptoHasher("sha256")
    .update(canonicalBytes([session.source, session.sessionId])).digest("hex");
  return scope + hash;
}

function threadHeader(
  session: NativeHistorySession, machine: string, projects: ReturnType<NonNullable<ProjectRegistry["list"]>>,
  grouping: NativeHistoryGroupingInputs,
): RecordBody {
  const { cwd, project, group } = resolveNativeHistoryGroup(session.cwd, projects, grouping);
  const binding = { provider: session.source, thread: session.sessionId };
  const firstUser = session.messages.find(message => message.role === "user");
  const firstLine = firstUser?.text.split("\n", 1)[0]?.trim();
  const title = firstLine ? [...firstLine].slice(0, 120).join("") :
    session.source === "claude" ? "Claude Code session" : "Codex session";
  return {
    item: "itm_thread",
    kind: "thread",
    ts: session.createdAt,
    status: "completed",
    ...(cwd && { native: binding }),
    data: {
      machine, runtime: session.source, model: session.model, mode: "read_only", title,
      readOnly: true, cwd, archived: false,
      group,
      project: project ? { id: project.id, path: project.path, title: project.name ?? project.id } : null,
      importedFrom: {
        source: session.source, sessionId: session.sessionId,
        createdAt: session.createdAt, updatedAt: session.updatedAt,
      },
      nativeSessions: cwd ? [{ provider: session.source, id: session.sessionId, cwd, active: true }] : [],
    },
  };
}

function messageRecord({ sourceIndex, role, text, ts }: NativeHistorySession["messages"][number]): RecordBody {
  return {
    item: `itm_history_${sourceIndex}`,
    kind: role === "user" ? "user_message" : "assistant_message",
    status: "completed",
    ts,
    data: role === "user" ? { text, origin: "user", delivery: "new", attachments: [] } : { text, phase: "final" },
  };
}

type NativeImportReport = {
  at: number; groups: { project: string | null; sessions: number }[];
  overflow: number; candidateMatched: number; skipped: number; errors: number;
};

export interface NativeHistoryStageReport {
  sessions: number;
  records: number;
  complete: boolean;
  summary?: NativeImportReport;
}

/** Queue only newly observed source indices, atomically with the verified prefix cursor. */
export async function stageNativeHistory(
  store: DaemonStore,
  options: {
    account: string; machine: string; accountKey: NativeImportAccountKey; eligible(): boolean;
    env?: Env; now?: number; projects?: ProjectRegistry;
    grouping?: Omit<NativeHistoryGroupingInputs, "env">;
    regroupOnly?: boolean;
    regroupUnassociated?: boolean;
    openPublishedHeader?(thread: string, nonce: string): RecordBody | undefined;
    onDiagnostic?(code: NativeHistoryDiagnostic): void;
  },
): Promise<NativeHistoryStageReport> {
  const report: NativeHistoryStageReport = { sessions: 0, records: 0, complete: false };
  if (!options.eligible()) return report;
  const { db } = store.log;
  db.run(`CREATE TABLE IF NOT EXISTS native_history_session (
    staged_thread TEXT PRIMARY KEY
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS native_history_cursor (
    staged_thread TEXT PRIMARY KEY, through_index INTEGER NOT NULL, digest TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS native_history_project (
    staged_thread TEXT PRIMARY KEY, project TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS native_history_candidate (
    staged_thread TEXT PRIMARY KEY, candidate TEXT NOT NULL, cwd TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS native_history_report (
    scope TEXT PRIMARY KEY, counts TEXT NOT NULL, at INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID`);
  const scope = nativeHistoryScope(options.account, options.machine);
  const suppressed = (id: string) => isImportSuppressed(db, { account: options.account, writer: options.machine }, id);

  const queue = new T3PublicationQueue(db);
  const claim = db.query("INSERT OR IGNORE INTO native_history_session VALUES (?)");
  const group = db.query("INSERT INTO native_history_project VALUES (?, ?)");
  const candidate = db.query("INSERT INTO native_history_candidate VALUES (?, ?, ?)");
  const cursor = db.query<{ through_index: number; digest: string }, [string]>(
    "SELECT through_index, digest FROM native_history_cursor WHERE staged_thread = ?");
  const saveCursor = db.query("INSERT OR REPLACE INTO native_history_cursor VALUES (?, ?, ?)");
  const staged = db.query<{ through_seq: number }, [string]>(
    "SELECT through_seq FROM t3_publication WHERE staged_thread = ?");
  const projects = options.projects?.list?.() ?? [];
  const pickedRoots = options.projects?.pickedHistoryPaths?.();
  const grouping = { ...options.grouping, ...(options.env && { env: options.env }) };
  const counts = { skipped: 0, errors: 0 };
  const capped = new Set<string>();
  const flagCap = (id: string) => {
    if (capped.has(id)) return;
    capped.add(id);
    counts.errors++;
    options.onDiagnostic?.("record_cap");
  };
  const sessions = options.regroupOnly ? [] : readNativeHistory({ ...options, counts });
  for await (const session of sessions) {
    if (!options.eligible()) return report;
    if (isScratchHistoryPath(session.cwd, grouping.scratchRoot) || isPickedHistoryPath(session.cwd, projects, pickedRoots)) {
      counts.skipped++;
      continue;
    }
    const id = nativeHistoryStagedId(scope, session);
    const inserted = store.durable(() => {
      if (suppressed(id)) return 0;
      const previous = cursor.get(id);
      const existing = staged.get(id);
      const after = previous?.through_index ?? 0;
      if ((existing && !previous) ||
          (previous && (after > session.sourceLength || session.prefixDigest(after) !== previous.digest))) {
        return "prefix_changed" as const;
      }
      const through = Math.min(session.sourceLength, after + MAX_INDICES_PER_SCAN);
      if (through === after) return null;
      const messages = session.messages.filter(message => message.sourceIndex > after && message.sourceIndex <= through);
      const remaining = MAX_IMPORT_RECORDS - (existing?.through_seq ?? 0);
      if (remaining <= 0) return "record_cap" as const;
      const first = !existing && messages.length > 0;
      const bodies: RecordBody[] = [];
      if (first) {
        const header = threadHeader(session, options.machine, projects, grouping);
        if (pickedHistoryHeader(header.data, projects, pickedRoots)) return null;
        const project = header.data.project as { id: string } | null;
        claim.run(id);
        queue.claimNativeThread(id, options.accountKey, session.source, session.sessionId);
        if (project) group.run(id, project.id);
        const location = header.data.group as { kind: string; candidate?: string };
        if (location.kind === "candidate" && location.candidate && typeof header.data.cwd === "string") {
          candidate.run(id, location.candidate, header.data.cwd);
        }
        bodies.push(header);
      }
      const accepted = messages.slice(0, remaining - bodies.length);
      bodies.push(...accepted.map(messageRecord));
      const capped = accepted.length < messages.length;
      const processed = capped ? accepted.at(-1)?.sourceIndex ?? after : through;
      if (bodies.length) queue.request(id, bodies);
      saveCursor.run(id, processed, session.prefixDigest(processed));
      return { first, records: bodies.length, capped };
    });
    if (typeof inserted === "string") {
      if (inserted === "record_cap") flagCap(id);
      else {
        counts.errors++;
        options.onDiagnostic?.(inserted);
      }
    } else if (inserted) {
      if (inserted.first) report.sessions++;
      report.records += inserted.records;
      if (inserted.capped) flagCap(id);
    }
  }
  const forgetCandidate = db.query("DELETE FROM native_history_candidate WHERE staged_thread = ?");
  const moveToProject = (id: string, project: string) => {
    const moved = store.durable(() => {
      if ((staged.get(id)?.through_seq ?? 0) >= MAX_IMPORT_RECORDS) return false;
      queue.request(id, [{
        item: "itm_import_project_changed", kind: "notice", status: "completed", ts: options.now ?? Date.now(),
        data: { code: "import_project_changed", project },
      }]);
      group.run(id, project);
      forgetCandidate.run(id);
      return true;
    });
    if (moved) report.records++;
    else flagCap(id);
  };
  let regroupProjects = options.projects?.list?.() ?? [];
  const pendingCandidates = regroupProjects.length ? db.query<{ staged_thread: string; cwd: string }, [string, string]>(`
    SELECT staged_thread, cwd FROM native_history_candidate WHERE staged_thread >= ? AND staged_thread < ?
  `).all(scope, scope + "g") : [];
  for (const { staged_thread: id, cwd } of pendingCandidates) {
    if (!options.eligible()) return report;
    if (suppressed(id)) continue;
    const { project } = resolveNativeHistoryGroup(cwd, regroupProjects, grouping);
    if (project && project.source !== "picked" && !isPickedHistoryPath(cwd, regroupProjects, pickedRoots)) moveToProject(id, project.id);
  }
  if (options.regroupUnassociated) {
    // Page the session keys before skipping already assigned rows. A page stays bounded
    // even when most of the scope already has a registered project.
    const pendingImports = db.query<{
      staged_thread: string; writer_thread: string | null; nonce: string | null; unassociated: 0 | 1;
    }, [string, string, number]>(`
      SELECT s.staged_thread, p.writer_thread, b.nonce,
        p.staged_thread IS NOT NULL AND c.staged_thread IS NULL AND g.staged_thread IS NULL AS unassociated
      FROM native_history_session AS s
      LEFT JOIN t3_publication AS p USING (staged_thread)
      LEFT JOIN native_history_candidate AS c USING (staged_thread)
      LEFT JOIN native_history_project AS g USING (staged_thread)
      LEFT JOIN native_history_thread_binding AS b USING (staged_thread)
      WHERE s.staged_thread > ? AND s.staged_thread < ?
      ORDER BY s.staged_thread LIMIT ?
    `);
    for (let after = scope; regroupProjects.length;) {
      if (!options.eligible()) return report;
      const batch = pendingImports.all(after, scope + "g", REGROUP_BATCH);
      for (const { staged_thread: id, writer_thread: thread, nonce, unassociated } of batch) {
        if (!options.eligible()) return report;
        if (!unassociated || suppressed(id)) continue;
        let header: RecordBody | undefined;
        try {
          if (thread !== null) {
            if (nonce) header = options.openPublishedHeader?.(thread, nonce);
          } else {
            const first = queue.records(id, 0, 1)[0];
            if (first?.seq === 1) header = parseRecordBody(JSON.parse(decoder.decode(first.payload)));
          }
        } catch {
          // An unreadable header cannot associate this import with a project.
        }
        const cwd = ungroupedImportCwd(header, options.machine);
        if (!cwd) continue;
        const { cwd: resolved, project } = resolveNativeHistoryGroup(cwd, regroupProjects, grouping);
        if (project && project.source !== "picked" && resolved === cwd && !isPickedHistoryPath(cwd, regroupProjects, pickedRoots)) {
          moveToProject(id, project.id);
        }
      }
      if (batch.length < REGROUP_BATCH) break;
      after = batch.at(-1)!.staged_thread;
      await Bun.sleep(0);
      if (!options.eligible()) return report;
      regroupProjects = options.projects?.list?.() ?? [];
    }
  }
  report.complete = options.eligible();
  if (report.complete) {
    const counted = db.query<NativeImportReport["groups"][number], [string, string]>(`
      SELECT p.project, count(*) AS sessions FROM native_history_session AS s
      LEFT JOIN native_history_project AS p USING (staged_thread)
      LEFT JOIN native_history_candidate AS c USING (staged_thread)
      WHERE s.staged_thread >= ? AND s.staged_thread < ?
        AND c.staged_thread IS NULL
      GROUP BY p.project ORDER BY p.project
    `).all(scope, scope + "g");
    const groups = counted.slice(0, 256);
    const overflow = counted.slice(256).reduce((sum, group) => sum + group.sessions, 0);
    const candidateMatched = db.query<{ count: number }, [string, string]>(`
      SELECT count(*) AS count FROM native_history_candidate WHERE staged_thread >= ? AND staged_thread < ?
    `).get(scope, scope + "g")!.count;
    const previous = db.query<{ counts: string; at: number }, [string]>(
      "SELECT counts, at FROM native_history_report WHERE scope = ?").get(scope);
    const lastScan = options.regroupOnly && previous
      ? JSON.parse(previous.counts) as { skipped: number; errors: number }
      : counts;
    const snapshot = { groups, overflow, candidateMatched, skipped: lastScan.skipped, errors: lastScan.errors };
    const summary = JSON.stringify(snapshot);
    const at = previous?.counts === summary ? previous.at : Date.now();
    if (previous?.counts !== summary) {
      db.run("INSERT OR REPLACE INTO native_history_report VALUES (?, ?, ?)", [scope, summary, at]);
    }
    report.summary = { at, ...snapshot };
  }
  return report;
}
