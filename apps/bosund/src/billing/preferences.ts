import {
  isRuntimeBillingMode, ProtocolError, RUNTIME_BILLING_RUNTIMES, type RuntimeBillingMode,
  type RuntimeBillingPreference, type RuntimeBillingRuntime, type RuntimeBillingSnapshot,
} from "@bosun/protocol";
import type { Database } from "bun:sqlite";
import { lstatSync, type Stats } from "node:fs";
import { privateStateDatabase, type BosunPaths } from "../config.ts";

import { eligibleCredential, resolveBillingBinding, RuntimeBillingUnavailable, type LocalBillingCredential, type PriorBillingSession,
  type RuntimeBillingEvidence, type SessionBillingBinding } from "./dispatch.ts";

export interface RuntimeBillingAdapterState {
  localCredential(): LocalBillingCredential | undefined;
  /** Includes pending acquisition and teardown until the process can no longer accept work. */
  busy(): boolean;
}

/** Look up capable adapters without probing credentials. */
export type RuntimeBillingAdapterLookup = (runtime: RuntimeBillingRuntime) => RuntimeBillingAdapterState | undefined;

function localCredential(runtime: RuntimeBillingRuntime, adapter: RuntimeBillingAdapterState): LocalBillingCredential | undefined {
  try {
    const credential = adapter.localCredential();
    if (eligibleCredential(runtime, credential)) return credential;
  } catch {
    // Local provisioning cannot be verified.
  }
}

export interface RuntimeBillingAdmission {
  mode: RuntimeBillingMode;
  verify(evidence: RuntimeBillingEvidence | undefined, previous: PriorBillingSession | undefined): SessionBillingBinding | undefined;
  trackTeardown(poll: () => void): void;
  release(): void;
}

export class RuntimeBillingPreferences {
  private readonly pin: Pick<Stats, "dev" | "ino"> | undefined;
  private readonly admissions = new Map<RuntimeBillingRuntime, Map<symbol, (() => void) | undefined>>();

  constructor(
    private readonly db: Database,
    private readonly paths: BosunPaths,
    private readonly account: string,
    private readonly machine: string,
    private readonly state: RuntimeBillingAdapterLookup,
  ) {
    try {
      const { dev, ino } = privateStateDatabase(paths);
      const opened = lstatSync(db.filename);
      if (opened.dev !== dev || opened.ino !== ino) return;
      db.run(`CREATE TABLE IF NOT EXISTS bosun_runtime_billing (
        account TEXT NOT NULL,
        machine TEXT NOT NULL,
        runtime TEXT NOT NULL CHECK (runtime IN (${RUNTIME_BILLING_RUNTIMES.map(runtime => `'${runtime}'`).join(", ")})),
        mode TEXT NOT NULL CHECK (mode IN ('subscription', 'api_key')),
        revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
        PRIMARY KEY (account, machine, runtime)
      ) STRICT`);
      this.pin = { dev, ino };
    } catch {
      // Keep other daemon features available when billing storage is unsafe.
    }
  }

  read(runtime: RuntimeBillingRuntime): RuntimeBillingPreference {
    try {
      const stat = privateStateDatabase(this.paths);
      if (!this.pin || stat.dev !== this.pin.dev || stat.ino !== this.pin.ino) throw new Error();
      const parsed = this.db.query<{ mode: unknown; revision: number }, [string, string, string]>(
        "SELECT mode, revision FROM bosun_runtime_billing WHERE account = ? AND machine = ? AND runtime = ?",
      ).get(this.account, this.machine, runtime);
      if (!parsed) return { mode: "subscription", revision: 0 };
      if (isRuntimeBillingMode(parsed.mode) && Number.isSafeInteger(parsed.revision) && parsed.revision > 0) {
        return { mode: parsed.mode, revision: parsed.revision };
      }
    } catch {
      // Report only the closed protocol reason, never database details.
    }
    throw new ProtocolError("unavailable", "Runtime billing preference is unavailable");
  }

