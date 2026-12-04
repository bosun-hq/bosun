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
