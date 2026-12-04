import { rmSync } from "node:fs"; // Remove private files synchronously before replying to a delete command.
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { canonicalBytes, canonicalize, openSealedBox, sha256 } from "@bosun/crypto";
import { openCommand, type DeviceIdentity, type DeviceList } from "@bosun/identity";
import { b64u, fromB64u, ProtocolError, type RecordBody } from "@bosun/protocol";
import {
  fetchWithSecret, memoryProtected, parseConsumer, resetSecretDirectory, runRuntimeLogin, validHeaderValue, writeSecretFile,
  type BrokerFetch, type HttpConsumer, type RuntimeLogin, type SecretFetchInput,
} from "./delivery.ts";

import { hasOnly, secretTools, toolResult } from "./tools.ts";

export { secretTools } from "./tools.ts";
export { codexLogin, type HttpConsumer, type RuntimeLogin, type SecretFetchInput } from "./delivery.ts";

export const SECRET_OPS: ReadonlySet<string> = new Set(["secret_provide", "secret_decline", "secret_delete"]);
export type SecretEndpoint = ReturnType<SecretService["attach"]>;

const REQUEST_MS = 30 * 60_000;
const DEFAULT_TTL = 24 * 60 * 60;
// Protocol §5.1 retains authenticated command outcomes for seven days.
const REPLAY_MS = 7 * 24 * 60 * 60_000;
const MAX_TIMER = 2 ** 31 - 1;
const component = /^[a-z\d_-]{1,128}$/i;
const encoder = new TextEncoder();

export interface SecretSession {
  thread: string;
  session: string;
  runtimeGen: string;
  runtime: string;
  runtimeEpoch?: number;
}

export interface SecretRequestInput {
  label: string;
  reason: string;
  url?: string;
  consumer?: HttpConsumer | null;
  ttlSec?: number;
}

type Delivery = "use" | "runtime_login" | "file";
type Cancellation = "expired" | "runtime_restarted" | "runtime_switched" | "deleted";
export type SecretRequestResult =
  | { status: "provided"; request: string; delivery: "use" | "runtime_login" }
  | { status: "provided"; request: string; delivery: "file"; path: string }
  | { status: "declined"; message: "declined by user" }
  | { status: "cancelled"; reason: Cancellation };
export type SecretCommandResult = { ok: true } | { ok: false; code: string };
type Entry = { thread: string; record: RecordBody };
const requestProperties = secretTools[0].inputSchema.properties;
const fetchProperties = secretTools[1].inputSchema.properties;

export interface SecretServiceOptions {
  home: string;
  machine: DeviceIdentity;
  /** Standalone envelope handling for callers without a daemon command ledger. */
  standalone?: { devices: DeviceList; database: Database };
  writer(thread: string): string | null;
  write(thread: string, record: RecordBody): void;
  /** Indexed lookup of the latest local item version for command checks after in-memory state is retired. */
  read(thread: string, item: string): RecordBody | null;
  /** Latest secret card version per item, reconstructed from the local projection before accepting commands. */
  previous(): Iterable<Entry>;
  /** Configured by bosund. An agent cannot supply this callback or select another runtime. */
  logins?: readonly RuntimeLogin[];
  /** Trusted platform check. The default verifies the Linux policy and fails closed elsewhere. */
  verifyMemoryProtection?: () => Promise<boolean>;
  now?: () => number;
  /** Test transport for a local HTTPS fixture. Production uses the DNS-pinned HTTPS transport. */
  fetch?: BrokerFetch;
}

export function secretBind(fields: {
  request: string; label: string; consumer: HttpConsumer | null; login: { runtime: string } | null;
  ttlSec: number; target: string; expiresAt: number; runtimeGen: string;
}): string {
  return b64u(sha256(canonicalBytes(fields)));
}

