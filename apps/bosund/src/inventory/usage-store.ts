// Incremental usage scanner over the runtimes' session logs, with a local SQLite store.
//
// Files are identified by (dev, inode) plus a hash of their first bytes, so a session file that is
// renamed (Codex archiving) keeps its offset, and a path that now holds a different file starts fresh.
// Only complete lines are consumed; a partial last line is read again on the next scan.
// - Truncation (same file, smaller than the saved offset): that file's contributions are dropped and the
//   file is read again from the start.
// - Rotation / replacement (same path, different inode or different head): the new content is a new file;
//   what the old one contributed stays.
// - Deleted files (Claude Code prunes old transcripts) keep their contributions: usage history survives.
//
// Every observed request is stored with its UTC hour, pinned local day and price estimate. Legacy
// aggregates survive when the underlying file is no longer available to replay.
import { watchSynchronousPhase } from "../event-loop-watchdog.ts";
import { Database } from "bun:sqlite";
import { shiftUsageDay, USAGE_CALENDAR_DAYS, USAGE_DAYS, USAGE_EXTENDED_DAYS, USAGE_HOURS, USAGE_HOUR_MS } from "@bosun/identity";
import type { ClaudeUsageAccount } from "../adapters/types.ts";
import { chmodSync, createReadStream } from "node:fs";
import { createZstdDecompress } from "node:zlib";
import { Glob } from "bun";
import type { RuntimeId } from "../runtimes.ts";
import {
  type ClaudeFileContext,
  type CodexFileContext,
  type ParsedLine,
  type UsageEvent,
  parseClaudeLine,
  parseCodexLine,
} from "./log-parsers.ts";
import { measuredRequestCost, PRICING_AS_OF, PRICING_VERSION } from "./pricing.ts";
import { acceptsRateLimitObservation, type RateLimitObservation } from "./ratelimits.ts";
import { localTimeZone } from "./reset-text.ts";
import type { UsageHourRow, UsageRow, UsageSnapshot } from "./types.ts";
import type { LocalUsageHistory } from "./usage-summary.ts";

import { NativeUsage, type NativeUsageSources } from "./native-usage.ts";

export interface UsageSources extends NativeUsageSources {
  /** Claude Code `projects` directories (e.g. `~/.claude/projects`). */
  claudeProjects?: readonly string[];
  /** Codex session roots (e.g. `~/.codex/sessions`, `~/.codex/archived_sessions`). */
  codexSessions?: readonly string[];
}

export interface ScanStats {
  files: number;
  newFiles: number;
  truncated: number;
  replaced: number;
  bytesRead: number;
  events: number;
  duplicates: number;
  /** Latest rate-limit observation per (account, window) seen in the logs during this scan. */
  rateLimits: RateLimitObservation[];
}

export interface UsageStoreOptions {
  /** IANA aggregation zone for a new database. Defaults to the machine zone and is then pinned. */
  timeZone?: string;
  /** Read granularity; tests use small chunks to exercise line splitting. */
  chunkBytes?: number;
  /** Maximum bytes buffered for a single JSONL line before skipping it. Defaults to 16 MiB. */
  maxLineBytes?: number;
  /** An isolated import needs compact discovery totals, not project names or thread ids. */
  importRuntimes?: readonly string[];
}

const HEAD_BYTES = 4096;
export const MAX_USAGE_LINE_BYTES = 16 * 1024 * 1024;
const WAL_CHECKPOINT_INTERVAL_MS = 5 * 60_000;
const SCHEMA_VERSION = "4";
const CODEX_NORMALIZATION_VERSION = 2;
const HOUR_MS = 3_600_000;

class BoundedLineReader {
  private partial = "";
  private skipping = false;

  constructor(private readonly maxLineBytes: number) {}

  get hasPartial(): boolean {
    return this.partial.length > 0 || this.skipping;
  }

  push(text: string): string[] {
    const out: string[] = [];
    let pos = 0;
    while (pos < text.length) {
      const nl = text.indexOf("\n", pos);
      if (this.skipping) {
        if (nl < 0) return out;
        this.skipping = false;
        pos = nl + 1;
        continue;
      }
      if (nl < 0) {
        const rem = text.length - pos;
        if (this.partial.length + rem > this.maxLineBytes) {
          this.partial = "";
          this.skipping = true;
        } else {
          this.partial += pos === 0 ? text : text.slice(pos);
        }
        return out;
      }
      const segLen = nl - pos;
      if (this.partial.length + segLen <= this.maxLineBytes) {
        out.push(this.partial.length > 0 ? this.partial + text.slice(pos, nl) : text.slice(pos, nl));
      }
      this.partial = "";
      pos = nl + 1;
    }
    return out;
  }

  flush(tail = ""): string[] {
    const lines = tail ? this.push(tail) : [];
    if (!this.skipping && this.partial.length > 0 && this.partial.length <= this.maxLineBytes) {
      lines.push(this.partial);
    }
    this.partial = "";
    this.skipping = false;
    return lines;
  }
}

interface FileRow {
  id: number;
  runtime: RuntimeId;
  path: string;
  dev: number;
  ino: number;
  offset: number;
  head: string;
  head_len: number;
  ctx: string;
}

interface Aggregation {
  runtime: RuntimeId;
  model: string;
  project: string;
  account: string;
  input: number;
  cache_read: number;
  cache_write_5m: number;
  cache_write_1h: number;
  output: number;
  reasoning: number;
  requests: number;
}

interface RequestAggregation<Bucket extends string | number> extends Aggregation {
  bucket: Bucket;
  thread: string | null;
  cost_usd: number;
  fast_extra_usd: number | null;
  unpriced: number;
}

const RESOLVE_ACCOUNT = `CASE
  WHEN f.runtime = 'codex' THEN COALESCE(a.id, 'unknown')
  WHEN c.account LIKE '?session:%' THEN COALESCE(s.account, 'unknown')
  ELSE c.account
END AS account`;

const ACCOUNT_LOOKUP = `
  LEFT JOIN codex_accounts a ON f.runtime = 'codex' AND a.id = c.account
  LEFT JOIN sessions s ON c.account LIKE '?session:%' AND s.session_id = substr(c.account, 10)`;

const TOKEN_SUMS = `
  SUM(c.input) AS input, SUM(c.cache_read) AS cache_read, SUM(c.cache_write_5m) AS cache_write_5m,
  SUM(c.cache_write_1h) AS cache_write_1h, SUM(c.output) AS output, SUM(c.reasoning) AS reasoning`;

interface ScanBatch {
  events: UsageEvent[];
  speedCorrections: UsageEvent[];
  owners: { sessionId: string; account: string }[];
  codexAccounts: Set<string>;
}

type FileContext = ClaudeFileContext & CodexFileContext;

function emptyBatch(): ScanBatch {
  return { events: [], speedCorrections: [], owners: [], codexAccounts: new Set() };
}

