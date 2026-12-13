// Completed native requests, independent of the current login or quota probe.
// Keep just the counters and public labels. Never query a transcript, title or tool payload.
import { constants, Database } from "bun:sqlite";
import { Glob } from "bun";
import { lstat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { isUsageModelId, USAGE_HOUR_MS } from "@bosun/identity";
import { AGY } from "../runtimes/agy.ts";
import { GROK } from "../runtimes/grok.ts";
import { OPENCODE } from "../runtimes/opencode.ts";
import type { UsageHourRow, UsageRow } from "./types.ts";

export type NativeUsageSources = {
  agyConversations?: string[];
  opencodeDb?: string;
  grokSessions?: string;
};

type NativeRuntime = typeof AGY.id | typeof GROK.id | typeof OPENCODE.id;
interface Reading {
  key: string;
  ts: number;
  model?: unknown;
  input: number;
  output: number;
  cacheRead?: number | undefined;
  cacheWrite?: number;
  reasoning?: number | undefined;
  requests?: number;
  costUsd?: number | undefined;
}

const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const hash = (key: string) => new Bun.CryptoHasher("sha256").update(key).digest("hex");

// Read only the selected length-delimited messages and integers. Unknown fields
// are skipped by wire type. A malformed step cannot invalidate the whole day.
function fields(bytes: Uint8Array) {
  let offset = 0;
  const numbers: Record<number, number> = {};
  const blobs: Record<number, Uint8Array> = {};
  function read() {
    let value = 0;
    for (let i = 0; i < 10 && offset < bytes.length; i++) {
      const b = bytes[offset++]!;
      value += (b & 127) * 2 ** (7 * i);
      if (b < 128) return value;
    }
    throw new Error("invalid varint");
  }
  while (offset < bytes.length) {
    const tag = read();
    const key = tag >>> 3;
    if (!key || tag > 0xffffffff) throw new Error("invalid tag");
    switch (tag & 7) {
      case 0: numbers[key] = read(); break;
      case 1: offset += 8; break;
      case 2: {
        const size = read();
        blobs[key] = bytes.subarray(offset, offset + size);
        offset += size;
        break;
      }
      case 5: offset += 4; break;
      default: throw new Error("invalid wire type");
    }
    if (offset > bytes.length) throw new Error("truncated metadata");
  }
  return { numbers, blobs };
}

function* agy(db: Database): Generator<Reading> {
  // steps.metadata: 1 = creation timestamp, 9 = model usage. The cache
  // count is additional to the uncached prompt. Output already includes reasoning.
  // The conversations glob can also match unrelated SQLite databases.
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='steps'").get()) return;
  const models = new Map<string, string>();
  const decoder = new TextDecoder();
  if (db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='gen_metadata'").get()) {
    for (const { data } of db.query<{ data: Uint8Array }, []>(
      "SELECT data FROM gen_metadata WHERE length(data) BETWEEN 1 AND 8388608").iterate()) {
      try {
        const generation = fields(fields(data).blobs[1]!);
        const request = fields(generation.blobs[4]!).blobs[7];
        const label = generation.blobs[19];
        if (request && label && label.length <= 96) models.set(decoder.decode(request), decoder.decode(label));
      } catch { /* Optional model evidence. */ }
    }
  }
  for (const { metadata } of db.query<{ metadata: Uint8Array }, []>(
    "SELECT metadata FROM steps WHERE length(metadata) BETWEEN 1 AND 1048576").iterate()) {
    try {
      const step = fields(metadata).blobs;
      if (!step[9] || !step[1]) continue;
      const { numbers: tokens, blobs } = fields(step[9]);
      const id = blobs[7] ?? blobs[8];
      if (!id?.length || id.length > 128) continue;
      const request = decoder.decode(id);
      yield { key: request, ts: fields(step[1]).numbers[1]! * 1000, model: models.get(request),
        input: tokens[2] ?? 0, output: tokens[3] ?? 0, cacheRead: tokens[5], reasoning: tokens[10] };
    } catch { /* Skip an unsupported metadata record. */ }
  }
}

function* opencode(db: Database): Generator<Reading> {
  // The v2 migration retains the old table. Both copies have the same message id.
  let found = false;
  for (const table of ["session_message", "message"]) {
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue;
    found = true;
    const modern = table === "session_message";
    const rows = db.query<{ id: string; ts: number; model: string; tokens: string; cost: number | null }, []>(`
      SELECT id, time_created AS ts, json_extract(data, '${modern ? "$.model.id" : "$.modelID"}') AS model,
        json_extract(data, '$.tokens') AS tokens, json_extract(data, '$.cost') AS cost
      FROM ${table} WHERE json_valid(data) AND ${modern ? "type IN ('assistant','compaction')" : "json_extract(data,'$.role')='assistant'"}
    `);
    for (const row of rows.iterate()) {
      if (!row.tokens || !row.id) continue;
      try {
        const { input, output, reasoning = 0, cache } = JSON.parse(row.tokens);
        if (!count(output) || !count(reasoning)) continue;
        // OpenCode splits reasoning out of text output.
        yield { key: row.id, ts: row.ts, model: row.model, input, output: output + reasoning, reasoning,
          cacheRead: cache?.read, cacheWrite: cache?.write, costUsd: row.cost ?? undefined };
      } catch { /* No usable counters. */ }
    }
  }
  if (!found) throw new Error("Unsupported OpenCode usage database");
}

async function grok(path: string): Promise<Reading[]> {
  const file = Bun.file(path);
  if (file.size > 16 * 1024 ** 2) throw new Error("Usage file too large");
  const { sessionId, turns } = await file.json();
  if (typeof sessionId !== "string" || !sessionId || !Array.isArray(turns)) throw new Error("Unsupported usage file");
  const result: Reading[] = [];
  // usage.json repeats the session sum. Only timestamped turns enter history.
  for (const turn of turns) {
    if (!count(turn?.turnNumber) || typeof turn.endedAt !== "string") continue;
    const { inputTokens: input, outputTokens: output, cachedReadTokens: read = 0, cacheCreationTokens: write = 0 } = turn;
    if (![input, output, read, write].every(count) || read + write > input) continue;
    result.push({ key: sessionId + "/" + turn.turnNumber, ts: Date.parse(turn.endedAt),
      model: Object.keys(turn.modelUsage ?? {}).length <= 1 ? turn.primaryModelId : undefined,
      input: input - read - write, cacheRead: read, cacheWrite: write, output, reasoning: turn.reasoningTokens,
      requests: turn.modelCalls || 1 });
  }
  return result;
}

const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

async function paths(root: string, pattern: string, strict: boolean): Promise<string[]> {
  const out: string[] = [];
  try {
    for await (const path of new Glob(pattern).scan({ cwd: root, absolute: true, onlyFiles: true, followSymlinks: false })) out.push(path);
  } catch (error) {
    if (strict && !missing(error)) throw error;
  }
  return out;
}

async function stamp(path: string): Promise<string> {
  const st = await lstat(path);
  if (!st.isFile()) throw new Error("not a regular file");
  return [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join("/");
}

function readDb(path: string, wal: boolean, read: (db: Database) => Generator<Reading>) {
  // Never create a database or sidecars. Immutable is only for a closed DB
  // without a WAL. A live DB must include its committed WAL frames.
  const db = new Database(pathToFileURL(path).href + (wal ? "?mode=ro" : "?immutable=1"),
    constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI);
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA busy_timeout=0");
    return [...read(db)];
  } finally { db.close(); }
}

export class NativeUsage {
  private cache = new Map<string, { stamp: string; rows: Reading[] }>();
  days: UsageRow[] = [];
  hours: UsageHourRow[] = [];

  async scan(sources: NativeUsageSources, dayOf: (ts: number) => string, strict = false) {
    const days = new Map<string, UsageRow>();
    const hours = new Map<string, UsageHourRow>();
    const seen = new Set<string>();
    const next = new Map<string, { stamp: string; rows: Reading[] }>();
    const collect = async (runtime: NativeRuntime, path: string) => {
      const cached = this.cache.get(path);
      let snapshot = cached;
      try {
        const wal = runtime === GROK.id ? "" : await stamp(path + "-wal").catch(error => {
          if (!missing(error)) throw error;
          return "";
        });
        const version = await stamp(path) + ":" + wal;
        if (!cached || cached.stamp !== version) {
          const rows = runtime === GROK.id ? await grok(path) : readDb(path, !!wal, runtime === AGY.id ? agy : opencode);
          snapshot = { stamp: version, rows: rows.map(r => ({ ...r, key: hash(runtime + "/" + r.key),
            model: isUsageModelId(runtime, r.model) ? r.model : "unknown" })) };
        }
      } catch (error) {
        // A fresh import worker has no in-memory fallback. Never replace its last
        // complete snapshot with partial totals when a selected source fails.
        // OpenCode's fixed path, unlike files found by the globs, may not exist yet.
        if (strict && !(runtime === OPENCODE.id && missing(error))) throw error;
      }
      if (!snapshot) return;
      next.set(path, snapshot);
      for (const row of snapshot.rows) {
        const { ts, key, input, output, cacheRead = 0, cacheWrite = 0, reasoning = 0, requests = 1, costUsd } = row;
        if (seen.has(key) || !count(ts) || !ts || ts > 8.64e15 ||
            ![input, output, cacheRead, cacheWrite, reasoning, requests].every(count) ||
            !requests || !(input + output + cacheRead + cacheWrite)) continue;
        seen.add(key);
        const model = String(row.model);
        const day = dayOf(ts);
        const hour = Math.floor(ts / USAGE_HOUR_MS) * USAGE_HOUR_MS;
        const group = runtime + "/" + model;
        const base = { runtime, model, account: "unknown", project: "unknown", input: 0, output: 0, cacheRead: 0,
          cacheWrite: 0, reasoning: 0, requests: 0, costUsd: 0, unpricedRequests: 0 };
        const daily = days.get(day + group) ?? { ...base, day };
        const hourly = hours.get(hour + group) ?? { ...base, hour, thread: null };
        for (const total of [daily, hourly]) {
          total.input += input;
          total.output += output;
          total.cacheRead += cacheRead;
          total.cacheWrite += cacheWrite;
          total.reasoning += reasoning;
          total.requests += requests;
          if (typeof costUsd === "number" && Number.isFinite(costUsd) && costUsd >= 0) total.costUsd += costUsd;
          else total.unpricedRequests += requests;
        }
        days.set(day + group, daily);
        hours.set(hour + group, hourly);
      }
    };
    for (const root of sources.agyConversations ?? []) {
      for (const path of await paths(root, "*.db", strict)) await collect(AGY.id, path);
    }
    if (sources.opencodeDb) await collect(OPENCODE.id, sources.opencodeDb);
    if (sources.grokSessions) for (const path of await paths(sources.grokSessions, "**/usage.json", strict)) await collect(GROK.id, path);
    this.cache = next;
    this.days = [...days.values()];
    this.hours = [...hours.values()];
  }
}