interface Request {
  scope: SecretSession;
  record: RecordBody;
  request: string;
  bind: string;
  expiresAt: number;
  ttlSec: number;
  consumer: HttpConsumer | null;
  login: RuntimeLogin | null;
  lifecycle: AbortController;
  resolve(result: SecretRequestResult): void;
  timer?: ReturnType<typeof setTimeout>;
  grant?: { deleteAt: number; value?: Uint8Array; path?: string };
  resolving: boolean;
}

const rejected = (code: string): SecretCommandResult => ({ ok: false, code });
const accepted: SecretCommandResult = { ok: true };
const outcomeCode = (result: SecretCommandResult) => result.ok ? "accepted" : result.code;
const decodeOutcome = (code: string): SecretCommandResult => code === "accepted" ? accepted : rejected(code);

function secretValue(machine: DeviceIdentity, sealed: unknown, request: string, bind: string): Uint8Array | null {
  if (typeof sealed !== "string") return null;
  let bytes: Uint8Array | undefined;
  try {
    bytes = openSealedBox(machine.box.secretKey, fromB64u(sealed));
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const parsed = JSON.parse(text);
    if (!parsed || Object.keys(parsed).length !== 3 || parsed.request !== request || parsed.bind !== bind ||
        typeof parsed.value !== "string" || parsed.value.length === 0 || canonicalize(parsed) !== text) return null;
    return encoder.encode(parsed.value);
  } catch {
    return null;
  } finally {
    bytes?.fill(0);
  }
}

/** The machine-local request/command service. The MCP host binds tools using attach(), never a model argument. */
export class SecretService {
  private readonly directory: string;
  private readonly now: () => number;
  private readonly requests = new Map<string, Request>();
  private readonly sessions = new Map<string, { scope: SecretSession }>();
  private readonly inFlight = new Map<string, { digest: string; result: Promise<SecretCommandResult> }>();
  private closed = false;
  private nextReplayPurge = 0;

  private constructor(private readonly options: SecretServiceOptions, private readonly protectedMemory: boolean) {
    this.directory = join(options.home, "secrets");
    this.now = options.now ?? Date.now;
  }

  static async open(options: SecretServiceOptions): Promise<SecretService> {
    const protectedMemory = await Promise.resolve().then(options.verifyMemoryProtection ?? memoryProtected).catch(() => false);
    const service = new SecretService(options, protectedMemory);
    resetSecretDirectory(service.directory);
    const db = options.standalone?.database;
    db?.exec(`CREATE TABLE IF NOT EXISTS secret_command_results (
      sender TEXT NOT NULL, id TEXT NOT NULL, digest TEXT NOT NULL, outcome TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY (sender, id)
    ) STRICT`);
    // A crash between the intent and completion is uncertain. Never run the old delivery again.
    db?.query("UPDATE secret_command_results SET outcome = 'stale_secret' WHERE outcome = 'pending'").run();
    service.purgeReplays();
    service.recoverPrevious(options.previous());
    return service;
  }

  /** The daemon calls this after verifying that the thread can append recovery records. */
  recoverPrevious(entries: Iterable<Entry>): void {
    const { options } = this;
    for (const { thread, record } of entries) {
      const resolution = record.data.resolution as { delivery?: Delivery } | undefined;
      if (record.kind !== "secret_request" || options.writer(thread) !== options.machine.device ||
          record.data.target !== options.machine.device ||
          !(record.status === "waiting" || (record.status === "completed" && resolution?.delivery !== "runtime_login"))) continue;
      options.write(thread, { ...record, ts: this.now(), status: "cancelled", data: { ...record.data, reason: "runtime_restarted" } });
    }
  }

