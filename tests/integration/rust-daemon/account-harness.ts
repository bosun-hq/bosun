// One real Rust daemon with the real relay in this process: paired from the start, or used on this machine first
// and added to the account later, the way the desktop app does it.
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  accountKey, addEntry, type DeviceEntry, buildGrant, committedAccountKey, createAccount, createDevice, type DeviceIdentity, DeviceList, deviceSigner,
  exportDevice, genesisEntry, joinRequest, keyActiveEntry, Keyring, openDiscovery, revokeEntry, threadIdOf,
} from "@bosun/identity";
import { ed25519PublicKey } from "@bosun/crypto";
import { b64u, relayAuthResponse } from "@bosun/protocol";
import { startLiveRelay } from "../../../apps/relay/src/server.ts";
import { accountStorage } from "./account-storage.ts";
import { type Fixture, fixture, relayUrl, TestClient, TOKEN, until } from "../../../apps/bosund/src/testing/e2e.ts";
import { hasRustDaemon, RUST_BOSUND } from "./binary.ts";

export { hasRustDaemon, RUST_BOSUND };

type Json = Record<string, unknown>;

/** A socket that speaks lines of JSON, with the parts of WebSocket that `TestClient` uses. */
class LineSocket {
  readyState: number = WebSocket.CONNECTING;
  private rest = "";
  private socket: Awaited<ReturnType<typeof Bun.connect>> | undefined;
  private constructor(private readonly receive: (message: Json) => void) {}

  static async open(path: string, receive: (message: Json) => void): Promise<LineSocket> {
    const line = new LineSocket(receive);
    const decoder = new TextDecoder();
    const connect = () => Bun.connect({ unix: path, socket: {
      data(_, bytes) {
        const lines = (line.rest + decoder.decode(bytes, { stream: true })).split("\n");
        line.rest = lines.pop()!;
        for (const text of lines) if (text) line.receive(JSON.parse(text));
      },
      drain() { line.flush(); },
      close() { line.readyState = WebSocket.CLOSED; },
    } });
    // The file of a socket is there a moment before the daemon listens on it.
    for (const end = Date.now() + 5000; !line.socket; await Bun.sleep(10)) {
      line.socket = await connect().catch(error => {
        if (error.code !== "ECONNREFUSED" || Date.now() > end) throw error;
        return undefined;
      });
    }
    line.readyState = WebSocket.OPEN;
    return line;
  }
  private pending = Buffer.alloc(0);
  private flush() { this.pending = this.pending.subarray(this.socket!.write(this.pending)); }
  send(text: string) {
    this.pending = Buffer.concat([this.pending, Buffer.from(text + "\n")]);
    this.flush();
  }
  close() { this.socket?.end(); this.readyState = WebSocket.CLOSED; }
}

/** The desktop app's side of `local-relay.sock`. */
export class LocalClient extends TestClient {
  constructor(private readonly path: string, keys: DeviceIdentity, machine: DeviceIdentity, list: DeviceList) {
    super(keys, () => 0, machine, list);
  }
  override async connect(): Promise<void> {
    const receive = (this as unknown as { receive(m: Json): void }).receive.bind(this);
    const line = await LineSocket.open(this.path, message => {
      if (message.t !== "challenge") return receive(message);
      line.send(JSON.stringify(relayAuthResponse(message, `${message.relay}/ws`, this.list.account, this.keys.device, this.keys.sign.seed)));
    });
    this.ws = line as unknown as WebSocket;
    line.send(JSON.stringify({ v: 0, t: "hello", mode: "device", account: this.list.account, device: this.keys.device }));
    await until(() => this.inbox.some(m => m.t === "mailbox_end"), 5000, "local mailbox_end");
    await this.fetchGrants();
    for (const thread of this.cursors.keys()) this.sub(thread);
  }
}

function freePort(): number {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  probe.stop(true);
  return probe.port;
}

/** The live relay of a split deployment, and what the account service has to know about it. */
async function startSplitRelay() {
  const [port, livePort] = [freePort(), freePort()];
  const signingKey = crypto.getRandomValues(new Uint8Array(32));
  const issuer = `http://127.0.0.1:${port}`;
  const origin = `ws://127.0.0.1:${livePort}`;
  const relay = await startLiveRelay({ issuer, origin, port: livePort, keys: new Map([["test", ed25519PublicKey(signingKey)]]) });
  return { relay, fixture: { port, relayTransport: { issuer, origin, kid: "test", signingKey } } };
}

