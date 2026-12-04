import { ProtocolError, type TerminalPolicyMode, type TerminalPolicyPreference } from "@bosun/protocol";
import type { Database } from "bun:sqlite";

export class TerminalPreferenceStore {
  constructor(
    private readonly db: Database,
    private readonly account: string,
    private readonly machine: string,
  ) {
    db.run(`CREATE TABLE IF NOT EXISTS bosun_terminal_preference (
      account TEXT NOT NULL,
      machine TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('account', 'disabled')),
      revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
      PRIMARY KEY (account, machine)
    ) STRICT`);
  }

  read(): TerminalPolicyPreference {
    return this.db.query<TerminalPolicyPreference, [string, string]>(
      "SELECT mode, revision FROM bosun_terminal_preference WHERE account = ? AND machine = ?",
    ).get(this.account, this.machine) ?? { mode: "account", revision: 0 };
  }

  /** The caller holds an immediate transaction that also commits the command disposition. */
  set(mode: TerminalPolicyMode, ifRevision: number): void {
    const { revision } = this.read();
    if (revision !== ifRevision) throw new ProtocolError("stale_revision", "Terminal preference revision changed");
    if (revision === Number.MAX_SAFE_INTEGER) throw new ProtocolError("unavailable", "Terminal preference revision exhausted");
    this.db.run(`
      INSERT INTO bosun_terminal_preference (account, machine, mode, revision) VALUES (?, ?, ?, ?)
      ON CONFLICT (account, machine) DO UPDATE SET mode = excluded.mode, revision = excluded.revision
    `, [this.account, this.machine, mode, revision + 1]);
  }
}
