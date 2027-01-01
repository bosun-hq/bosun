import { sha256 } from "@bosun/crypto";
import { b64u } from "@bosun/protocol";
import { Berth, BerthError, type BerthFetch, type BerthSandbox } from "./berth.ts";
import { readBoundedRequestBytes } from "./better-upload.ts";
import type { DeviceHttpAuthenticator } from "./blobs.ts";
import { CloudConfig, type CloudConfigSource, type CloudConnection, type CloudTokens } from "./cloud-config.ts";
import { CLOUD_AGENTS, type CloudAgent, type CloudMachinePatch, type CloudMachineRow, type CloudMachineStore } from "./cloud-machine-store.ts";

/**
 * Machines that this server rents from Berth for the accounts that the operator allowed. Each is a sandbox with a volume, where
 * bosund and one agent run. Its bosund makes its own keys and signs in with a one-time ticket, and then an online client of the
 * account adds it like any other machine that signed in (protocol §11.8.1, §11.8.2). The token of Berth stays here.
 */
export const CLOUD_MACHINES_PATH = "/v0/cloud-machines";

export interface CloudMachineOptions {
  config: CloudConfigSource;
  tokens: CloudTokens;
  /** A stand-in for Berth in tests. */
  fetch?: BerthFetch;
  log?: (entry: Record<string, unknown>) => void;
}
export type CloudMachineState = "starting" | "running" | "sleeping" | "failed" | "deleting" | "unknown";
export interface CloudMachineView { agent: CloudAgent; name: string; state: CloudMachineState; error?: string; device?: string }

interface Services {
  /** The relay address that the machine connects to. */
  relay: string;
  now(): number;
  budget(account: string): boolean | Promise<boolean>;
  /** An active client, not a machine: a machine must not be able to make or delete machines. */
  isClient(account: string, device: string): Promise<boolean>;
  enabled(account: string): Promise<boolean>;
  /** Work that outlives the request. */
  background(work: Promise<unknown>): void;
}

const MAX_REQUEST_BYTES = 1024;
const TICKET_TTL_MS = 5 * 60_000;
const JOIN_TIMEOUT_MS = 5 * 60_000;
const START_TIMEOUT_MS = 3 * 60_000;
/** Longer than creating and joining can take. After that the process that worked on it is gone. */
const ABANDONED_MS = 15 * 60_000;
/** Berth stops a sandbox that nobody renewed for this long. */
const AWAKE_SECONDS = 3_600;
const RENEW_MS = 10 * 60_000;
const STATUS_MS = 3_000;
const BOSUN = "/usr/local/bin/bosun";
const TEMPLATES: Record<CloudAgent, string> = { claude: "bosun-claude-code", codex: "bosun-codex" };
const NAMES: Record<CloudAgent, string> = { claude: "Claude Code Sandbox", codex: "Codex Sandbox" };

const isObj = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const answer = (status: number, body: object) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const refuse = (status: number, code: string) => answer(status, { code });
const isAgent = (value: unknown): value is CloudAgent => CLOUD_AGENTS.includes(value as CloudAgent);
const ticketHash = (ticket: string) => b64u(sha256(new TextEncoder().encode(ticket)));

/** Why a machine could not be made, as a code for the client. What Berth said is only for the log of this server. */
class CloudFailure extends Error {}

export class CloudMachines {
  private readonly config: CloudConfig;
  private readonly fetcher: BerthFetch;
  private readonly closing = new AbortController();
  private readonly renewedAt = new Map<string, number>();
  private readonly statuses = new Map<string, { at: number; status: Promise<string | undefined> }>();
  /** What this process is changing right now, which Berth may not say yet. */
  private readonly changing = new Map<string, "starting" | "sleeping">();

  constructor(private readonly options: CloudMachineOptions, private readonly store: CloudMachineStore, private readonly services: Services) {
    this.fetcher = options.fetch ?? fetch;
    this.config = new CloudConfig(options.config, options.tokens, this.fetcher, options.log);
  }

  /** Ends running work, so that it does not hold up a restart. Its machines can be tried again. */
  close(): void { this.closing.abort(); }

  private berth(connection: CloudConnection): Berth { return new Berth(connection, this.fetcher, this.closing.signal); }

  private log(ev: string, row: CloudMachineRow, more: Record<string, unknown> = {}) {
    this.options.log?.({ ev, account: row.account, machine: row.id, agent: row.agent, ...more });
  }

