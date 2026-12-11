import {
  checkThreadDeleteDeadline, parseThreadDeleted, parseThreadDeleteState, signThreadDeleted,
  type ThreadDeleteCommand, type ThreadDeleted, type ThreadDeletionHead, type ThreadDeleteState,
} from "@bosun/identity";
import { b64u, commandDigest } from "@bosun/protocol";
import { CommandError } from "./commands.ts";
import { syncSchemaVersion, THREAD_DELETE_SCHEMA_VERSION } from "./eventlog.ts";
import type { IdentityProvider } from "./identity.ts";
import type { DaemonStore } from "./store.ts";
import { envelopeHash } from "./writer.ts";

export type DeletionDependency = {
  parent: string;
  child: string;
  writer?: string;
  settled: boolean;
  /** A proved unsent or unstarted reservation has no published child. */
  absent?: boolean;
  /** The person gave up on this attempt (§8.1b): its child is not part of the cascade. */
  detached?: boolean;
};

export type FrozenDeletion = {
  thread: string;
  root: string;
  nonce: string;
  head: ThreadDeletionHead;
};

type Candidate = { nonce: string; sources: readonly string[] };
type Admission = {
  graph(): readonly DeletionDependency[];
  inspect(thread: string): Candidate;
  reauthorize(): void;
  recordRetirement?(threads: ReadonlySet<string>): void;
};

type FenceRow = Omit<FrozenDeletion, "head"> & ThreadDeletionHead & { marker: string | null; service_state: number; local_done: number };

/** Walk every attempt, including superseded ones. A refusal must precede all writes. */
export function deletionPlan(root: string, writer: string, edges: readonly DeletionDependency[]): string[] {
  const children = new Map<string, DeletionDependency[]>();
  const parents = new Map<string, DeletionDependency[]>();
  for (const edge of edges) {
    const outgoing = children.get(edge.parent) ?? [];
    outgoing.push(edge);
    children.set(edge.parent, outgoing);
    const incoming = parents.get(edge.child) ?? [];
    incoming.push(edge);
    parents.set(edge.child, incoming);
  }

  const open = new Set<string>();
  const done = new Set<string>();
  const result: string[] = [];
  const stack = [{ thread: root, leave: false }];
  const checkedUpstream = new Set<string>();
  const checkUpstream = (start: string) => {
    const pending = [start];
    while (pending.length) {
      const thread = pending.pop()!;
      if (checkedUpstream.has(thread)) continue;
      checkedUpstream.add(thread);
      for (const edge of parents.get(thread) ?? []) {
        if (!edge.settled || edge.absent) throw new CommandError("busy");
        pending.push(edge.parent);
      }
    }
  };
  let foreign = false;
  while (stack.length) {
    const { thread, leave } = stack.pop()!;
    if (leave) {
      open.delete(thread);
      done.add(thread);
      result.push(thread);
      continue;
    }
    if (done.has(thread)) continue;
    if (open.has(thread)) throw new CommandError("busy");
    checkUpstream(thread);
    open.add(thread);
    stack.push({ thread, leave: true });
    const outgoing = (children.get(thread) ?? []).toSorted((a, b) => a.child < b.child ? 1 : a.child > b.child ? -1 : 0);
    for (const edge of outgoing) {
      if (!edge.settled || !edge.writer) throw new CommandError("busy");
      if (edge.absent || edge.detached) continue;
      foreign ||= edge.writer !== writer;
      stack.push({ thread: edge.child, leave: false });
    }
  }
  if (foreign) throw new CommandError("unavailable");
  return result;
}

/**
 * The durable boundary is synchronous. Async work must have registered its admission before
 * yielding, and admission points must check the persisted fence before they start.
 */
export class ThreadDeletionWriter {
  private readonly preparing = new Set<string>();

  constructor(private readonly store: DaemonStore, private readonly identity: IdentityProvider, private readonly now: () => number) {}

