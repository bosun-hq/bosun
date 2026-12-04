// Local private IPC for `bosun artifact push|list|rm` CLI commands.
// Note: Bun does not provide O_CREAT|O_EXCL mode-0600 atomic write/rename or timingSafeEqual without node:fs/node:crypto.
import { timingSafeEqual } from "node:crypto";
import { closeSync, constants, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ARTIFACT_KINDS, isArtifactId, MAX_ARTIFACT_FILE_BYTES, type ArtifactKind } from "@bosun/protocol";
import { type ParsedArgs, UsageError, flagString, rejectUnknown } from "../args.ts";
import { type Env, bosunHome } from "../config.ts";
import { hasOnly } from "../secrets/tools.ts";
import { ArtifactError } from "./pack.ts";
import type { ArtifactService, ArtifactSummary } from "./service.ts";

export interface ArtifactIpcDescriptor {
  url: string;
  token: string;
  pid: number;
}

export interface ArtifactIpcHandle {
  url: string;
  /** Issues a thread-scoped bearer token (passed to a managed session via env, never argv). */
  issueSessionToken(thread: string, live: () => boolean, readOnly?: () => boolean): { token: string; revoke: () => void };
  close(): void;
}

const MAX_CONCURRENT_IPC_REQUESTS = 8;
const enc = new TextEncoder();

function ctEqual(a: string, b: string): boolean {
  const ba = enc.encode(a);
  const bb = enc.encode(b);
  return ba.byteLength === bb.byteLength && timingSafeEqual(ba, bb);
}

function writeAtomicPrivateFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${crypto.randomUUID()}.tmp`;
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    const bytes = enc.encode(content);
    let offset = 0;
    while (offset < bytes.byteLength) {
      offset += writeSync(fd, bytes, offset, bytes.byteLength - offset);
    }
  } catch (err) {
    closeSync(fd);
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
  closeSync(fd);
  try {
    renameSync(tmp, path);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

export function artifactIpcPath(home: string): string {
  return join(home, "artifact-ipc.json");
}

function validateLoopbackUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("bosund artifact IPC URL is invalid.");
  }
  if (
    parsed.protocol !== "http:" ||
    parsed.hostname !== "127.0.0.1" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    (parsed.pathname !== "/" && parsed.pathname !== "") ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new Error("bosund artifact IPC URL must be a plain http://127.0.0.1:<port> loopback origin.");
  }
  return parsed.origin;
}

/**
 * Starts the daemon's local loopback HTTP IPC for `bosun artifact` CLI calls.
 * Security: `writeDescriptor` defaults to `false` so no thread-unscoped operator token is left on disk
 * where same-UID managed agent sessions could read it to impersonate other threads. Managed sessions
 * authenticate exclusively via per-session, thread-scoped `BOSUN_ARTIFACT_TOKEN` env vars.
 */
export function serveArtifactIpc(
  home: string,
  service: ArtifactService,
  options: { writeDescriptor?: boolean } = {},
): ArtifactIpcHandle {
  const shouldWrite = options.writeDescriptor === true;
  const daemonToken = shouldWrite ? `${crypto.randomUUID()}${crypto.randomUUID()}` : null;
  const sessionTokens = new Map<string, { thread: string; live: () => boolean; readOnly: () => boolean }>();
  let activeRequests = 0;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: 20 * 1024 * 1024,
    async fetch(req, srv) {
      const origin = req.headers.get("Origin");
      if (req.headers.get("Host") !== srv.url.host || (origin !== null && origin !== srv.url.origin)) {
        return new Response(null, { status: 403 });
      }
      const auth = req.headers.get("Authorization") ?? "";
      const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      let boundThread: string | undefined;
      let sessionLive: (() => boolean) | undefined;
      let sessionReadOnly: (() => boolean) | undefined;

      if (daemonToken && bearer && ctEqual(bearer, daemonToken)) {
        boundThread = undefined; // Explicit opt-in operator token (tests/local operator only).
      } else if (bearer) {
        let matched: { thread: string; live: () => boolean; readOnly: () => boolean } | undefined;
        for (const [token, entry] of sessionTokens) {
          if (ctEqual(bearer, token)) matched = entry;
        }
        if (!matched) return new Response(null, { status: 401 });
        if (!matched.live()) return Response.json({ error: "stale_session" }, { status: 403 });
        boundThread = matched.thread;
        sessionLive = matched.live;
        sessionReadOnly = matched.readOnly;
      } else {
        return new Response(null, { status: 401 });
      }

      if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
      if (activeRequests >= MAX_CONCURRENT_IPC_REQUESTS) {
        return new Response(null, { status: 503 });
      }
      activeRequests += 1;

      try {
        const pathname = new URL(req.url).pathname;
        const body: unknown = await req.json().catch(() => null);
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return Response.json({ error: "invalid", message: "Request body must be a JSON object." }, { status: 400 });
        }
        const record = body as Record<string, unknown>;
        if (record.thread !== undefined && typeof record.thread !== "string") {
          return Response.json({ error: "invalid", message: "thread must be a string." }, { status: 400 });
        }
        const requestedThread = typeof record.thread === "string" && record.thread.length > 0 ? record.thread : undefined;
        if (boundThread && requestedThread && requestedThread !== boundThread) {
          return Response.json({ error: "denied", message: "Session token is bound to a different thread." }, { status: 403 });
        }
        const thread = boundThread ?? requestedThread;
        if (!thread) {
          return Response.json({ error: "invalid", message: "BOSUN_THREAD_ID or --thread is required." }, { status: 400 });
        }

        if (pathname === "/v0/artifacts/push") {
          if (sessionReadOnly?.()) {
            throw new ArtifactError("read_only", "Read-only threads cannot publish artifacts.");
          }
          if (!hasOnly(record, ["thread", "path", "content", "title", "kind", "id"])) {
            throw new ArtifactError("invalid", "Unexpected field in push request.");
          }
          if (record.path !== undefined && typeof record.path !== "string") {
            throw new ArtifactError("invalid", "path must be a string.");
          }
          if (record.content !== undefined && typeof record.content !== "string") {
            throw new ArtifactError("invalid", "content must be a string.");
          }
          if (record.title !== undefined && typeof record.title !== "string") {
            throw new ArtifactError("invalid", "title must be a string.");
          }
          if (record.kind !== undefined && (typeof record.kind !== "string" || !(ARTIFACT_KINDS as readonly string[]).includes(record.kind))) {
            throw new ArtifactError("invalid", "kind must be html, markdown, text, or site.");
          }
          if (record.id !== undefined && (typeof record.id !== "string" || !isArtifactId(record.id))) {
            throw new ArtifactError("invalid", "id must be a valid artifact id.");
          }
          // Disable Bun's 10s idle timeout for large (up to 52 MiB) BSB0 blob uploads.
          srv.timeout(req, 0);
          const summary = await service.publish(
            thread,
            {
              ...(record.path !== undefined && { path: record.path }),
              ...(record.content !== undefined && { content: record.content }),
              ...(record.title !== undefined && { title: record.title }),
              ...(record.kind !== undefined && { kind: record.kind as ArtifactKind }),
              ...(record.id !== undefined && { id: record.id }),
            },
            sessionLive
              ? { isLive: sessionLive, signal: req.signal, ...(sessionReadOnly && { readOnly: sessionReadOnly }) }
              : { signal: req.signal },
          );
          return Response.json(summary);
        }
        if (pathname === "/v0/artifacts/list") {
          if (!hasOnly(record, ["thread", "includeDeleted"])) {
            throw new ArtifactError("invalid", "Unexpected field in list request.");
          }
          if (record.includeDeleted !== undefined && typeof record.includeDeleted !== "boolean") {
            throw new ArtifactError("invalid", "includeDeleted must be a boolean.");
          }
          const artifacts = service.list(thread, record.includeDeleted === true);
          return Response.json({ artifacts });
        }
        if (pathname === "/v0/artifacts/rm") {
          if (sessionReadOnly?.()) {
            throw new ArtifactError("read_only", "Read-only threads cannot delete artifacts.");
          }
          if (!hasOnly(record, ["thread", "id"]) || typeof record.id !== "string") {
            throw new ArtifactError("invalid", "Artifact id is required.");
          }
          const summary = service.delete(thread, record.id);
          return Response.json(summary);
        }
        return new Response(null, { status: 404 });
      } catch (error) {
        if (error instanceof ArtifactError) {
          if (error.code === "denied" && sessionLive && !sessionLive()) {
            return Response.json({ error: "stale_session", message: "Artifact session is no longer active." }, { status: 403 });
          }
          const status =
            error.code === "not_found" ? 404 :
            error.code === "too_large" ? 413 :
            error.code === "denied" || error.code === "read_only" ? 403 :
            error.code === "conflict" ? 409 :
            400;
          return Response.json({ error: error.code, message: error.message }, { status });
        }
        return Response.json({ error: "unavailable", message: "Artifact IPC error." }, { status: 500 });
      } finally {
        activeRequests -= 1;
      }
    },
  });

  const url = server.url.origin;
  const descPath = artifactIpcPath(home);
  if (shouldWrite && daemonToken) {
    try {
      const payload: ArtifactIpcDescriptor = { url, token: daemonToken, pid: process.pid };
      writeAtomicPrivateFile(descPath, JSON.stringify(payload));
    } catch {
      // Best-effort descriptor file.
    }
  }

  return {
    url,
    issueSessionToken(thread, live, readOnly = () => false) {
      const token = `${crypto.randomUUID()}${crypto.randomUUID()}`;
      sessionTokens.set(token, { thread, live, readOnly });
      return {
        token,
        revoke: () => { sessionTokens.delete(token); },
      };
    },
    close() {
      sessionTokens.clear();
      server.stop(true);
      if (shouldWrite) {
        try { unlinkSync(descPath); } catch { /* ignore */ }
      }
    },
  };
}

// ── CLI implementation: `bosun artifact push|list|rm` ────────────────────────

export interface ArtifactCliIO {
  out(text: string): void;
  err(text: string): void;
  env: Env;
  cwd?: string;
  readStdin?(): Promise<string>;
  fetch?: typeof fetch;
}

const ARTIFACT_USAGE = `usage:
  bosun artifact push <file|dir|-> [--title T] [--type html|markdown|text|site] [--id ID] [--thread ID] [--json]
  bosun artifact list [--all] [--thread ID] [--json]
  bosun artifact rm <id> [--thread ID] [--json]`;

async function resolveIpcTarget(env: Env): Promise<{ url: string; token: string }> {
  const envUrl = env.BOSUN_ARTIFACT_URL;
  const envToken = env.BOSUN_ARTIFACT_TOKEN;
  if (envUrl && envToken) {
    return { url: validateLoopbackUrl(envUrl), token: envToken };
  }
  // Never fall back to a shared daemon descriptor inside a managed thread session.
  if (env.BOSUN_THREAD_ID || envUrl || envToken) {
    throw new Error("bosund artifact session IPC credentials (BOSUN_ARTIFACT_URL / BOSUN_ARTIFACT_TOKEN) are incomplete.");
  }

  const descPath = artifactIpcPath(bosunHome(env));
  const file = Bun.file(descPath);
  if (!(await file.exists())) {
    throw new Error("bosund artifact IPC is not available. Run inside a managed Bosun session or start bosund with operator IPC enabled.");
  }
  const parsed = await file.json().catch(() => null) as Partial<ArtifactIpcDescriptor> | null;
  if (!parsed || typeof parsed.url !== "string" || typeof parsed.token !== "string") {
    throw new Error("bosund artifact IPC descriptor is invalid.");
  }
  return { url: validateLoopbackUrl(parsed.url), token: parsed.token };
}

async function readBoundedStdin(maxBytes: number): Promise<string> {
  const reader = Bun.stdin.stream().getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error(`too_large: stdin exceeds the ${maxBytes} byte single-file artifact limit.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    combined.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(combined);
}

