import type { Database } from "bun:sqlite";
import type { RuntimeSummary } from "@bosun/identity";
import { runArgv, type Runner } from "../exec.ts";
import type { Env } from "../config.ts";
import { scrubRuntimeLaunchEnv } from "../runtime-launch-env.ts";
import type { RuntimeInventory } from "./types.ts";

type Reading = NonNullable<RuntimeSummary["nativeUsage"]>[number];
type UsageRow = NonNullable<RuntimeSummary["turnUsage"]>[number] & { runtime: string };
const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : {};
const amount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

export function cliReadings(runtime: string, raw: unknown, at: number): Reading[] {
  if (runtime === "opencode") {
    const tokens = object(object(raw).tokens);
    const cache = object(tokens.cache);
    return [["今日输入", tokens.input], ["今日输出", tokens.output], ["今日缓存读取", cache.read], ["今日缓存写入", cache.write]]
      .flatMap(([label, value]) => typeof label === "string" && amount(value) ? [{label, value, unit: "tokens" as const, at}] : []);
  }
  const data = object(object(object(raw).command).data);
  if (!Array.isArray(data.groups)) return [];
  return data.groups.slice(0, 8).flatMap((value, index) => {
    const group = object(value);
    if (!Array.isArray(group.buckets)) return [];
    return group.buckets.slice(0, 8).flatMap((entry, bucketIndex) => {
      const bucket = object(entry);
      const fraction = bucket.remaining_fraction;
      if (!amount(fraction) || fraction > 1) return [];
      const resetAt = typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : NaN;
      const name = (value: unknown, fallback: string) => typeof value === "string" && value.trim() ? value.trim().slice(0, 48) : fallback;
      return [{label: name(group.name, `模型组 ${index + 1}`) + " · " + name(bucket.window, `窗口 ${bucketIndex + 1}`) + " 剩余", value: Math.round(fraction * 100),
        unit: "%" as const, at, ...(Number.isFinite(resetAt) && {resetAt})}];
    });
  });
}

export class ReportedUsage {
  constructor(private db: Database, private scope: string, private interval: number) {
    db.run(`CREATE TABLE IF NOT EXISTS runtime_usage_cli (
      scope TEXT NOT NULL, runtime TEXT NOT NULL, next INTEGER NOT NULL, readings TEXT NOT NULL,
      PRIMARY KEY(scope, runtime)) STRICT`);
    db.run("CREATE INDEX IF NOT EXISTS runtime_usage_items ON items(thread) WHERE kind='usage'");
  }

  turns() {
    return this.db.query<UsageRow, []>(`WITH grouped AS (
      SELECT body->>'$.native.provider' AS runtime, thread, date((body->>'$.ts') / 1000, 'unixepoch') AS day,
        max(body->>'$.ts') AS at, sum(body->>'$.data.input') AS input, sum(body->>'$.data.output') AS output,
        coalesce(sum(body->>'$.data.cachedInput'), 0) AS cached
      FROM items WHERE kind='usage' AND status='completed' AND body->>'$.native.provider' NOT IN ('claude','codex')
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
    ORDER BY at DESC, thread DESC`).all();
  }

  contexts() {
    return this.db.query<{runtime: string; used: number; size: number; at: number}, []>(
      `SELECT body->>'$.native.provider' AS runtime, body->>'$.data.context.used' AS used,
        body->>'$.data.context.size' AS size, max(body->>'$.ts') AS at FROM items
        WHERE kind='usage' AND json_type(body,'$.data.context.used')='integer'
          AND json_type(body,'$.data.context.size')='integer' GROUP BY runtime`).all();
  }

  async refresh(rows: RuntimeInventory[], disabled: string[], env: Env, at: number, run: Runner = runArgv) {
    const result = new Map<string, Reading[]>();
    await Promise.all(rows.map(async rt => {
      if (!rt.installed || !rt.path || !rt.health.ok || rt.login !== "logged_in" || disabled.includes(rt.id)) return;
      if (rt.id !== "agy" && rt.id !== "opencode") return;
      if (rt.id === "agy") {
        const parts = rt.version?.match(/(\d+)\.(\d+)\.(\d+)/);
        if (!parts || Number(parts[1]) < 1 || Number(parts[1]) === 1 &&
            (Number(parts[2]) < 5 || Number(parts[2]) === 5 && Number(parts[3]) < 22)) return;
      }
      const admitted = this.db.query(`INSERT INTO runtime_usage_cli VALUES (?,?,?,'[]')
        ON CONFLICT(scope,runtime) DO UPDATE SET next=excluded.next WHERE next<=?`).run(this.scope, rt.id, at + this.interval, at);
      if (admitted.changes) {
        const args = rt.id === "agy" ? ["usage","--json"] : ["stats","--days","0","--json"];
        const reply = await run([rt.path, ...args], {env: scrubRuntimeLaunchEnv(env), timeoutMs: 12_000});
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