  private async connectionFor(account: string): Promise<CloudConnection | undefined> {
    return (await this.config.read())?.find(connection => connection.allowed.has(account));
  }

  async handleRequest(req: Request, authenticate: DeviceHttpAuthenticator): Promise<Response> {
    if (req.method !== "POST") return refuse(405, "method_not_allowed");
    const raw = await readBoundedRequestBytes(req, MAX_REQUEST_BYTES);
    if (!raw) return refuse(413, "too_large");
    const verified = await authenticate(req, raw, CLOUD_MACHINES_PATH);
    if (!verified.ok) return refuse(verified.status, verified.code);
    const { account, device } = verified.member;
    if (!await this.services.budget(account)) return refuse(429, "rate_limited");
    // The same answer as from a server without this feature.
    const connection = await this.connectionFor(account);
    if (!connection || !await this.services.isClient(account, device)) return refuse(404, "not_found");
    let body: unknown;
    try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)); } catch { return refuse(400, "invalid"); }
    if (!isObj(body)) return refuse(400, "invalid");
    const { op, agent } = body;
    const rows = await this.store.list(account);
    if (op !== "list") {
      if (!isAgent(agent)) return refuse(400, "invalid");
      const row = rows.find(item => item.agent === agent);
      const refused = op === "create" ? await this.create(account, agent, connection, row)
        : op === "start" || op === "stop" || op === "delete" ? row ? await this[op](row) : "no_machine"
        : "invalid";
      if (refused) return refuse(refused === "invalid" ? 400 : 409, refused);
      return answer(200, await this.view(await this.store.list(account)));
    }
    return answer(200, await this.view(rows));
  }

  private async view(rows: CloudMachineRow[]): Promise<{ agents: readonly CloudAgent[]; machines: CloudMachineView[] }> {
    return {
      agents: CLOUD_AGENTS,
      machines: await Promise.all(rows.map(async row => {
        const { state, error } = await this.stateOf(row);
        return { agent: row.agent, name: NAMES[row.agent], state, ...(error && { error }), ...(row.device && { device: row.device }) };
      })),
    };
  }

  private async stateOf(row: CloudMachineRow): Promise<{ state: CloudMachineState; error?: string | null }> {
    if (row.phase === "creating") return { state: "starting" };
    if (row.phase !== "ready") return { state: row.phase, error: row.error };
    const changing = this.changing.get(row.id);
    if (changing) return { state: changing };
    switch (await this.statusOf(row)) {
      case "running": return { state: "running", error: row.error };
      case "creating": case "starting": case "resuming": return { state: "starting" };
      case "stopped": case "stopping": case "paused": case "pausing": return { state: "sleeping", error: row.error };
      case undefined: return { state: "unknown" };
      default: return { state: "failed", error: "lost" };
    }
  }

  /** What Berth says, `gone` when it has no such sandbox, and nothing when it does not answer. */
  private statusOf(row: CloudMachineRow): Promise<string | undefined> {
    const at = performance.now();
    const known = this.statuses.get(row.id);
    if (known && at - known.at < STATUS_MS) return known.status;
    const status = (async () => {
      const connection = await this.connectionOf(row);
      if (!connection || !row.sandbox) return undefined;
      try { return (await this.berth(connection).get(row.sandbox)).status; }
      catch (error) { return error instanceof BerthError && error.status === 404 ? "gone" : undefined; }
    })();
    this.statuses.set(row.id, { at, status });
    return status;
  }

  private async connectionOf(row: CloudMachineRow): Promise<CloudConnection | undefined> {
    return (await this.config.read())?.find(connection => connection.id === row.connection);
  }

  // ---- what a person can do ----

  private async create(account: string, agent: CloudAgent, connection: CloudConnection, known: CloudMachineRow | undefined): Promise<string | undefined> {
    const now = this.services.now();
    if (known) {
      // Whatever an earlier try made is used again.
      const row = await this.store.update(known.id, ["failed"], { phase: "creating", error: null, updatedAt: now });
      if (!row) return "exists";
      this.provision(row);
      return undefined;
    }
    if (await this.store.count(connection.id) >= connection.maxMachines) return "full";
    const row: CloudMachineRow = {
      id: `cm_${crypto.randomUUID().replaceAll("-", "")}`, account, agent, connection: connection.id, sandbox: null, phase: "creating",
      error: null, device: null, asleep: false, ticket: null, ticketExpires: null, createdAt: now, updatedAt: now,
    };
    if (!await this.store.insert(row)) return "exists";
    this.provision(row);
    return undefined;
  }

  private async start(row: CloudMachineRow): Promise<string | undefined> { return this.power(row, "starting"); }
  private async stop(row: CloudMachineRow): Promise<string | undefined> { return this.power(row, "sleeping"); }

  private async power(row: CloudMachineRow, to: "starting" | "sleeping"): Promise<string | undefined> {
    if (this.changing.has(row.id)) return "busy";
    const connection = await this.connectionOf(row);
    if (!connection || !row.sandbox) return "unavailable";
    const { sandbox } = row;
    if (!await this.store.update(row.id, ["ready"], { asleep: to === "sleeping", error: null, updatedAt: this.services.now() })) return "busy";
    this.changing.set(row.id, to);
    this.services.background((async () => {
      try {
        await (to === "starting" ? this.berth(connection).wake(sandbox, TEMPLATES[row.agent]) : this.berth(connection).stop(sandbox));
        this.log(to === "starting" ? "cloud_machine_started" : "cloud_machine_stopped", row);
      } catch (error) {
        // It can be there already, when Berth stopped it by itself or another device was faster.
        if (error instanceof BerthError && error.status === 409) return;
        this.failed(row, error);
        await this.store.update(row.id, ["ready"], { asleep: to === "starting", error: to === "starting" ? "start_failed" : "stop_failed" });
      } finally {
        this.changing.delete(row.id);
        this.statuses.delete(row.id);
        this.renewedAt.delete(row.id);
      }
    })());
    return undefined;
  }

  private async delete(row: CloudMachineRow): Promise<string | undefined> {
    const now = this.services.now();
    // A machine that is being made ends up in the account, so it can be deleted only after that.
    const deleting = await this.store.update(row.id, ["ready", "failed", "deleting"], { phase: "deleting", error: null, ticket: null, updatedAt: now });
    if (!deleting) return "busy";
    this.services.background(this.erase(deleting));
    return undefined;
  }

  private async erase(row: CloudMachineRow): Promise<void> {
    try {
      const connection = await this.connectionOf(row);
      if (!connection) throw new CloudFailure("unavailable");
      const berth = this.berth(connection);
      // An interrupted try can have made one that was never written down.
      const sandbox = row.sandbox ?? (await berth.find(row.id))?.id;
      if (sandbox) await berth.delete(sandbox);
      await this.store.remove(row.id);
      this.statuses.delete(row.id);
      this.renewedAt.delete(row.id);
      this.log("cloud_machine_deleted", row);
    } catch (error) {
      // The sweep tries again.
      this.failed(row, error);
      await this.store.update(row.id, ["deleting"], { error: "delete_failed" });
    }
  }

  private failed(row: CloudMachineRow, error: unknown) {
    this.log("cloud_machine_failed", row, error instanceof BerthError
      ? { step: error.step, http: error.status, ...(error.code && { reason: error.code }) }
      : { step: error instanceof CloudFailure ? error.message : "internal" });
  }

  // ---- making a machine ----

  private provision(row: CloudMachineRow): void {
    this.services.background((async () => {
      try {
        await this.build(row);
        this.log("cloud_machine_created", row);
      } catch (error) {
        this.failed(row, error);
        const code = this.closing.signal.aborted ? "interrupted"
          : error instanceof CloudFailure ? error.message
          : error instanceof BerthError ? error.status === 0 ? "unreachable" : error.status === 429 ? "rate_limited" : "refused"
          : "internal";
        await this.store.update(row.id, ["creating"], { phase: "failed", error: code, ticket: null, updatedAt: this.services.now() });
      }
    })());
  }

  private async note(row: CloudMachineRow, patch: CloudMachinePatch): Promise<void> {
    if (!await this.store.update(row.id, ["creating"], { ...patch, updatedAt: this.services.now() })) throw new CloudFailure("interrupted");
  }

  private async build(row: CloudMachineRow): Promise<void> {
    const connection = await this.connectionOf(row);
    if (!connection) throw new CloudFailure("unavailable");
    const berth = this.berth(connection);
    const wanted = { memory_mb: connection.memoryMb, storage_mode: "volume", lifecycle_mode: "persistent", idle_action: "stop" };
    let sandbox = row.sandbox ? await this.existing(berth, row.sandbox) : await berth.find(row.id);
    // Another sandbox has other keys, so the machine that joined from the last one is not this one.
    if (!sandbox) await this.note(row, { sandbox: null, device: null });
    sandbox ??= await berth.create({
      // Berth gets no name, address or account: the id says nothing outside this database.
      name: `bosun-${row.agent}-${row.id.slice(3, 11)}`, external_user_id: row.id, template: TEMPLATES[row.agent],
      cpu_milli: 1_000, disk_mb: 10_240, pids_limit: 512, network_mode: "internet", runtime_mode: "runsc",
      idle_timeout_seconds: AWAKE_SECONDS, ...wanted,
    });
    const { id } = sandbox;
    await this.note(row, { sandbox: id });
    // Berth can give less than it was asked for, and a sandbox without a volume would lose its data.
    if (Object.entries(wanted).some(([field, value]) => sandbox![field as keyof BerthSandbox] !== value)) {
      await berth.delete(id);
      await this.note(row, { sandbox: null });
      throw new CloudFailure("limited");
    }
    if (sandbox.status === "stopped") sandbox = await berth.start(id);
    for (const until = performance.now() + START_TIMEOUT_MS; sandbox.status !== "running"; sandbox = await berth.get(id)) {
      if (sandbox.status === "failed" || sandbox.status === "expired") throw new CloudFailure("start_failed");
      if (performance.now() > until) throw new CloudFailure("start_timeout");
      await Bun.sleep(1_000);
      this.closing.signal.throwIfAborted();
    }
    const ticket = b64u(crypto.getRandomValues(new Uint8Array(32)));
    await this.note(row, { ticket: ticketHash(ticket), ticketExpires: this.services.now() + TICKET_TTL_MS });
    const argv = [BOSUN, "login", "--ticket", "--if-needed", "--name", NAMES[row.agent], "--relay", this.services.relay];
    if (await berth.exec(id, argv, ticket, JOIN_TIMEOUT_MS) !== 0) throw new CloudFailure("join_failed");
    await this.note(row, { phase: "ready", ticket: null, ticketExpires: null });
  }

  private async existing(berth: Berth, id: string): Promise<BerthSandbox | undefined> {
    try { return await berth.get(id); } catch (error) {
      if (error instanceof BerthError && error.status === 404) return undefined;
      throw error;
    }
  }

  /** The account that a machine with this ticket belongs to. */
  async redeem(ticket: unknown, device: string): Promise<{ id: string; account: string } | undefined> {
    if (typeof ticket !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(ticket)) return undefined;
    const row = await this.store.redeem(ticketHash(ticket), device, this.services.now());
    // The permission can have been taken away meanwhile.
    return row && await this.connectionFor(row.account) ? { id: row.id, account: row.account } : undefined;
  }

  // ---- upkeep ----

  /** Keeps machines awake, and puts those to sleep whose account lost the permission. Their data stays. */
  async sweep(): Promise<void> {
    const connections = await this.config.read();
    if (!connections) return;
    const now = this.services.now();
    await Promise.all((await this.store.list()).map(async row => {
      try {
        if (row.phase === "creating" && row.updatedAt < now - ABANDONED_MS) {
          await this.store.update(row.id, ["creating"], { phase: "failed", error: "interrupted", ticket: null, updatedAt: now });
        } else if (row.phase === "deleting" && row.updatedAt < now - 60_000) {
          if (await this.store.update(row.id, ["deleting"], { updatedAt: now })) await this.erase(row);
        } else if (row.phase === "ready" && !row.asleep && row.sandbox && !this.changing.has(row.id)) {
          const connection = connections.find(item => item.id === row.connection);
          if (!connection) return;
          if (!connection.allowed.has(row.account) || !await this.services.enabled(row.account)) { await this.stop(row); return; }
          if (performance.now() - (this.renewedAt.get(row.id) ?? -Infinity) < RENEW_MS) return;
          await this.berth(connection).keepAwake(row.sandbox, AWAKE_SECONDS);
          this.renewedAt.set(row.id, performance.now());
        }
      } catch (error) {
        // It stopped by itself, which its status shows.
        if (!(error instanceof BerthError && error.status === 409)) this.failed(row, error);
      }
    }));
  }
}
