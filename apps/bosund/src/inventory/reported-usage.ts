import type { Database } from "bun:sqlite";
import type { RuntimeQuotaGroup, RuntimeSummary } from "@bosun/identity";
import { runArgv, type Runner } from "../exec.ts";
import type { Env } from "../config.ts";
import { scrubRuntimeLaunchEnv } from "../runtime-launch-env.ts";
import type { RuntimeInventory } from "./types.ts";
import { descriptor, descriptors, isActiveRuntime, type RuntimeDescriptor } from "../runtimes/registry.ts";

type Reading = NonNullable<RuntimeSummary["nativeUsage"]>[number];
type UsageRow = NonNullable<RuntimeSummary["turnUsage"]>[number] & { runtime: string };

type ExtendedUsageCommand = NonNullable<RuntimeDescriptor["usageCommand"]> & {
  readonly env?: (env: Env) => Env;
  readonly timeoutMs?: number;
  parseQuotaGroups?(raw: unknown, at: number): RuntimeQuotaGroup[];
  checkTurned?(raw: unknown): Record<string, unknown> | null;
};

/** 180s manual cooldown gate for Antigravity `/usage` CLI reads. */
export const REPORTED_USAGE_MANUAL_COOLDOWN_MS = 180_000;
const DEFAULT_USAGE_CLI_TIMEOUT_MS = 12_000;

export interface ReportedUsageState {
  readings: Reading[];
  quotaGroups: RuntimeQuotaGroup[];
  lastAttemptAt: number;
  lastError: string | null;
}

export interface ReportedUsageRefreshResult extends Map<string, Reading[]> {
  quotaGroups: Map<string, RuntimeQuotaGroup[]>;
  states: Map<string, ReportedUsageState>;
  refreshed: boolean;
  attempted: boolean;
  cooldown: boolean;
  nextRetryAt: number | null;
}

export interface ReportedUsageRefreshOptions {
  manual?: boolean;
}

function usageCommandOf(runtime: string): ExtendedUsageCommand | undefined {
  return descriptor(runtime)?.usageCommand as ExtendedUsageCommand | undefined;
}

/** The readings of a runtime's documented usage command (its descriptor's `usageCommand`). */
export function cliReadings(runtime: string, raw: unknown, at: number): Reading[] {
  return usageCommandOf(runtime)?.parse(raw, at) ?? [];
}

/** Structured per-model-group quota windows of a runtime's documented usage command. */
export function cliQuotaGroups(runtime: string, raw: unknown, at: number): RuntimeQuotaGroup[] {
  return usageCommandOf(runtime)?.parseQuotaGroups?.(raw, at) ?? [];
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

function parseJsonArray<T>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed as T[] : [];
  } catch {
    return [];
  }
}

export class ReportedUsage {
  constructor(private db: Database, private scope: string, private interval: number) {
    db.run(`CREATE TABLE IF NOT EXISTS runtime_usage_cli (
      scope TEXT NOT NULL,
      runtime TEXT NOT NULL,
      next INTEGER NOT NULL,
      readings TEXT NOT NULL,
      quota_groups TEXT NOT NULL DEFAULT '[]',
      last_manual_at INTEGER NOT NULL DEFAULT 0,
      last_attempt_at INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      PRIMARY KEY(scope, runtime)
    ) STRICT`);
    const columns = new Set(
      db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('runtime_usage_cli')").all().map(c => c.name),
    );
    if (!columns.has("quota_groups")) {
      db.run("ALTER TABLE runtime_usage_cli ADD COLUMN quota_groups TEXT NOT NULL DEFAULT '[]'");
    }
    if (!columns.has("last_manual_at")) {
      db.run("ALTER TABLE runtime_usage_cli ADD COLUMN last_manual_at INTEGER NOT NULL DEFAULT 0");
    }
    if (!columns.has("last_attempt_at")) {
      db.run("ALTER TABLE runtime_usage_cli ADD COLUMN last_attempt_at INTEGER NOT NULL DEFAULT 0");
    }
    if (!columns.has("last_error")) {
      db.run("ALTER TABLE runtime_usage_cli ADD COLUMN last_error TEXT");
    }
    db.run("CREATE INDEX IF NOT EXISTS runtime_usage_items ON items(thread) WHERE kind='usage'");
  }