  admit(command: ThreadDeleteCommand, requestDigest: string, admission: Admission, recordRequest: () => void): void {
    const { account, machine } = this.identity;
    this.store.durable(() => {
      admission.reauthorize();
      checkThreadDeleteDeadline(command, this.now());
      const root = command.thread;
      const db = this.store.log.db;
      const existing = db.query<{ account: string; writer: string; root: string }, [string]>(`
        SELECT j.account, j.writer, j.root FROM thread_delete_fence f
        JOIN thread_delete_journal j USING (root) WHERE f.thread = ?
      `).get(root);
      if (existing) {
        if (existing.account !== account || existing.writer !== machine.device) throw new CommandError("not_target");
        if (existing.root !== root && !this.completed(root)) throw new CommandError("busy");
        recordRequest();
        return;
      }

      // Check root routing before the graph can return a dependency refusal.
      const rootCandidate = admission.inspect(root);
      const graph = admission.graph();
      const plan = deletionPlan(root, machine.device, graph);
      const position = new Map(plan.map((thread, ordinal) => [thread, ordinal]));
      // Acquire the exact ID set in stable order under the same IMMEDIATE transaction as the recheck.
      const frozen = plan.toSorted().map(thread => {
        if (this.store.deletionFenced(thread)) throw new CommandError("busy");
        const { nonce, sources } = thread === root ? rootCandidate : admission.inspect(thread);
        const head = this.localHead(thread);
        if (this.identity.threadIdFor(nonce) !== thread || !head) throw new CommandError("unavailable");
        return { thread, nonce, sources, head };
      });
      if (!Bun.deepEquals(plan, deletionPlan(root, machine.device, admission.graph()))) throw new CommandError("busy");

      admission.reauthorize();
      checkThreadDeleteDeadline(command, this.now());
      admission.recordRetirement?.(new Set(plan));
      db.query("INSERT INTO thread_delete_journal (account, writer, root, request_digest) VALUES (?, ?, ?, ?)")
        .run(account, machine.device, root, requestDigest);
      const insert = db.query(`
        INSERT INTO thread_delete_fence (thread, root, ordinal, nonce, epoch, seq, hash) VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      const suppress = db.query("INSERT OR IGNORE INTO thread_delete_source VALUES (?, ?, ?)");
      for (const { thread, nonce, sources, head } of frozen) {
        insert.run(thread, root, position.get(thread)!, nonce, head.epoch, head.seq, head.hash);
        for (const source of sources) {
          suppress.run(account, machine.device, source);
          db.query("INSERT OR IGNORE INTO thread_delete_stage VALUES (?, ?)").run(thread, source);
        }
      }
      for (const edge of graph) {
        if (!edge.absent && (position.has(edge.child) || position.has(edge.parent))) {
          db.query("INSERT OR IGNORE INTO thread_delete_dependency VALUES (?, ?)").run(edge.parent, edge.child);
        }
      }
      recordRequest();
      syncSchemaVersion(db, THREAD_DELETE_SCHEMA_VERSION);
    });
  }

  roots(): string[] {
    return this.store.log.db.query<{ root: string }, [string, string]>(`
      SELECT j.root FROM thread_delete_journal j JOIN thread_delete_fence f ON f.thread = j.root
      WHERE j.account = ? AND j.writer = ? AND (f.local_done = 0 OR f.service_state < 2)
      ORDER BY j.generation
    `).all(this.identity.account, this.identity.machine.device).map(row => row.root);
  }

  completed(thread: string): boolean {
    return !!this.store.log.db.query(
      "SELECT 1 FROM thread_delete_fence WHERE thread = ? AND local_done = 1 AND service_state = 2",
    ).get(thread);
  }

  ownsRetiredThread(thread: string): boolean {
    const row = this.entry(thread);
    return !!row && row.local_done === 1 && row.service_state === 2 &&
      this.identity.threadIdFor(row.nonce) === thread;
  }

  /** Edges to a separately fenced child still block the surviving parent until that child completes. */
  pendingDependencies(): DeletionDependency[] {
    return this.store.log.db.query<{ parent: string; child: string }, [string, string]>(`
      SELECT parent, child FROM thread_delete_dependency d JOIN thread_delete_fence f ON f.thread = d.child
      JOIN thread_delete_journal j USING (root) WHERE j.account = ? AND j.writer = ?
      AND (f.local_done = 0 OR f.service_state < 2)
    `).all(this.identity.account, this.identity.machine.device).map(edge => ({ ...edge, settled: false }));
  }

  rootsWithLocalWork(): string[] {
    return this.roots().filter(root => this.pendingLocals(root).length > 0);
  }

  completedRequests(): { thread: string; sender: string; id: string; digest: string }[] {
    return this.store.log.db.query<{ thread: string; sender: string; id: string; digest: string }, [string, string]>(`
      SELECT p.thread, p.sender, p.id, p.digest FROM command_progress p
      JOIN thread_delete_fence f USING (thread) JOIN thread_delete_journal j USING (root)
      WHERE j.account = ? AND j.writer = ? AND f.service_state = 2 AND f.local_done = 1
      AND json_extract(p.progress, '$.kind') = 'thread_delete' ORDER BY p.started_at
    `).all(this.identity.account, this.identity.machine.device);
  }

  pendingLocals(root: string): string[] {
    return this.store.log.db.query<{ thread: string }, [string, string, string]>(`
      SELECT f.thread FROM thread_delete_fence f JOIN thread_delete_journal j USING (root)
      WHERE j.account = ? AND j.writer = ? AND j.root = ? AND f.service_state > 0 AND f.local_done = 0
      ORDER BY f.ordinal
    `).all(this.identity.account, this.identity.machine.device, root).map(row => row.thread);
  }

  /** Reconstruct the expected digest from the persisted signed frame and accept only an exact receipt. */
  receipt(thread: string, raw: unknown): ThreadDeleteState | undefined {
    const entry = this.entry(thread);
    if (!entry?.marker) return;
    try { return parseThreadDeleteState(raw, { thread, digest: this.digest(entry.marker) }); }
    catch { return; }
  }

  saveReceipt(receipt: ThreadDeleteState): void {
    this.store.durable(() => {
      this.store.log.db.query("UPDATE thread_delete_fence SET service_state = max(service_state, ?) WHERE thread = ?")
        .run(receipt.state === "purged" ? 2 : 1, receipt.thread);
      if (this.completed(receipt.thread)) this.dropDependencies(receipt.thread);
    });
  }

  markLocalDone(thread: string): void {
    this.store.durable(() => {
      this.store.log.db.query("UPDATE thread_delete_fence SET local_done = 1 WHERE thread = ? AND service_state > 0").run(thread);
      if (this.completed(thread)) this.dropDependencies(thread);
    });
  }

  markerStaged(thread: string): boolean {
    return !!this.store.log.db.query("SELECT 1 FROM thread_delete_fence WHERE thread = ? AND marker IS NOT NULL").get(thread);
  }

  /** The transport must send these stored bytes verbatim. */
  submission(thread: string): { text: string; digest: string; installed: boolean; localDone: boolean } | undefined {
    const entry = this.entry(thread);
    if (!entry?.marker) return;
    return { text: entry.marker, digest: this.digest(entry.marker),
      installed: entry.service_state > 0, localDone: entry.local_done === 1 };
  }

  private entry(thread: string): FenceRow | null {
    return this.store.log.db.query<FenceRow, [string, string, string]>(`
      SELECT f.* FROM thread_delete_fence f JOIN thread_delete_journal j USING (root)
      WHERE f.thread = ? AND j.account = ? AND j.writer = ?
    `).get(thread, this.identity.account, this.identity.machine.device);
  }

  private digest(text: string): string {
    return commandDigest(parseThreadDeleted(JSON.parse(text)));
  }

  private dropDependencies(thread: string): void {
    this.store.log.db.query("DELETE FROM thread_delete_dependency WHERE child = ? OR parent = ?").run(thread, thread);
  }

  /** Stage the next incomplete member only after every previous leg reached local and service completion. */
  async prepare(
    root: string,
    close: (thread: string) => Promise<void>,
    relayHead: (entry: FrozenDeletion) => Promise<ThreadDeletionHead | null>,
  ): Promise<ThreadDeleted | undefined> {
    if (this.preparing.has(root)) return;
    this.preparing.add(root);
    try {
      const { account, machine, list } = this.identity;
      const db = this.store.log.db;
      const entries = db.query<FenceRow, [string, string, string]>(`
        SELECT f.* FROM thread_delete_fence f JOIN thread_delete_journal j USING (root)
        WHERE j.account = ? AND j.writer = ? AND j.root = ? AND (f.local_done = 0 OR f.service_state < 2) ORDER BY f.ordinal
      `).all(account, machine.device, root);
      const [entry] = entries;
      if (!entry) return;
      for (const member of entries) await close(member.thread);
      const { thread, nonce, epoch, seq, hash } = entry;
      const head = { epoch, seq, hash };
      if (entry.marker) return parseThreadDeleted(JSON.parse(entry.marker));
      const remote = await relayHead({ root, thread, nonce, head });
      if (!this.sameHead(head, remote)) return;
      return this.store.durable(() => {
        if (!this.sameHead(head, this.localHead(thread))) return;
        const marker = signThreadDeleted(list, machine, thread, nonce, head);
        db.query("UPDATE thread_delete_fence SET marker = ? WHERE thread = ? AND marker IS NULL")
          .run(JSON.stringify(marker), thread);
        return marker;
      });
    } finally {
      this.preparing.delete(root);
    }
  }

  private sameHead(head: ThreadDeletionHead, other: ThreadDeletionHead | null): boolean {
    return !!other && head.epoch === other.epoch && head.seq === other.seq && head.hash === other.hash;
  }

  private localHead(thread: string): ThreadDeletionHead | null {
    const last = this.store.lastEnvelope(thread);
    if (!last || last.author !== this.identity.machine.device || !this.store.envelopeAt(thread, 0, 1)) return null;
    return { epoch: last.epoch, seq: last.seq, hash: b64u(envelopeHash(last)) };
  }
}
