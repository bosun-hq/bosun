// Two real Rust daemons on one account, the real relay in this process, and a scripted Codex on each machine.
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BetterUploadBlobClient } from "@bosun/crypto";
import {
  accountKey, addEntry, buildGrant, committedAccountKey, createDevice, type DeviceEntry, type DeviceIdentity, deviceSigner, exportDevice, joinRequest, keyActiveEntry,
  revokeEntry, threadIdOf,
} from "@bosun/identity";
import { b64u, type RecordBody } from "@bosun/protocol";
import { fixture, relayUrl, TestClient, until } from "../../../apps/bosund/src/testing/e2e.ts";
import { startLocalBlobStore } from "../../../scripts/local-blob-store.ts";

export const RUST_BOSUND = process.env.BOSUND_RUST_BIN ?? join(import.meta.dir, "../../../crates/bosund/target/debug/bosund");
export const hasRustDaemon = existsSync(RUST_BOSUND);

export interface CodexEvent { pid: number; event: string; thread?: string; prompt?: string; name?: string; args?: any; result?: any; text?: string; from?: string; decision?: string; child?: number; files?: string[] }

const alive = (pid: number) => {
  try { return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8")); } catch { return false; }
};

export class Machine {
  proc: ReturnType<typeof Bun.spawn> | undefined;
  readonly client: TestClient;
  readonly project: string;
  readonly control: string;
  constructor(readonly name: string, readonly device: DeviceIdentity, readonly account: string, readonly port: () => number,
    readonly dir: string, client: TestClient, config: Record<string, unknown>) {
    this.client = client;
    this.project = join(dir, "work");
    this.control = join(dir, "control");
    for (const path of [this.project, this.control, join(dir, "bin"), join(dir, ".codex"), join(dir, "bosun")]) mkdirSync(path, { recursive: true });
    chmodSync(join(dir, "bosun"), 0o700);
    Bun.spawnSync(["git", "init", "-q"], { cwd: this.project });
    writeFileSync(join(this.project, "README.md"), `# ${name}\n`);
    Bun.spawnSync(["git", "add", "."], { cwd: this.project });
    Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-qm", "init"], { cwd: this.project });
    writeFileSync(join(dir, ".codex/auth.json"), JSON.stringify({ tokens: { access_token: "x", account_id: "fixture" } }));
    for (const runtime of ["codex", "claude"]) {
      writeFileSync(join(dir, "bin", runtime), `#!/bin/sh\nexec ${process.execPath} ${join(import.meta.dir, `scripted-${runtime}.ts`)} ${this.control} "$@"\n`);
      chmodSync(join(dir, "bin", runtime), 0o755);
    }
    writeFileSync(join(dir, "bosun/identity"), JSON.stringify(exportDevice(device)), { mode: 0o600 });
    writeFileSync(join(dir, "bosun/config.json"), JSON.stringify({
      version: 1, machineName: name, accountId: account, device: { id: device.device, placeholder: false },
      relay: relayUrl(port()), ...config,
    }), { mode: 0o600 });
    // What pairing with an account leaves behind.
    const state = new Database(join(dir, "bosun/local-relay.db"));
    state.run("CREATE TABLE local_relay_state (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    for (const row of [["local_attached_account", account], ["pair_relay", relayUrl(port())]]) state.run("INSERT INTO local_relay_state VALUES (?, ?)", row);
    state.close();
    const added = Bun.spawnSync([RUST_BOSUND, "project", "add", this.project], { env: this.env() });
    if (added.exitCode) throw new Error(added.stderr.toString() + added.stdout.toString());
  }
  env() {
    return { HOME: this.dir, BOSUN_HOME: join(this.dir, "bosun"), PATH: `${join(this.dir, "bin")}:/usr/bin:/bin`,
      BOSUN_LOCAL_SOCKET_DIR: join(this.dir, "bosun/run"), RUST_LOG: process.env.RUST_LOG ?? "bosund=debug" };
  }
  start() {
    const log = Bun.file(join(this.dir, "daemon.log"));
    const before = existsSync(log.name!) ? readFileSync(log.name!, "utf8") : "";
    const out = join(this.dir, "daemon.log");
    writeFileSync(out, before);
    this.proc = Bun.spawn(["sh", "-c", `exec ${RUST_BOSUND} run >> ${out} 2>&1`], { env: this.env(), stdio: ["ignore", "ignore", "ignore"] });
  }
  log() { return readFileSync(join(this.dir, "daemon.log"), "utf8"); }
  /** Stops the daemon and returns how long that took. */
  async stop(signal: "SIGTERM" | "SIGKILL" = "SIGTERM"): Promise<number> {
    const started = performance.now();
    this.proc?.kill(signal);
    await this.proc?.exited;
    this.proc = undefined;
    return performance.now() - started;
  }
  events(): CodexEvent[] {
    const path = join(this.control, "turns.jsonl");
    if (!existsSync(path)) return [];
    // The last piece is empty, or a line still being written.
    return readFileSync(path, "utf8").split("\n").slice(0, -1).map(line => JSON.parse(line));
  }
  prompts() { return this.events().filter(e => e.event === "turn").map(e => e.prompt!); }
  decisions() { return this.events().filter(e => e.event === "decision").map(e => e.decision!); }
  tools(name: string) { return this.events().filter(e => e.event === "tool" && e.name === name); }
  /** Everything the daemon keeps about its subtasks. */
  stored() {
    const db = new Database(join(this.dir, "bosun/tasks.sqlite"), { readonly: true });
    try { return JSON.stringify(db.query("SELECT kind, id, body FROM orchestration WHERE kind NOT LIKE 'result_%'").all()); } finally { db.close(); }
  }
  release(name: string) { writeFileSync(join(this.control, name), ""); }
  refuseStarts(count: number) { writeFileSync(join(this.control, "refuse-starts"), String(count)); }
  refused() { return this.events().filter(e => e.event === "refused").length; }
  liveAgents() { return [...new Set(this.events().flatMap(e => [e.pid, ...(e.child ? [e.child] : [])]))].filter(alive); }
  async createThread(mode = "full_access", extra: Record<string, unknown> = {}): Promise<string> {
    const nonce = b64u(crypto.getRandomValues(new Uint8Array(16)));
    const thread = threadIdOf({ account: this.account, writer: this.device.device, nonce });
    const project = await this.projectId();
    const result = await this.client.call({ op: "thread_create", thread, nonce, project, runtime: "codex", mode, ...extra }, { resultTimeoutMs: 15_000 });
    if (result.outcome !== "accepted") throw new Error(`thread_create ${JSON.stringify(result)}`);
    await this.follow(thread);
    return thread;
  }
  async follow(thread: string) {
    await until(() => this.client.keyrings.has(thread), 5000, "thread key grant");
    this.client.sub(thread);
  }
  cli(...args: string[]) {
    const done = Bun.spawnSync([RUST_BOSUND, ...args], { env: this.env() });
    if (done.exitCode) throw new Error(done.stderr.toString() + done.stdout.toString());
    return done.stdout.toString();
  }
  async projectId(): Promise<string> {
    const listed = JSON.parse(this.cli("project", "list", "--json"));
    return (listed.projects ?? listed)[0].id;
  }
  async send(thread: string, text: string, extra: Record<string, unknown> = {}) {
    const result = await this.client.call({ op: "send", thread, text, delivery: "new", ...extra }, { resultTimeoutMs: 15_000 });
    if (result.outcome !== "accepted") throw new Error(`send ${JSON.stringify(result)}`);
    return result;
  }
  waitFor(thread: string, pred: (body: RecordBody) => boolean, what: string, ms = 15_000) {
    return this.client.waitFor(thread, pred, what, ms);
  }
  /** Another device of the person signs in to the account. */
  async addClient(): Promise<string> {
    const { list, keys } = this.client;
    const added = createDevice("client");
    const entry = addEntry(list, deviceSigner(keys), joinRequest(added, this.account), Date.now());
    list.append(JSON.parse(JSON.stringify(entry)));
    await this.client.publish(entry);
    return added.device;
  }
  /** Takes a device out of the account, which then changes its key, as the app does it. */
  async removeClient(device: string): Promise<void> {
    const { client } = this;
    const { list, keys } = client;
    const append = async (entry: DeviceEntry) => {
      const plain = JSON.parse(JSON.stringify(entry)) as DeviceEntry;
      if (list.head!.seq < plain.seq) list.append(plain);
      await client.publish(plain);
    };
    await append(revokeEntry(list, deviceSigner(keys), device, Date.now()));
    const next = accountKey({ list, author: keys, at: Date.now() });
    await append(next.entry);
    const active = list.active().map(d => ({ id: d.device, box: d.box }));
    const committed = committedAccountKey(this.account, next.material);
    for (const to of [...active, { id: this.account, box: list.accountKeys.rbox }]) {
      client.ws!.send(JSON.stringify(buildGrant(committed, to, keys, list)));
      await until(() => client.inbox.some(m => m.t === "granted" && m.to === to.id && m.key === next.material.key), 5000, "account grant");
    }
    await append(keyActiveEntry(list, deviceSigner(keys), next.material.key, Date.now()));
  }
  /** The card another machine's task waits on, from this machine's incoming tasks. */
  async incoming(attempt: string): Promise<RecordBody> {
    const find = () => [...this.client.keyrings.keys()].map(thread => {
      this.client.sub(thread);
      return this.client.latest(thread, r => r.kind === "task_request" && r.data.attempt === attempt);
    }).find(card => card);
    const until = performance.now() + 15_000;
    while (performance.now() < until) {
      const card = find();
      if (card) return card;
      await Bun.sleep(100);
    }
    throw new Error("no incoming task card");
  }
  /** Approve a waiting card, or refuse it. */
  async decide(thread: string, card: RecordBody, decision = "approve_once") {
    return this.client.call({ op: "approve", thread, request: card.data.request, bind: card.data.bind, decision, scope: "once" }, { resultTimeoutMs: 15_000 });
  }
}

/** `files`: the account stores attachments. */
export async function twoMachines(config: { source?: Record<string, unknown>; target?: Record<string, unknown>; files?: boolean } = {}) {
  // The relay names its upload address before it listens, so its port is chosen here.
  const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const chosen = free.port!;
  await free.stop(true);
  const origin = `http://127.0.0.1:${chosen}`;
  const blobDir = config.files ? mkdtempSync(join(tmpdir(), "bosun-rust-blobs-")) : undefined;
  const files = blobDir ? startLocalBlobStore({ folder: blobDir, relayOrigin: origin, webOrigin: origin }) : undefined;
  const fx = await fixture({ signedRelay: true, activatedAccountKey: true, deletionFixture: true, ...(files && { port: chosen, blobs: files.blobs }) });
  const port = () => fx.relay.port!;
  const peerClient = new TestClient(fx.client.keys, port, fx.peer, fx.client.list, true);
  const source = new Machine("source", fx.machine, fx.account, port, join(fx.dir, "source"), fx.client, config.source ?? {});
  const target = new Machine("target", fx.peer, fx.account, port, join(fx.dir, "target"), peerClient, config.target ?? {});
  return {
    fx, source, target,
    /** The user's access to the stored files. */
    files: files && new BetterUploadBlobClient({ origin, account: fx.account, device: fx.client.keys.device, sign: fx.client.keys.sign.seed,
      allowInsecureLoopback: true }),
    /** The user removes a machine from the account. */
    async revoke(device: string) {
      await fx.client.publish(revokeEntry(fx.client.list, deviceSigner(fx.client.keys), device, 99));
    },
    async cleanup() {
      peerClient.disconnect();
      await Promise.all([source.stop("SIGKILL"), target.stop("SIGKILL")]);
      for (const pid of [...source.liveAgents(), ...target.liveAgents()]) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
      if (process.env.KEEP_LOGS) for (const machine of [source, target]) {
        writeFileSync(join(process.env.KEEP_LOGS, machine.name + ".log"), existsSync(join(machine.dir, "daemon.log")) ? machine.log() : "");
        writeFileSync(join(process.env.KEEP_LOGS, machine.name + ".jsonl"), machine.events().map(e => JSON.stringify(e)).join("\n"));
        writeFileSync(join(process.env.KEEP_LOGS, machine.name + ".records"), [...machine.client.records.values()]
          .flatMap(list => list.map(r => JSON.stringify(r.body))).join("\n"));
      }
      await fx.cleanup();
      files?.stop();
      if (blobDir) rmSync(blobDir, { recursive: true, force: true });
    },
  };
}
export { until };