  turns() {
    const history = historyRuntimes();
    return this.db.query<UsageRow, string[]>(`WITH grouped AS (
      SELECT body->>'$.native.provider' AS runtime, thread, date((body->>'$.ts') / 1000, 'unixepoch', 'localtime') AS day,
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

  state(runtime: string): ReportedUsageState | undefined {
    const cached = this.db.query<{
      readings: string;
      quota_groups: string;
      last_attempt_at: number;
      last_error: string | null;
    }, [string, string]>(
      "SELECT readings, quota_groups, last_attempt_at, last_error FROM runtime_usage_cli WHERE scope=? AND runtime=?",
    ).get(this.scope, runtime);
    if (!cached) return undefined;
    return {
      readings: parseJsonArray<Reading>(cached.readings),
      quotaGroups: parseJsonArray<RuntimeQuotaGroup>(cached.quota_groups),
      lastAttemptAt: cached.last_attempt_at,
      lastError: cached.last_error,
    };
  }

  async refresh(
    rows: RuntimeInventory[],
    disabled: string[],
    env: Env,
    at: number,
    run: Runner = runArgv,
    options?: ReportedUsageRefreshOptions,
  ): Promise<ReportedUsageRefreshResult> {
    const result = Object.assign(new Map<string, Reading[]>(), {
      quotaGroups: new Map<string, RuntimeQuotaGroup[]>(),
      states: new Map<string, ReportedUsageState>(),
      refreshed: false,
      attempted: false,
      cooldown: false,
      nextRetryAt: null as number | null,
    });
    const manual = options?.manual === true;
    await Promise.all(rows.map(async rt => {
      if (!isActiveRuntime(rt.id)) return;
      if (!rt.installed || !rt.path || !rt.health.ok || rt.login !== "logged_in" || disabled.includes(rt.id)) return;
      const command = usageCommandOf(rt.id);
      if (!command) return;
      if (command.minimumVersion && !atLeast(rt.version, command.minimumVersion)) return;
      const admitted = manual
        ? this.db.query(`INSERT INTO runtime_usage_cli (scope, runtime, next, readings, quota_groups, last_manual_at, last_attempt_at, last_error)
            VALUES (?,?,?,'[]','[]',?,?,NULL)
            ON CONFLICT(scope,runtime) DO UPDATE SET
              next=max(runtime_usage_cli.next, excluded.next),
              last_manual_at=excluded.last_manual_at,
              last_attempt_at=excluded.last_attempt_at
            WHERE last_manual_at=0 OR last_manual_at+?<=?`)
            .run(this.scope, rt.id, at + this.interval, at, at, REPORTED_USAGE_MANUAL_COOLDOWN_MS, at)
        : this.db.query(`INSERT INTO runtime_usage_cli (scope, runtime, next, readings, quota_groups, last_manual_at, last_attempt_at, last_error)
            VALUES (?,?,?,'[]','[]',0,?,NULL)
            ON CONFLICT(scope,runtime) DO UPDATE SET
              next=excluded.next,
              last_attempt_at=excluded.last_attempt_at
            WHERE next<=?`)
            .run(this.scope, rt.id, at + this.interval, at, at);
      if (admitted.changes) {
        result.attempted = true;
        const launchEnv = command.env ? command.env(env) : (descriptor(rt.id)?.versionEnv.probe(env) ?? scrubRuntimeLaunchEnv(env));
        const timeoutMs = command.timeoutMs ?? DEFAULT_USAGE_CLI_TIMEOUT_MS;
        let lastError: string | null = null;
        let readings: Reading[] = [];
        let quotaGroups: RuntimeQuotaGroup[] = [];
        try {
          const reply = await run([rt.path, ...command.args], { env: launchEnv, timeoutMs });
          if (reply.timedOut) {
            lastError = "timeout";
          } else if (reply.exitCode !== 0) {
            lastError = `exit_${reply.exitCode ?? "signal"}`;
          } else {
            let parsed: unknown;
            try {
              parsed = JSON.parse(reply.stdout);
            } catch {
              lastError = "invalid_json";
            }
            if (lastError === null) {
              const turned = command.checkTurned?.(parsed);
              if (turned) {
                lastError = "usage_turned";
              } else {
                readings = command.parse(parsed, at);
                quotaGroups = command.parseQuotaGroups ? command.parseQuotaGroups(parsed, at) : [];
                if (readings.length === 0 && quotaGroups.length === 0) {
                  const status = parsed && typeof parsed === "object" && !Array.isArray(parsed)
                    ? (parsed as Record<string, unknown>).status
                    : undefined;
                  lastError = typeof status === "string" && status.trim().toUpperCase() === "ERROR"
                    ? "usage_error"
                    : "empty_response";
                }
              }
            }
          }
        } catch {
          lastError = "exec_error";
        }
        if (lastError === null) {
          this.db.query(
            "UPDATE runtime_usage_cli SET readings=?, quota_groups=?, last_error=NULL WHERE scope=? AND runtime=?",
          ).run(JSON.stringify(readings), JSON.stringify(quotaGroups), this.scope, rt.id);
          result.refreshed = true;
        } else {
          // Never wipe cached good readings/quotaGroups on a transient CLI error.
          this.db.query(
            "UPDATE runtime_usage_cli SET last_error=? WHERE scope=? AND runtime=?",
          ).run(lastError, this.scope, rt.id);
        }
      } else if (manual) {
        const row = this.db.query<{ last_manual_at: number }, [string, string]>(
          "SELECT last_manual_at FROM runtime_usage_cli WHERE scope=? AND runtime=?",
        ).get(this.scope, rt.id);
        if (row && row.last_manual_at > 0) {
          const retryAt = row.last_manual_at + REPORTED_USAGE_MANUAL_COOLDOWN_MS;
          if (retryAt > at) {
            result.cooldown = true;
            if (result.nextRetryAt === null || retryAt < result.nextRetryAt) result.nextRetryAt = retryAt;
          }
        }
      }
      const state = this.state(rt.id);
      if (state) {
        result.set(rt.id, state.readings);
        if (state.quotaGroups.length > 0) result.quotaGroups.set(rt.id, state.quotaGroups);
        result.states.set(rt.id, state);
      }
    }));
    return result;
  }
}
