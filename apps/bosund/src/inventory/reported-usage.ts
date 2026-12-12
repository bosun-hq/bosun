import type { Database } from "bun:sqlite";
import type { RuntimeSummary } from "@bosun/identity";
import { runArgv, type Runner } from "../exec.ts";
import type { Env } from "../config.ts";
import { scrubRuntimeLaunchEnv } from "../runtime-launch-env.ts";
import type { RuntimeInventory } from "./types.ts";
import { descriptor, descriptors } from "../runtimes/registry.ts";

type Reading = NonNullable<RuntimeSummary["nativeUsage"]>[number];
type UsageRow = NonNullable<RuntimeSummary["turnUsage"]>[number] & { runtime: string };

/** The readings of a runtime's documented usage command (its descriptor's `usageCommand`). */
export function cliReadings(runtime: string, raw: unknown, at: number): Reading[] {
  return descriptor(runtime)?.usageCommand?.parse(raw, at) ?? [];
}

/** Runtimes whose token usage comes from their own session history rather than Bosun's usage records. */
const historyRuntimes = () => descriptors().filter(d => d.sessionHistoryUsage).map(d => d.id);

/** Whether a reported version (its first x.y.z) is at least `minimum`. */
function atLeast(version: string | null | undefined, minimum: string): boolean {
  const parts = version?.match(/(\d+)\.(\d+)\.(\d+)/)?.slice(1).map(Number);
  const floor = minimum.split(".").map(Number);
  if (!parts) return false;
  for (let i = 0; i < 3; i++) if (parts[i]! !== floor[i]!) return parts[i]! > floor[i]!;
  return true;
}

export class ReportedUsage {
  constructor(private db: Database, private scope: string, private interval: number) {
    db.run(`CREATE TABLE IF NOT EXISTS runtime_usage_cli (
      scope TEXT NOT NULL, runtime TEXT NOT NULL, next INTEGER NOT NULL, readings TEXT NOT NULL,
      PRIMARY KEY(scope, runtime)) STRICT`);
    db.run("CREATE INDEX IF NOT EXISTS runtime_usage_items ON items(thread) WHERE kind='usage'");
  }

  turns() {
    const history = historyRuntimes();
    return this.db.query<UsageRow, string[]>(`WITH grouped AS (
      SELECT body->>'$.native.provider' AS runtime, thread, date((body->>'$.ts') / 1000, 'unixepoch') AS day,
        max(body->>'$.ts') AS at, sum(body->>'$.data.input') AS input, sum(body->>'$.data.output') AS output,
        coalesce(sum(body->>'$.data.cachedInput'), 0) AS cached
      FROM items WHERE kind='usage' AND status='completed' AND body->>'$.native.provider' NOT IN (${history.map(() => "?").join(",") || "''"})
        AND json_type(body,'$.data.input')='integer' AND json_type(body,'$.data.output')='integer'
      GROUP BY runtime, thread, day
    ), ranked AS (
      SELECT *, row_number() OVER (PARTITION BY runtime ORDER BY at DESC, thread) AS position FROM grouped
    ), days AS (
      SELECT runtime, '' AS thread, day, max(at) AS at, sum(input) AS input, sum(output) AS output, sum(cached) AS cached,
        row_number() OVER (PARTITION BY runtime ORDER BY day DESC) AS position FROM grouped GROUP BY runtime, day
    )
    SELECT runtime, thread, day, at, input, output, cached FROM ranked WHERE position<=128
    UNION ALL SELECT runtime, thread, day, at, input, output, cached FROM days WHERE position<=90
    ORDER BY at DESC, thread DESC`).all(...history);
  }

  contexts() {
    return this.db.query<{runtime: string; threadId: string; used: number; size: number; at: number}, []>(
      `WITH readings AS (
        SELECT body->>'$.native.provider' AS runtime, thread AS threadId, body->>'$.data.context.used' AS used,
          body->>'$.data.context.size' AS size, body->>'$.ts' AS at, epoch, seq, item
        FROM items WHERE kind='usage' AND status='completed' AND json_type(body,'$.ts')='integer'
          AND json_type(body,'$.data.context.used')='integer' AND json_type(body,'$.data.context.size')='integer'
      ), latest AS (
        SELECT *, row_number() OVER (PARTITION BY runtime, threadId ORDER BY at DESC, epoch DESC, seq DESC, item DESC) AS n
        FROM readings WHERE used>=0 AND size>0 AND threadId<>''
      ), ranked AS (
        SELECT *, row_number() OVER (PARTITION BY runtime ORDER BY at DESC, threadId) AS position FROM latest WHERE n=1
      )
      SELECT runtime, threadId, used, size, at FROM ranked WHERE position<=128 ORDER BY at DESC, threadId`).all();
  }

  async refresh(rows: RuntimeInventory[], disabled: string[], env: Env, at: number, run: Runner = runArgv) {
    const result = new Map<string, Reading[]>();
    await Promise.all(rows.map(async rt => {
      if (!rt.installed || !rt.path || !rt.health.ok || rt.login !== "logged_in" || disabled.includes(rt.id)) return;
      const command = descriptor(rt.id)?.usageCommand;
      if (!command) return;
      if (command.minimumVersion && !atLeast(rt.version, command.minimumVersion)) return;
      const admitted = this.db.query(`INSERT INTO runtime_usage_cli VALUES (?,?,?,'[]')
        ON CONFLICT(scope,runtime) DO UPDATE SET next=excluded.next WHERE next<=?`).run(this.scope, rt.id, at + this.interval, at);
      if (admitted.changes) {
        const reply = await run([rt.path, ...command.args], {env: scrubRuntimeLaunchEnv(env), timeoutMs: 12_000});
        let readings: Reading[] = [];
        if (reply.exitCode === 0) try { readings = cliReadings(rt.id, JSON.parse(reply.stdout), at); } catch { /* No structured report. */ }
        this.db.query("UPDATE runtime_usage_cli SET readings=? WHERE scope=? AND runtime=?")
          .run(JSON.stringify(readings), this.scope, rt.id);
      }
      const cached = this.db.query<{readings: string},[string,string]>("SELECT readings FROM runtime_usage_cli WHERE scope=? AND runtime=?")
        .get(this.scope, rt.id);
      if (cached) result.set(rt.id, JSON.parse(cached.readings));
    }));
    return result;
  }
}
