import { closeSync, constants, fstatSync, lstatSync, openSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { claudeLaunchEnv, claudeStateHome } from "../adapters/claude/launch.ts";
import { codexStateHome } from "../adapters/codex/launch.ts";
import type { Env } from "../config.ts";

type Source = "claude" | "codex";

export const NATIVE_HISTORY_PREFIX = "native-history/";

export function nativeHistoryScope(account: string, machine: string): string {
  return `${NATIVE_HISTORY_PREFIX}${account}/${machine}/`;
}

export interface NativeHistoryMessage {
  sourceIndex: number;
  role: "user" | "assistant";
  text: string;
  ts: number;
}

export interface NativeHistorySession {
  source: Source;
  sessionId: string;
  createdAt: number;
  updatedAt: number;
  cwd: string | null;
  model: string | null;
  messages: NativeHistoryMessage[];
  sourceLength: number;
  prefixDigest(through: number): string;
}

export interface NativeHistoryScanCounts {
  skipped: number;
  errors: number;
}
export type NativeHistoryDiagnostic = "read_failed" | "bad_transcript" | "prefix_changed" | "record_cap";

type SessionFile = { path: string; updatedAt: number };
const MAX_FILES_PER_RUNTIME = 50;
const MAX_SESSION_BYTES = 8 * 1024 * 1024;
const MAX_MESSAGE_BYTES = 32 * 1024;
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1_000;
const QUIET_MS = 10 * 60 * 1_000;

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function string(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && !/[\uD800-\uDFFF]/u.test(value) ? value : null;
}

function timestamp(value: unknown): number {
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

function textParts(content: unknown, type: string, separator: string): string | null {
  if (!Array.isArray(content)) return null;
  return string(content.flatMap(raw => {
    const part = object(raw);
    return part?.type === type && typeof part.text === "string" ? [part.text] : [];
  }).join(separator));
}

function claudeText(content: unknown): string | null {
  return Array.isArray(content) ? textParts(content, "text", "\n") : string(content);
}

function metadata(value: unknown, maxLength: number): string | null {
  const text = string(value);
  return text && text.length <= maxLength && !/[\u0000-\u001f\u007f]/.test(text) ? text : null;
}

function parseTranscript(source: Source, text: string, updatedAt: number): NativeHistorySession | "malformed" | null {
  let sessionId: string | null = null;
  let cwd: string | null = null;
  let model: string | null = null;
  let createdAt = 0;
  const messages: NativeHistoryMessage[] = [];
  const encoder = new TextEncoder();
  let malformed = false;
  const lines = text.split("\n").filter(line => line.trim());
  for (const [index, line] of lines.entries()) {
    let record: Record<string, unknown> | undefined;
    try { record = object(JSON.parse(line)); }
    catch { malformed = true; continue; }
    if (!record) continue;

    let role: NativeHistoryMessage["role"];
    let body: string | null;
    const ts = timestamp(record.timestamp);
    if (source === "claude") {
      if ((record.type !== "user" && record.type !== "assistant") || record.isSidechain === true ||
          record.isMeta === true || record.isCompactSummary === true) continue;
      const message = object(record.message);
      if (!message || message.role !== record.type) continue;
      const id = metadata(record.sessionId, 128);
      if (!id) malformed = true;
      if (!id || (sessionId !== null && id !== sessionId)) continue;
      sessionId = id;
      cwd ??= metadata(record.cwd, 4096);
      model ??= metadata(message.model, 256);
      role = record.type;
      body = claudeText(message.content);
    } else {
      const payload = object(record.payload);
      if (!payload) continue;
      if (record.type === "session_meta" && sessionId === null) {
        sessionId = metadata(payload.id, 128);
        if (!sessionId) malformed = true;
        cwd = metadata(payload.cwd, 4096);
        createdAt = timestamp(payload.timestamp) || ts;
      }
      if (!sessionId) continue;
      if (record.type === "turn_context") model ??= metadata(payload.model, 256);
      // The event stream identifies visible messages; raw request items also contain
      // injected context and duplicate messages.
      if (record.type !== "event_msg") continue;
      if (payload.type === "user_message" || payload.type === "agent_message") {
        role = payload.type === "user_message" ? "user" : "assistant";
        body = string(payload.message);
      } else if (payload.type === "item_completed") {
        const item = object(payload.item);
        if (item?.type !== "UserMessage" && item?.type !== "AgentMessage") continue;
        role = item.type === "UserMessage" ? "user" : "assistant";
        body = textParts(item.content, role === "user" ? "text" : "Text", "");
      } else continue;
    }
    if (!createdAt && ts) createdAt = ts;
    if (body && encoder.encode(body).length <= MAX_MESSAGE_BYTES) messages.push({ sourceIndex: index + 1, role, text: body, ts });
  }
  if (malformed) return "malformed";
  if (!sessionId || !messages.length) return null;
  return {
    source, sessionId, createdAt, updatedAt, cwd: cwd && isAbsolute(cwd) ? cwd : null, model, messages,
    sourceLength: lines.length,
    prefixDigest(through) {
      const hash = new Bun.CryptoHasher("sha256");
      for (let index = 0; index < through; index++) hash.update(lines[index]!).update("\n");
      return hash.digest("hex");
    },
  };
}

async function recentFiles(
  root: string, pattern: string, cutoff: number, quietBefore: number, counts: NativeHistoryScanCounts,
  eligible?: () => boolean, onDiagnostic?: (code: NativeHistoryDiagnostic) => void,
): Promise<SessionFile[]> {
  const newest: SessionFile[] = [];
  try {
    for await (const name of new Bun.Glob(pattern).scan({ cwd: root, onlyFiles: true, followSymlinks: false })) {
      if (eligible?.() === false) return [];
      const path = join(root, name);
      try {
        const stat = lstatSync(path);
        if (!stat.isFile() || stat.mtimeMs < cutoff || stat.mtimeMs > quietBefore || stat.size > MAX_SESSION_BYTES) {
          counts.skipped++;
          continue;
        }
        newest.push({ path, updatedAt: Math.floor(stat.mtimeMs) });
        newest.sort((a, b) => b.updatedAt - a.updatedAt || a.path.localeCompare(b.path));
        if (newest.length > MAX_FILES_PER_RUNTIME) {
          newest.pop();
          counts.skipped++;
        }
      } catch {
        counts.errors++;
        onDiagnostic?.("read_failed");
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      counts.errors++;
      onDiagnostic?.("read_failed");
    }
  }
  return newest;
}

export async function* readNativeHistory(options: {
  env?: Env; now?: number; counts?: NativeHistoryScanCounts;
  eligible?(): boolean; onDiagnostic?(code: NativeHistoryDiagnostic): void;
} = {}): AsyncGenerator<NativeHistorySession> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now();
  const cutoff = now - MAX_AGE_MS;
  const quietBefore = now - QUIET_MS;
  const counts = options.counts ?? { skipped: 0, errors: 0 };
  const sources = [
    { source: "claude", root: join(claudeStateHome(claudeLaunchEnv(env)), "projects"), pattern: "*/*.jsonl" },
    { source: "codex", root: join(codexStateHome(env), "sessions"), pattern: "**/rollout-*.jsonl" },
  ] as const;
  for (const { source, root, pattern } of sources) {
    if (options.eligible?.() === false) return;
    const seen = new Set<string>();
    const files = await recentFiles(root, pattern, cutoff, quietBefore, counts, options.eligible, options.onDiagnostic);
    for (const { path } of files) {
      if (options.eligible?.() === false) return;
      let fd: number | undefined;
      let session: ReturnType<typeof parseTranscript>;
      try {
        // Bun.file has no no-follow open option. Pin the regular file to its descriptor
        // before reading it so replacing the path cannot redirect the import.
        fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size > MAX_SESSION_BYTES || stat.mtimeMs < cutoff || stat.mtimeMs > quietBefore) {
          counts.skipped++;
          continue;
        }
        const bytes = await Bun.file(fd).slice(0, stat.size).arrayBuffer();
        if (options.eligible?.() === false) return;
        const after = fstatSync(fd);
        const current = lstatSync(path);
        if (stat.dev !== current.dev || stat.ino !== current.ino ||
            stat.size !== after.size || stat.mtimeMs !== after.mtimeMs || stat.ctimeMs !== after.ctimeMs) {
          counts.skipped++;
          continue;
        }
        try {
          session = parseTranscript(source, new TextDecoder("utf-8", { fatal: true }).decode(bytes), Math.floor(stat.mtimeMs));
        } catch {
          session = "malformed";
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") counts.skipped++;
        else {
          counts.errors++;
          options.onDiagnostic?.("read_failed");
        }
        continue;
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
      if (session === "malformed") {
        counts.errors++;
        options.onDiagnostic?.("bad_transcript");
        continue;
      }
      if (!session || seen.has(session.sessionId)) {
        counts.skipped++;
        continue;
      }
      seen.add(session.sessionId);
      yield session;
    }
  }
}
