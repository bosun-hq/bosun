// The writer's quarantine of one managed ACP runtime's versions (protocol §10.5). A breach of a grant stops the exact
// reported version for every thread this writer runs, at once and in memory, before anything is written: every open adapter of
// that version stops granting and ends its turn, the profile leaves the inventory, and only then is the record saved.
// The records live in this writer's data directory, one file per runtime, so the runtime is implicit in each record and
// another Bosun writer on the same machine with its own data directory is not affected. A record applies only while the CLI reports that version: the stop lasts until the CLI
// reports another version, or a Bosun release that lists the record as superseded.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { VERSION_GRAMMAR, type QuarantineClear } from "./versions.ts";

export interface QuarantineRecord {
  version: string;
  /** The writer's mediation revision when the breach was observed. */
  revision: number;
  /** The tool's name and kind; never its input. */
  shape: { name: string; kind: string };
  at: number;
}

export type QuarantineState = "clear" | "quarantined" | "quarantine_unsaved";

/** How often a failed save is retried while the daemon runs. */
export const QUARANTINE_RETRY_MS = 30_000;

const NAME = /^[A-Za-z0-9_.:<>-]{1,64}$/;

function readRecord(value: unknown): QuarantineRecord | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return;
  const { version, revision, shape, at } = value as Record<string, unknown>;
  const fields = shape as Record<string, unknown> | null | undefined;
  if (typeof version !== "string" || !VERSION_GRAMMAR.test(version) || !Number.isSafeInteger(revision) || (revision as number) < 0 ||
      !fields || typeof fields.name !== "string" || !NAME.test(fields.name) || typeof fields.kind !== "string" ||
      !NAME.test(fields.kind) || !Number.isSafeInteger(at)) return;
  return { version, revision: revision as number, shape: { name: fields.name, kind: fields.kind }, at: at as number };
}

export class ManagedAcpQuarantine {
  private records: QuarantineRecord[] = [];
  /** Versions stopped in this process whose record is not yet saved. */
  private readonly unsaved = new Set<string>();
  /** The saved file exists but cannot be read: every version is treated as quarantined. */
  private unreadable = false;
  private retry: ReturnType<typeof setInterval> | undefined;
  private readonly listeners = new Set<(version: string) => void>();

  constructor(private readonly options: {
    /** Null keeps records in memory only (tests). */
    file: string | null;
    /** Records a writer release supersedes. */
    clears: readonly QuarantineClear[];
    /** The writer's mediation revision, kept in each new record. */
    revision: number;
    /** Prefix of the daemon log line of a failed save. */
    logPrefix: string;
    now: () => number;
    /** Runs after every adapter has been stopped and before the save: the inventory withdraws the profile. */
    stopped?: () => void;
    /** Writes the file; replaced in tests to fail persistence. */
    write?: (file: string, text: string) => void;
    log?: (line: string) => void;
  }) {
    this.refresh();
  }

  /**
   * Reads the saved records again and adds every one this process does not hold; a record is never dropped. The
   * daemon holds an exclusive lock on its data directory (`.daemon.lock`), so saves by Bosun writers are serialised and
   * each merges with what is on disk. A change made to the file outside Bosun while a save runs can be lost.
   */
  refresh(): void {
    const saved = this.read();
    if (saved === "unreadable") {
      // A record that cannot be read may have been a quarantine: keep every version stopped.
      this.unreadable = true;
      return;
    }
    // A file that reads and validates again is what the writer goes by: the unreadable state ends.
    this.unreadable = false;
    this.records = merge(saved, this.records);
  }

  private read(): QuarantineRecord[] | "unreadable" {
    const file = this.options.file;
    if (!file) return [];
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : "unreadable";
    }
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!Array.isArray(parsed)) return "unreadable";
      const records = parsed.map(readRecord);
      return records.some(record => !record) ? "unreadable" : records as QuarantineRecord[];
    } catch {
      return "unreadable";
    }
  }

  /** Called synchronously, before the record is saved, when a version is quarantined. */
  onQuarantine(listener: (version: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Whether `version` may run: clear, quarantined, or quarantined in this process without a saved record. */
  state(version: string): QuarantineState {
    if (this.unsaved.has(version)) return "quarantine_unsaved";
    if (this.unreadable) return "quarantined";
    const cleared = (record: QuarantineRecord) =>
      this.options.clears.some(clear => clear.version === record.version && record.revision <= clear.revision);
    return this.records.some(record => record.version === version && !cleared(record)) ? "quarantined" : "clear";
  }

  /**
   * Quarantine `version`. The in-memory stop and every listener run first; the save follows. If the save fails the
   * version stays stopped for this process, the save is retried every 30 s and at shutdown, and a restart before a
   * successful save loses the quarantine.
   */
  quarantine(version: string, shape: QuarantineRecord["shape"]): void {
    const revision = this.options.revision;
    this.records = [...this.records.filter(record => !(record.version === version && record.revision === revision)),
      { version, revision, shape, at: this.options.now() }];
    this.unsaved.add(version);
    for (const listener of [...this.listeners]) {
      try { listener(version); } catch { /* Every listener runs. */ }
    }
    try { this.options.stopped?.(); } catch { /* The save still follows. */ }
    this.save();
  }

  /** Retries an unsaved record; at shutdown this is the last attempt. */
  flush(): boolean {
    return this.save();
  }

  close(): void {
    this.flush();
    clearInterval(this.retry);
    this.retry = undefined;
  }

  private save(): boolean {
    if (this.unsaved.size === 0) return true;
    const file = this.options.file;
    if (!file) {
      this.unsaved.clear();
      return true;
    }
    try {
      // Read, merge, write: a record already in the file stays even when this process never loaded it.
      const saved = this.read();
      if (saved === "unreadable") {
        // Never overwrite a file that cannot be read: it stops every version until it is repaired.
        this.unreadable = true;
        throw new Error("unreadable quarantine records");
      }
      this.unreadable = false;
      this.records = merge(saved, this.records);
      (this.options.write ?? writeDurably)(file, `${JSON.stringify(this.records)}\n`);
      this.unsaved.clear();
      clearInterval(this.retry);
      this.retry = undefined;
      return true;
    } catch {
      this.options.log?.(`${this.options.logPrefix} quarantine record save failed`);
      if (!this.retry) {
        this.retry = setInterval(() => { this.save(); }, QUARANTINE_RETRY_MS);
        this.retry.unref?.();
      }
      return false;
    }
  }
}

/** Every record of `saved`, then each of `held` that is not already there (same version, revision and shape). */
function merge(saved: readonly QuarantineRecord[], held: readonly QuarantineRecord[]): QuarantineRecord[] {
  const key = (record: QuarantineRecord) => `${record.version}\0${record.revision}`;
  const keys = new Set(saved.map(key));
  return [...saved, ...held.filter(record => !keys.has(key(record)))];
}

/** Replace `file` with `text`, mode 0600, and fsync before the rename. */
function writeDurably(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const staging = `${file}.${crypto.randomUUID()}.tmp`;
  const fd = openSync(staging, "wx", 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    rmSync(staging, { force: true });
    throw error;
  }
  closeSync(fd);
  try {
    renameSync(staging, file);
  } catch (error) {
    rmSync(staging, { force: true });
    throw error;
  }
  try {
    const directory = openSync(dirname(file), "r");
    try { fsyncSync(directory); } finally { closeSync(directory); }
  } catch { /* Directory sync is best effort where the platform refuses it. */ }
}