export class Daemon {
  proc: ReturnType<typeof Bun.spawn> | undefined;
  readonly project: string;
  readonly home: string;
  readonly dir: string;
  projectId = "";
  storage: Awaited<ReturnType<typeof accountStorage>> | undefined;
  private liveRelay: Awaited<ReturnType<typeof startLiveRelay>> | undefined;
  extraEnv: Record<string, string> = {};

  /** `received`: what the relay got from every device. */
  private constructor(readonly fx: Fixture, readonly received: string[]) {
    this.dir = join(fx.dir, "rust");
    this.home = join(this.dir, "bosun");
    this.project = join(this.dir, "work");
    for (const path of [this.project, this.home, join(this.dir, "bin"), join(this.dir, ".codex")]) mkdirSync(path, { recursive: true });
    chmodSync(this.home, 0o700);
    const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd: this.project });
    git("init", "-q", "-b", "main");
    writeFileSync(join(this.project, "README.md"), "# work\n");
    git("add", ".");
    git("commit", "-qm", "init");
    writeFileSync(join(this.dir, ".codex/auth.json"), JSON.stringify({ tokens: { access_token: "x", account_id: "fixture" } }));
    const codex = join(this.dir, "bin/codex");
    writeFileSync(codex, `#!/bin/sh\nTURNS_LOG=${this.turnsLog} exec ${process.execPath} ${join(import.meta.dir, "streaming-codex.ts")} "$@"\n`);
    chmodSync(codex, 0o755);
    writeFileSync(this.turnsLog, "");
    writeFileSync(join(this.home, "identity"), JSON.stringify(exportDevice(fx.machine)), { mode: 0o600 });
  }

  /** `sharedToken`: a development relay that knows no device signatures. `split`: live messages take a relay of their own. */
  static async create({ paired = true, sharedToken = false, split = false, push, storage: withStorage = false, unconfigured = false, threadDelete = true, websites }: {
    paired?: boolean; sharedToken?: boolean; split?: boolean; push?: NonNullable<Parameters<typeof fixture>[0]>["push"]; storage?: boolean;
    /** The account service starts without its storage, until `configureStorage`. */
    unconfigured?: boolean;
    /** `false`: the service has not turned deletion on for the account, so it refuses files that name a thread. */
    threadDelete?: boolean;
    websites?: NonNullable<Parameters<typeof fixture>[0]>["websites"];
  } = {}): Promise<Daemon> {
    const received: string[] = [];
    const storage = withStorage ? await accountStorage() : undefined;
    const live = split ? await startSplitRelay() : undefined;
    const daemon = new Daemon(await fixture({ ...live?.fixture, activatedAccountKey: true, ...(!sharedToken && { signedRelay: true, ...(threadDelete && { deletionFixture: true }) }), ...(push && { push }), ...(websites && { websites }),
      ...(storage && { port: storage.port, ...(!unconfigured && { blobs: storage.blobs }), metaPrune: true }),
      observeFrame: (direction, text) => { if (direction === "received") received.push(text); } }), received);
    if (storage) daemon.storage = storage;
    daemon.liveRelay = live?.relay;
    const { fx, home } = daemon;
    const relay = relayUrl(fx.relay.port!);
    writeFileSync(join(home, "config.json"), JSON.stringify({
      version: 1, machineName: "rust", device: { id: fx.machine.device, placeholder: false }, ...(paired && { accountId: fx.account, relay }),
    }), { mode: 0o600 });
    if (sharedToken) writeFileSync(join(home, "relay-token"), TOKEN + "\n", { mode: 0o600 });
    else if (paired) {
      // What pairing with an account leaves behind.
      const state = new Database(join(home, "local-relay.db"));
      state.run("CREATE TABLE local_relay_state (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
      for (const row of [["local_attached_account", fx.account], ["pair_relay", relay]]) state.run("INSERT INTO local_relay_state VALUES (?, ?)", row);
      state.close();
    }
    const added = Bun.spawnSync([RUST_BOSUND, "project", "add", daemon.project], { env: daemon.env() });
    if (added.exitCode) throw new Error(added.stderr.toString() + added.stdout.toString());
    const listed = JSON.parse(Bun.spawnSync([RUST_BOSUND, "project", "list", "--json"], { env: daemon.env() }).stdout.toString());
    daemon.projectId = (listed.projects ?? listed)[0].id;
    return daemon;
  }

  /** Restarts the account service with the storage that was missing. */
  configureStorage() { return this.fx.restartRelay(undefined, { blobs: this.storage!.blobs }); }

  get turnsLog() { return join(this.dir, "turns.jsonl"); }
  get logFile() { return join(this.dir, "daemon.log"); }
  get sockets() { return join(this.home, "run"); }

  env(): Record<string, string> {
    return { ...(existsSync(join(this.home, "relay-token")) && { BOSUN_SHARED_TOKEN_RELAY: "1" }), HOME: this.dir, BOSUN_HOME: this.home, PATH: `${join(this.dir, "bin")}:/usr/bin:/bin`, BOSUN_LOCAL_SOCKET_DIR: this.sockets,
      BOSUN_ALLOW_UNSIGNED_LOCAL_PEER: "1", RUST_LOG: process.env.RUST_LOG ?? "bosund=debug", ...this.extraEnv };
  }
  start() {
    // A daemon that was killed leaves its sockets.
    rmSync(this.sockets, { recursive: true, force: true });
    this.proc = Bun.spawn(["sh", "-c", `exec ${RUST_BOSUND} run >> ${this.logFile} 2>&1`], { env: this.env(), stdio: ["ignore", "ignore", "ignore"] });
  }
  async stop(signal: "SIGTERM" | "SIGKILL" = "SIGTERM") {
    this.proc?.kill(signal);
    await this.proc?.exited;
    this.proc = undefined;
  }
  /** The latest inventory that the machine gave the account. */
  inventory() {
    const { account, accountMaterial, client } = this.fx;
    const accountKeys = new Keyring(account);
    accountKeys.add(committedAccountKey(account, accountMaterial));
    const latest = this.received.findLast(text => text.includes('"t":"disc"'));
    return latest === undefined ? undefined : openDiscovery(JSON.parse(latest), { list: client.list, accountKeys }).inventory;
  }
  /** One request on a socket of the daemon that answers once. */
  async ask(socket: string, request: Json): Promise<Json> {
    const answers: Json[] = [];
    const line = await LineSocket.open(join(this.sockets, socket), message => answers.push(message));
    line.send(JSON.stringify(request));
    await until(() => answers.length > 0, 5000, `answer on ${socket}`);
    line.close();
    return answers[0]!;
  }
  log() { return readFileSync(this.logFile, "utf8"); }
  /** How much of the account's device list the daemon has verified. */
  knownDevices(): number {
    using db = new Database(join(this.home, "local-relay.db"));
    return db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM local_relay_devs WHERE account = ?").get(this.fx.client.list.account)!.n;
  }
  private turns(): { thread: string; prompt: string }[] {
    return readFileSync(this.turnsLog, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
  }
  prompts() { return this.turns().map(turn => turn.prompt); }
  nativeThreads() { return this.turns().map(turn => turn.thread); }

  async createThread(client: TestClient, extra: Json = {}): Promise<string> {
    const nonce = b64u(crypto.getRandomValues(new Uint8Array(16)));
    const thread = threadIdOf({ account: client.list.account, writer: this.fx.machine.device, nonce });
    const create = { op: "thread_create", project: this.projectId, runtime: "codex", mode: "full_access" };
    const result = await client.call({ ...(extra.op ? {} : create), thread, nonce, ...extra },
      { resultTimeoutMs: 15_000 });
    if (result.outcome !== "accepted") throw new Error(`thread_create ${JSON.stringify(result)}`);
    await until(() => client.keyrings.has(thread), 5000, "thread key grant");
    client.sub(thread);
    return thread;
  }
  async send(client: TestClient, thread: string, text: string, extra: Json = {}) {
    const result = await client.call({ op: "send", thread, text, delivery: "new", ...extra }, { resultTimeoutMs: 15_000 });
    if (result.outcome !== "accepted") throw new Error(`send ${JSON.stringify(result)}`);
    return result;
  }

  /** A device that joins the account now. */
  async addClient(): Promise<TestClient> {
    const { client, machine, relay, account } = this.fx;
    const keys = createDevice("client");
    const entry = addEntry(client.list, deviceSigner(client.keys), joinRequest(keys, account), Date.now());
    client.list.append(JSON.parse(JSON.stringify(entry)));
    await client.publish(entry);
    const list = new DeviceList(account);
    for (const known of client.list.entries) list.append(JSON.parse(JSON.stringify(known)));
    const added = new TestClient(keys, () => relay.port!, machine, list, true);
    await added.connect();
    await added.fetchGrants();
    return added;
  }

  async removeClient(removed: TestClient) {
    const { client } = this.fx;
    const entry = revokeEntry(client.list, deviceSigner(client.keys), removed.keys.device, Date.now(), []);
    client.list.append(JSON.parse(JSON.stringify(entry)));
    await client.publish(entry);
  }

  /** Uses the machine without an account, as the desktop app does before sign-in. */
  async openLocal({ replace }: { replace?: string } = {}): Promise<LocalClient> {
    const path = join(this.sockets, "local-relay.sock");
    await until(() => existsSync(path), 10_000, "local relay socket");
    const { machine } = this.fx;
    const { keys } = createAccount();
    const device = createDevice("client");
    const list = new DeviceList(keys.account);
    const entries: DeviceEntry[] = [];
    const append = (entry: DeviceEntry) => { list.append(JSON.parse(JSON.stringify(entry))); entries.push(entry); };
    append(genesisEntry(keys, joinRequest(device, keys.account), 1));
    append(addEntry(list, deviceSigner(device), joinRequest(machine, keys.account), 2));
    const acct = accountKey({ list, author: device, at: 3 });
    append(acct.entry);
    append(keyActiveEntry(list, deviceSigner(device), acct.material.key, 4));
    const material = committedAccountKey(keys.account, acct.material);
    const recipients = [device, machine].map(d => ({ id: d.device, box: d.box.publicKey }));
    recipients.push({ id: keys.account, box: keys.rbox.publicKey });
    const grants = recipients.map(recipient => buildGrant(material, recipient, device, list));
    const answers: Json[] = [];
    const boot = await LineSocket.open(path, message => answers.push(message));
    boot.send(JSON.stringify({ v: 0, t: "local_bootstrap", account: keys.account, entries, grants, ...(replace && { replace }) }));
    await until(() => answers.length > 0, 5000, "local bootstrap");
    boot.close();
    if (answers[0]!.t !== "local_bootstrap_ok") throw new Error(JSON.stringify(answers[0]));
    const client = new LocalClient(path, device, machine, list);
    await client.connect();
    return client;
  }

  /** The desktop app of `client` on this machine, which is in the same account. */
  async openDirect(client: TestClient = this.fx.client): Promise<LocalClient> {
    const path = join(this.sockets, "local-relay.sock");
    await until(() => existsSync(path), 10_000, "local relay socket");
    const list = new DeviceList(client.list.account);
    for (const entry of client.list.entries) list.append(JSON.parse(JSON.stringify(entry)));
    const direct = new LocalClient(path, client.keys, this.fx.machine, list);
    await direct.connect();
    return direct;
  }

  /** Adds the machine to the fixture's account over `pair.sock`, or to the account of another fixture. */
  async pair(fx: Fixture = this.fx) {
    const path = join(this.sockets, "pair.sock");
    await until(() => existsSync(path), 10_000, "pair socket");
    const { account, client, relay } = fx;
    if (!client.list.isActive(this.fx.machine.device)) {
      const { machine } = this.fx;
      const entry = addEntry(client.list, deviceSigner(client.keys), joinRequest(machine, account), Date.now());
      client.list.append(JSON.parse(JSON.stringify(entry)));
      await client.publish(entry);
      const key = committedAccountKey(account, fx.accountMaterial);
      client.ws!.send(JSON.stringify(buildGrant(key, { id: machine.device, box: machine.box.publicKey }, client.keys, client.list)));
    }
    const ckpt = client.list.checkpoint();
    const paired = () => this.log().split("this machine was added to an account").length;
    const before = paired();
    const answers: Json[] = [];
    const line = await LineSocket.open(path, message => answers.push(message));
    line.send(JSON.stringify({ t: "pair_offer", account, ckpt, relay: relayUrl(relay.port!) }));
    await until(() => answers.some(m => m.t === "join_request"), 5000, "join request");
    line.send(JSON.stringify({ t: "pair_done", account, ckpt }));
    await until(() => paired() > before, 10_000, "pairing");
    line.close();
  }

  /** What the desktop app asks of the running daemon when the person signs out. */
  async signOut(fx: Fixture = this.fx) {
    const answers: Json[] = [];
    const line = await LineSocket.open(join(this.sockets, "local-relay.sock"), message => answers.push(message));
    line.send(JSON.stringify({ v: 0, t: "local_status" }));
    await until(() => answers.length === 1, 5000, "local status");
    const { daemonInstanceId } = answers[0]!;
    line.send(JSON.stringify({ v: 0, t: "local_upgrade_account", action: "detach", account: fx.account, relay: relayUrl(fx.relay.port!), daemonInstanceId }));
    await until(() => answers.length === 2, 5000, "sign-out");
    line.close();
    if (answers[1]!.t !== "local_upgrade_account_result") throw new Error(JSON.stringify(answers[1]));
    return answers[1]!;
  }
  localStatus() { return this.ask("local-relay.sock", { v: 0, t: "local_status" }); }

  async cleanup() {
    await this.stop("SIGKILL");
    if (process.env.KEEP_LOGS && existsSync(this.logFile)) writeFileSync(process.env.KEEP_LOGS, this.log());
    await this.fx.cleanup();
    await this.liveRelay?.stop();
    await this.storage?.stop();
  }
}
export { until };
