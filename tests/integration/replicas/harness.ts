// Real API and relay processes behind load balancers, on one PostgreSQL (through PgBouncer in transaction mode when
// BOSUN_TEST_POSTGRES_POOLER_URL is set) and one Redis. Only email, GitHub and Web Push are stand-ins.
import { ed25519PublicKey } from "@bosun/crypto";
import { b64u } from "@bosun/protocol";
import type { Subprocess } from "bun";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tcpProxy, testPrefix, testRedisUrl } from "../../../packages/cluster/src/test-redis.ts";
import { testPostgresDatabase, testPostgresUrl } from "../../../apps/api/src/test-postgres.ts";
import { ADDRESS_HEADER, REPLICA_HEADER, startBalancer } from "./balancer.ts";

export const canRunReplicas = Boolean(testPostgresUrl && testRedisUrl);
const root = join(import.meta.dir, "../../..");

export async function until(check: () => unknown, ms = 10_000, what = "condition") {
  const deadline = performance.now() + ms;
  while (!await check()) {
    if (performance.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

const ports = new Set<number>();

/** A port that no other replica of this run was given. The system can offer a freed one again at once. */
function freePort(): number {
  for (;;) {
    const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const { port } = probe;
    probe.stop(true);
    if (ports.has(port)) continue;
    ports.add(port);
    return port;
  }
}

/** Email, GitHub and Web Push as the API processes see them. */
function startProviders() {
  const codes = new Map<string, string>();
  const pushes: { path: string; at: number }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const host = request.headers.get("x-test-host");
      const { pathname } = new URL(request.url);
      if (host === "api.resend.com") {
        const { to, text } = await request.json() as { to: string[]; text: string };
        codes.set(to[0]!, /\d{6}/.exec(text)![0]);
        return Response.json({ id: "email" });
      }
      if (host === "push.example.test") {
        pushes.push({ path: pathname, at: Date.now() });
        return new Response(null, { status: 201 });
      }
      if (pathname === "/login/oauth/access_token") return Response.json({ access_token: "token", token_type: "bearer" });
      if (pathname === "/user") return Response.json({ id: 7, login: "octo", name: "Octo", email: "octo@example.test" });
      if (pathname === "/user/emails") return Response.json([{ email: "octo@example.test", verified: true, primary: true }]);
      return new Response(null, { status: 404 });
    },
  });
  return { codes, pushes, url: `http://127.0.0.1:${server.port}`, close: () => server.stop(true) };
}

export type Replica = {
  name: string;
  port: number;
  process: Subprocess;
  logs: string[];
  /** The process ended and its output was read. */
  exited: Promise<number>;
};

type Service = "api" | "relay";
type StartOptions = {
  /** Another checkout, to run an older version. It is started without Redis settings. */
  source?: string;
  env?: Record<string, string>;
  /** Resolve once the process runs, not once it is ready. */
  waitReady?: boolean;
};