  /** Bind an MCP endpoint to trusted runtime identity. A reconnect to the same session preserves its grants. */
  attach(input: SecretSession, login?: RuntimeLogin) {
    if (this.closed || this.options.writer(input.thread) !== this.options.machine.device ||
        !component.test(input.runtimeGen) || !input.session || !input.runtime) throw new Error("cannot attach secret session");
    const previous = this.sessions.get(input.thread)?.scope;
    const sameRuntime = previous?.session === input.session && previous.runtimeGen === input.runtimeGen &&
      previous.runtime === input.runtime && (previous.runtimeEpoch ?? 0) === (input.runtimeEpoch ?? 0);
    if (previous && !sameRuntime) this.detach(previous);
    const scope = sameRuntime ? previous : Object.freeze({ ...input });
    const attachment = { scope };
    this.sessions.set(scope.thread, attachment);
    return {
      requestSecret: (run: string, request: SecretRequestInput) => this.requestSecret(scope, run, request, login),
      secretFetch: (input: SecretFetchInput) => this.secretFetch(scope, input),
      callTool: async (name: string, args: unknown, activeRun: string | null) => {
        try {
          if (name === "request_secret" && activeRun) {
            const result = await this.requestSecret(scope, activeRun, args, login);
            if (result.status === "declined") return toolResult(result.message, true);
            return toolResult(JSON.stringify(result), result.status === "cancelled");
          }
          if (name === "secret_fetch") {
            const result = await this.secretFetch(scope, args);
            if (result) return toolResult(JSON.stringify(result));
          }
        } catch {
          // Never forward arbitrary errors from the record sink or delivery.
        }
        return toolResult("Secret tool call rejected.", true);
      },
      close: (reason?: "runtime_switched") => {
        if (this.sessions.get(scope.thread) === attachment) this.detach(scope, reason);
      },
    };
  }

  private checkSession(scope: SecretSession): boolean {
    return !this.closed && this.sessions.get(scope.thread)?.scope === scope &&
      this.options.writer(scope.thread) === this.options.machine.device;
  }

  private requestSecret(scope: SecretSession, run: string, input: unknown, adapterLogin?: RuntimeLogin): Promise<SecretRequestResult> {
    if (!this.checkSession(scope)) throw new Error("stale secret session");
    const now = this.now();
    if (!hasOnly(input, Object.keys(requestProperties))) throw new Error("invalid secret request");
    const { label, reason, url, consumer: proposed, ttlSec = DEFAULT_TTL } = input;
    if (!run || typeof label !== "string" || !label.trim() || label.length > requestProperties.label.maxLength ||
        typeof reason !== "string" || !reason.trim() || reason.length > requestProperties.reason.maxLength ||
        typeof ttlSec !== "number" || !Number.isSafeInteger(ttlSec) || ttlSec <= 0 ||
        !Number.isSafeInteger(now + ttlSec * 1000)) throw new Error("invalid secret request");
    if (url !== undefined) {
      try {
        if (typeof url !== "string" || url.length > requestProperties.url.maxLength) throw new Error();
        const link = new URL(url);
        if (link.protocol !== "https:" || link.username || link.password) throw new Error();
      } catch {
        throw new Error("invalid secret request URL");
      }
    }
    const parsed = proposed == null ? null : parseConsumer(proposed);
    if (proposed != null && !parsed) throw new Error("invalid secret consumer");
    const consumer = this.protectedMemory ? parsed : null;
    const configuredLogin = adapterLogin ?? this.options.logins?.find(entry => entry.runtime === scope.runtime);
    const login = this.protectedMemory && configuredLogin?.runtime === scope.runtime ? configuredLogin : null;
    const request = `sec_${crypto.randomUUID()}`;
    const expiresAt = now + REQUEST_MS;
    const fields = { request, label, consumer, login: login ? { runtime: login.runtime } : null,
      ttlSec, expiresAt, target: this.options.machine.device, runtimeGen: scope.runtimeGen };
    const bind = secretBind(fields);
    const record: RecordBody = {
      item: `itm_${crypto.randomUUID()}`, kind: "secret_request", run, ts: now, status: "waiting",
      data: { ...fields, bind, reason, ...(scope.runtimeEpoch && { runtimeEpoch: scope.runtimeEpoch }), ...(url !== undefined ? { url } : {}) },
    };
    const { promise, resolve } = Promise.withResolvers<SecretRequestResult>();
    const state: Request = { scope, request, bind, expiresAt, ttlSec, consumer, login, record, resolve,
      lifecycle: new AbortController(), resolving: false };
    try {
      this.options.write(scope.thread, record);
    } catch {
      throw new Error("could not publish secret request");
    }
    this.requests.set(request, state);
    this.arm(state, expiresAt);
    return promise;
  }