function addUsage(
  target: Omit<UsageRow, "day">,
  row: Aggregation,
  costUsd: number,
  unpricedRequests: number,
  premium: number | null,
): void {
  target.input += row.input;
  target.cacheRead += row.cache_read;
  target.cacheWrite += row.cache_write_5m + row.cache_write_1h;
  target.output += row.output;
  target.reasoning += row.reasoning;
  target.requests += row.requests;
  target.costUsd += costUsd;
  if (premium !== null) target.fastExtraUsd = (target.fastExtraUsd ?? 0) + premium;
  target.unpricedRequests += unpricedRequests;
}

function observedSpeed(event: UsageEvent) {
  return event.speed ?? (event.fast ? "fast" : undefined);
}

function emptyUsage({ runtime, model, project, account }: Aggregation): Omit<UsageRow, "day"> {
  return {
    runtime, model, project, account, input: 0, cacheRead: 0, cacheWrite: 0, output: 0,
    reasoning: 0, requests: 0, costUsd: 0, unpricedRequests: 0,
  };
}

function hashBytes(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex").slice(0, 32);
}

function freshContext(): FileContext {
  return { account: null, model: null, cwd: null, total: null };
}

export class UsageStore {
  private readonly db: Database;
  private readonly native = new NativeUsage();
  private readonly timeZone: string;
  private readonly chunkBytes: number;
  private readonly maxLineBytes: number;
  private readonly persistent: boolean;
  private readonly dayFormat: Intl.DateTimeFormat;
  private readonly background: boolean;
  private readonly runtimeFilter: string;
  private checkpointTimer: ReturnType<typeof setInterval> | undefined;
  private closed = false;
  private sliceStarted = performance.now();

