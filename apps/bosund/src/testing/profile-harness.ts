// A daemon fixture with Claude, Codex and DSH installed and a scriptable native runtime, plus a normalized dump of
// what a flow wrote to the store and sent to the client.
import type { Database } from "bun:sqlite";
import type { AdapterConfig, StartRunInput } from "../adapters/types.ts";
import type { DiscoveryInventory } from "../inventory/discovery.ts";
import type { RuntimeInventory } from "../inventory/types.ts";
import type { AdapterFactory } from "../thread.ts";
import { fixture, type Fixture } from "./e2e.ts";

export class ScriptedNative {
  opens: { runtime: string; config: AdapterConfig; native: string }[] = [];
  starts: { input: StartRunInput; native: string }[] = [];
  steers: string[] = [];
  hold = false;
  /** Runs after each open returns, before the first submission on the new adapter. */
  afterOpen: ((thread: string) => void) | undefined;
  private finish: (() => void)[] = [];

  /** Completes every held run. */
  release(): void {
    for (const done of this.finish.splice(0)) done();
  }

  open: AdapterFactory = async (thread, config) => {
    const runtime = thread.runtime as "claude" | "codex" | "dsh";
    const native = config.resume ?? runtime + "-" + this.opens.length;
    this.opens.push({ runtime, config, native });
    config.sink.nativeThread?.(native);
    let active: string | null = null;
    queueMicrotask(() => this.afterOpen?.(thread.thread));
    return {
      runtime, runtimeGen: config.runtimeGen, nativeThreadId: native,
      steerSemantics: "same_turn", get activeRunId() { return active; },
      activeAccount: async () => "test-account", nativeStateKey: "isolated-test-state",
      confirmsMessage: async () => false,
      startRun: async input => {
        this.starts.push({ input, native });
        const { message, run } = input;
        const ts = config.now!();
        active = run;
        config.sink.record({ kind: "user_message", item: message.item, run, ts, status: "completed",
          data: { text: message.text, from: message.from, origin: message.origin, delivery: input.delivery } });
        config.sink.record({ kind: "run", item: run, run, ts, status: "running", data: { trigger: input.trigger } });
        config.sink.record({ kind: "assistant_message", item: run + "_reply", run, ts, status: "completed",
          data: { text: "Reply to " + message.text } });
        const complete = () => {
          config.sink.record({ kind: "run", item: run, run, ts: config.now!(), status: "completed", data: { trigger: input.trigger } });
          active = null;
        };
        if (this.hold) {
          return { ok: true, done: new Promise(resolve => this.finish.push(() => { complete(); resolve({ run, status: "completed" }); })) };
        }
        complete();
        return { ok: true, done: Promise.resolve({ run, status: "completed" }) };
      },
      async close() { active = null; },
      steer: async (input: { message: { text: string } }) => {
        this.steers.push(input.message.text);
        return { ok: false, code: "stale_run" };
      },
      async interrupt() { return { ok: false, code: "stale_run" }; },
      async resolveApproval() { return { ok: false, code: "unknown_request" }; },
      async answer() { return { ok: false, code: "stale_question" }; },
    } as Awaited<ReturnType<AdapterFactory>>;
  };
}

const row = (id: "claude" | "codex" | "dsh", models: NonNullable<RuntimeInventory["models"]>): RuntimeInventory => ({
  id, name: id, installed: true, path: null, version: null, login: "logged_in", accounts: [],
  health: { ok: true, checkedAt: 0, failure: null }, models,
});

export const RUNTIME_ROWS: RuntimeInventory[] = [
  row("codex", [{ id: "model-one", label: "One", default: true }, { id: "model-two", label: "Two" }]),
  row("claude", [{ id: "other-model", label: "Other", default: true, efforts: ["low"], defaultEffort: "low" }]),
  row("dsh", [{ id: "dsh-model", label: "DSH", default: true }, { id: "dsh-other", label: "DSH other" }]),
];