export async function cmdArtifact(args: ParsedArgs, io: ArtifactCliIO): Promise<number> {
  const sub = args.positionals[1];
  if (!sub || sub === "help") {
    io.out(`${ARTIFACT_USAGE}\n`);
    return sub === "help" ? 0 : 2;
  }

  const doFetch = io.fetch ?? fetch;
  const callIpc = async <T>(path: string, payload: Record<string, unknown>): Promise<T> => {
    const target = await resolveIpcTarget(io.env);
    const res = await doFetch(`${target.url}${path}`, {
      method: "POST",
      redirect: "error",
      proxy: false,
      headers: {
        Authorization: `Bearer ${target.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    } as RequestInit);
    const data = await res.json().catch(() => null) as Record<string, unknown> | null;
    if (!res.ok) {
      const code = typeof data?.error === "string" ? data.error : `http_${res.status}`;
      const msg = typeof data?.message === "string" ? data.message : code;
      throw new Error(`${code}: ${msg}`);
    }
    return data as T;
  };

  switch (sub) {
    case "push": {
      rejectUnknown(args, ["title", "type", "id", "thread", "json"]);
      const source = args.positionals[2];
      if (!source || args.positionals.length !== 3) {
        throw new UsageError("usage: bosun artifact push <file|dir|-> [--title T] [--type K] [--id ID] [--thread ID] [--json]");
      }
      const title = flagString(args, "title");
      const kind = flagString(args, "type");
      const id = flagString(args, "id");
      const thread = flagString(args, "thread") ?? io.env.BOSUN_THREAD_ID;
      const json = args.flags.has("json");
      if (kind !== undefined && !(ARTIFACT_KINDS as readonly string[]).includes(kind)) {
        throw new UsageError(`--type must be one of ${ARTIFACT_KINDS.join(", ")}`);
      }
      if (id !== undefined && !isArtifactId(id)) {
        throw new UsageError("--id must be a valid artifact id (art_...)");
      }

      let body: Record<string, unknown>;
      if (source === "-") {
        const content = io.readStdin ? await io.readStdin() : await readBoundedStdin(MAX_ARTIFACT_FILE_BYTES);
        if (enc.encode(content).byteLength > MAX_ARTIFACT_FILE_BYTES) {
          throw new Error(`too_large: stdin exceeds the ${MAX_ARTIFACT_FILE_BYTES} byte single-file artifact limit.`);
        }
        body = {
          ...(thread && { thread }),
          content,
          ...(title !== undefined && { title }),
          ...(kind !== undefined && { kind }),
          ...(id !== undefined && { id }),
        };
      } else {
        const abs = resolve(io.cwd ?? process.cwd(), source);
        body = {
          ...(thread && { thread }),
          path: abs,
          ...(title !== undefined && { title }),
          ...(kind !== undefined && { kind }),
          ...(id !== undefined && { id }),
        };
      }

      const summary = await callIpc<ArtifactSummary>("/v0/artifacts/push", body);
      if (json) {
        io.out(`${JSON.stringify(summary, null, 2)}\n`);
      } else {
        io.out(`${summary.artifact}\n`);
      }
      return 0;
    }

    case "list": {
      rejectUnknown(args, ["all", "thread", "json"]);
      if (args.positionals.length !== 2) {
        throw new UsageError("usage: bosun artifact list [--all] [--thread ID] [--json]");
      }
      const thread = flagString(args, "thread") ?? io.env.BOSUN_THREAD_ID;
      const includeDeleted = args.flags.has("all");
      const json = args.flags.has("json");
      const result = await callIpc<{ artifacts: ArtifactSummary[] }>("/v0/artifacts/list", {
        ...(thread && { thread }),
        includeDeleted,
      });
      if (json) {
        io.out(`${JSON.stringify(result.artifacts, null, 2)}\n`);
      } else if (result.artifacts.length === 0) {
        io.out("No artifacts.\n");
      } else {
        for (const a of result.artifacts) {
          const size = a.bytes !== undefined ? `${a.bytes}B` : "-";
          io.out(`${a.artifact}\tv${a.version}\t${a.kind}\t${a.state}\t${size}\t${a.title}\n`);
        }
      }
      return 0;
    }

    case "rm": {
      rejectUnknown(args, ["thread", "json"]);
      const id = args.positionals[2];
      if (!id || args.positionals.length !== 3 || !isArtifactId(id)) {
        throw new UsageError("usage: bosun artifact rm <art_id> [--thread ID] [--json]");
      }
      const thread = flagString(args, "thread") ?? io.env.BOSUN_THREAD_ID;
      const json = args.flags.has("json");
      const summary = await callIpc<ArtifactSummary>("/v0/artifacts/rm", {
        ...(thread && { thread }),
        id,
      });
      if (json) {
        io.out(`${JSON.stringify(summary, null, 2)}\n`);
      } else {
        io.out(`${summary.artifact} deleted\n`);
      }
      return 0;
    }

    default:
      throw new UsageError(`unknown artifact subcommand: ${sub}\n${ARTIFACT_USAGE}`);
  }
}
