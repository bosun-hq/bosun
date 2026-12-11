// The saved per-machine setting of the update checks (protocol §5.16), with the generation that fences late responses.
import { ProtocolError } from "@bosun/protocol";
import type { Database } from "bun:sqlite";
import { lstatSync, type Stats } from "node:fs"; // Bun does not expose a file's device and inode.
import { privateStateDatabase, type BosunPaths } from "../config.ts";

export interface UpdateSettingState {
  enabled: boolean;
  revision: number;
  generation: number;
}

const unavailable = () => new ProtocolError("unavailable", "Runtime update check setting is unavailable");

export class RuntimeUpdateSetting {
  private readonly pin: Pick<Stats, "dev" | "ino"> | undefined;

  constructor(
    private readonly db: Database,
    private readonly paths: BosunPaths,
    private readonly account: string,
    private readonly machine: string,
  ) {
    try {
      const { dev, ino } = privateStateDatabase(paths);
      const opened = lstatSync(db.filename);
      if (opened.dev !== dev || opened.ino !== ino) return;
      db.run(`CREATE TABLE IF NOT EXISTS bosun_runtime_update_checks (
        account TEXT NOT NULL,
        machine TEXT NOT NULL,
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
        generation INTEGER NOT NULL,
        PRIMARY KEY (account, machine)
      ) STRICT`);
      this.pin = { dev, ino };
    } catch {
      // Keep other daemon features available when the state database is unsafe.
    }
  }

  /** A verified absence is off at revision 0. Anything unreadable throws. */
  read(): UpdateSettingState {
    try {
      const stat = privateStateDatabase(this.paths);
      if (!this.pin || stat.dev !== this.pin.dev || stat.ino !== this.pin.ino) throw new Error();
      const row = this.db.query<{ enabled: number; revision: number; generation: number }, [string, string]>(
        "SELECT enabled, revision, generation FROM bosun_runtime_update_checks WHERE account = ? AND machine = ?",
      ).get(this.account, this.machine);
      if (!row) return { enabled: false, revision: 0, generation: 0 };
      if ((row.enabled === 0 || row.enabled === 1) && Number.isSafeInteger(row.revision) && row.revision > 0 &&
          Number.isSafeInteger(row.generation) && row.generation >= 0) {
        return { enabled: row.enabled === 1, revision: row.revision, generation: row.generation };
      }
    } catch {
      // Report only the closed protocol reason, never database details.
    }
    throw unavailable();
  }

  /** Within the caller's transaction. Returns whether the value changed; the same value keeps the revision. */
  set(enabled: boolean, ifRevision: number): boolean {
    const current = this.read();
    if (current.revision !== ifRevision) throw new ProtocolError("stale_revision", "Runtime update check revision changed");
    if (enabled === current.enabled) return false;
    if (current.revision === Number.MAX_SAFE_INTEGER) throw unavailable();
    try {
      this.db.run(`
        INSERT INTO bosun_runtime_update_checks (account, machine, enabled, revision, generation) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (account, machine) DO UPDATE
          SET enabled = excluded.enabled, revision = excluded.revision, generation = excluded.generation
      `, [this.account, this.machine, Number(enabled), current.revision + 1, current.generation + 1]);
    } catch {
      throw unavailable();
    }
    return true;
  }

  /** Startup with checks not effective: a new generation, without changing the stored value. */
  fence(): void {
    this.db.run("UPDATE bosun_runtime_update_checks SET generation = generation + 1 WHERE account = ? AND machine = ?",
      [this.account, this.machine]);
  }
}
