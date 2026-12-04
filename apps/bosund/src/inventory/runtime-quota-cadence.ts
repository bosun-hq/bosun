import type { Database } from "bun:sqlite";

export const QUOTA_INTERVAL_MS = 10 * 60_000;
/** Short initial retries right after startup/pairing before escalating to long backoff. */
export const QUOTA_INITIAL_BACKOFF_MS = [5_000, 15_000, 60_000] as const;
export const QUOTA_LONG_BACKOFF_MS = [20 * 60_000, 40 * 60_000, 60 * 60_000] as const;
export const QUOTA_RETRY_BACKOFF_MS = [...QUOTA_INITIAL_BACKOFF_MS, ...QUOTA_LONG_BACKOFF_MS] as const;
export const MAX_QUOTA_FAILURES = QUOTA_RETRY_BACKOFF_MS.length;
/** Minimum spacing between client-triggered manual quota refreshes per runtime. */
export const QUOTA_MANUAL_REFRESH_COOLDOWN_MS = 15_000;
/** Minimum wait when upstream signals HTTP 429 without an explicit Retry-After header. */
export const QUOTA_RATE_LIMIT_DEFAULT_MS = 60_000;
const MAX_RETRY_AFTER_MS = 24 * 60 * 60_000;
// RFC 9110 §5.6.7 HTTP-date formats (IMF-fixdate, obsolete RFC 850, ANSI C asctime).
const HTTP_DATE_RE = /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s+\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+(?:GMT|UTC)|(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),\s+\d{2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2}\s+\d{2}:\d{2}:\d{2}\s+(?:GMT|UTC)|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})$/i;

export const QUOTA_RUNTIMES = ["claude", "codex"] as const;
export type QuotaRuntime = typeof QUOTA_RUNTIMES[number];
type ScheduleName = QuotaRuntime | "publication" | `publication:${QuotaRuntime}`;

export interface QuotaProbeOutcome {
  ok: boolean;
  rateLimited?: boolean;
  retryAfterMs?: number | null;
}

export type ManualRefreshGate =
  | { allowed: true }
  | { allowed: false; reason: "in_flight" | "rate_limited" | "cooldown"; retryAt: number };

type Schedule = {
  started: number;
  next: number;
  failures: number;
  inFlight: number;
  rateLimitedUntil: number;
  lastManualAt: number;
};

export function quotaRetryDelayMs(failures: number): number {
  const index = Math.max(1, Math.min(MAX_QUOTA_FAILURES, Math.trunc(failures))) - 1;
  return QUOTA_RETRY_BACKOFF_MS[index]!;
}

/** Parse HTTP Retry-After header (delta seconds or HTTP-date) into bounded milliseconds. */
export function parseRetryAfterMs(raw: string | number | null | undefined, now: number): number | null {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) return null;
    return Math.min(MAX_RETRY_AFTER_MS, Math.ceil(raw * 1_000));
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    return Math.min(MAX_RETRY_AFTER_MS, Math.ceil(seconds * 1_000));
  }
  // Reject signed numeric strings ("-5", "+10") and non-HTTP-date garbage that JS Date.parse accepts.
  if (/^[-+]\d/.test(trimmed) || !HTTP_DATE_RE.test(trimmed)) return null;
  const dateMs = Date.parse(trimmed);
  if (!Number.isFinite(dateMs)) return null;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.ceil(dateMs - now)));
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function headerRetryAfter(headers: unknown, now: number): number | null {
  if (!headers) return null;
  if (typeof (headers as { get?: unknown }).get === "function") {
    return parseRetryAfterMs((headers as { get(name: string): string | null }).get("retry-after"), now);
  }
  const rec = recordOf(headers);
  if (!rec) return null;
  for (const [key, value] of Object.entries(rec)) {
    if (key.toLowerCase() === "retry-after" && (typeof value === "string" || typeof value === "number")) {
      return parseRetryAfterMs(value, now);
    }
  }
  return null;
}

