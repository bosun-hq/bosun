// Pending native-history continuations and the directories they will run in (protocol §5.2 "Native history
// continuation"). A pin holds the identities of the destination directory and everything above it, so that no
// worktree is attached around a continuation that has not committed yet.
import { ProtocolError } from "@bosun/protocol";
import type { DaemonStore } from "../store.ts";
import type { DirectoryIdentity } from "../terminal/cwd.ts";
import { attachSeq } from "./attachments.ts";
import { ancestorChain, chainContains, readLinkedIdentity, type AncestorChain, type ChainEntry } from "./linked-identity.ts";

export class ContinuationPins {
  /** Continuations this process is admitting, with their pre-check. A restart starts with none. */
  private readonly inFlight = new Map<string, { chain: AncestorChain; seq: number }>();
  /** Replaceable by tests that need a bound reached or an ancestor unreadable. */
  readChain: (path: string) => AncestorChain = ancestorChain;

  constructor(private readonly store: DaemonStore) {}

  /**
   * Before the native session is forked or its context prepared: refuse a directory inside an attached worktree, and
   * pin the directory. Disposing, however the request ends, removes a pin that no longer stands for anything.
   */
  hold(thread: string, cwd: string): Disposable {
    const chain = this.readChain(cwd);
    const seq = this.store.atomic(() => {
      const seq = attachSeq(this.store.log.db);
      this.requireClear(chain);
      this.store.log.db.query("INSERT OR REPLACE INTO continuation_pins VALUES (?, ?, ?)")
        .run(thread, JSON.stringify(chain.ancestors), chain.complete ? 1 : 0);
      return seq;
    });
    this.inFlight.set(thread, { chain, seq });
    return {
      [Symbol.dispose]: () => {
        this.inFlight.delete(thread);
        this.store.atomic(() => { if (!this.isLive(thread)) this.remove(thread); });
      },
    };
  }

  /** Inside the transaction that writes the destination: check again if any attachment changed since the pre-check. */
  confirm(thread: string): void {
    const held = this.inFlight.get(thread);
    if (!held) throw new ProtocolError("unavailable", "continuation has no pre-check");
    if (attachSeq(this.store.log.db) !== held.seq) this.requireClear(held.chain);
  }

  /** Inside the transaction that commits the destination or rejects its preparation. */
  remove(thread: string): void {
    this.store.log.db.query("DELETE FROM continuation_pins WHERE thread = ?").run(thread);
  }

  /** The directories of the continuations that can still commit. */
  live(): AncestorChain[] {
    return this.store.log.db.query<{ thread: string; ancestors: string; complete: number }, []>(
      "SELECT thread, ancestors, complete FROM continuation_pins",
    ).all().filter(row => this.isLive(row.thread)).map(row => readChain(row.ancestors, row.complete === 1));
  }

  /** At startup, before any command: drop every pin whose continuation committed, was rejected or never prepared. */
  reconcile(): void {
    this.store.atomic(() => {
      const threads = this.store.log.db.query<{ thread: string }, []>("SELECT thread FROM continuation_pins").all();
      for (const { thread } of threads) if (!this.isLive(thread)) this.remove(thread);
    });
  }

  private isLive(thread: string): boolean {
    if (this.store.thread(thread)) return false;
    const prepared = this.store.preparedThread(thread);
    return !!prepared && !prepared.rejected || this.inFlight.has(thread);
  }

  /**
   * A directory is refused when it lies in an attached worktree, of any project, or when that cannot be decided while
   * some worktree is attached. A worktree found missing no longer counts.
   */
  private requireClear(chain: AncestorChain): void {
    const db = this.store.log.db;
    const sameInode = db.query<DirectoryIdentity, [string]>(`SELECT root_dev AS device, root_ino AS inode,
      root_birth AS birthtimeNs FROM workspace_attachments WHERE root_ino = ? AND state <> 'missing'`);
    if (chain.ancestors.some(([, inode]) => sameInode.all(inode).some(root => chainContains(chain.ancestors, root))) ||
        !chain.complete && db.query("SELECT 1 FROM workspace_attachments WHERE state <> 'missing' LIMIT 1").get()) {
      throw new ProtocolError("unavailable", "unavailable");
    }
  }
}

/** A stored chain; one that does not read back in full is incomplete. */
function readChain(text: string, complete: boolean): AncestorChain {
  const ancestors: ChainEntry[] = [];
  const stored: unknown = JSON.parse(text);
  for (const entry of Array.isArray(stored) ? stored : []) {
    const [device, inode, birthtimeNs] = Array.isArray(entry) ? entry as unknown[] : [];
    const identity = readLinkedIdentity({ device, inode, birthtimeNs }, { birthless: true });
    if (identity) ancestors.push([identity.device, identity.inode, identity.birthtimeNs]);
    else complete = false;
  }
  return { ancestors, complete: complete && Array.isArray(stored) };
}
