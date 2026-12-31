// Many people at once on one API: each has a machine, a web page and a phone. The machine writes a chained thread and
// streams frames, the page sends commands. In the middle a second API takes over, as in a blue-green deployment, so
// that everyone reconnects at the same moment. Every device then has to have everything of its own account exactly once
// and in order, and nothing of another account. Prints one line of JSON.
//
//   BOSUN_TEST_POSTGRES_URL=… [BOSUN_TEST_POSTGRES_POOLER_URL=…] bun apps/api/scripts/load.ts
//   USERS=200 SECONDS=30 RECORDS=0.5 FRAMES=1 COMMANDS=0.1 (each per user and second) WORKERS=4 POOL=6 MESSAGES=20000 (the API's limit per second) STAY=1 (no deployment)
import { addEntry, createAccount, createDevice, DeviceList, deviceSigner, entryHash, genesisEntry, joinRequest, threadKey } from "@bosun/identity";
import { b64u, buildRecord, genesisHash, relayAuthResponse } from "@bosun/protocol";
import { drizzle } from "drizzle-orm/bun-sql";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PgStore } from "../src/pg-store.ts";
import { createPostgres, migratePostgres } from "../src/postgres.ts";
import { testPostgresDatabase } from "../src/test-postgres.ts";

const number = (name: string, fallback: number) => Number(Bun.env[name] ?? fallback);
const USERS = number("USERS", 200), SECONDS = number("SECONDS", 30), WORKERS = number("WORKERS", 2), POOL = number("POOL", 6);
const RECORDS = number("RECORDS", 0.5), FRAMES = number("FRAMES", 1), COMMANDS = number("COMMANDS", 0.1);
const RAMP_MS = number("RAMP_MS", 5000);
/** Measures without a deployment in the middle. */
const STAY = Bun.env.STAY === "1";
const CATCH_UP_MS = number("CATCH_UP_MS", 30_000);
const random = (bytes: number) => b64u(crypto.getRandomValues(new Uint8Array(bytes)));
const sorted = (values: number[]) => values.sort((a, b) => a - b);
const summary = (values: number[]) => {
  const all = sorted(values);
  const at = (share: number) => Math.round(all[Math.min(all.length - 1, Math.floor(all.length * share))] ?? 0);
  return { n: all.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) };
};

type Message = Record<string, unknown> & { t: string };
type Result = { errors: string[]; closes: Record<string, number>; append: number[]; deliver: number[]; frame: number[]; command: number[]; connect: number[]; reconnect: number[]; records: number; commands: number };

if (Bun.env.LOAD_WORKER) await worker();
else await main();

async function seedUser(store: PgStore, insertAccount: (account: string) => Promise<unknown>) {
  const { keys } = createAccount();
  const { account } = keys;
  const machine = createDevice("machine"), page = createDevice("client"), phone = createDevice("client");
  const list = new DeviceList(account);
  list.append(genesisEntry(keys, joinRequest(page, account), 1));
  list.append(addEntry(list, deviceSigner(page), joinRequest(machine, account), 2));
  list.append(addEntry(list, deviceSigner(page), joinRequest(phone, account), 3));
  await insertAccount(account);
  for (const entry of list.entries) await store.devAppend(account, entry.seq, entryHash(entry), JSON.stringify(entry), 1);
  const plan = threadKey({ list, writer: machine });
  const { thread } = plan.thread;
  for (const grant of plan.grants) await store.grantWithCommit(account, thread, grant.key, grant.to, grant.author, JSON.stringify(grant), 1, grant.commit);
  return { account, machine, page, phone, thread, key: { id: plan.key.key, key: plan.key.secret } };
}
type User = Awaited<ReturnType<typeof seedUser>>;