  snapshot(): RuntimeBillingSnapshot | undefined {
    const advertised: RuntimeBillingSnapshot = { v: 1 };
    for (const runtime of RUNTIME_BILLING_RUNTIMES) {
      try {
        const adapter = this.state(runtime);
        if (adapter) advertised[runtime] = { ...this.read(runtime), apiKeyAvailable: !!localCredential(runtime, adapter) };
      } catch {
        // The other runtime may still have a valid preference.
      }
    }
    if (advertised.claude || advertised.codex) return advertised;
  }

  /** Reserve the selected mode synchronously before an adapter starts acquiring a native process. */
  admit(runtime: string): RuntimeBillingAdmission | undefined {
    if (!isBillingRuntime(runtime)) return;
    let selected: RuntimeBillingPreference;
    let adapter: RuntimeBillingAdapterState | undefined;
    try {
      selected = this.read(runtime);
      adapter = this.state(runtime);
    } catch {
      throw new RuntimeBillingUnavailable();
    }
    if (!adapter) {
      if (selected.revision !== 0) throw new RuntimeBillingUnavailable();
      return;
    }
    const active = this.admissions.get(runtime) ?? new Map<symbol, (() => void) | undefined>();
    const ticket = Symbol();
    active.set(ticket, undefined);
    this.admissions.set(runtime, active);
    const enrollment = JSON.stringify([this.account, this.machine]);
    return {
      mode: selected.mode,
      verify: (evidence, previous) => {
        if (!active.has(ticket)) return;
        try {
          const preference = this.read(runtime);
          if (preference.revision !== selected.revision || preference.mode !== selected.mode) return;
          const current = this.state(runtime);
          if (current) return resolveBillingBinding(runtime, preference.mode, enrollment, evidence,
            preference.mode === "api_key" ? localCredential(runtime, current) : undefined, previous);
        } catch {
          // Corrupt or changed policy cannot authorize dispatch.
        }
      },
      trackTeardown: poll => { if (active.has(ticket)) active.set(ticket, poll); },
      release: () => { active.delete(ticket); },
    };
  }

  /** Synchronous admission and write within the caller's immediate transaction and command receipt. */
  set(runtime: RuntimeBillingRuntime, mode: RuntimeBillingMode, ifRevision: number): void {
    const current = this.read(runtime);
    if (current.revision !== ifRevision) throw new ProtocolError("stale_revision", "Runtime billing revision changed");
    let adapter: RuntimeBillingAdapterState | undefined;
    try { adapter = this.state(runtime); } catch { /* Capability is unavailable. */ }
    if (!adapter) throw new ProtocolError("unavailable", "Runtime billing is unavailable");
    if (mode === current.mode) return;
    if (mode === "api_key" && !localCredential(runtime, adapter)) {
      throw new ProtocolError("unavailable", "No eligible local credential is available");
    }
    let busy: boolean;
    try { busy = adapter.busy(); }
    catch { throw new ProtocolError("unavailable", "Runtime billing admission is unavailable"); }
    const active = this.admissions.get(runtime);
    // An adapter can disconnect without another operation touching its thread.
    // Release its lease only after teardown has actually completed.
    for (const poll of active?.values() ?? []) poll?.();
    if (busy || active?.size) throw new ProtocolError("busy", "A native adapter is active");
    if (current.revision === Number.MAX_SAFE_INTEGER) {
      throw new ProtocolError("unavailable", "Runtime billing revision exhausted");
    }
    try {
      this.db.run(`
        INSERT INTO bosun_runtime_billing (account, machine, runtime, mode, revision)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (account, machine, runtime) DO UPDATE SET mode = excluded.mode, revision = excluded.revision
      `, [this.account, this.machine, runtime, mode, current.revision + 1]);
    } catch {
      throw new ProtocolError("unavailable", "Runtime billing preference could not be saved");
    }
  }
}

/** A runtime whose billing mode the protocol lets a machine select. */
function isBillingRuntime(runtime: string): runtime is RuntimeBillingRuntime {
  return (RUNTIME_BILLING_RUNTIMES as readonly string[]).includes(runtime);
}