/** Extract HTTP 429 and upstream Retry-After wait instructions from errors or structured responses. */
export function extractRateLimitWait(input: unknown, now: number): { rateLimited: boolean; retryAfterMs: number | null } {
  const rec = recordOf(input);
  const detail = recordOf(rec?.detail);
  const data = recordOf(rec?.data) ?? recordOf(detail?.data);
  const response = recordOf(rec?.response) ?? recordOf(detail?.response);
  const status = rec?.status ?? rec?.statusCode ?? detail?.status ?? detail?.statusCode
    ?? data?.status ?? data?.statusCode ?? response?.status ?? response?.statusCode;
  const rawCode = rec?.code ?? detail?.code ?? data?.code;
  const code = typeof rawCode === "string" ? rawCode.toLowerCase()
    : typeof rawCode === "number" ? String(rawCode) : "";
  const message = [
    input instanceof Error ? input.message : undefined,
    typeof rec?.message === "string" ? rec.message : undefined,
    typeof detail?.message === "string" ? detail.message : undefined,
    typeof data?.message === "string" ? data.message : undefined,
    typeof input === "string" ? input : undefined,
  ].filter((part): part is string => !!part).join("\n");

  let retryAfterMs: number | null =
    (typeof rec?.retryAfterMs === "number" && Number.isFinite(rec.retryAfterMs) && rec.retryAfterMs >= 0
      ? Math.min(MAX_RETRY_AFTER_MS, Math.ceil(rec.retryAfterMs)) : null) ??
    parseRetryAfterMs(rec?.retryAfter as string | number | undefined, now) ??
    parseRetryAfterMs(rec?.["retry-after"] as string | number | undefined, now) ??
    parseRetryAfterMs(detail?.retryAfter as string | number | undefined, now) ??
    parseRetryAfterMs(detail?.["retry-after"] as string | number | undefined, now) ??
    parseRetryAfterMs(data?.retryAfter as string | number | undefined, now) ??
    parseRetryAfterMs(data?.["retry-after"] as string | number | undefined, now) ??
    headerRetryAfter(rec?.headers, now) ??
    headerRetryAfter(detail?.headers, now) ??
    headerRetryAfter(data?.headers, now) ??
    headerRetryAfter(response?.headers, now);

  if (retryAfterMs === null && message) {
    const headerMatch = /retry-after\s*[:=]\s*([^\r\n;]+)/i.exec(message);
    if (headerMatch?.[1]) retryAfterMs = parseRetryAfterMs(headerMatch[1], now);
  }

  const rateLimited =
    status === 429 ||
    rec?.rateLimited === true ||
    detail?.rateLimited === true ||
    code === "429" ||
    code === "rate_limit" ||
    code === "rate_limited" ||
    code === "too_many_requests" ||
    /\b429\b|too many requests|rate[ _-]?limit/i.test(message) ||
    retryAfterMs !== null;

  return { rateLimited, retryAfterMs };
}

/** Durable admission holds only per-machine timestamps and counters, never provider results. */
export class RuntimeQuotaCadence {
  constructor(private readonly db: Database, at: number) {
    this.ensureSchema();
    // Treat interrupted in-flight work as one failure using the short-to-long backoff ladder.
    const interrupted = this.db.query<{ name: string; failures: number; rateLimitedUntil: number }, []>(
      "SELECT name, failures, rateLimitedUntil FROM bosun_quota_schedule WHERE inFlight = 1",
    ).all();
    for (const row of interrupted) {
      const failures = Math.min(MAX_QUOTA_FAILURES, row.failures + 1);
      const next = Math.max(row.rateLimitedUntil, at + quotaRetryDelayMs(failures));
      this.db.run(
        "UPDATE bosun_quota_schedule SET inFlight = 0, failures = ?, next = ? WHERE name = ?",
        [failures, next, row.name],
      );
    }
  }

