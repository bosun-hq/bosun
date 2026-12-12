import type { Database } from "bun:sqlite";
import { ProtocolError } from "@bosun/protocol";

export class MachineLabel {
  constructor(private readonly db: Database, private readonly account: string, private readonly machine: string) {
    db.run(`CREATE TABLE IF NOT EXISTS bosun_machine_label (
      account TEXT NOT NULL, machine TEXT NOT NULL, name TEXT NOT NULL, revision INTEGER NOT NULL,
      PRIMARY KEY (account, machine)
    ) STRICT`);
  }

  read(): { name: string; revision: number } | null {
    return this.db.query<{ name: string; revision: number }, [string, string]>(
      "SELECT name, revision FROM bosun_machine_label WHERE account = ? AND machine = ?",
    ).get(this.account, this.machine);
  }

  rename(name: string, ifRevision: number): void {
    const revision = this.read()?.revision ?? 0;
    if (revision !== ifRevision) throw new ProtocolError("stale_revision", "Machine label has changed");
    if (!Number.isSafeInteger(revision + 1)) throw new ProtocolError("unavailable", "Machine label revision exhausted");
    this.db.query(`INSERT INTO bosun_machine_label VALUES (?, ?, ?, ?)
      ON CONFLICT(account, machine) DO UPDATE SET name = excluded.name, revision = excluded.revision`)
      .run(this.account, this.machine, name, revision + 1);
  }
}

export class RuntimePreferences {
  constructor(private readonly db: Database, private readonly account: string, private readonly machine: string) {
    db.run(`CREATE TABLE IF NOT EXISTS bosun_runtime_preferences (
      account TEXT NOT NULL, machine TEXT NOT NULL, runtime TEXT NOT NULL, enabled INTEGER NOT NULL,
      revision INTEGER NOT NULL, PRIMARY KEY(account, machine, runtime)) STRICT`);
  }

  snapshot() {
    const rows = this.db.query<{runtime: string; enabled: number; revision: number}, [string, string]>(
      "SELECT runtime, enabled, revision FROM bosun_runtime_preferences WHERE account=? AND machine=? ORDER BY runtime"
    ).all(this.account, this.machine);
    return { revision: Math.max(0, ...rows.map(row => row.revision)), disabled: rows.filter(row => !row.enabled).map(row => row.runtime) };
  }

  set(runtime: string, enabled: boolean, revision: number) {
    if (revision !== this.snapshot().revision) throw new ProtocolError("stale_revision", "Runtime preferences have changed");
    this.db.query("INSERT OR REPLACE INTO bosun_runtime_preferences VALUES (?, ?, ?, ?, ?)")
      .run(this.account, this.machine, runtime, Number(enabled), revision + 1);
  }
}
