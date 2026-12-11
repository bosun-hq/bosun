import type { DeviceList } from "@bosun/identity";
import { canTransition, isTerminal, type CommandEnvelope, TASK_STATES, type TaskState } from "@bosun/protocol";
import { CommandError } from "../commands.ts";
import type { DaemonStore } from "../store.ts";
import { TASK_OUTBOX_TABLE } from "../subtasks/reassign-fence.ts";

const READ_STATES = new Set<TaskState>(["accepted", "running", "waiting_approval", "waiting_input", "stalled"]);
const MAILBOX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const TASK_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
type Attempt = { attempt: string; parent: string; target: string; state: TaskState; not_after: number };
type Outbound = Record<string, unknown> & { op: "task_spawn" | "task_send" | "task_cancel" };

function attemptId(body: Record<string, unknown>) {
  const { task, attempt } = body;
  if (typeof task !== "string" || typeof attempt !== "string" || !TASK_ID.test(task) || !TASK_ID.test(attempt) ||
      !attempt.startsWith(task + ".") || attempt.length === task.length + 1) throw new CommandError("invalid");
  return { task, attempt };
}

/** Source-owned grant state and sealed outbound task commands, committed before handoff to the relay. */
export class TaskRefGrants {
  constructor(private readonly store: DaemonStore) {
    store.log.db.run(`
      CREATE TABLE IF NOT EXISTS ref_task_attempts (
        task TEXT PRIMARY KEY, attempt TEXT NOT NULL, parent TEXT NOT NULL,
        target TEXT NOT NULL, state TEXT NOT NULL, not_after INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS ref_task_grants (
        task TEXT NOT NULL, attempt TEXT NOT NULL, source TEXT NOT NULL, ref TEXT NOT NULL,
        PRIMARY KEY (task, attempt, source, ref)
      ) STRICT;
      ${TASK_OUTBOX_TABLE}
    `);
    const columns = store.log.db.query<{ name: string }, []>("PRAGMA table_info(ref_task_attempts)").all();
    if (!columns.some(({ name }) => name === "reason")) {
      store.log.db.run("ALTER TABLE ref_task_attempts ADD COLUMN reason TEXT");
    }
  }

  /**
   * Read-only admission of one outbound command: the grant record it would replace, its expiry against `now`
   * and a free outbox id. `record` applies the same check before writing; returns the outbox expiry.
   */
  admit(parent: string, envelope: CommandEnvelope, body: Outbound, now: number,
    options?: { idempotent?: boolean; replaces?: string }): number {
    const { task, attempt } = attemptId(body);
    const previous = this.attempt(task);
    let expires: number;
    if (body.op === "task_spawn") {
      if (typeof body.notAfter !== "number" || !Number.isSafeInteger(body.notAfter) || body.notAfter <= now) {
        throw new CommandError("invalid");
      }
      // A reassign's dry run names the paused attempt it will cancel in the same transaction that creates it.
      if (previous && (previous.parent !== parent || previous.attempt === attempt || (previous.not_after > now &&
          previous.attempt !== options?.replaces &&
          (READ_STATES.has(previous.state) || ["requested", "not_delivered", "pending_policy", "paused"].includes(previous.state))))) {
        throw new CommandError("busy");
      }
      expires = body.notAfter;
    } else {
      if (!previous || previous.attempt !== attempt || previous.parent !== parent ||
          previous.target !== envelope.to) throw new CommandError("not_found");
      expires = now + MAILBOX_TTL_MS;
      if (body.op === "task_cancel" && previous.state !== "cancelling" &&
          !canTransition(previous.state, "cancelling", { by: "parent" })) throw new CommandError("invalid");
    }
    const existing = this.store.log.db.query<{ task: string; attempt: string }, [string]>(
      "SELECT task, attempt FROM ref_task_outbox WHERE id = ?",
    ).get(envelope.id);
    if (existing && (!options?.idempotent || existing.task !== task || existing.attempt !== attempt)) {
      throw new CommandError(options?.idempotent ? "invalid" : "busy");
    }
    return expires;
  }

  record(
    parent: string, envelope: CommandEnvelope, body: Outbound,
    refs: readonly { thread: string; ref: string }[], now: number,
    options?: { idempotent?: boolean },
  ): void {
    const { task, attempt } = attemptId(body);
    const db = this.store.log.db;
    this.store.atomic(() => {
      const expires = this.admit(parent, envelope, body, now, options);
      if (body.op === "task_spawn") {
        db.query("INSERT OR REPLACE INTO ref_task_attempts (task, attempt, parent, target, state, not_after) VALUES (?, ?, ?, ?, 'requested', ?)")
          .run(task, attempt, parent, envelope.to, expires);
      } else if (body.op === "task_cancel") {
        this.setState(task, "cancelling");
      }
      for (const { thread, ref } of refs) {
        db.query("INSERT OR IGNORE INTO ref_task_grants VALUES (?, ?, ?, ?)").run(task, attempt, thread, ref);
      }
      if (options?.idempotent && db.query("SELECT 1 FROM ref_task_outbox WHERE id = ?").get(envelope.id)) {
        db.query("UPDATE ref_task_outbox SET envelope = ?, not_after = ?, queued = 0 WHERE id = ?")
          .run(JSON.stringify(envelope), expires, envelope.id);
        return;
      }
      db.query("INSERT INTO ref_task_outbox (id, task, attempt, envelope, not_after) VALUES (?, ?, ?, ?, ?)")
        .run(envelope.id, task, attempt, JSON.stringify(envelope), expires);
    });
  }