  private ensureSchema(): void {
    const existing = this.db.query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'bosun_quota_schedule'",
    ).get();
    if (!existing) {
      this.createTable("bosun_quota_schedule");
      return;
    }
    if (existing.sql.includes("rateLimitedUntil") && existing.sql.includes("lastManualAt") &&
        existing.sql.includes(`BETWEEN 0 AND ${MAX_QUOTA_FAILURES}`) && existing.sql.includes("publication:claude")) {
      return;
    }
    const hasV2Columns = existing.sql.includes("rateLimitedUntil") && existing.sql.includes("lastManualAt");
    // Migrate legacy schema preserving durable counters and per-runtime publication rows.
    const migrate = this.db.transaction(() => {
      this.createTable("bosun_quota_schedule_v2");
      if (hasV2Columns) {
        this.db.run(`INSERT INTO bosun_quota_schedule_v2 (name, started, next, failures, inFlight, rateLimitedUntil, lastManualAt)
          SELECT name, started, next, min(${MAX_QUOTA_FAILURES}, max(0, failures)), inFlight, rateLimitedUntil, lastManualAt
          FROM bosun_quota_schedule`);
      } else {
        this.db.run(`INSERT INTO bosun_quota_schedule_v2 (name, started, next, failures, inFlight, rateLimitedUntil, lastManualAt)
          SELECT name, started, next, min(${MAX_QUOTA_FAILURES}, max(0, failures)), inFlight, 0, 0
          FROM bosun_quota_schedule`);
      }
      this.db.run("DROP TABLE bosun_quota_schedule");
      this.db.run("ALTER TABLE bosun_quota_schedule_v2 RENAME TO bosun_quota_schedule");
    });
    migrate();
  }

  private createTable(tableName: string): void {
    this.db.run(`CREATE TABLE IF NOT EXISTS ${tableName} (
      name TEXT PRIMARY KEY CHECK(name IN ('claude', 'codex', 'publication', 'publication:claude', 'publication:codex')),
      started INTEGER NOT NULL CHECK(started >= 0),
      next INTEGER NOT NULL CHECK(next >= 0),
      failures INTEGER NOT NULL CHECK(failures BETWEEN 0 AND ${MAX_QUOTA_FAILURES}),
      inFlight INTEGER NOT NULL CHECK(inFlight IN (0, 1)),
      rateLimitedUntil INTEGER NOT NULL DEFAULT 0 CHECK(rateLimitedUntil >= 0),
      lastManualAt INTEGER NOT NULL DEFAULT 0 CHECK(lastManualAt >= 0)
    ) STRICT`);
  }

  private get(name: ScheduleName): Schedule | null {
    return this.db.query<Schedule, [string]>(
      "SELECT started, next, failures, inFlight, rateLimitedUntil, lastManualAt FROM bosun_quota_schedule WHERE name = ?",
    ).get(name);
  }

  private publicationKey(runtime?: QuotaRuntime): ScheduleName {
    return runtime ? `publication:${runtime}` : "publication";
  }

  canManualRefresh(runtime: QuotaRuntime, at: number): ManualRefreshGate {
    const row = this.get(runtime);
    if (!row) return { allowed: true };
    if (row.inFlight) return { allowed: false, reason: "in_flight", retryAt: Math.max(at + 1_000, row.next) };
    if (at < row.rateLimitedUntil) return { allowed: false, reason: "rate_limited", retryAt: row.rateLimitedUntil };
    if (row.lastManualAt > 0 && at < row.lastManualAt + QUOTA_MANUAL_REFRESH_COOLDOWN_MS) {
      return { allowed: false, reason: "cooldown", retryAt: row.lastManualAt + QUOTA_MANUAL_REFRESH_COOLDOWN_MS };
    }
    return { allowed: true };
  }

  startProbe(runtime: QuotaRuntime, at: number, options?: { manual?: boolean }): boolean {
    if (options?.manual) {
      const gate = this.canManualRefresh(runtime, at);
      if (!gate.allowed) return false;
      const row = this.db.query(`INSERT INTO bosun_quota_schedule VALUES (?, ?, ?, 0, 1, 0, ?)
        ON CONFLICT(name) DO UPDATE SET started = excluded.started, next = excluded.next, inFlight = 1, lastManualAt = excluded.lastManualAt
        WHERE inFlight = 0 AND rateLimitedUntil <= excluded.started
          AND (lastManualAt = 0 OR lastManualAt + ? <= excluded.started)`).run(
        runtime, at, at + QUOTA_INTERVAL_MS, at, QUOTA_MANUAL_REFRESH_COOLDOWN_MS,
      );
      return row.changes !== 0;
    }
    const row = this.db.query(`INSERT INTO bosun_quota_schedule VALUES (?, ?, ?, 0, 1, 0, 0)
      ON CONFLICT(name) DO UPDATE SET started = excluded.started, next = excluded.next, inFlight = 1
      WHERE inFlight = 0 AND next <= excluded.started AND rateLimitedUntil <= excluded.started`).run(
      runtime, at, at + QUOTA_INTERVAL_MS,
    );
    return row.changes !== 0;
  }

  finishProbe(runtime: QuotaRuntime, at: number, result: boolean | QuotaProbeOutcome): void {
    const row = this.get(runtime);
    if (!row?.inFlight) return;
    const outcome: QuotaProbeOutcome = typeof result === "boolean" ? { ok: result } : result;
    if (outcome.ok) {
      const next = Math.max(row.next, at + QUOTA_INTERVAL_MS);
      this.db.run(
        "UPDATE bosun_quota_schedule SET next = ?, failures = 0, inFlight = 0, rateLimitedUntil = 0 WHERE name = ?",
        [next, runtime],
      );
      return;
    }
    const failures = Math.min(MAX_QUOTA_FAILURES, row.failures + 1);
    const backoff = quotaRetryDelayMs(failures);
    const explicitWait = outcome.retryAfterMs != null && Number.isFinite(outcome.retryAfterMs) && outcome.retryAfterMs >= 0
      ? Math.min(MAX_RETRY_AFTER_MS, Math.ceil(outcome.retryAfterMs)) : null;
    const isRateLimited = outcome.rateLimited === true || explicitWait !== null;
    const rateLimitedUntil = isRateLimited
      ? Math.max(row.rateLimitedUntil, at + Math.max(backoff, QUOTA_RATE_LIMIT_DEFAULT_MS, explicitWait ?? 0))
      : row.rateLimitedUntil;
    // On normal failure use the short-to-long backoff from `at` rather than keeping the 10m normal interval floor.
    const next = Math.max(at + backoff, rateLimitedUntil);
    this.db.run(
      "UPDATE bosun_quota_schedule SET next = ?, failures = ?, inFlight = 0, rateLimitedUntil = ? WHERE name = ?",
      [next, failures, rateLimitedUntil, runtime],
    );
  }

  /** Next scheduled probe time for a runtime (when in backoff or rate-limited), or null if ready/idle. */
  nextRetryAt(runtime: QuotaRuntime, at: number): number | null {
    const row = this.get(runtime);
    if (!row) return null;
    const target = Math.max(row.next, row.rateLimitedUntil);
    return target > at ? target : null;
  }

  /** Earliest retry time across runtimes that are currently in failure backoff or rate-limited. */
  nextDueAt(at: number): number | null {
    let earliest: number | null = null;
    for (const runtime of QUOTA_RUNTIMES) {
      const row = this.get(runtime);
      if (!row || row.inFlight || (row.failures === 0 && row.rateLimitedUntil <= at)) continue;
      const target = Math.max(row.next, row.rateLimitedUntil);
      if (target > at && (earliest === null || target < earliest)) earliest = target;
    }
    return earliest;
  }

  canPublish(at: number, options?: { manual?: boolean; runtime?: QuotaRuntime; initial?: boolean }): boolean {
    const row = this.get(this.publicationKey(options?.runtime));
    if (!row) return true;
    if (options?.manual) {
      return row.lastManualAt === 0 || at >= row.lastManualAt + QUOTA_MANUAL_REFRESH_COOLDOWN_MS;
    }
    if (options?.initial) return true;
    return at >= row.next;
  }

  startPublication(at: number, options?: { manual?: boolean; runtime?: QuotaRuntime; initial?: boolean }): boolean {
    const key = this.publicationKey(options?.runtime);
    if (options?.manual) {
      const row = this.db.query(`INSERT INTO bosun_quota_schedule VALUES (?, ?, ?, 0, 0, 0, ?)
        ON CONFLICT(name) DO UPDATE SET started = excluded.started, next = excluded.next, lastManualAt = excluded.lastManualAt
        WHERE lastManualAt = 0 OR lastManualAt + ? <= excluded.started`).run(
        key, at, at + QUOTA_INTERVAL_MS, at, QUOTA_MANUAL_REFRESH_COOLDOWN_MS,
      );
      return row.changes !== 0;
    }
    if (options?.initial) {
      const row = this.db.query(`INSERT INTO bosun_quota_schedule VALUES (?, ?, ?, 0, 0, 0, 0)
        ON CONFLICT(name) DO UPDATE SET started = excluded.started, next = excluded.next`).run(
        key, at, at + QUOTA_INTERVAL_MS,
      );
      return row.changes !== 0;
    }
    const row = this.db.query(`INSERT INTO bosun_quota_schedule VALUES (?, ?, ?, 0, 0, 0, 0)
      ON CONFLICT(name) DO UPDATE SET started = excluded.started, next = excluded.next
      WHERE next <= excluded.started`).run(key, at, at + QUOTA_INTERVAL_MS);
    return row.changes !== 0;
  }
}