  /** Authenticate the full envelope before reading the durable replay ledger. */
  async handleCommand(raw: unknown): Promise<SecretCommandResult> {
    const standalone = this.options.standalone;
    if (!standalone) return rejected("internal_error");
    let opened: ReturnType<typeof openCommand>;
    try {
      if (this.closed) return rejected("stale_secret");
      opened = openCommand(raw, { list: standalone.devices, me: this.options.machine });
    } catch (error) {
      const code = error instanceof ProtocolError ? error.code : "stale_secret";
      return rejected(code === "wrong_recipient" ? "not_target" : code);
    }
    const { envelope, body, sender } = opened;
    if (sender.role !== "client") return rejected("not_client");
    try {
      return await this.applyOnce(envelope.from, envelope.id, body);
    } catch {
      return rejected("internal_error");
    }
  }

  // Purge on startup and lazily before commands, with a one-minute throttle during steady traffic.
  private purgeReplays(): void {
    const now = this.now();
    if (now < this.nextReplayPurge) return;
    this.options.standalone?.database.query("DELETE FROM secret_command_results WHERE at <= ? AND outcome != 'pending'").run(now - REPLAY_MS);
    this.nextReplayPurge = now + 60_000;
  }

  private async applyOnce(from: string, id: string, body: { op: string; [key: string]: unknown }): Promise<SecretCommandResult> {
    this.purgeReplays();
    const db = this.options.standalone!.database;
    const key = `${from}\0${id}`;
    const { ckpt: _checkpoint, ...payload } = body;
    const digest = b64u(sha256(canonicalBytes(payload)));
    const running = this.inFlight.get(key);
    if (running) return running.digest === digest ? running.result : rejected("stale_secret");
    const saved = db.query<{ digest: string; outcome: string }, [string, string]>(
      "SELECT digest, outcome FROM secret_command_results WHERE sender = ? AND id = ?",
    ).get(from, id);
    if (saved) return saved.digest === digest ? decodeOutcome(saved.outcome) : rejected("stale_secret");
    db.query("INSERT INTO secret_command_results VALUES (?, ?, ?, 'pending', ?)").run(from, id, digest, this.now());
    const saveResult = (result: SecretCommandResult) => {
      db.query("UPDATE secret_command_results SET outcome = ? WHERE sender = ? AND id = ?")
        .run(outcomeCode(result), from, id);
      return result;
    };
    const commit = (write: () => void) => db.transaction(() => {
      saveResult(accepted);
      write();
    })();
    const result = Promise.resolve().then(() => this.applyAuthorized(body, from, commit))
      .then((result) => result.ok ? result : saveResult(result), () => saveResult(rejected("internal_error")))
      .finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, { digest, result });
    return result;
  }

  /** Apply an operation after envelope, role and checkpoint checks in the caller's command pipeline. */
  async applyAuthorized(
    body: { op: string; [key: string]: unknown }, from: string,
    commit: (write: () => void) => void, beforeLogin?: (card: RecordBody) => void,
  ): Promise<SecretCommandResult> {
    if (!SECRET_OPS.has(body.op)) return rejected("stale_secret");
    const fields = ["op", "ckpt", "thread", "item", "request", "bind", "origin"];
    if (body.op === "secret_provide") fields.push("sealed", "delivery");
    if (!hasOnly(body, fields)) return rejected("stale_secret");
    const { thread, item, request, bind } = body;
    if (this.closed || body.origin !== "user" || typeof thread !== "string") return rejected("stale_secret");
    if (this.options.writer(thread) !== this.options.machine.device) return rejected("not_target");
    if (typeof item !== "string" || typeof request !== "string" || typeof bind !== "string") return rejected("stale_secret");
    const scope = this.sessions.get(thread)?.scope;
    if (!scope) return rejected("stale_secret");
    const state = this.requests.get(request);
    const record = state?.record ?? this.options.read(thread, item);
    if ((state && state.scope !== scope) || record?.kind !== "secret_request" || record.item !== item ||
        record.data.request !== request || record.data.bind !== bind || record.data.target !== this.options.machine.device ||
        record.data.runtimeGen !== scope.runtimeGen || (record.data.runtimeEpoch ?? 0) !== (scope.runtimeEpoch ?? 0) ||
        (record.status === "cancelled" && (record.data.reason === "runtime_restarted" || record.data.reason === "runtime_switched"))) {
      return rejected("stale_secret");
    }
    if (!state) return this.applyRetired(thread, record, body.op, commit);
    if (body.op === "secret_delete") {
      if (!state.grant) return rejected("stale_secret");
      if (state.grant.deleteAt <= this.now()) {
        this.cancel(state, "expired");
        return rejected("expired");
      }
      commit(() => this.cancel(state, "deleted"));
      return accepted;
    }
    if (state.expiresAt <= this.now()) {
      if (state.record.status === "waiting" && !state.resolving) this.cancel(state, "expired");
      return rejected("expired");
    }
    if (state.record.status !== "waiting" || state.resolving) return rejected("already_resolved");
    if (body.op === "secret_decline") {
      commit(() => this.publish(state, "declined"));
      this.retire(state);
      state.resolve({ status: "declined", message: "declined by user" });
      return accepted;
    }
    const delivery = body.delivery;
    if (!(delivery === "file" || (delivery === "use" && state.consumer) || (delivery === "runtime_login" && state.login))) {
      return rejected("delivery_not_offered");
    }
    const value = secretValue(this.options.machine, body.sealed, state.request, state.bind);
    if (!value) return rejected("stale_secret");
    if (delivery === "use" && !validHeaderValue(value)) {
      value.fill(0);
      return rejected("stale_secret");
    }
    const providedAt = this.now();
    const deleteAt = providedAt + state.ttlSec * 1000;
    state.resolving = true;
    let path: string | undefined;
    try {
      if (delivery === "file") path = writeSecretFile(this.directory, state.scope.runtimeGen, state.request, value);
      if (delivery === "runtime_login") {
        beforeLogin?.(state.record);
        clearTimeout(state.timer);
        const signal = AbortSignal.any([state.lifecycle.signal, AbortSignal.timeout(Math.min(state.ttlSec * 1000, 30_000))]);
        const loggedIn = await runRuntimeLogin(state.login!, value, signal);
        value.fill(0);
        if (!this.checkSession(state.scope) || state.record.status !== "waiting") return rejected("stale_secret");
        if (!loggedIn) return rejected("internal_error");
      }
      const resolution = { by: from, at: providedAt, delivery, deleteAt };
      commit(() => this.publish(state, "completed", { resolution }));
      if (delivery === "runtime_login") {
        // The runtime owns its copy. Future card commands consult the durable projection.
        this.retire(state);
      } else {
        state.grant = { deleteAt, ...(delivery === "use" ? { value } : {}), ...(path ? { path } : {}) };
        this.arm(state, deleteAt);
      }
      state.resolve(delivery === "file"
        ? { status: "provided", request: state.request, delivery, path: path! }
        : { status: "provided", request: state.request, delivery });
      return accepted;
    } catch {
      if (path) rmSync(path, { force: true });
      return rejected("internal_error");
    } finally {
      if (state.grant?.value !== value) value.fill(0);
      state.resolving = false;
      if (delivery === "runtime_login" && state.record.status === "waiting" && !state.lifecycle.signal.aborted) {
        this.arm(state, state.expiresAt);
      }
    }
  }

  private applyRetired(
    thread: string, record: RecordBody, op: string, commit: (write: () => void) => void,
  ): SecretCommandResult {
    if (record.status === "waiting") return rejected("stale_secret");
    if (op !== "secret_delete") {
      return rejected(Number(record.data.expiresAt) <= this.now() ? "expired" : "already_resolved");
    }
    const resolution = record.data.resolution as { delivery?: Delivery; deleteAt?: number } | undefined;
    if (record.status === "cancelled" && record.data.reason === "expired") return rejected("expired");
    if (record.status !== "completed" || resolution?.delivery !== "runtime_login" ||
        typeof resolution.deleteAt !== "number") return rejected("already_resolved");
    if (resolution.deleteAt <= this.now()) return rejected("expired");
    commit(() => this.options.write(thread, this.updatedRecord(record, "cancelled", { reason: "deleted" })));
    return accepted;
  }

  private async secretFetch(scope: SecretSession, input: unknown) {
    if (!hasOnly(input, Object.keys(fetchProperties))) return null;
    const { request, method, path, query, body } = input;
    if (typeof request !== "string" || typeof method !== "string" || typeof path !== "string" ||
        (body !== undefined && typeof body !== "string")) return null;
    const state = this.requests.get(request);
    const grant = state?.grant;
    if (!this.checkSession(scope) || state?.scope !== scope || !state.consumer || !grant?.value) return null;
    if (grant.deleteAt <= this.now()) {
      this.cancel(state, "expired");
      return null;
    }
    const result = await fetchWithSecret(state.consumer, grant.value, { method, path, query, body }, state.lifecycle.signal, this.options.fetch);
    return this.checkSession(scope) && state.grant === grant && grant.deleteAt > this.now() ? result : null;
  }

  private arm(state: Request, deadline: number, reason: Cancellation = "expired"): void {
    clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      if (deadline > this.now()) this.arm(state, deadline, reason);
      else {
        try {
          this.cancel(state, reason);
        } catch {
          // Retain the state to retry cleanup without exposing the grant again.
          this.arm(state, this.now() + 1000, reason);
        }
      }
    }, Math.max(0, Math.min(MAX_TIMER, deadline - this.now())));
    state.timer.unref();
  }

  private publish(state: Request, status: RecordBody["status"], extra: Record<string, unknown> = {}): void {
    const record = this.updatedRecord(state.record, status, extra);
    this.options.write(state.scope.thread, record);
    state.record = record;
  }

  private updatedRecord(record: RecordBody, status: RecordBody["status"], extra: Record<string, unknown>): RecordBody {
    return { ...record, status, ts: this.now(), data: { ...record.data, ...extra } };
  }

  private retire(state: Request): void {
    clearTimeout(state.timer);
    this.requests.delete(state.request);
  }

  private cancel(state: Request, reason: Cancellation): void {
    state.lifecycle.abort();
    state.grant?.value?.fill(0);
    if (state.grant?.path) rmSync(state.grant.path, { force: true });
    const retired = reason === "runtime_switched" && this.options.read(state.scope.thread, state.record.item);
    if (!retired || retired.status !== "cancelled" || retired.data.reason !== reason) {
      this.publish(state, "cancelled", { reason });
    }
    this.retire(state);
    delete state.grant;
    state.resolve({ status: "cancelled", reason });
  }

  private detach(scope: SecretSession, reason: Cancellation = "runtime_restarted"): void {
    if (this.sessions.get(scope.thread)?.scope !== scope) return;
    this.sessions.delete(scope.thread);
    let failed = false;
    for (const state of this.requests.values()) {
      if (state.scope !== scope) continue;
      try {
        this.cancel(state, reason);
      } catch {
        failed = true;
        this.arm(state, this.now() + 1000, reason);
      }
    }
    if (failed) throw new Error("could not retire secret session");
  }

  async close(): Promise<void> {
    this.closed = true;
    let failed = false;
    for (const { scope } of this.sessions.values()) {
      try {
        this.detach(scope);
      } catch {
        failed = true;
      }
    }
    await Promise.allSettled([...this.inFlight.values()].map(entry => entry.result));
    if (failed) throw new Error("could not retire secret sessions");
  }
}