  acknowledge(target: string, body: Record<string, unknown>): void {
    const { task, attempt } = attemptId(body);
    const entry = this.attempt(task);
    const state = TASK_STATES.find((candidate) => candidate === body.state);
    if (!state || ["requested", "not_delivered", "cancelling"].includes(state)) throw new CommandError("invalid");
    if (!entry || entry.target !== target || entry.attempt !== attempt || entry.state === state) return;
    if (canTransition(entry.state, state, entry.state === "cancelling" ? { by: "parent", terminalAck: true } : {})) this.setState(task, state);
  }

  beginCancel(task: string, attempt: string, parent: string, target: string): void {
    const entry = this.attempt(task);
    if (entry?.attempt === attempt && entry.parent === parent && entry.target === target &&
        canTransition(entry.state, "cancelling", { by: "parent" })) this.setState(task, "cancelling");
  }

  revoke(task: string, attempt: string, target: string): void {
    const entry = this.attempt(task);
    if (entry?.attempt === attempt && entry.target === target && entry.state === "cancelling") this.setState(task, "cancelled");
  }

  /** A given-up attempt's sealed commands are never sent (§8.1b). */
  abandon(task: string, attempt: string): void {
    this.store.atomic(() => {
      this.store.log.db.query("DELETE FROM ref_task_outbox WHERE task = ? AND attempt = ?").run(task, attempt);
    });
  }

  /** Verified device removal terminates the current attempt independently of a target ACK. */
  applyRevocations(list: DeviceList): void {
    const db = this.store.log.db;
    const attempts = db.query<{ task: string; attempt: string; target: string; state: TaskState }, []>(
      "SELECT task, attempt, target, state FROM ref_task_attempts",
    ).all();
    this.store.atomic(() => {
      for (const row of attempts) {
        if (isTerminal(row.state) || list.get(row.target)?.revokedSeq === undefined) continue;
        db.query("UPDATE ref_task_attempts SET state = 'failed', reason = 'target_revoked' WHERE task = ?")
          .run(row.task);
        db.query("DELETE FROM ref_task_outbox WHERE task = ? AND attempt = ?").run(row.task, row.attempt);
        db.query("DELETE FROM ref_task_grants WHERE task = ? AND attempt = ?").run(row.task, row.attempt);
      }
    });
  }

  revokedAttempts(): { task: string; attempt: string; parent: string; target: string }[] {
    return this.store.log.db.query<{ task: string; attempt: string; parent: string; target: string }, []>(
      "SELECT task, attempt, parent, target FROM ref_task_attempts WHERE reason = 'target_revoked'",
    ).all();
  }

  allows(target: string, source: string, ref: string, now: number): boolean {
    return this.store.log.db.query<{ state: TaskState }, [string, string, string, number]>(`
      SELECT a.state FROM ref_task_grants g JOIN ref_task_attempts a ON (a.task, a.attempt) = (g.task, g.attempt)
      WHERE a.target = ? AND g.source = ? AND g.ref = ? AND a.not_after > ?
    `).all(target, source, ref, now).some(({ state }) => READ_STATES.has(state));
  }

  unsent(now: number): { envelope: string; target: string }[] {
    return this.store.log.db.query<{ envelope: string; target: string }, [number]>(
      `SELECT o.envelope, json_extract(o.envelope, '$.to') AS target FROM ref_task_outbox o
       WHERE o.queued = 0 AND o.not_after > ? AND NOT EXISTS (
         SELECT 1 FROM thread_delete_fence f WHERE f.thread IN (
           SELECT a.parent FROM ref_task_attempts a WHERE (a.task, a.attempt) = (o.task, o.attempt)
           UNION SELECT json_extract(p.body, '$.childThread') FROM subtask_parent p WHERE p.attempt = o.attempt
           UNION SELECT g.source FROM ref_task_grants g WHERE (g.task, g.attempt) = (o.task, o.attempt)
         )
       ) ORDER BY o.rowid`,
    ).all(now);
  }

  /** The relay took a sealed command, or its target answered it. An owned write: the table is fenced (§8.8). */
  markQueued(id: string): void {
    this.store.atomic(() => {
      this.store.log.db.query("UPDATE ref_task_outbox SET queued = 1 WHERE id = ?").run(id);
    });
  }

  prune(now: number): void {
    this.store.atomic(() => {
      const db = this.store.log.db;
      db.query("DELETE FROM ref_task_outbox WHERE not_after <= ?").run(now);
      db.query(`DELETE FROM ref_task_grants WHERE NOT EXISTS (
        SELECT 1 FROM ref_task_attempts a WHERE a.task = ref_task_grants.task AND a.attempt = ref_task_grants.attempt AND a.not_after > ?
      )`).run(now);
    });
  }

  private attempt(task: string): Attempt | null {
    return this.store.log.db.query<Attempt, [string]>(
      "SELECT attempt, parent, target, state, not_after FROM ref_task_attempts WHERE task = ?",
    ).get(task);
  }

  private setState(task: string, state: TaskState): void {
    this.store.log.db.query("UPDATE ref_task_attempts SET state = ? WHERE task = ?").run(state, task);
  }
}