export async function startReplicas({ apis = 2, relays = 2, databaseRoundTripMs = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bosun-replicas-"));
  const database = await testPostgresDatabase(testPostgresUrl!);
  const databaseUrl = new URL(database.url);
  const pooler = Bun.env.BOSUN_TEST_POSTGRES_POOLER_URL;
  if (pooler) databaseUrl.host = new URL(pooler).host;
  const providers = startProviders();
  const redis = await tcpProxy();
  const postgresMain = await tcpProxy(databaseUrl.href);
  const postgresLease = pooler ? await tcpProxy(database.url) : undefined;
  const postgres = {
    url: postgresMain.url,
    cut() { postgresMain.cut(); postgresLease?.cut(); },
    freeze() { postgresMain.freeze(); postgresLease?.freeze(); },
    distant(ms: number) { postgresMain.distant(ms); postgresLease?.distant(ms); },
    heal() { postgresMain.heal(); postgresLease?.heal(); },
    close() { postgresMain.close(); postgresLease?.close(); },
  };
  if (databaseRoundTripMs) postgres.distant(databaseRoundTripMs);
  const prefix = testPrefix();
  const balancers = { api: await startBalancer(), relay: await startBalancer() };
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const vapid = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const file = (name: string, text: string) => {
    const path = join(dir, name);
    writeFileSync(path, text, { mode: 0o600 });
    return path;
  };
  const common = {
    PATH: Bun.env.PATH ?? "",
    BOSUN_API_ORIGIN: balancers.api.http,
    BOSUN_LIVE_RELAY_ORIGIN: balancers.relay.ws,
    BOSUN_TRUSTED_IP_HEADER: ADDRESS_HEADER,
  };
  const environment: Record<Service, Record<string, string>> = {
    api: {
      ...common,
      BETTER_AUTH_SECRET_FILE: file("auth-secret", crypto.randomUUID() + crypto.randomUUID()),
      BOSUN_API_DATABASE_URL_FILE: file("database-url", postgres.url),
      ...(pooler && postgresLease && {
        BOSUN_API_PG_POOL_MODE: "transaction",
        BOSUN_API_PG_LEASE_URL_FILE: file("database-lease-url", postgresLease.url),
      }),
      BOSUN_API_REGISTRATION: "open",
      BOSUN_WEB_ORIGINS: "http://localhost:5173",
      BOSUN_API_EMAIL_FROM: "bosun@example.test",
      RESEND_API_KEY_FILE: file("resend", "test-key"),
      BOSUN_API_GITHUB_CLIENT_ID: "client",
      BOSUN_API_GITHUB_CLIENT_SECRET_FILE: file("github", "secret"),
      BOSUN_API_RELAY_TRANSPORT: "1",
      BOSUN_API_SIGNING_KID: "one",
      BOSUN_API_SIGNING_KEY_FILE: file("signing-key", b64u(seed)),
      BOSUN_PUSH_VAPID_PRIVATE_KEY_FILE: file("vapid", vapid),
      BOSUN_PUSH_VAPID_SUBJECT: "mailto:ops@example.test",
      BOSUN_TEST_PROVIDERS: providers.url,
    },
    relay: { ...common, BOSUN_RELAY_PUBLIC_KEYS_FILE: file("public-keys", JSON.stringify({ one: b64u(ed25519PublicKey(seed)) })) },
  };
  const shared: Record<Service, Record<string, string>> = {
    api: { BOSUN_API_REDIS_URL_FILE: file("redis-url", redis.url), BOSUN_API_REDIS_PREFIX: prefix + "api:", BOSUN_API_SHUTDOWN_DELAY_SECONDS: "1" },
    relay: { BOSUN_RELAY_REDIS_URL_FILE: file("redis-url", redis.url), BOSUN_RELAY_REDIS_PREFIX: prefix + "relay:", BOSUN_RELAY_SHUTDOWN_DELAY_SECONDS: "1" },
  };
  const running = new Map<string, Replica>();
  // A test run that ends early must not leave processes behind.
  process.on("exit", () => { for (const replica of running.values()) replica.process.kill("SIGKILL"); });
  let created = 0;

  async function start(service: Service, { source, env = {}, waitReady = true }: StartOptions = {}): Promise<Replica> {
    const name = `${service}-${++created}`;
    const logs: string[] = [];
    // The process has to know its port before it listens: the balancer checks it from the start.
    const port = freePort();
    const child = Bun.spawn([
      Bun.which("bun")!, "--no-env-file", ...(service === "api" ? ["--preload", join(import.meta.dir, "providers.preload.ts")] : []),
      join(source ?? root, `apps/${service}/src/main.ts`),
    ], { cwd: dir, env: { ...environment[service], ...(source === undefined && shared[service]), PORT: String(port), ...env }, stdout: "pipe", stderr: "pipe" });
    const collect = async (stream: ReadableStream<Uint8Array>) => {
      const decoder = new TextDecoder();
      for await (const chunk of stream) logs.push(...decoder.decode(chunk, { stream: true }).split("\n").filter(Boolean));
    };
    const read = Promise.all([collect(child.stdout), collect(child.stderr)]);
    const replica: Replica = { name, port, process: child, logs, exited: child.exited.then(async code => { await read; return code; }) };
    running.set(name, replica);
    void replica.exited.then(() => running.delete(name));
    await balancers[service].add(name, port);
    if (waitReady) {
      await until(() => {
        if (child.exitCode !== null || child.signalCode !== null) throw new Error(`${name} ended: ${logs.join("\n")}`);
        return balancers[service].ready().includes(name);
      }, 20_000, `${name}: ${logs.join("\n")}`);
    }
    return replica;
  }

  async function stop(replica: Replica, signal: "SIGTERM" | "SIGKILL" = "SIGTERM") {
    replica.process.kill(signal);
    const code = await replica.exited;
    balancers[replica.name.split("-")[0] as Service].remove(replica.name);
    return code;
  }

  const cluster = {
    api: balancers.api, relay: balancers.relay, providers, redis, postgres, prefix, databaseUrl: database.url,
    replicas: (service: Service) => [...running.values()].filter(replica => replica.name.startsWith(service)),
    start, stop,
    /** Empties this cluster's Redis keys: a Redis that restarted without its data. */
    async forgetRedis() {
      const client = new Bun.RedisClient(testRedisUrl!);
      try {
        let cursor = "0";
        do {
          const [next, keys] = await client.send("SCAN", [cursor, "MATCH", `${prefix}*`, "COUNT", "500"]) as [string, string[]];
          if (keys.length) await client.send("DEL", keys);
          cursor = next;
        } while (cursor !== "0");
      } finally { client.close(); }
    },
    async close() {
      for (const replica of running.values()) replica.process.kill("SIGKILL");
      await Promise.all([...running.values()].map(replica => replica.exited));
      await Promise.all([balancers.api.close(), balancers.relay.close()]);
      await cluster.forgetRedis();
      redis.close();
      postgres.close();
      providers.close();
      await database.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  try {
    await Promise.all([...Array.from({ length: apis }, () => start("api")), ...Array.from({ length: relays }, () => start("relay"))]);
    return cluster;
  } catch (error) {
    await cluster.close();
    throw error;
  }
}

export type ReplicaCluster = Awaited<ReturnType<typeof startReplicas>>;

/** A WebSocket that asks the balancer for one replica. */
export const socketTo = (replica?: string) => (url: string) =>
  new WebSocket(url, replica ? { headers: { [REPLICA_HEADER]: replica } } as unknown as string[] : undefined);

/** A browser: it keeps cookies and can ask for one replica on every request. */
export function browser(origin: string, address = `10.0.0.${Math.ceil(Math.random() * 250)}`) {
  const cookies = new Map<string, string>();
  return {
    cookies,
    async fetch(input: string | URL | Request, init: RequestInit = {}, replica?: string): Promise<Response> {
      const headers = new Headers(init.headers);
      if (!headers.has("Origin")) headers.set("Origin", origin);
      headers.set(ADDRESS_HEADER, address);
      if (replica) headers.set(REPLICA_HEADER, replica);
      if (cookies.size && !headers.has("Cookie")) headers.set("Cookie", [...cookies].map(([name, value]) => `${name}=${value}`).join("; "));
      const response = await fetch(input, { ...init, headers, keepalive: false });
      for (const line of response.headers.getSetCookie()) {
        const [pair, ...attributes] = line.split(";");
        const at = pair!.indexOf("=");
        if (attributes.some(value => /^\s*max-age=0$/i.test(value))) cookies.delete(pair!.slice(0, at));
        else cookies.set(pair!.slice(0, at), pair!.slice(at + 1));
      }
      return response;
    },
  };
}

/** Berth's `strategy: rolling` with 2 replicas: one new replica gets ready, then one old one is told to stop. */
export async function rollOut(cluster: ReplicaCluster, service: Service, options?: StartOptions) {
  for (const old of cluster.replicas(service)) {
    await cluster.start(service, options);
    const code = await cluster.stop(old);
    if (code !== 0) throw new Error(`${old.name} ended with ${code}: ${old.logs.join("\n")}`);
  }
}

/** Watches how many replicas take traffic and how many run, and sends requests like any other visitor. */
export function watchService(cluster: ReplicaCluster, service: Service, path: string) {
  let watching = true;
  const seen = { fewestReady: Infinity, mostRunning: 0, requests: 0, failures: [] as string[] };
  const page = browser("http://localhost:5173");
  const count = (async () => {
    while (watching) {
      seen.fewestReady = Math.min(seen.fewestReady, cluster[service].ready().length);
      seen.mostRunning = Math.max(seen.mostRunning, cluster.replicas(service).length);
      await Bun.sleep(10);
    }
  })();
  const visit = Array.from({ length: 4 }, async () => {
    while (watching) {
      seen.requests++;
      await page.fetch(cluster[service].http + path).then(async response => {
        await response.arrayBuffer();
        if (!response.ok) seen.failures.push(String(response.status));
      }, error => { seen.failures.push(String(error)); });
      await Bun.sleep(5);
    }
  });
  return async () => {
    watching = false;
    await Promise.all([count, ...visit]);
    return seen;
  };
}