export interface ProfileHarness {
  fx: Fixture;
  native: ScriptedNative;
  start(extra?: Record<string, unknown>): ReturnType<Fixture["bosund"]>;
}

export async function profileHarness(options: { signedRelay?: boolean } = {}): Promise<ProfileHarness> {
  const fx = await fixture(options);
  const native = new ScriptedNative();
  const inventory: DiscoveryInventory = {
    refreshRuntimes: async () => RUNTIME_ROWS, inventory: () => RUNTIME_ROWS, rateLimits: () => [],
    quotaSink: () => () => {}, accountFor: () => "test-account",
  };
  const start = (extra: Record<string, unknown> = {}) =>
    fx.bosund({ openAdapter: native.open, discovery: { name: "Fixture", inventory }, ...extra } as Parameters<Fixture["bosund"]>[0]);
  return { fx, native, start };
}

/**
 * A stable form of `value`: ids, nonces, timestamps and paths are replaced by placeholders numbered in order of first
 * appearance, so two runs of the same flow compare equal.
 */
export function normalized(value: unknown, fixed: Record<string, string> = {}): unknown {
  const names = new Map<string, string>(Object.entries(fixed));
  const counters = new Map<string, number>();
  const name = (raw: string, kind: string) => {
    let found = names.get(raw);
    if (!found) {
      const n = (counters.get(kind) ?? 0) + 1;
      counters.set(kind, n);
      found = `<${kind}${n}>`;
      names.set(raw, found);
    }
    return found;
  };
  const TIME = /^(ts|at|hlc|notAfter|nextAttempt)$|At$|_at$/;
  const walk = (v: unknown, key?: string): unknown => {
    if (typeof v === "number" && key && TIME.test(key)) return "<time>";
    if (typeof v === "string") {
      if (names.has(v)) return names.get(v);
      let s = v;
      for (const [raw, label] of names) if (raw.length > 8 && s.includes(raw)) s = s.split(raw).join(label);
      if (key && TIME.test(key)) return "<time>";
      // Random SHA-256 digests can begin with "q_" or another generated ID prefix.
      // Give known digest fields precedence, preserving distinct values and references.
      if (key === "hash" && /^[A-Za-z0-9_-]{43}$/.test(s)) return name(s, "opaque");
      const id = /^(itm|run|thr|req|cmd|q|msg|evt|ses|tsk|att)_[A-Za-z0-9_-]{6,}$/.exec(s);
      if (id) return name(s, id[1]!);
      if (/^[A-Za-z0-9_-]{20,}$/.test(s) && !/^[a-z_]+$/.test(s)) return name(s, "opaque");
      return s;
    }
    if (Array.isArray(v)) return v.map(entry => walk(entry));
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.keys(v).sort().map(k => [k, walk((v as Record<string, unknown>)[k], k)]));
    }
    return v;
  };
  return walk(value);
}

/** The schema (tables, columns, indexes, triggers) and `user_version` of a state database. */
export function schemaShape(db: Database): { version: number; objects: string[] } {
  const objects = db.query<{ type: string; name: string; sql: string | null }, []>(
    "SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all()
    .map(o => `${o.type} ${o.name}: ${(o.sql ?? "").replace(/\s+/g, " ")}`);
  const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
  return { version, objects };
}

/** Every stored row of the given tables, sorted, for comparing persisted state. */
export function tableRows(db: Database, tables: readonly string[]): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const table of tables) {
    const exists = db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table);
    if (!exists) continue;
    const rows = db.query<Record<string, unknown>, []>(`SELECT * FROM ${table}`).all().map(r => Object.fromEntries(
      Object.entries(r).map(([k, v]) => [k, v instanceof Uint8Array ? `<bytes:${v.length}>` : typeof v === "string" && /^[[{]/.test(v) ? safeJson(v) : v])));
    out[table] = rows;
  }
  return out;
}

function safeJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return text; }
}
