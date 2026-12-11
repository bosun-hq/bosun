import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs"; // Bun.write cannot exclusively create a file with a private mode.
import { isIP } from "node:net";
import { join } from "node:path";
import type { Env } from "../config.ts";
import { spawnProject } from "../project-spawn.ts";
import { publicHttps, type BrokerFetch } from "./public-https.ts";
import { containsCredential } from "./response-screen.ts";
import { hasOnly, secretTools } from "./tools.ts";
import { CODEX } from "../runtimes/codex.ts";

export interface HttpConsumer {
  kind: "http";
  host: string;
  header: string;
  scheme: string;
}

/** Daemon-owned configuration. MCP callers never choose the executable, arguments, or environment. */
export interface RuntimeLogin {
  runtime: string;
  argv: readonly [string, ...string[]];
  env?: Env;
  cwd?: string;
}

export interface SecretFetchInput {
  request: string;
  method: string;
  path: string;
  query?: Record<string, string>;
  body?: string;
}

const HTTP_METHODS = new Set<string>(secretTools[1].inputSchema.properties.method.enum);
const UNSAFE_HEADERS = /^(?:(?:host|connection|content-length|transfer-encoding|expect|upgrade|te|trailer|forwarded|keep-alive|content-encoding|accept-encoding)$|proxy-|x-forwarded-)/i;
const MAX_BODY = 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function parseConsumer(value: unknown): HttpConsumer | null {
  if (!hasOnly(value, ["kind", "host", "header", "scheme"])) return null;
  const { kind, host, header, scheme } = value;
  if (kind !== "http" || typeof host !== "string" || host.length > 253 ||
      !/^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(host) ||
      typeof header !== "string" || !/^[a-z\d!#$%&'*+.^_`|~-]{1,128}$/i.test(header) || UNSAFE_HEADERS.test(header) ||
      typeof scheme !== "string" || !/^[a-z\d._~-]{0,64}$/i.test(scheme)) return null;
  const normalized = host.toLowerCase();
  try {
    const hostname = new URL(`https://${host}/`).hostname;
    return hostname === normalized && !isIP(hostname) && !/(?:\.localhost|\.local|\.internal)$/.test(hostname) && hostname !== "localhost.localdomain"
      ? { kind, host: normalized, header, scheme } : null;
  } catch {
    return null;
  }
}

export function validHeaderValue(value: Uint8Array): boolean {
  // Fetch normalizes surrounding whitespace and cannot send arbitrary UTF-8 verbatim in a header.
  return /^[!-~](?:[ -~]*[!-~])?$/.test(decoder.decode(value));
}

/** Build an origin-relative URL without ever replacing the bound authority. */
type FetchRequest = { method: string; path: string; query: unknown; body: string | undefined };
export type { BrokerFetch } from "./public-https.ts";
const publicFetch = publicHttps();

function requestUrl(host: string, input: FetchRequest): URL | null {
  if (!HTTP_METHODS.has(input.method) || typeof input.path !== "string" ||
      !/^\/(?!\/)[^\\?#\x00-\x20\x7f]*$/.test(input.path) ||
      (input.body !== undefined && (typeof input.body !== "string" || encoder.encode(input.body).length > MAX_BODY ||
        input.method === "GET" || input.method === "HEAD"))) return null;
  const url = new URL(input.path, `https://${host}/`);
  if (url.protocol !== "https:" || url.host !== host || url.username || url.password) return null;
  if (input.query !== undefined) {
    if (!input.query || typeof input.query !== "object" || Array.isArray(input.query)) return null;
    for (const [key, part] of Object.entries(input.query)) {
      if (typeof part !== "string") return null;
      url.searchParams.append(key, part);
    }
  }
  return url;
}

async function readBody(response: Response): Promise<string | null> {
  const stream = response.body?.getReader();
  if (!stream) return "";
  let bytes = 0;
  let text = "";
  const utf8 = new TextDecoder();
  try {
    for (;;) {
      const next = await stream.read();
      if (next.done) return text + utf8.decode();
      bytes += next.value.length;
      if (bytes > MAX_BODY) {
        await stream.cancel();
        return null;
      }
      text += utf8.decode(next.value, { stream: true });
    }
  } finally {
    stream.releaseLock();
  }
}

/** Serve only the bound consumer. Manual redirects keep headers and bodies off every redirected request. */
export async function fetchWithSecret(
  consumer: HttpConsumer, value: Uint8Array, input: FetchRequest, signal: AbortSignal, transport: BrokerFetch = publicFetch,
): Promise<{ status: number; body: string } | null> {
  try {
    const url = requestUrl(consumer.host, input);
    if (!url || signal.aborted) return null;
    const secret = decoder.decode(value);
    const header = consumer.scheme ? `${consumer.scheme} ${secret}` : secret;
    const response = await transport(url, {
      method: input.method, headers: { [consumer.header]: header },
      ...(input.body !== undefined ? { body: input.body } : {}),
      redirect: "manual", signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      tls: { rejectUnauthorized: true }, proxy: false, verbose: false,
    });
    const text = await readBody(response);
    return text === null || containsCredential(text, secret) ? null : { status: response.status, body: text };
  } catch {
    // Transport errors can quote request data.
    return null;
  }
}

/** Called at process startup before endpoints or mailbox processing can begin. */
export function resetSecretDirectory(directory: string): void {
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
}

export function writeSecretFile(directory: string, runtimeGen: string, request: string, value: Uint8Array): string {
  const generation = join(directory, runtimeGen);
  mkdirSync(generation, { mode: 0o700, recursive: true });
  chmodSync(generation, 0o700);
  const path = join(generation, request);
  try {
    writeFileSync(path, value, { flag: "wx", mode: 0o600 });
    chmodSync(path, 0o600);
  } catch (error) {
    if ((error as { code?: string }).code !== "EEXIST") rmSync(path, { force: true });
    throw error;
  }
  return path;
}

/** Linux requires Yama and a non-dumpable daemon. Other platforms require a verified daemon probe. */
export async function memoryProtected(): Promise<boolean> {
  if (process.platform !== "linux") return false;
  try {
    // Bun has no process API for prctl. The libc entry point takes an int followed by unsigned longs.
    const { dlopen, FFIType } = await import("bun:ffi");
    const libc = dlopen("libc.so.6", {
      prctl: { args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64], returns: FFIType.i32 },
    });
    try {
      const PR_GET_DUMPABLE = 3;
      const PR_SET_DUMPABLE = 4;
      if (libc.symbols.prctl(PR_SET_DUMPABLE, 0n, 0n, 0n, 0n) !== 0 ||
          libc.symbols.prctl(PR_GET_DUMPABLE, 0n, 0n, 0n, 0n) !== 0) return false;
    } finally {
      libc.close();
    }
    return /^[1-3]$/.test((await Bun.file("/proc/sys/kernel/yama/ptrace_scope").text()).trim());
  } catch {
    return false;
  }
}

export function codexLogin(executable: string, env?: Env, cwd?: string): RuntimeLogin {
  return {
    runtime: CODEX.id,
    argv: [executable, "-c", "analytics.enabled=false", "-c", "feedback.enabled=false",
      "-c", 'otel.exporter="none"', "-c", 'otel.trace_exporter="none"', "-c", 'otel.metrics_exporter="none"',
      "login", "--with-api-key"],
    ...(env ? { env } : {}),
    ...(cwd ? { cwd } : {}),
  };
}

export async function runRuntimeLogin(login: RuntimeLogin, value: Uint8Array, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false;
  const proc = spawnProject({
    cmd: [...login.argv],
    stdin: value, stdout: "ignore", stderr: "ignore",
    ...(login.env ? { env: login.env } : {}),
    ...(login.cwd ? { cwd: login.cwd } : {}),
  });
  const stop = () => proc.kill("SIGKILL");
  signal.addEventListener("abort", stop, { once: true });
  try {
    await proc.launched;
    return (await proc.exited) === 0 && !signal.aborted;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}