  constructor(path: string, options: UsageStoreOptions = {}) {
    this.background = !!options.importRuntimes;
    this.persistent = path !== ":memory:";
    // Only the two JSONL readers persist requests here. Native rows come from this scan's selected sources.
    const claude = options.importRuntimes?.includes("claude"), codex = options.importRuntimes?.includes("codex");
    this.runtimeFilter = !this.background || (claude && codex) ? "" :
      claude ? "AND f.runtime = 'claude'" : codex ? "AND f.runtime = 'codex'" : "AND 0";
    this.chunkBytes = options.chunkBytes ?? (this.background ? 256 * 1024 : 8 * 1024 * 1024);
    this.maxLineBytes = Math.max(1, options.maxLineBytes ?? MAX_USAGE_LINE_BYTES);
    this.db = new Database(path, { create: true });
    // Rows hold project paths: owner-only, before WAL/SHM files (which copy this mode) exist.
    if (this.persistent) chmodSync(path, 0o600);
    // The worker may wait for a writer. The daemon must stay responsive even during a long replay.
    if (this.background) this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA cache_size = -8000");
    this.db.exec("PRAGMA temp_store = MEMORY");
    if (this.persistent) {
      this.db.exec("PRAGMA journal_size_limit = 33554432");
      if (!this.background) {
        this.checkpointTimer = setInterval(() => {
          if (this.closed) return;
          try { this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch { /* busy or closing */ }
        }, WAL_CHECKPOINT_INTERVAL_MS);
        this.checkpointTimer.unref?.();
      }
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS files (
        id INTEGER PRIMARY KEY, runtime TEXT NOT NULL, path TEXT NOT NULL, dev INTEGER NOT NULL,
        ino INTEGER NOT NULL, offset INTEGER NOT NULL, head TEXT NOT NULL, head_len INTEGER NOT NULL,
        ctx TEXT NOT NULL, current INTEGER NOT NULL DEFAULT 1);
      CREATE INDEX IF NOT EXISTS file_identity ON files (runtime, dev, ino, current);
      CREATE INDEX IF NOT EXISTS codex_file_path ON files (path) WHERE runtime = 'codex';
      CREATE TABLE IF NOT EXISTS contrib (
        file_id INTEGER NOT NULL, day TEXT NOT NULL, model TEXT NOT NULL, project TEXT NOT NULL,
        account TEXT NOT NULL, tier TEXT NOT NULL, fast INTEGER NOT NULL,
        input INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write_5m INTEGER NOT NULL,
        cache_write_1h INTEGER NOT NULL, output INTEGER NOT NULL, reasoning INTEGER NOT NULL,
        requests INTEGER NOT NULL,
        PRIMARY KEY (file_id, day, model, project, account, tier, fast));
      CREATE TABLE IF NOT EXISTS seen (key TEXT PRIMARY KEY, file_id INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS seen_file ON seen (file_id);
      CREATE TABLE IF NOT EXISTS claude_copies (
        key TEXT NOT NULL, file_id INTEGER NOT NULL, event TEXT NOT NULL,
        PRIMARY KEY (key, file_id));
      CREATE INDEX IF NOT EXISTS claude_copies_file ON claude_copies (file_id);
      CREATE TABLE IF NOT EXISTS sessions (session_id TEXT PRIMARY KEY, account TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS codex_accounts (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS usage_request (
        file_id INTEGER NOT NULL, day TEXT NOT NULL, at INTEGER NOT NULL, hour INTEGER NOT NULL,
        model TEXT NOT NULL, project TEXT NOT NULL, thread TEXT, account TEXT NOT NULL, request_message TEXT,
        input INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write_5m INTEGER NOT NULL,
        cache_write_1h INTEGER NOT NULL, output INTEGER NOT NULL, reasoning INTEGER NOT NULL,
        cost_usd REAL, pricing_version TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS usage_request_file ON usage_request(file_id);
      CREATE INDEX IF NOT EXISTS usage_request_day ON usage_request(day);
      CREATE INDEX IF NOT EXISTS usage_request_hour ON usage_request(hour);
      CREATE TABLE IF NOT EXISTS claude_request_accounts (
        session TEXT NOT NULL, message TEXT NOT NULL, account TEXT NOT NULL, started_at INTEGER NOT NULL,
        PRIMARY KEY (session, message));
      CREATE TABLE IF NOT EXISTS usage_detail_file (file_id INTEGER PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS codex_normalized_file (file_id INTEGER PRIMARY KEY, version INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS usage_model_file (file_id INTEGER PRIMARY KEY);
    `);
    this.db.transaction(() => {
      const schema = this.meta("schema");
      if (schema === SCHEMA_VERSION) {
        // Raw labels are only available in the rollout. Revisit the original evidence once
        // when the catalog changes, keeping the offsets, dedupe claims and retained totals.
        if (this.meta("codexModelCatalog") !== PRICING_VERSION) {
          this.db.run("DELETE FROM usage_model_file WHERE file_id IN (SELECT id FROM files WHERE runtime = 'codex')");
          this.setMeta("codexModelCatalog", PRICING_VERSION);
        }
        return;
      }
      if (schema !== null && schema !== "1" && schema !== "2" && schema !== "3") {
        throw new Error(`usage store schema ${schema} is not supported`);
      }
      if (!this.db.query("SELECT 1 FROM pragma_table_info('usage_request') WHERE name = 'public_model'").get()) {
        // NULL means the original label has not been checked; an empty string means it was withheld.
        this.db.exec("ALTER TABLE usage_request ADD COLUMN public_model TEXT");
        this.db.exec("ALTER TABLE usage_request ADD COLUMN request_key TEXT");
      }
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS usage_request_message ON usage_request(request_message, file_id)
          WHERE request_message IS NOT NULL;
        CREATE INDEX IF NOT EXISTS usage_request_position ON usage_request(file_id, thread, at);
      `);
      if (!this.db.query("SELECT 1 FROM pragma_table_info('usage_request') WHERE name = 'fast_extra_usd'").get()) {
        this.db.exec("ALTER TABLE usage_request ADD COLUMN fast_extra_usd REAL");
      }
      if (!this.db.query("SELECT 1 FROM pragma_table_info('usage_request') WHERE name = 'speed_observed'").get()) {
        this.db.exec("ALTER TABLE usage_request ADD COLUMN speed_observed TEXT");
      }
      // Revisit readable owned requests to recover speed without replacing their claims or unseen history.
      this.db.run("DELETE FROM usage_model_file");
      this.setMeta("codexModelCatalog", PRICING_VERSION);
      this.setMeta("schema", SCHEMA_VERSION);
    }).immediate();
    const configuredZone = this.meta("timeZone") ?? options.timeZone ?? localTimeZone();
    new Intl.DateTimeFormat("en-CA", { timeZone: configuredZone }); // validate before persisting a new zone
    this.db.query("INSERT OR IGNORE INTO meta (key, value) VALUES ('timeZone', ?)").run(configuredZone);
    this.timeZone = this.meta("timeZone")!;
    this.dayFormat = new Intl.DateTimeFormat("en-CA", {
      timeZone: this.timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.checkpointTimer);
    this.checkpointTimer = undefined;
    if (this.persistent) {
      try {
        this.db.exec("PRAGMA busy_timeout = 0");
        this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      } catch { /* another connection may hold a write lock */ }
    }
    this.db.close();
  }

  private meta(key: string): string | null {
    const row = this.db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(key);
    return row?.value ?? null;
  }

  private setMeta(key: string, value: string): void {
    this.db.query("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  history(at: number): LocalUsageHistory {
    const through = this.day(at);
    const from = shiftUsageDay(through, 1 - USAGE_DAYS);
    const extendedFrom = shiftUsageDay(through, 1 - USAGE_EXTENDED_DAYS);
    const calendarFrom = shiftUsageDay(through, 1 - USAGE_CALENDAR_DAYS);
    const hourThrough = Math.floor(at / USAGE_HOUR_MS) * USAGE_HOUR_MS;
    const hourFrom = hourThrough - (USAGE_HOURS - 1) * USAGE_HOUR_MS;
    return {
      at, from, through, rows: this.rows({ sinceDay: extendedFrom, untilDay: through }),
      calendar: { from: calendarFrom, rows: this.rows({ sinceDay: calendarFrom, untilDay: shiftUsageDay(extendedFrom, -1) }) },
      publicModels: {
        days: this.rows({ sinceDay: extendedFrom, untilDay: through, publicModels: true }),
        hours: this.hourlyRows({ sinceHour: hourFrom, untilHour: hourThrough, publicModels: true }),
      },
      extended: { from: extendedFrom, hourFrom, hourThrough,
        rows: this.hourlyRows({ sinceHour: hourFrom, untilHour: hourThrough }),
        ...(this.hasLegacyDailyRows(this.day(hourFrom), through) && { hoursIncomplete: true }) },
    };
  }

  hasImport(): boolean {
    return !!this.db.query("SELECT 1 FROM meta WHERE key = 'import-v1'").get();
  }

  static cachedHistory(path: string): LocalUsageHistory | undefined {
    const db = new Database(path, { readonly: true });
    try {
      const saved = db.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'import-v1'").get();
      return saved ? JSON.parse(saved.value) : undefined;
    } finally { db.close(); }
  }

  /** Publish only a complete import, including the native readers' in-memory aggregates. */
  saveHistory(history: LocalUsageHistory): void {
    this.setMeta("import-v1", JSON.stringify(history));
  }

  private async yieldIfBusy(): Promise<void> {
    if (performance.now() - this.sliceStarted < 16) return;
    await Bun.sleep(8);
    this.sliceStarted = performance.now();
  }

  /** Record only identifiers derived from a complete Codex user and workspace pair. */
  noteCodexAccount(id: string): void {
    this.db.query("INSERT OR IGNORE INTO codex_accounts VALUES (?)").run(id);
  }

  hasCodexAccount(id: string): boolean {
    return this.db.query("SELECT 1 FROM codex_accounts WHERE id = ?").get(id) !== null;
  }

  /** Bind only the message observed on this run, without relabeling a resumed session's history. */
  noteClaudeUsageAccount({ session, message, account, startedAt }: ClaudeUsageAccount): void {
    if (!session || session.length > 200 || !message || message.length > 200 ||
        !/^acct_[a-z2-7]{26}$/.test(account) || !Number.isSafeInteger(startedAt) || startedAt <= 0) return;
    this.db.query("INSERT OR IGNORE INTO claude_request_accounts VALUES (?, ?, ?, ?)")
      .run(session, message, account, startedAt);
  }

  /** Scan every source once. Safe to call repeatedly; only new bytes are read. */
  async scan(sources: UsageSources): Promise<ScanStats> {
    await this.native.scan(sources, ts => this.day(ts), this.background);
    if (sources.claudeProjects?.length) await this.backfillClaudeCopies();
    const stats: ScanStats = { files: 0, newFiles: 0, truncated: 0, replaced: 0, bytesRead: 0, events: 0, duplicates: 0, rateLimits: [] };
    const latestLimits = new Map<string, RateLimitObservation>();
    for (const [runtime, roots] of [
      ["claude", sources.claudeProjects ?? []],
      ["codex", sources.codexSessions ?? []],
    ] as const) {
      for (const root of roots) {
        const paths: string[] = [];
        try {
          for await (const path of new Glob(runtime === "codex" ? "**/*.{jsonl,jsonl.zst}" : "**/*.jsonl").scan({ cwd: root, absolute: true, onlyFiles: true, followSymlinks: false })) {
            paths.push(path);
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          continue; // a runtime may have never created its log root
        }
        // Session files before their subagent files, so `session-owner` is usually known first.
        paths.sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
        for (const path of paths) {
          if (this.background) await this.yieldIfBusy();
          stats.files++;
          await this.scanFile(runtime, path, stats, latestLimits);
        }
      }
    }
    stats.rateLimits = [...latestLimits.values()];
    return stats;
  }

  private async scanFile(
    runtime: RuntimeId,
    path: string,
    stats: ScanStats,
    latestLimits: Map<string, RateLimitObservation>,
  ): Promise<void> {
    const file = Bun.file(path);
    let st: Awaited<ReturnType<typeof file.stat>>;
    try {
      st = await file.stat();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return; // vanished between listing and reading
    }
    if (!st.isFile()) return;
    const size = st.size;
    const dev = Number(st.dev);
    const ino = Number(st.ino);

    const candidates = this.db.query<FileRow & { current: number }, [RuntimeId, number, number]>(
      "SELECT * FROM files WHERE runtime = ? AND dev = ? AND ino = ? ORDER BY current DESC, id DESC",
    ).all(runtime, dev, ino);
    let row: FileRow | undefined;
    for (const candidate of candidates) {
      if (candidate.head_len > 0 && size >= candidate.head_len) {
        const head = hashBytes(await file.slice(0, candidate.head_len).bytes());
        if (head === candidate.head && size >= candidate.offset) {
          row = candidate;
          break;
        }
      }
      if (candidate.current && candidate.path === path && size < candidate.offset) {
        stats.truncated++;
        this.resetFile(candidate.id);
        row = { ...candidate, offset: 0, head: "", head_len: 0, ctx: JSON.stringify(freshContext()) };
        break;
      }
      if (candidate.current && candidate.head_len === 0) {
        row = candidate;
        break;
      }
    }
    // A pathname may now be occupied by a different inode while the old inode appears in an archive.
    const former = candidates.find((candidate) => candidate.current && candidate.id !== row?.id);
    if (former) {
      stats.replaced++;
      this.db.query("UPDATE files SET current = 0 WHERE id = ?").run(former.id);
    }
    if (row) this.db.query("UPDATE files SET path = ?, current = 1 WHERE id = ?").run(path, row.id);
    if (!row) {
      stats.newFiles++;
      const ctx = JSON.stringify(freshContext());
      const id = Number(
        this.db
          .query("INSERT INTO files (runtime, path, dev, ino, offset, head, head_len, ctx) VALUES (?, ?, ?, ?, 0, '', 0, ?)")
          .run(runtime, path, dev, ino, ctx).lastInsertRowid,
      );
      row = { id, runtime, path, dev, ino, offset: 0, head: "", head_len: 0, ctx };
    }
    if (runtime === "codex" && path.endsWith(".jsonl.zst")) {
      return this.scanArchive(row, st.mtimeMs, size, stats, latestLimits);
    }
    if (runtime === "codex") await this.restoreCodexModelEvidence(file, path, row, size);
    let ctx = JSON.parse(row.ctx) as FileContext;
    const detailed = this.db.query("SELECT 1 FROM usage_detail_file WHERE file_id = ?").get(row.id) !== null;
    const normalizeCodex = runtime === "codex" && this.db.query(
      "SELECT 1 FROM codex_normalized_file WHERE file_id = ? AND version = ?",
    ).get(row.id, CODEX_NORMALIZATION_VERSION) === null;
    const observedModels = this.db.query("SELECT 1 FROM usage_model_file WHERE file_id = ?").get(row.id) !== null;
    if ((!detailed || normalizeCodex || !observedModels) && row.offset > 0) {
      ctx = await this.replayDetails(runtime, file, row, latestLimits, !detailed || normalizeCodex);
    }
    if (runtime === "codex" && ctx.account && !this.hasCodexAccount(ctx.account)) {
      // Older databases hashed workspace-less metadata as though it identified an account.
      // Recheck the rollout header when it still exists; retained aggregates need positive proof.
      const id = await this.readCodexHeaderAccount(file, row.offset);
      if (id) this.noteCodexAccount(id);
      if (id !== ctx.account) {
        ctx.account = null;
        this.db.query("UPDATE files SET ctx = ? WHERE id = ?").run(JSON.stringify(ctx), row.id);
      }
    }
    if (row.offset >= size) return;

    let offset = row.offset;
    const maxBuf = this.maxLineBytes + 1;
    const baseChunk = Math.min(this.chunkBytes, maxBuf);
    let chunk = baseChunk;
    const decoder = new TextDecoder();
    while (offset < size) {
      if (this.background) await this.yieldIfBusy();
      const end = Math.min(size, offset + chunk);
      const bytes = await file.slice(offset, end).bytes();
      const lastNewline = bytes.lastIndexOf(10);
      if (lastNewline < 0) {
        if (end >= size) break; // partial last line: wait for the writer
        if (chunk >= maxBuf) {
          // Oversized single line: skip forward in bounded slices to the next newline instead of doubling unboundedly.
          const skipStep = Math.min(Math.max(baseChunk, 64 * 1024), maxBuf);
          let scan = end;
          let nextOffset = -1;
          while (scan < size) {
            if (this.background) await this.yieldIfBusy();
            const sliceEnd = Math.min(size, scan + skipStep);
            const slice = await file.slice(scan, sliceEnd).bytes();
            const nl = slice.indexOf(10);
            if (nl >= 0) {
              nextOffset = scan + nl + 1;
              break;
            }
            scan = sliceEnd;
          }
          if (nextOffset < 0) break; // still-incomplete oversized trailing line: wait for the writer
          stats.bytesRead += nextOffset - offset;
          offset = nextOffset;
          chunk = baseChunk;
          watchSynchronousPhase("usage_commit", () => this.commitChunk(runtime, row.id, emptyBatch(), offset, ctx, stats));
          continue;
        }
        chunk = Math.min(chunk * 2, maxBuf); // one line longer than the chunk, capped at maxLineBytes
        continue;
      }
      const batch = emptyBatch();
      watchSynchronousPhase("usage_parse", () => this.parseLines(runtime, decoder.decode(bytes.subarray(0, lastNewline)).split("\n"), ctx, batch, latestLimits));
      offset += lastNewline + 1;
      stats.bytesRead += lastNewline + 1;
      chunk = baseChunk;
      watchSynchronousPhase("usage_commit", () => this.commitChunk(runtime, row.id, batch, offset, ctx, stats));
    }
    if (row.head_len < HEAD_BYTES && offset > 0) {
      const headLen = Math.min(HEAD_BYTES, offset);
      const head = hashBytes(await file.slice(0, headLen).bytes());
      this.db.query("UPDATE files SET head = ?, head_len = ? WHERE id = ?").run(head, headLen, row.id);
    }
  }

  /** Codex rotates completed rollouts into zstd frames. Offsets in these files
   * are compressed bytes. Publish only after the decoder verifies the entire
   * stream, sharing the request keys of live, archived and copied rollouts. */
  private async scanArchive(row: FileRow, mtime: number, size: number, stats: ScanStats,
    latestLimits: Map<string, RateLimitObservation>): Promise<void> {
    const marker = { archiveMtime: mtime, version: CODEX_NORMALIZATION_VERSION, pricing: PRICING_VERSION };
    if (row.offset === size && row.ctx === JSON.stringify(marker)) return;
    const context = freshContext();
    const batch = emptyBatch();
    const limits = new Map<string, RateLimitObservation>();
    const decoder = new TextDecoder();
    const input = createReadStream(row.path);
    const stream = createZstdDecompress({ chunkSize: 256 * 1024 });
    input.on("error", error => stream.destroy(error));
    const reader = new BoundedLineReader(this.maxLineBytes);
    let length = 0;
    let head: Uint8Array;
    try {
      for await (const chunk of input.pipe(stream)) {
        if (this.background) await this.yieldIfBusy();
        length += chunk.length;
        if (length > 1024 ** 3) return;
        const lines = reader.push(decoder.decode(chunk, { stream: true }));
        if (lines.length) this.parseLines("codex", lines, context, batch, limits);
      }
      const remaining = reader.flush(decoder.decode());
      if (remaining.length) this.parseLines("codex", remaining, context, batch, limits);
      const file = Bun.file(row.path);
      head = await file.slice(0, HEAD_BYTES).bytes();
      const after = await file.stat();
      if (after.size !== size || after.mtimeMs !== mtime || Number(after.ino) !== row.ino) return;
    } catch {
      // A corrupt or still rotating archive must not interrupt other runtimes.
      return;
    } finally {
      input.destroy();
      stream.destroy();
    }
    this.db.transaction(() => {
      if (row.offset) this.resetFile(row.id);
      this.commitChunk("codex", row.id, batch, size, marker, stats);
      this.db.query("UPDATE files SET head = ?, head_len = ? WHERE id = ?").run(hashBytes(head), head.length, row.id);
    }).immediate();
    stats.bytesRead += size;
    for (const [key, obs] of limits) {
      const prev = latestLimits.get(key);
      if (!prev || acceptsRateLimitObservation(prev, obs)) latestLimits.set(key, obs);
    }
  }

  private parseLines(
    runtime: RuntimeId,
    lines: Iterable<string>,
    ctx: FileContext,
    batch: ScanBatch,
    latestLimits: Map<string, RateLimitObservation>,
  ): void {
    for (const line of lines) {
      if (line.length === 0) continue;
      const parsed: ParsedLine = runtime === "claude" ? parseClaudeLine(line, ctx) : parseCodexLine(line, ctx);
      if (parsed.sessionOwner) batch.owners.push(parsed.sessionOwner);
      if (parsed.codexAccount) batch.codexAccounts.add(parsed.codexAccount);
      if (parsed.usage) batch.events.push(parsed.usage);
      if (parsed.speedCorrection) batch.speedCorrections.push(parsed.speedCorrection);
      for (const obs of parsed.rateLimits ?? []) {
        const key = `${obs.account}\0${obs.native}`;
        const prev = latestLimits.get(key);
        if (!prev || acceptsRateLimitObservation(prev, obs)) latestLimits.set(key, obs);
      }
    }
  }

  /** Revisit a readable prefix once for missing detail, Codex normalization, or model evidence. */
  private async replayDetails(
    runtime: RuntimeId,
    file: ReturnType<typeof Bun.file>,
    row: FileRow,
    latestLimits: Map<string, RateLimitObservation>,
    replaceDetails: boolean,
  ): Promise<FileContext> {
    const prefix = await this.readPrefix(runtime, file, row, latestLimits);
    if (!prefix) throw new Error("usage log changed during replay");
    const { ctx, batch } = prefix;
    if (replaceDetails) {
      watchSynchronousPhase("usage_commit", () => this.commitChunk(runtime, row.id, batch, row.offset, ctx));
      return ctx;
    }
    this.backfillModelEvidence(row.id, batch, runtime === "codex" ? ctx : undefined);
    return runtime === "codex" ? ctx : JSON.parse(row.ctx) as FileContext;
  }

  private async readPrefix(
    runtime: RuntimeId,
    file: ReturnType<typeof Bun.file>,
    row: FileRow,
    latestLimits: Map<string, RateLimitObservation>,
  ): Promise<{ ctx: FileContext; batch: ScanBatch } | null> {
    const ctx = freshContext();
    const batch = emptyBatch();
    const decoder = new TextDecoder();
    const head = new Uint8Array(row.head_len);
    const reader = new BoundedLineReader(this.maxLineBytes);
    let read = 0;
    for await (const bytes of file.slice(0, row.offset).stream()) {
      if (this.background) await this.yieldIfBusy();
      if (read < head.length) {
        head.set(bytes.subarray(0, head.length - read), read);
        if (read + bytes.length >= head.length && hashBytes(head) !== row.head) return null;
      }
      read += bytes.length;
      const lines = reader.push(decoder.decode(bytes, { stream: true }));
      if (lines.length) watchSynchronousPhase("usage_parse", () => this.parseLines(runtime, lines, ctx, batch, latestLimits));
    }
    return read === row.offset && !reader.hasPartial ? { ctx, batch } : null;
  }

  /** A backup copy at an indexed owner path can supersede a provisional archive label. */
  private async restoreCodexModelEvidence(
    file: ReturnType<typeof Bun.file>,
    path: string,
    scanned: FileRow,
    size: number,
  ): Promise<void> {
    const owners = this.db.query<FileRow, [string, number, number, number]>(`
      SELECT f.* FROM files f WHERE f.runtime = 'codex' AND f.path = ?
        AND (f.dev <> ? OR f.ino <> ?) AND f.offset <= ? AND f.head_len BETWEEN 1 AND f.offset
        AND NOT EXISTS (SELECT 1 FROM usage_model_file m WHERE m.file_id = f.id)
        AND EXISTS (SELECT 1 FROM usage_request r WHERE r.file_id = f.id
          AND r.request_key IS NOT NULL AND r.public_model IS NOT NULL)
    `).all(path, scanned.dev, scanned.ino, size);
    for (const owner of owners) {
      const prefix = await this.readPrefix("codex", file, owner, new Map());
      if (prefix) this.applyRestoredCodexModels(owner.id, prefix.batch.events);
    }
  }

  private applyRestoredCodexModels(fileId: number, events: readonly UsageEvent[]): void {
    const models = new Map<string, string | null>();
    for (const { dedupKey, publicModel } of events) {
      if (dedupKey === null) continue;
      const model = publicModel ?? "";
      const previous = models.get(dedupKey);
      models.set(dedupKey, previous === undefined || previous === model ? model : null);
    }
    this.db.transaction(() => {
      if (this.db.query("SELECT 1 FROM usage_model_file WHERE file_id = ?").get(fileId)) return;
      const requests = this.db.query<{ id: number; key: string }, [number]>(`
        SELECT c.rowid AS id, s.key FROM usage_request c
        JOIN seen s ON s.key = c.request_key AND s.file_id = c.file_id
        WHERE c.file_id = ?
        GROUP BY s.key HAVING COUNT(*) = 1 AND c.public_model IS NOT NULL
      `).all(fileId);
      const update = this.db.query("UPDATE usage_request SET public_model = ? WHERE rowid = ?");
      for (const { id, key } of requests) {
        const model = models.get(key);
        if (model == null) continue;
        update.run(model, id);
      }
      // A copy's matching prefix and request key are provisional evidence. Leave the owner
      // eligible for replay so its original inode can supersede the copy when it returns.
    }).immediate();
  }

  private backfillModelEvidence(fileId: number, batch: ScanBatch, ctx?: FileContext): void {
    const find = this.db.query<{ id: number; model: string; speed: string | null }, (number | string | null)[]>(`
      SELECT rowid AS id, model, speed_observed AS speed FROM usage_request WHERE file_id = ? AND thread IS ? AND at = ?
        AND request_message IS ? AND model IN (?, ?) AND project = ? AND input = ? AND cache_read = ?
        AND cache_write_5m = ? AND cache_write_1h = ? AND output = ? AND reasoning = ?
      LIMIT 2
    `);
    // The owning transcript supersedes provisional evidence recovered from another file.
    const update = this.db.query(`
      UPDATE usage_request SET public_model = ?, request_key = ?, model = COALESCE(?, model),
        pricing_version = CASE WHEN cost_usd IS NULL AND ? IS NOT NULL THEN ? ELSE pricing_version END,
        fast_extra_usd = CASE WHEN cost_usd IS NULL THEN COALESCE(?, fast_extra_usd) ELSE fast_extra_usd END,
        cost_usd = COALESCE(cost_usd, ?) WHERE rowid = ?
    `);
    this.db.transaction(() => {
      const withheld = { model: "", key: null, canonical: null, cost: null, premium: null };
      const evidence = new Map<number, {
        model: string; key: string | null; canonical: string | null; cost: number | null; premium: number | null;
      }>();
      for (const event of batch.events) {
        const rows = find.all(fileId, event.thread, event.ts, event.requestMessage ?? null, event.model,
          event.legacyModel ?? null, event.project,
          event.input, event.cacheRead, event.cacheWrite5m, event.cacheWrite1h, event.output, event.reasoning);
        if (rows.length === 1) {
          const row = rows[0]!;
          const model = event.publicModel ?? "";
          const key = event.runtime === "codex" ? event.dedupKey : null;
          const canonical = row.model !== event.model ? event.model : null;
          const speed = row.speed?.replace(/^copy:/, "");
          const { cost, premium } = model
            ? measuredRequestCost(model, event, speed === "fast" || speed === "standard" ? speed : undefined)
            : withheld;
          const prior = evidence.get(row.id);
          evidence.set(row.id, !prior || prior.model === model && prior.key === key && prior.canonical === canonical
            ? { model, key, canonical, cost, premium } : withheld);
        }
        if (event.runtime === "codex") this.refreshCodexCopy(fileId, event);
        this.rememberCopy(fileId, { ...event, dedupKey: this.claimKey(event) });
      }
      for (const [id, { model, key, canonical, cost, premium }] of evidence) {
        update.run(model, key, canonical, cost, PRICING_VERSION, premium, cost, id);
      }
      this.applySpeedEvidence(fileId, batch);
      if (ctx) this.db.query("UPDATE files SET ctx = ? WHERE id = ?").run(JSON.stringify(ctx), fileId);
      this.db.query("INSERT OR IGNORE INTO usage_model_file VALUES (?)").run(fileId);
    }).immediate();
  }

  private async readCodexHeaderAccount(file: ReturnType<typeof Bun.file>, offset: number): Promise<string | undefined> {
    const decoder = new TextDecoder();
    const chunk = Math.min(this.chunkBytes, HEAD_BYTES);
    let start = 0;
    let line = "";
    while (start < offset) {
      if (start >= this.maxLineBytes) return undefined;
      const end = Math.min(offset, start + chunk);
      const bytes = await file.slice(start, end).bytes();
      const newline = bytes.indexOf(10);
      if (newline !== -1) {
        line += decoder.decode(bytes.subarray(0, newline));
        return parseCodexLine(line, freshContext()).codexAccount;
      }
      line += decoder.decode(bytes, { stream: true });
      start = end;
    }
    return undefined;
  }

  /** Persist requests and their offset together. A replay replaces legacy contributions for the file. */
  private commitChunk(
    runtime: RuntimeId,
    fileId: number,
    batch: ScanBatch,
    offset: number,
    ctx: object,
    stats?: ScanStats,
  ): void {
    const claim = this.db.query("INSERT OR IGNORE INTO seen (key, file_id) VALUES (?, ?)");
    const owner = this.db.query(
      "INSERT INTO sessions (session_id, account) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET account = excluded.account",
    );
    this.db.transaction(() => {
      const legacyClaims = new Set<string>();
      if (!stats) {
        for (const { key } of this.db.query<{ key: string }, [number]>("SELECT key FROM seen WHERE file_id = ?").all(fileId)) {
          legacyClaims.add(key);
        }
        this.deleteContributions(fileId);
      }
      for (const o of batch.owners) owner.run(o.sessionId, o.account);
      for (const id of batch.codexAccounts) this.noteCodexAccount(id);
      const accepted: UsageEvent[] = [];
      for (const event of batch.events) {
        const key = this.claimKey(event, stats ? undefined : fileId);
        if (key !== null && !legacyClaims.delete(key) && claim.run(key, fileId).changes === 0) {
          if (runtime === "codex") this.refreshCodexCopy(fileId, event);
          this.rememberCopy(fileId, { ...event, dedupKey: key });
          if (stats) stats.duplicates++;
        } else {
          accepted.push(event);
          if (stats) stats.events++;
        }
      }
      this.contribute(fileId, accepted);
      this.applySpeedEvidence(fileId, batch);
      this.db.query("INSERT OR IGNORE INTO usage_detail_file VALUES (?)").run(fileId);
      this.db.query("INSERT OR IGNORE INTO usage_model_file VALUES (?)").run(fileId);
      if (runtime === "codex") this.db.query("INSERT OR REPLACE INTO codex_normalized_file VALUES (?, ?)")
        .run(fileId, CODEX_NORMALIZATION_VERSION);
      this.db.query("UPDATE files SET offset = ?, ctx = ? WHERE id = ?").run(offset, JSON.stringify(ctx), fileId);
    }).immediate();
  }

  private claimKey(event: UsageEvent, replayFile?: number): string | null {
    const key = event.dedupKey;
    if (event.runtime !== "claude" || key === null || !event.requestMessage) return key;
    // Old stores appended the request id. Retain the owning claim across upgrades so
    // repeated message blocks with a missing or different request id cannot add usage.
    // For a daily-only replay, preserve that file's own claims when alternate old claims exist.
    return this.db.query<{ key: string }, [string, string, number | null]>(
      "SELECT key FROM seen WHERE key >= ? AND key < ? ORDER BY file_id = ? DESC, key LIMIT 1",
    ).get(key, `claude:${event.requestMessage};`, replayFile ?? null)?.key ?? key;
  }

  private refreshCodexCopy(fileId: number, event: UsageEvent): void {
    const { dedupKey, thread, ts } = event;
    if (dedupKey === null || thread === null) return;
    const prefix = `codex:${JSON.stringify([thread, ts]).slice(0, -1)}`;
    const totalInput = event.input + event.cacheRead + event.cacheWrite5m + event.cacheWrite1h;
    // Legacy requests lack a key. Use the claim's owner and exact thread/time only when there is
    // one claim and one row at that position, with the same inclusive input and output.
    const row = this.db.query<{
      id: number; model: string; input: number; cache_write_5m: number; cache_write_1h: number; version: number | null;
    }, (string | number)[]>(`
      SELECT c.rowid AS id, c.model, c.input, c.cache_write_5m, c.cache_write_1h, n.version
      FROM seen s JOIN usage_request c ON c.file_id = s.file_id
      LEFT JOIN codex_normalized_file n ON n.file_id = s.file_id
      WHERE s.key = ? AND s.file_id <> ? AND c.thread = ? AND c.at = ? AND c.public_model IS NULL
        AND c.input + c.cache_read + c.cache_write_5m + c.cache_write_1h = ?
        AND c.cache_read = ? AND c.output = ? AND c.reasoning = ?
        AND (c.request_key = s.key OR (
          c.request_key IS NULL
          AND (SELECT COUNT(*) FROM usage_request r WHERE r.file_id = c.file_id AND r.thread = c.thread AND r.at = c.at) = 1
          AND NOT EXISTS (
            SELECT 1 FROM seen other WHERE other.key >= ? AND other.key < ? AND other.file_id = c.file_id AND other.key <> s.key
          )
        ))
    `).get(dedupKey, fileId, thread, ts, totalInput, event.cacheRead, event.output, event.reasoning, `${prefix},`, `${prefix}-`);
    if (!row) return;
    const renormalized = row.model !== event.model || row.input !== event.input ||
      row.cache_write_5m !== event.cacheWrite5m || row.cache_write_1h !== event.cacheWrite1h;
    if (renormalized && row.version === CODEX_NORMALIZATION_VERSION) return;
    const model = event.publicModel ?? "";
    // Keep the original claim and file association, including during a later replay of either file.
    if (renormalized) {
      const speed = observedSpeed(event);
      const { cost, premium } = measuredRequestCost(event.model, event, speed);
      this.db.query(`
        UPDATE usage_request SET public_model = ?, request_key = ?, model = ?, input = ?,
          cache_write_5m = ?, cache_write_1h = ?, cost_usd = ?, fast_extra_usd = ?, speed_observed = ?, pricing_version = ?
        WHERE rowid = ?
      `).run(model, dedupKey, event.model, event.input, event.cacheWrite5m, event.cacheWrite1h,
        cost, premium, speed ? `copy:${speed}` : null, PRICING_VERSION, row.id);
    } else {
      this.db.query("UPDATE usage_request SET public_model = ?, request_key = ? WHERE rowid = ?").run(model, dedupKey, row.id);
    }
  }

  private contribute(fileId: number, events: readonly UsageEvent[]): void {
    if (!events.length) return;
    const insert = this.db.query(`
      INSERT INTO usage_request (file_id, day, at, hour, model, project, thread, account, request_message,
        input, cache_read, cache_write_5m, cache_write_1h, output, reasoning, cost_usd, pricing_version, public_model, request_key, fast_extra_usd, speed_observed)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const event of events) {
      // Pre-detail Claude copies may only have their thread in the session account reference.
      const thread = event.thread ?? (event.account.startsWith("?session:") ? event.account.slice(9) : null);
      const speed = observedSpeed(event);
      const { cost, premium } = measuredRequestCost(event.model, event, speed);
      insert.run(fileId, this.day(event.ts), event.ts, Math.floor(event.ts / HOUR_MS) * HOUR_MS,
        event.model, event.project, thread, event.account, event.requestMessage ?? null, event.input, event.cacheRead,
        event.cacheWrite5m, event.cacheWrite1h, event.output, event.reasoning, cost, PRICING_VERSION,
        event.publicModel === undefined ? null : event.publicModel ?? "", event.runtime === "codex" ? event.dedupKey : null, premium, speed ?? null);
    }
  }

  private applySpeedEvidence(fileId: number, batch: ScanBatch): void {
    // Match a unique observation owned by this file. A duplicate elsewhere cannot reprice its owner.
    const find = this.db.query<{ id: number; speed: string | null }, (number | string | null)[]>(`
      SELECT rowid AS id, speed_observed AS speed FROM usage_request
      WHERE file_id = ? AND request_key IS ? AND request_message IS ? AND thread IS ?
        AND at = ? AND model = ? AND input = ? AND cache_read = ? AND cache_write_5m = ? AND cache_write_1h = ?
        AND output = ? AND reasoning = ?
      LIMIT 2
    `);
    const update = this.db.query(`
      UPDATE usage_request SET cost_usd = ?, fast_extra_usd = ?, pricing_version = ?, speed_observed = ? WHERE rowid = ?
    `);
    for (const event of [...batch.events, ...batch.speedCorrections]) {
      const speed = observedSpeed(event);
      if (!speed || event.dedupKey === null) continue;
      const rows = find.all(fileId, event.runtime === "codex" ? event.dedupKey : null,
        event.requestMessage ?? null, event.thread, event.ts, event.model, event.input, event.cacheRead,
        event.cacheWrite5m, event.cacheWrite1h, event.output, event.reasoning);
      if (rows.length !== 1) continue;
      const row = rows[0]!;
      if (row.speed === speed || row.speed === "conflict") continue;
      const agreed = row.speed === null || row.speed.startsWith("copy:") ? speed : undefined;
      const { cost, premium } = measuredRequestCost(event.model, event, agreed);
      update.run(cost, premium, PRICING_VERSION, agreed ?? "conflict", row.id);
    }
  }

  private rememberCopy(fileId: number, event: UsageEvent): void {
    if (event.dedupKey === null) return;
    this.db.query(`
      INSERT INTO claude_copies (key, file_id, event)
      SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM seen WHERE key = ? AND file_id <> ?)
      ON CONFLICT(key, file_id) DO UPDATE SET event = excluded.event
        WHERE json_type(claude_copies.event, '$.publicModel') IS NULL
    `).run(event.dedupKey, fileId, JSON.stringify(event), event.dedupKey, fileId);
  }

  /** Older databases kept only the winning Claude claim. Index copies from retained transcripts once. */
  private async backfillClaudeCopies(): Promise<void> {
    if (this.meta("claudeCopies") !== null) return;
    const files = this.db.query<FileRow, []>("SELECT * FROM files WHERE runtime = 'claude' AND current = 1 AND offset > 0").all();
    for (const row of files) {
      const file = Bun.file(row.path);
      const st = await file.stat().catch(() => null);
      if (!st || Number(st.dev) !== row.dev || Number(st.ino) !== row.ino || st.size < row.offset) continue;
      const head = hashBytes(await file.slice(0, row.head_len).bytes());
      if (row.head_len && head !== row.head) continue;
      const decoder = new TextDecoder();
      const ctx: ClaudeFileContext = { account: null };
      const reader = new BoundedLineReader(this.maxLineBytes);
      for await (const bytes of file.slice(0, row.offset).stream()) {
        if (this.background) await this.yieldIfBusy();
        const lines = reader.push(decoder.decode(bytes, { stream: true }));
        if (!lines.length) continue;
        this.db.transaction(() => {
          for (const line of lines) {
            const { usage } = parseClaudeLine(line, ctx);
            if (usage) this.rememberCopy(row.id, { ...usage, dedupKey: this.claimKey(usage) });
          }
        }).immediate();
      }
    }
    this.setMeta("claudeCopies", "1");
  }

  private deleteContributions(fileId: number): void {
    this.db.query("DELETE FROM contrib WHERE file_id = ?").run(fileId);
    this.db.query("DELETE FROM usage_request WHERE file_id = ?").run(fileId);
  }

  private resetFile(fileId: number): void {
    this.db.transaction(() => {
      const copies = this.db.query<{ key: string; file_id: number; event: string }, [number]>(`
        SELECT c.key, c.file_id, c.event FROM claude_copies c JOIN seen s ON s.key = c.key
        WHERE s.file_id = ? ORDER BY c.key, c.file_id
      `).all(fileId);
      this.deleteContributions(fileId);
      this.db.query("DELETE FROM seen WHERE file_id = ?").run(fileId);
      this.db.query("DELETE FROM claude_copies WHERE file_id = ?").run(fileId);
      const claim = this.db.query("INSERT OR IGNORE INTO seen (key, file_id) VALUES (?, ?)");
      const removeCopy = this.db.query("DELETE FROM claude_copies WHERE key = ? AND file_id = ?");
      for (const copy of copies) {
        if (claim.run(copy.key, copy.file_id).changes === 0) continue;
        this.contribute(copy.file_id, [JSON.parse(copy.event) as UsageEvent]);
        removeCopy.run(copy.key, copy.file_id);
      }
      this.db
        .query("UPDATE files SET offset = 0, head = '', head_len = 0, ctx = ? WHERE id = ?")
        .run(JSON.stringify(freshContext()), fileId);
    }).immediate();
  }

  /** Aggregated rows (day × runtime × model × project × account) with estimated cost. */
  rows(filter: { sinceDay?: string; untilDay?: string; publicModels?: true } = {}): UsageRow[] {
    const since = filter.sinceDay ?? "0000-00-00";
    const until = filter.untilDay ?? "9999-99-99";
    const out = new Map<string, UsageRow>();
    function dailyRow(day: string, row: Aggregation): UsageRow {
      const key = JSON.stringify([day, row.runtime, row.model, row.project, row.account]);
      const existing = out.get(key);
      if (existing) return existing;
      const created = { day, ...emptyUsage(row) };
      out.set(key, created);
      return created;
    }
    for (const r of this.requestAggregates("day", since, until, filter.publicModels)) {
      addUsage(dailyRow(r.bucket, r), r, r.cost_usd, r.unpriced, r.fast_extra_usd);
    }
    // Legacy files that cannot be replayed have daily totals but no known hours or thread ids.
    const retained = filter.publicModels ? [] : this.db.query<Aggregation & { day: string; tier: string; fast: number }, [string, string]>(`
      SELECT c.day, f.runtime, c.model, ${this.background ? "'unknown'" : "c.project"} AS project, ${RESOLVE_ACCOUNT},
        c.tier, c.fast, ${TOKEN_SUMS}, SUM(c.requests) AS requests
      FROM contrib c JOIN files f ON f.id = c.file_id ${ACCOUNT_LOOKUP}
      WHERE c.day BETWEEN ? AND ? ${this.runtimeFilter}
      GROUP BY 1, 2, 3, 4, 5, 6, 7
    `).all(since, until);
    for (const r of retained) {
      const { cost, premium } = measuredRequestCost(r.model, {
        input: r.input, cacheRead: r.cache_read, cacheWrite5m: r.cache_write_5m, cacheWrite1h: r.cache_write_1h,
        output: r.output,
      }, r.fast === 1 ? "fast" : undefined, r.tier === "long");
      addUsage(dailyRow(r.day, r), r, cost ?? 0, cost === null ? r.requests : 0, premium);
    }
    const native = this.native.days.filter(r => r.day >= since && r.day <= until && (!filter.publicModels || r.model !== "unknown"));
    return [...out.values(), ...native.map(row => ({ ...row }))].sort(
      (a, b) => a.day.localeCompare(b.day) || a.runtime.localeCompare(b.runtime) || a.model.localeCompare(b.model) ||
        a.project.localeCompare(b.project) || a.account.localeCompare(b.account),
    );
  }

  /** Both bounds are inclusive UTC hour starts in Unix milliseconds. */
  hourlyRows(filter: { sinceHour?: number; untilHour?: number; publicModels?: true } = {}): UsageHourRow[] {
    const since = filter.sinceHour ?? 0;
    const until = filter.untilHour ?? 8.64e15;
    const native = this.native.hours.filter(r => r.hour >= since && r.hour <= until && (!filter.publicModels || r.model !== "unknown"));
    return this.requestAggregates("hour", since, until, filter.publicModels).map(r => {
      const row = { hour: r.bucket, thread: r.thread, ...emptyUsage(r) };
      addUsage(row, r, r.cost_usd, r.unpriced, r.fast_extra_usd);
      return row;
    }).concat(native.map(row => ({ ...row })));
  }

  /** Unreplayed daily aggregates have no known hour, even after a successful scan. */
  hasLegacyDailyRows(sinceDay: string, untilDay: string): boolean {
    return this.db.query(`SELECT 1 FROM contrib c JOIN files f ON f.id = c.file_id WHERE c.day BETWEEN ? AND ? ${this.runtimeFilter} LIMIT 1`).get(sinceDay, untilDay) !== null;
  }

  private requestAggregates<Bucket extends string | number>(
    bucket: "day" | "hour",
    since: Bucket,
    until: Bucket,
    publicModels = false,
  ): RequestAggregation<Bucket>[] {
    // Choose the earliest recorded file/row for old Claude duplicates. Keep every observation
    // in storage so a truncated winner can fall back to a retained copy, even across day bounds.
    const model = publicModels ? "c.public_model" : "c.model";
    const thread = !this.background && bucket === "hour" ? "c.thread" : "NULL";
    return this.db.query<RequestAggregation<Bucket>, [Bucket, Bucket]>(`
      SELECT c.${bucket} AS bucket, f.runtime, ${model} AS model, ${this.background ? "'unknown'" : "c.project"} AS project,
        CASE
          WHEN f.runtime = 'codex' THEN COALESCE(a.id, 'unknown')
          WHEN c.account LIKE '?session:%' THEN COALESCE(s.account, observed.account, 'unknown')
          ELSE c.account
        END AS account,
        ${thread} AS thread, ${TOKEN_SUMS}, COUNT(*) AS requests,
        COALESCE(SUM(c.cost_usd), 0) AS cost_usd, SUM(c.fast_extra_usd) AS fast_extra_usd,
        COUNT(*) - COUNT(c.cost_usd) AS unpriced
      FROM usage_request c JOIN files f ON f.id = c.file_id ${ACCOUNT_LOOKUP}
      LEFT JOIN claude_request_accounts observed ON f.runtime = 'claude' AND
        observed.session = c.thread AND observed.message = c.request_message AND c.at >= observed.started_at
      WHERE c.${bucket} BETWEEN ? AND ? ${this.runtimeFilter}
        ${publicModels ? "AND c.public_model <> ''" : ""}
        AND (f.runtime <> 'claude' OR c.request_message IS NULL OR NOT EXISTS (
          SELECT 1 FROM usage_request other JOIN files owner ON owner.id = other.file_id
          WHERE other.request_message = c.request_message AND owner.runtime = f.runtime
            AND (other.file_id, other.rowid) < (c.file_id, c.rowid)
        ))
      GROUP BY 1, 2, 3, 4, 5, 6 ORDER BY 1, 2, 3, 4, 5, 6
    `).all(since, until);
  }

  snapshot(filter: { sinceDay?: string } = {}): UsageSnapshot {
    return { pricingAsOf: PRICING_AS_OF, timeZone: this.timeZone, rows: this.rows(filter) };
  }

  /** Local day string for an epoch, in the store's zone. */
  day(epochMs: number): string {
    return this.dayFormat.format(epochMs);
  }
}