async function worker() {
  const seedClient = createPostgres(Bun.env.LOAD_DATABASE!, { max: 5 });
  const store = new PgStore(drizzle(seedClient));
  const count = Number(Bun.env.LOAD_USERS);
  const result: Result = { errors: [], closes: {}, append: [], deliver: [], frame: [], command: [], connect: [], reconnect: [], records: 0, commands: 0 };
  const fail = (text: string) => { if (result.errors.length < 20) result.errors.push(text); };
  let port = 0, sending = false, stopped = false;
  let addresses = Number(Bun.env.LOAD_WORKER) * 60_000;

  function connect(user: User, device: User["machine"], onMessage: (message: Message) => void, onReady: () => void) {
    let socket: WebSocket | undefined;
    let ready = false, attempt = 0, first = true;
    let since = performance.now();
    const address = `10.${(addresses >> 16) & 255}.${(addresses >> 8) & 255}.${addresses++ & 255}`;
    const open = () => {
      if (stopped) return;
      const url = `ws://127.0.0.1:${port}/ws`;
      const current = socket = new WebSocket(url, { headers: { "x-test-ip": address } } as unknown as string[]);
      current.onopen = () => current.send(JSON.stringify({ v: 0, t: "hello", mode: "device", account: user.account, device: device.device, relayTransportVersion: 1 }));
      current.onmessage = ({ data }) => {
        const message = JSON.parse(String(data)) as Message;
        if (message.t === "challenge") {
          current.send(JSON.stringify(relayAuthResponse(message, "ws://127.0.0.1/ws", user.account, device.device, device.sign.seed, "device")));
        } else if (message.t === "welcome") {
          ready = true;
          attempt = 0;
          (first ? result.connect : result.reconnect).push(performance.now() - since);
          first = false;
          onReady();
        } else onMessage(message);
      };
      current.onclose = ({ code, reason }) => {
        if (stopped) return;
        const cause = `${code} ${reason}`;
        result.closes[cause] = (result.closes[cause] ?? 0) + 1;
        if (ready) since = performance.now();
        ready = false;
        // As the daemon and the web client do: soon after 1012, slower after each failure, always with jitter.
        setTimeout(open, 100 + Math.random() * Math.min(5000, 400 * 2 ** attempt++));
      };
    };
    setTimeout(() => { since = performance.now(); open(); }, Math.random() * RAMP_MS);
    return { send(message: object | string) { if (ready) socket!.send(typeof message === "string" ? message : JSON.stringify(message)); return ready; }, close: () => socket?.close() };
  }

  function start(user: User) {
    const { thread } = user;
    let seq = 0, prev = genesisHash();
    const pending = new Map<number, { text: string; at: number }>();
    const sentAt = new Map<number, number>();
    const commands = new Map<string, { text: string; at: number }>();
    const received = new Map<string, "seen" | "acked">();
    let commandNumber = 0;
    const machine = connect(user, user.machine, message => {
      if (message.t === "appended" || (message.t === "rejected" && message.head)) {
        const at = message.seq as number;
        const entry = pending.get(at);
        // Sent again after a reconnect, although it had been stored: the head says so.
        if (message.t === "rejected" && (message.head as { seq: number }).seq < at) {
          if (pending.size && Math.min(...pending.keys()) === at) fail(`record ${at} rejected: ${JSON.stringify(message)}`);
          return;
        }
        if (entry && message.t === "appended") result.append.push(performance.now() - entry.at);
        pending.delete(at);
      } else if (message.t === "cmd") {
        const id = message.id as string;
        if (message.from !== user.page.device) fail(`a command of another account: ${id}`);
        if (received.get(id) === "acked") fail(`command ${id} came again after its acknowledgement`);
        if (!received.has(id)) {
          const expected = `cmd_${received.size + 1}`;
          if (id !== expected) fail(`command ${id} instead of ${expected}`);
          const command = commands.get(id);
          if (command) result.command.push(performance.now() - command.at);
          received.set(id, "seen");
        }
        machine.send({ v: 0, t: "ack", id, from: message.from });
      } else if (message.t === "acked" && message.ok) received.set(message.id as string, "acked");
      else if (message.t === "error" || message.t === "rejected") fail(`machine: ${JSON.stringify(message).slice(0, 200)}`);
    }, () => { for (const { text } of pending.values()) machine.send(text); });

    const reader = (device: User["machine"], extra?: (message: Message) => void, onReady?: () => void) => {
      let seen = 0;
      const connection = connect(user, device, message => {
        if (message.t === "rec") {
          if (message.thread !== thread) return fail("a record of another account");
          if (message.seq !== seen + 1) return fail(`record ${message.seq} after ${seen}`);
          seen++;
          const at = sentAt.get(seen);
          if (at !== undefined) result.deliver.push(performance.now() - at);
        } else if (message.t === "frm") {
          if (message.thread !== thread) return fail("a frame of another account");
        } else if (message.t === "error" && message.code === "unknown_thread") return;
        else extra?.(message);
      }, () => { connection.send({ v: 0, t: "sub", thread, epoch: 0, after: seen }); onReady?.(); });
      return { ...connection, seen: () => seen };
    };
    const phone = reader(user.phone);
    const page = reader(user.page, message => {
      if (message.t === "queued") commands.get(message.id as string)!.text = "";
      else if (message.t === "error") fail(`page: ${JSON.stringify(message).slice(0, 200)}`);
    }, () => { for (const { text } of commands.values()) if (text) page.send(text); });

    const every = (rate: number, work: () => void) => {
      if (!rate) return;
      const next = () => setTimeout(() => { if (stopped) return; if (sending) work(); next(); }, -Math.log(1 - Math.random()) * 1000 / rate);
      next();
    };
    every(RECORDS, () => {
      if (pending.size >= 8) return;
      const record = buildRecord({
        thread, epoch: 0, seq: ++seq, prev, writer: { deviceId: user.machine.device, signingSeed: user.machine.sign.seed }, threadKey: user.key,
        body: { item: `i${seq}`, kind: "assistant_message", ts: 1, status: "completed", data: { text: "x".repeat(400) } },
      });
      prev = record.hash;
      const text = JSON.stringify(record.envelope);
      const at = performance.now();
      pending.set(seq, { text, at });
      sentAt.set(seq, at);
      machine.send(text);
      result.records++;
    });
    every(COMMANDS, () => {
      const id = `cmd_${++commandNumber}`;
      const text = JSON.stringify({ v: 0, t: "cmd", to: user.machine.device, from: user.page.device, id, nonce: random(24), ct: random(300), sig: random(64) });
      commands.set(id, { text, at: performance.now() });
      page.send(text);
      result.commands++;
    });
    if (seq === 0) every(FRAMES, () => {
      if (seq === pending.size) return;
      machine.send({ v: 0, t: "frm", thread, key: user.key.id, author: user.machine.device, nonce: random(24), ct: random(120), sig: random(64) });
    });
    return {
      done: () => !pending.size && page.seen() === seq && phone.seen() === seq && received.size === commandNumber && [...received.values()].every(state => state === "acked"),
      state: () => `records ${seq}, unconfirmed ${pending.size}, page ${page.seen()}, phone ${phone.seen()}, commands ${commandNumber}, received ${received.size}`,
      close() { machine.close(); page.close(); phone.close(); },
    };
  }

  const users: User[] = [];
  for (let i = 0; i < count; i += 10) {
    users.push(...await Promise.all(Array.from({ length: Math.min(10, count - i) }, () => seedUser(store, account =>
      seedClient`INSERT INTO relay_accounts ("accountId", "userId", "createdAt") VALUES (${account}, ${crypto.randomUUID()}, 1)`))));
  }
  await seedClient.close();
  let people: ReturnType<typeof start>[] = [];
  process.on("message", async (message: { port?: number; send?: boolean; finish?: boolean }) => {
    if (message.port) { const before = port; port = message.port; if (!before) people = users.map(start); }
    if (message.send !== undefined) sending = message.send;
    if (message.finish) {
      const end = Date.now() + CATCH_UP_MS;
      while (!people.every(person => person.done()) && Date.now() < end) await Bun.sleep(100);
      const open = people.filter(person => !person.done());
      if (open.length) fail(`${open.length} people miss something, for example: ${open[0]!.state()}`);
      stopped = true;
      for (const person of people) person.close();
      for (const name of ["append", "deliver", "command", "connect", "reconnect"] as const) result[name] = result[name].map(value => Math.round(value * 10) / 10);
      process.send!({ result });
      await Bun.sleep(500);
      process.exit(0);
    }
  });
  process.send!({ seeded: true });
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), "bosun-load-"));
  const database = await testPostgresDatabase(Bun.env.BOSUN_TEST_POSTGRES_URL!);
  const url = new URL(database.url);
  const pooler = Bun.env.BOSUN_TEST_POSTGRES_POOLER_URL;
  if (pooler) url.host = new URL(pooler).host;
  const admin = createPostgres(database.url, { max: 2 });
  await migratePostgres(admin);
  const file = (name: string, text: string) => { writeFileSync(join(dir, name), text, { mode: 0o600 }); return join(dir, name); };
  const processes: Bun.Subprocess[] = [];
  const startApi = async () => {
    const probe = Bun.serve({ port: 0, fetch: () => new Response() });
    const { port } = probe;
    await probe.stop(true);
    const logs = file(`api-${port}.log`, "");
    const child = Bun.spawn(["bun", "--no-env-file", join(import.meta.dir, "../src/main.ts")], {
      cwd: dir, stdout: Bun.file(logs), stderr: Bun.file(logs),
      env: {
        PATH: Bun.env.PATH, PORT: String(port), BOSUN_API_ORIGIN: "http://127.0.0.1", BETTER_AUTH_SECRET_FILE: file("secret", "x".repeat(40)),
        BOSUN_API_DATABASE_URL_FILE: file("url", url.href), BOSUN_TRUSTED_IP_HEADER: "x-test-ip", BOSUN_API_PG_POOL_MAX: String(POOL),
        ...(USERS * 3 > 10_000 && { BOSUN_API_MAX_CONNECTIONS: String(USERS * 3 + 100) }), ...(pooler && { BOSUN_API_PG_POOL_MODE: "transaction" }),
        ...(Bun.env.MESSAGES && { BOSUN_API_MESSAGES_PER_SECOND: Bun.env.MESSAGES }),
      },
    });
    processes.push(child);
    for (const end = Date.now() + 20_000; !(await fetch(`http://127.0.0.1:${port}/health/ready`).then(response => response.ok, () => false));) {
      if (Date.now() > end || child.exitCode !== null) throw new Error(`The API did not start: ${readFileSync(logs, "utf8")}`);
      await Bun.sleep(50);
    }
    return { port, child, logs: () => readFileSync(logs, "utf8") };
  };
  const cpuSeconds = (pid: number) => {
    const fields = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.split(" ");
    return (Number(fields[11]) + Number(fields[12])) / 100;
  };
  const memoryMb = (pid: number) => Math.round(Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))![1]) / 1024);
  try {
    const results: Promise<Result>[] = [];
    const seeded: Promise<void>[] = [];
    const workers = Array.from({ length: WORKERS }, (_, i) => {
      const ready = Promise.withResolvers<void>(), result = Promise.withResolvers<Result>();
      seeded.push(ready.promise);
      results.push(result.promise);
      const child = Bun.spawn(["bun", import.meta.path], {
        env: { ...Bun.env, LOAD_WORKER: String(i + 1), LOAD_USERS: String(Math.floor(USERS / WORKERS) + Number(i < USERS % WORKERS)), LOAD_DATABASE: database.url },
        stdout: "inherit", stderr: "inherit",
        ipc(message: { seeded?: true; result?: Result }) { if (message.seeded) ready.resolve(); if (message.result) result.resolve(message.result); },
        onExit(_child, code) { if (code) { const error = new Error(`A worker ended with ${code}`); ready.reject(error); result.reject(error); } },
      });
      processes.push(child);
      return child;
    });
    const tell = (message: object) => { for (const child of workers) child.send(message); };
    await Promise.all(seeded);
    let api = await startApi();
    const connections = { most: 0, mostActive: 0, longestTransactionMs: 0 };
    const sampler = setInterval(async () => {
      const [row] = await admin`SELECT count(*)::int AS total, (count(*) FILTER (WHERE state <> 'idle'))::int AS active,
        coalesce(max(extract(epoch FROM clock_timestamp() - xact_start)) * 1000, 0)::int AS longest
        FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'`;
      connections.most = Math.max(connections.most, row.total);
      connections.mostActive = Math.max(connections.mostActive, row.active);
      connections.longestTransactionMs = Math.max(connections.longestTransactionMs, row.longest);
    }, 100);
    const measure = async (seconds: number) => {
      const cpu = cpuSeconds(api.child.pid), at = performance.now();
      await Bun.sleep(seconds * 1000);
      return { cpuPercent: Math.round((cpuSeconds(api.child.pid) - cpu) / (performance.now() - at) * 100_000), memoryMb: memoryMb(api.child.pid) };
    };
    tell({ port: api.port });
    await Bun.sleep(RAMP_MS + 3000);
    const [stored] = await admin`SELECT count(*)::int AS n FROM relay_serving WHERE owner <> ''`;
    if (stored.n !== 1) throw new Error("No API serves");
    tell({ send: true });
    const before = await measure(SECONDS / 2);
    // The deployment: the new version is healthy, the traffic moves, the old one is stopped a little later.
    const old = api;
    if (!STAY) {
      api = await startApi();
      tell({ port: api.port });
      await fetch(`http://127.0.0.1:${api.port}/v0/anything`);
    }
    const after = await measure(SECONDS / 2);
    if (!STAY) old.child.kill("SIGTERM");
    const oldExit = STAY ? null : await old.child.exited;
    tell({ send: false });
    tell({ finish: true });
    const all = await Promise.all(results);
    clearInterval(sampler);
    const merge = (name: "append" | "deliver" | "command" | "connect" | "reconnect") => summary(all.flatMap(result => result[name]));
    const closes: Record<string, number> = {};
    for (const result of all) for (const [cause, n] of Object.entries(result.closes)) closes[cause] = (closes[cause] ?? 0) + n;
    const errors = all.flatMap(result => result.errors);
    const [disk] = await admin`SELECT (SELECT count(*)::int FROM records) AS records, (SELECT count(*)::int FROM mailbox) AS commands`;
    console.log(JSON.stringify({
      ok: !errors.length, users: USERS, connections: USERS * 3, pool: POOL,
      perSecond: { records: Math.round(all.reduce((sum, r) => sum + r.records, 0) / SECONDS), frames: Math.round(FRAMES * USERS), commands: Math.round(all.reduce((sum, r) => sum + r.commands, 0) / SECONDS) },
      stored: disk, ms: { append: merge("append"), deliver: merge("deliver"), command: merge("command"), connect: merge("connect"), reconnect: merge("reconnect") },
      api: { before, after, oldExit }, database: connections, closes, errors: errors.slice(0, 10),
    }));
    if (errors.length) process.exitCode = 1;
  } finally {
    for (const child of processes) child.kill("SIGKILL");
    await Promise.all(processes.map(child => child.exited));
    await admin.close();
    await database.close();
    rmSync(dir, { recursive: true, force: true });
  }
  process.exit();
}
