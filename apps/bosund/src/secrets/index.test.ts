import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalBytes, sealBox } from "@bosun/crypto";
import { buildCommand, createDevice } from "@bosun/identity";
import { b64u, fromB64u, type RecordBody } from "@bosun/protocol";
import { fixtureEntries, mac, mini, phone, vm } from "../../../../packages/identity/src/fixture.ts";
import { codexLogin, SecretService, secretBind, secretTools, type SecretRequestInput, type SecretServiceOptions } from "./index.ts";
import { localhostTls } from "./localhost-tls.fixture.ts";

const fakeValue = "bosun-test-only /+\"marker";
const base = { label: "Fixture token", reason: "Test broker delivery" };
const consumer = { kind: "http", host: "api.example.test", header: "Authorization", scheme: "Bearer" } as const;
const scope = { thread: "th_a", session: "native_a", runtimeGen: "gen_a", runtime: "codex" };
const fetchInput = { method: "GET", path: "/echo" };
const ok = { ok: true } as const;
const rejected = (code: string) => ({ ok: false, code });
const cleanup: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture(overrides: Partial<SecretServiceOptions> = {}) {
  const home = mkdtempSync(join(tmpdir(), "bosun-secrets-"));
  const database = new Database(join(home, "fixture.db"), { strict: true });
  database.exec("CREATE TABLE cards (thread TEXT NOT NULL, record TEXT NOT NULL)");
  cleanup.push(() => { database.close(); rmSync(home, { recursive: true, force: true }); });
  const records = () => database.query<{ thread: string; record: string }, []>("SELECT * FROM cards ORDER BY rowid").all()
    .map(({ thread, record }) => ({ thread, record: JSON.parse(record) as RecordBody }));
  const latest = () => [...new Map(records().map(entry => [entry.record.item, entry])).values()];
  let historyLookups = 0;
  const { list } = fixtureEntries();
  const writers = new Map([[scope.thread, mini.device], ["th_b", mini.device], ["th_remote", vm.device]]);
  let clock = 1_800_000_000_000;
  const opts: SecretServiceOptions = {
    home, machine: mini, standalone: { database, devices: list },
    writer: thread => writers.get(thread) ?? null,
    write: (thread, record) => { database.query("INSERT INTO cards VALUES (?, ?)").run(thread, JSON.stringify(record)); },
    read: (thread, item) => {
      historyLookups++;
      const row = database.query<{ record: string }, [string, string]>(
        "SELECT record FROM cards WHERE thread = ? AND json_extract(record, '$.item') = ? ORDER BY rowid DESC LIMIT 1",
      ).get(thread, item);
      return row ? JSON.parse(row.record) as RecordBody : null;
    },
    previous: latest, verifyMemoryProtection: async () => true, now: () => clock, ...overrides,
  };
  const service = await SecretService.open(opts);
  cleanup.push(() => service.close());
  const endpoint = service.attach(scope);
  function ask(input: SecretRequestInput = base, caller = endpoint) {
    const result = caller.requestSecret("run_a", input);
    const card = records().at(-1)!.record;
    return { result, card, request: card.data.request as string };
  }
  function command(card: RecordBody, op: "secret_provide" | "secret_decline" | "secret_delete" = "secret_provide",
    fields: Record<string, unknown> = {}, options: { from?: typeof mac; to?: string; id?: string } = {}) {
    const { request, bind } = card.data;
    return buildCommand({
      list, from: options.from ?? mac, to: options.to ?? mini.device, id: options.id ?? crypto.randomUUID(),
      body: {
        op, thread: scope.thread, item: card.item, request, bind, origin: "user",
        ...(op === "secret_provide" ? { delivery: "file", sealed: seal({ request, bind, value: fakeValue }) } : {}),
        ...fields,
      },
    });
  }
  return { home, database, opts, writers, service, endpoint, records, latest, ask, command, historyLookups: () => historyLookups, advance: (ms: number) => { clock += ms; } };
}

function seal(value: unknown, recipient = mini, canonical = true): string {
  const bytes = canonical ? canonicalBytes(value) : new TextEncoder().encode(JSON.stringify(value, null, 2));
  return b64u(sealBox(recipient.box.publicKey, bytes));
}

function last(f: Awaited<ReturnType<typeof fixture>>): RecordBody {
  return f.records().at(-1)!.record;
}

test("MCP discovers both tools and binds only daemon-owned runtime and session metadata", async () => {
  const f = await fixture({ logins: [codexLogin("codex")] });
  expect(secretTools.map(tool => tool.name)).toEqual(["request_secret", "secret_fetch"]);
  for (const args of [
    { ...base, login: { runtime: "claude" } }, { ...base, value: fakeValue }, { ...base, thread: "th_b" },
    { ...base, reason: "" }, { ...base, ttlSec: 0 }, { ...base, ttlSec: null },
    { ...base, url: "https://user:pass@localhost/" }, { ...base, url: "http://localhost/" },
    ...["localhost", "x.localhost", "LOCALHOST.localdomain", "api.local", "api.internal", "intranet", "127.0.0.1", "127.1", "[::1]", "0x7f.1", "api.example.test:444"]
      .map(host => ({ ...base, consumer: { ...consumer, host } })),
    { ...base, consumer: { ...consumer, host: "*.example.com" } },
    { ...base, consumer: { ...consumer, header: "Host" } },
    { ...base, consumer: { ...consumer, scheme: "Bearer\r\n" } },
  ]) {
    expect(await f.endpoint.callTool("request_secret", args, "run_a")).toHaveProperty("isError", true);
  }
  expect(await f.endpoint.callTool("request_secret", base, null)).toHaveProperty("isError", true);
  expect(f.records()).toHaveLength(0);

  const result = f.endpoint.callTool("request_secret", { ...base, url: "https://localhost/", consumer }, "run_a");
  const card = last(f);
  const fields = {
    request: card.data.request, label: base.label, consumer, login: { runtime: "codex" },
    ttlSec: 86400, target: mini.device, expiresAt: card.ts + 30 * 60_000, runtimeGen: scope.runtimeGen,
  };
  expect(card).toMatchObject({
    kind: "secret_request", run: "run_a", status: "waiting",
    data: { ...fields, reason: base.reason, url: "https://localhost/", bind: Bun.SHA256.hash(canonicalBytes(fields), "base64url") },
  });
  expect(secretBind({ ...fields, request: String(fields.request) })).toBe(card.data.bind as string);
  expect(await f.service.handleCommand(f.command(card, "secret_decline"))).toEqual(ok);
  expect(await result).toEqual({ content: [{ type: "text", text: "declined by user" }], isError: true });
  expect(last(f).status).toBe("declined");
});

test("checks recipient, writer, signature, signed client role, revocation, origin, exact item, thread, request and bind", async () => {
  const f = await fixture();
  const { card, result } = f.ask();
  const signed = f.command(card);
  const signature = fromB64u(signed.sig);
  signature[0] = signature[0]! ^ 1;
  const invalid = [
    [f.command(card, "secret_provide", {}, { to: vm.device }), "not_target"],
    [{ ...signed, sig: b64u(signature) }, "bad_signature"],
    [f.command(card, "secret_provide", {}, { from: createDevice("client") }), "unknown_device"],
    [f.command(card, "secret_provide", {}, { from: phone }), "revoked_device"],
    [f.command(card, "secret_provide", {}, { from: vm }), "not_client"],
    [f.command(card, "secret_delete", { thread: "th_remote" }), "not_target"],
    [f.command(card, "secret_provide", { thread: "th_b" }), "stale_secret"],
    [f.command(card, "secret_decline", { item: "itm_other" }), "stale_secret"],
    [f.command(card, "secret_delete", { request: "sec_other" }), "stale_secret"],
    [f.command(card, "secret_decline", { bind: "old_bind" }), "stale_secret"],
    [f.command(card, "secret_provide", { origin: "parent_agent" }), "stale_secret"],
    [f.command(card, "secret_provide", { value: fakeValue }), "stale_secret"],
    [f.command(card, "secret_delete"), "stale_secret"],
  ] as const;
  for (const [raw, code] of invalid) expect(await f.service.handleCommand(raw)).toEqual(rejected(code));
  expect(f.records()).toHaveLength(1);
  f.writers.set(scope.thread, vm.device);
  expect(await f.service.handleCommand(f.command(card, "secret_decline"))).toEqual(rejected("not_target"));
  f.writers.set(scope.thread, mini.device);
  expect(await f.service.handleCommand(f.command(card, "secret_decline"))).toEqual(ok);
  expect(await result).toMatchObject({ status: "declined" });
});

test("requires a canonical machine-sealed value for exactly this request and bind", async () => {
  const f = await fixture();
  const { card } = f.ask({ ...base, consumer });
  const { request, bind } = card.data;
  for (const sealed of [
    "invalid=", seal({ request, bind, value: fakeValue }, vm), seal({ request: "sec_other", bind, value: fakeValue }),
    seal({ request, bind: "old_bind", value: fakeValue }), seal({ request, bind, value: fakeValue, extra: 1 }),
    seal({ request, bind, value: "" }), seal({ request, bind, value: 42 }),
    seal({ request, bind, value: fakeValue }, mini, false),
    seal({ request, bind, value: "bad\r\nheader" }),
  ]) {
    expect(await f.service.handleCommand(f.command(card, "secret_provide", { delivery: "use", sealed })))
      .toEqual(rejected("stale_secret"));
  }
  expect(f.records()).toHaveLength(1);
});

test("refuses unavailable deliveries and fails closed when memory protection cannot be verified", async () => {
  const f = await fixture({ verifyMemoryProtection: async () => { throw new Error("unavailable"); }, logins: [codexLogin("codex")] });
  const { card, result } = f.ask({ ...base, consumer });
  expect(card.data).toMatchObject({ consumer: null, login: null });
  for (const delivery of ["use", "runtime_login", "env", undefined]) {
    expect(await f.service.handleCommand(f.command(card, "secret_provide", { delivery: delivery ?? null })))
      .toEqual(rejected("delivery_not_offered"));
  }
  expect(await f.service.handleCommand(f.command(card))).toEqual(ok);
  expect(await result).toMatchObject({ status: "provided", delivery: "file" });
});

test("first valid resolution wins, replays preserve outcome, and pending requests expire", async () => {
  const f = await fixture();
  const { card, result } = f.ask();
  const decline = f.command(card, "secret_decline");
  const another = f.command(card);
  expect(await Promise.all([f.service.handleCommand(decline), f.service.handleCommand(decline), f.service.handleCommand(another)]))
    .toEqual([ok, ok, rejected("already_resolved")]);
  expect(await result).toMatchObject({ status: "declined" });
  expect(f.records()).toHaveLength(2);
  expect(f.historyLookups()).toBe(1);
  const waiting = f.ask();
  f.advance(30 * 60_000);
  expect(await f.service.handleCommand(f.command(waiting.card))).toEqual(rejected("expired"));
  expect(await waiting.result).toEqual({ status: "cancelled", reason: "expired" });
  expect(last(f)).toMatchObject({ status: "cancelled", data: { reason: "expired" } });
  expect(await f.service.handleCommand(f.command(waiting.card, "secret_decline"))).toEqual(rejected("expired"));
  expect(f.historyLookups()).toBe(2);
  expect(await f.service.handleCommand(decline)).toEqual(ok);

  await f.service.close();
  const reopened = await SecretService.open(f.opts);
  cleanup.push(() => reopened.close());
  expect(await reopened.handleCommand(decline)).toEqual(ok);
  expect(await reopened.handleCommand(another)).toEqual(rejected("already_resolved"));
  f.advance(7 * 24 * 60 * 60_000);
  expect(await reopened.handleCommand(decline)).toEqual(rejected("stale_secret"));
  expect(f.database.query("SELECT id FROM secret_command_results WHERE id = ?").get(another.id)).toBeNull();
  expect(f.records()).toHaveLength(4);
});

test("files are private, contain the exact value, and disappear on delete, generation change and TTL", async () => {
  const f = await fixture({ now: Date.now });
  const first = f.ask({ ...base, ttlSec: 20 });
  const provide = f.command(first.card);
  expect(await f.service.handleCommand(provide)).toEqual(ok);
  const result = await first.result;
  if (result.status !== "provided" || result.delivery !== "file") throw new Error("expected file");
  expect(result.path).toBe(join(f.home, "secrets", scope.runtimeGen, first.request));
  expect(await Bun.file(result.path).text()).toBe(fakeValue);
  expect(statSync(result.path).mode & 0o777).toBe(0o600);
  expect(statSync(join(f.home, "secrets", scope.runtimeGen)).mode & 0o777).toBe(0o700);
  expect(last(f).data.resolution).toMatchObject({ by: mac.device, delivery: "file", at: expect.any(Number) });
  const { at, deleteAt } = last(f).data.resolution as { at: number; deleteAt: number };
  expect(deleteAt - at).toBe(20_000);
  expect(await f.endpoint.secretFetch({ ...fetchInput, request: first.request })).toBeNull();

  const remove = f.command(first.card, "secret_delete");
  expect(await f.service.handleCommand(remove)).toEqual(ok);
  expect(await f.service.handleCommand(remove)).toEqual(ok);
  expect(await f.service.handleCommand(provide)).toEqual(ok);
  expect(existsSync(result.path)).toBe(false);
  expect(last(f)).toMatchObject({ status: "cancelled", data: { reason: "deleted" } });
  expect(await f.service.handleCommand(f.command(first.card, "secret_delete"))).toEqual(rejected("already_resolved"));

  const expiring = f.ask({ ...base, ttlSec: 1 });
  expect(await f.service.handleCommand(f.command(expiring.card))).toEqual(ok);
  const expiringPath = join(f.home, "secrets", scope.runtimeGen, expiring.request);
  for (let i = 0; existsSync(expiringPath) && i < 40; i++) await Bun.sleep(50);
  expect(existsSync(expiringPath)).toBe(false);
  expect(last(f)).toMatchObject({ status: "cancelled", data: { reason: "expired" } });
  expect(await f.service.handleCommand(f.command(expiring.card, "secret_delete"))).toEqual(rejected("expired"));

  const old = f.ask();
  expect(await f.service.handleCommand(f.command(old.card))).toEqual(ok);
  const waiting = f.ask();
  const renewed = f.service.attach({ ...scope, runtimeGen: "gen_b" });
  expect(existsSync(join(f.home, "secrets", scope.runtimeGen, old.request))).toBe(false);
  expect(await waiting.result).toEqual({ status: "cancelled", reason: "runtime_restarted" });
  expect(await f.service.handleCommand(f.command(old.card, "secret_delete"))).toEqual(rejected("stale_secret"));
  expect(await f.endpoint.callTool("request_secret", base, "run_a")).toHaveProperty("isError", true);
  expect(f.ask(base, renewed).card.data.runtimeGen).toBe("gen_b");
  expect(JSON.stringify(f.records())).not.toContain(fakeValue);
  expect(await Bun.file(join(f.home, "fixture.db")).text()).not.toContain(fakeValue);
});

test("switch retirement revokes a live file grant and waiting bind with a reused process generation", async () => {
  const f = await fixture();
  const provided = f.ask();
  expect(await f.service.handleCommand(f.command(provided.card))).toEqual(ok);
  const delivery = await provided.result;
  expect(delivery.status).toBe("provided");
  if (delivery.status !== "provided" || delivery.delivery !== "file") throw new Error("missing file grant");
  expect(existsSync(delivery.path)).toBe(true);
  const waiting = f.ask();
  f.endpoint.close("runtime_switched");
  expect(existsSync(delivery.path)).toBe(false);
  expect(await waiting.result).toEqual({ status: "cancelled", reason: "runtime_switched" });
  expect(await f.endpoint.callTool("request_secret", base, "run_a")).toHaveProperty("isError", true);
  const current = f.service.attach({ ...scope, runtimeEpoch: 1 });
  expect(f.ask(base, current).card.data).toMatchObject({ runtimeEpoch: 1, runtimeGen: scope.runtimeGen });
  expect(await f.service.handleCommand(f.command(waiting.card, "secret_decline"))).toEqual(rejected("stale_secret"));
  expect(await f.service.handleCommand(f.command(provided.card, "secret_delete"))).toEqual(rejected("stale_secret"));
});

test("startup wipes crash leftovers and cancels live old cards before accepting commands", async () => {
  const f = await fixture();
  const old = f.ask();
  const abandoned = join(f.home, "secrets", "gen_crashed");
  await f.service.close();
  mkdirSync(abandoned, { mode: 0o700 });
  await Bun.write(join(abandoned, "sec_crashed"), fakeValue);
  chmodSync(join(abandoned, "sec_crashed"), 0o600);
  for (const delivery of ["use", "file", "runtime_login"]) {
    f.opts.write(scope.thread, {
      ...old.card, item: delivery, status: "completed",
      data: { ...old.card.data, resolution: { delivery } },
    });
  }
  f.opts.write(scope.thread, old.card);
  f.database.query("INSERT INTO secret_command_results VALUES (?, ?, ?, 'pending', ?)")
    .run(mac.device, "interrupted-id", "digest", old.card.ts);
  const reopened = await SecretService.open(f.opts);
  cleanup.push(() => reopened.close());
  expect(readdirSync(join(f.home, "secrets"))).toEqual([]);
  expect(f.latest().map(({ record }) => [record.item, record.status, record.data.reason])).toEqual([
    [old.card.item, "cancelled", "runtime_restarted"], ["use", "cancelled", "runtime_restarted"],
    ["file", "cancelled", "runtime_restarted"], ["runtime_login", "completed", base.reason],
  ]);
  expect(f.database.query("SELECT outcome FROM secret_command_results WHERE id = ?").get("interrupted-id"))
    .toEqual({ outcome: "stale_secret" });
  expect(await reopened.handleCommand(f.command(old.card))).toEqual(rejected("stale_secret"));
});

async function httpsFixture(fetch: (request: Request) => Response | Promise<Response>) {
  const { key, cert, ca } = await localhostTls();
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    tls: { cert, key },
    fetch,
  });
  cleanup.push(async () => { await server.stop(true); });
  return { server, ca };
}

test("use sends only a bound header over verified HTTPS and returns clean bodies", async () => {
  const seen: { url: string; auth: string | null; method: string; body: string }[] = [];
  const { server, ca } = await httpsFixture(async request => {
    const auth = request.headers.get("Authorization");
    seen.push({ url: request.url, auth, method: request.method, body: await request.text() });
    return new Response("payload", { status: 201, headers: { "X-Reflected": auth ?? "" } });
  });
  const f = await fixture({
    fetch: (url, init) => {
      expect(url.origin).toBe("https://api.example.test");
      url.hostname = "localhost";
      expect(init.tls?.rejectUnauthorized).toBe(true);
      url.port = String(server.port);
      return fetch(url, { ...init, tls: { ...init.tls, ca } });
    },
    logins: [codexLogin("/this-executable-must-not-run")],
  });
  const { card, result, request } = f.ask({ ...base, consumer });
  expect(await f.endpoint.secretFetch({ ...fetchInput, request })).toBeNull();
  expect(await f.service.handleCommand(f.command(card, "secret_provide", { delivery: "use" }))).toEqual(ok);
  expect(await result).toEqual({ status: "provided", request, delivery: "use" });
  expect(readdirSync(join(f.home, "secrets"))).toEqual([]);

  const args = { request, method: "POST", path: "/echo", query: { x: "a/b&c" }, body: "input payload" };
  expect(await f.service.attach({ ...scope, thread: "th_b" }).secretFetch(args)).toBeNull();
  for (const invalid of [
    { ...args, thread: scope.thread }, { ...args, session: scope.session }, { ...args, runtimeGen: scope.runtimeGen },
    { ...args, url: "https://elsewhere.test" }, { ...args, path: "https://elsewhere.test/echo" },
    { ...args, path: "//elsewhere.test/echo" }, { ...args, path: "/\\elsewhere.test" },
    { ...args, path: "/echo?raw=yes" }, { ...args, path: "/echo#fragment" }, { ...args, path: "/echo\n" },
    { ...args, method: "CONNECT" }, { ...args, method: "GET" }, { ...args, body: {} }, { ...args, query: { x: 1 } },
  ]) {
    expect(await f.endpoint.callTool("secret_fetch", invalid, "run_a")).toHaveProperty("isError", true);
  }
  expect(seen).toHaveLength(0);
  const response = await f.endpoint.callTool("secret_fetch", args, "run_a");
  expect(response).not.toHaveProperty("isError");
  const decoded = JSON.parse(response.content[0]!.text);
  expect(decoded).toEqual({ status: 201, body: "payload" });
  expect(seen).toEqual([{
    auth: `Bearer ${fakeValue}`, method: "POST", body: "input payload",
    url: `https://localhost:${server.port}/echo?x=a%2Fb%26c`,
  }]);
  const reconnected = f.service.attach({ ...scope });
  f.endpoint.close();
  expect(await reconnected.secretFetch(args)).toEqual({ status: 201, body: "payload" });
  const rawHeader = f.ask({ ...base, consumer: { ...consumer, scheme: "" } }, reconnected);
  expect(await f.service.handleCommand(f.command(rawHeader.card, "secret_provide", { delivery: "use" }))).toEqual(ok);
  expect(await reconnected.secretFetch({ ...fetchInput, request: rawHeader.request })).not.toBeNull();
  expect(seen.at(-1)?.auth).toBe(fakeValue);
  const replacement = f.service.attach({ ...scope, session: "native_b" });
  expect(await replacement.secretFetch(args)).toBeNull();
  expect(await f.endpoint.secretFetch(args)).toBeNull();
  expect(f.latest().every(({ record }) => record.data.reason === "runtime_restarted")).toBe(true);
  expect(JSON.stringify(f.records())).not.toContain(fakeValue);
});

test("broker refuses untrusted or mismatched certificates and never follows redirects", async () => {
  const paths: string[] = [];
  const { server, ca } = await httpsFixture(request => {
    const url = new URL(request.url);
    paths.push(url.pathname);
    if (url.pathname === "/redirect") return new Response(null, { status: 307, headers: { location: "/echo" } });
    if (url.pathname === "/external") {
      return new Response("redirecting", { status: 302, headers: { location: `https://127.0.0.1:${url.port}/echo` } });
    }
    return new Response("leak");
  });
  let trust = false;
  let hostMismatch = false;
  const f = await fixture({
    fetch: (url, init) => {
      expect(url.hostname).toBe("api.example.test");
      url.hostname = hostMismatch ? "127.0.0.1" : "localhost";
      url.port = String(server.port);
      return fetch(url, { ...init, ...(trust ? { tls: { ...init.tls, ca } } : {}) });
    },
  });
  const { card, request } = f.ask({ ...base, consumer });
  expect(await f.service.handleCommand(f.command(card, "secret_provide", { delivery: "use" }))).toEqual(ok);
  expect(await f.endpoint.secretFetch({ ...fetchInput, request })).toBeNull();
  trust = true;
  hostMismatch = true;
  expect(await f.endpoint.secretFetch({ ...fetchInput, request })).toBeNull();
  expect(paths).toEqual([]);
  hostMismatch = false;
  expect(await f.endpoint.secretFetch({ ...fetchInput, request, path: "/redirect" })).toEqual({ status: 307, body: "" });
  expect(await f.endpoint.secretFetch({ ...fetchInput, request, path: "/external" })).toEqual({ status: 302, body: "redirecting" });
  expect(paths).toEqual(["/redirect", "/external"]);
});

test("broker expiry and deletion revoke grants and drop in-flight responses", async () => {
  const entered = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<Response>();
  let signal: AbortSignal | null | undefined;
  const f = await fixture({ fetch: async (_url, options) => {
    signal = options.signal;
    entered.resolve();
    return complete.promise;
  } });
  const first = f.ask({ ...base, consumer });
  expect(await f.service.handleCommand(f.command(first.card, "secret_provide", { delivery: "use" }))).toEqual(ok);
  const args = { ...fetchInput, request: first.request };
  const pending = f.endpoint.secretFetch(args);
  await entered.promise;
  expect(await f.service.handleCommand(f.command(first.card, "secret_delete"))).toEqual(ok);
  expect(signal).toHaveProperty("aborted", true);
  complete.resolve(new Response(fakeValue));
  expect(await pending).toBeNull();
  expect(await f.endpoint.secretFetch(args)).toBeNull();
  const expired = f.ask({ ...base, consumer, ttlSec: 1 });
  expect(await f.service.handleCommand(f.command(expired.card, "secret_provide", { delivery: "use" }))).toEqual(ok);
  f.advance(1000);
  expect(await f.endpoint.secretFetch({ ...fetchInput, request: expired.request })).toBeNull();
  expect(last(f)).toMatchObject({ status: "cancelled", data: { reason: "expired" } });
});

test("transport errors are scrubbed by returning a generic tool error", async () => {
  const f = await fixture({ fetch: async () => { throw new Error(fakeValue); } });
  const { card, request } = f.ask({ ...base, consumer });
  expect(await f.service.handleCommand(f.command(card, "secret_provide", { delivery: "use" }))).toEqual(ok);
  expect(await f.endpoint.callTool("secret_fetch", { ...fetchInput, request }, "run_a"))
    .toEqual({ content: [{ type: "text", text: "Secret tool call rejected." }], isError: true });
  expect(JSON.stringify(f.records())).not.toContain(fakeValue);
});

test("runtime login passes only stdin, ignores child output, and leaves deletion of the runtime store to the runtime", async () => {
  const home = mkdtempSync(join(tmpdir(), "bosun-fake-login-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const saved = join(home, "runtime-store");
  const metadata = join(home, "process.json");
  const script = `
    const value = await new Response(Bun.stdin.stream()).text();
    await Bun.write(process.env.RUNTIME_STORE, value);
    await Bun.write(process.env.PROCESS_METADATA, JSON.stringify({ argv: process.argv, env: process.env }));
    console.log(value);
    console.error(value);
  `;
  const f = await fixture({
    logins: [{ runtime: "codex", argv: [process.execPath, "-e", script, "--", "fixed; argument"],
      env: { RUNTIME_STORE: saved, PROCESS_METADATA: metadata } }],
    fetch: async () => { throw new Error("runtime_login was brokered"); },
  });
  const { card, request, result } = f.ask({ ...base, consumer });
  const command = f.command(card, "secret_provide", { delivery: "runtime_login" });
  expect(await Promise.all([f.service.handleCommand(command), f.service.handleCommand(command)])).toEqual([ok, ok]);
  expect(await result).toEqual({ status: "provided", request, delivery: "runtime_login" });
  expect(await Bun.file(saved).text()).toBe(fakeValue);
  const child = await Bun.file(metadata).json();
  expect(child.argv.at(-1)).toBe("fixed; argument");
  expect(child.env).toMatchObject({ RUNTIME_STORE: saved, PROCESS_METADATA: metadata });
  expect(JSON.stringify(child)).not.toContain(fakeValue);
  expect(JSON.stringify(child)).not.toContain(Buffer.from(fakeValue).toString("base64"));
  expect(await f.endpoint.secretFetch({ ...fetchInput, request })).toBeNull();
  expect(readdirSync(join(f.home, "secrets"))).toEqual([]);
  expect(await f.service.handleCommand(f.command(card, "secret_delete"))).toEqual(ok);
  expect(last(f)).toMatchObject({ status: "cancelled", data: { reason: "deleted" } });
  expect(await Bun.file(saved).text()).toBe(fakeValue);
  expect(JSON.stringify(f.records())).not.toContain(fakeValue);
  expect(await Bun.file(join(f.home, "fixture.db")).text()).not.toContain(fakeValue);
});

test("missing or failed login commands cannot complete a request or disclose credentials", async () => {
  const f = await fixture({
    logins: [{ runtime: "codex", argv: [process.execPath, "-e",
      "console.error(await new Response(Bun.stdin.stream()).text()); process.exit(7)"] }],
  });
  const other = f.service.attach({ ...scope, session: "native_other", runtime: "claude" });
  const noLogin = f.ask({ ...base, consumer }, other);
  expect(noLogin.card.data.login).toBeNull();
  expect(await f.service.handleCommand(f.command(noLogin.card, "secret_provide", { delivery: "runtime_login" })))
    .toEqual(rejected("delivery_not_offered"));
  const endpoint = f.service.attach(scope);
  const { card, result } = f.ask(base, endpoint);
  expect(await f.service.handleCommand(f.command(card, "secret_provide", { delivery: "use" })))
    .toEqual(rejected("delivery_not_offered"));
  const failed = f.command(card, "secret_provide", { delivery: "runtime_login" });
  expect(await f.service.handleCommand(failed)).toEqual(rejected("internal_error"));
  expect(await f.service.handleCommand(failed)).toEqual(rejected("internal_error"));
  expect(last(f).status).toBe("waiting");
  expect(await f.service.handleCommand(f.command(card, "secret_decline"))).toEqual(ok);
  expect(await result).toMatchObject({ status: "declined" });
  expect(JSON.stringify(f.records())).not.toContain(fakeValue);
});

test("login in progress cannot resolve twice or publish after its runtime generation closes", async () => {
  const f = await fixture({
    logins: [{ runtime: "codex", argv: [process.execPath, "-e", "await new Response(Bun.stdin.stream()).text(); await Bun.sleep(30_000)"] }],
  });
  const { card, result } = f.ask();
  const login = f.command(card, "secret_provide", { delivery: "runtime_login" });
  const running = f.service.handleCommand(login);
  expect(await f.service.handleCommand(f.command(card, "secret_decline"))).toEqual(rejected("already_resolved"));
  f.endpoint.close();
  expect(await running).toEqual(rejected("stale_secret"));
  expect(await result).toEqual({ status: "cancelled", reason: "runtime_restarted" });
  expect(last(f)).toMatchObject({ status: "cancelled", data: { reason: "runtime_restarted" } });
});

test("login child stdout and stderr cannot reach the daemon's log streams", async () => {
  const delivery = join(import.meta.dir, "delivery.ts");
  const script = `
    import { runRuntimeLogin } from ${JSON.stringify(delivery)};
    const value = new Uint8Array(await new Response(Bun.stdin.stream()).arrayBuffer());
    const success = await runRuntimeLogin({
      runtime: 'codex',
      argv: [process.execPath, '-e', 'const value = await new Response(Bun.stdin.stream()).text(); console.log(value); console.error(value)'],
      env: {},
    }, value, new AbortController().signal);
    process.exit(success ? 0 : 1);
  `;
  const child = Bun.spawn({
    cmd: [process.execPath, "-e", script], stdin: new TextEncoder().encode(fakeValue), stdout: "pipe", stderr: "pipe",
    cwd: import.meta.dir,
  });
  expect(await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])).toEqual([0, "", ""]);
});

test("login loses its stdin copy and process at the granted deadline", async () => {
  const f = await fixture({
    now: Date.now,
    logins: [{ runtime: "codex", argv: [process.execPath, "-e", "await new Response(Bun.stdin.stream()).text(); await Bun.sleep(30_000)"] }],
  });
  const { card } = f.ask({ ...base, ttlSec: 1 });
  const delivery = f.command(card, "secret_provide", { delivery: "runtime_login" });
  expect(await f.service.handleCommand(delivery)).toEqual(rejected("internal_error"));
  expect(last(f).status).toBe("waiting");
  expect(await f.service.handleCommand(f.command(card, "secret_decline"))).toEqual(ok);
});

const echoValue = 'a9Bp7! /+"Jk42';
const echoForms = [
  ["literal", echoValue],
  ["JSON escaped slash", JSON.stringify(echoValue).replaceAll("/", "\\/")],
  ["JSON Unicode escape", JSON.stringify(echoValue).replaceAll('\\"', "\\u0022")],
  ["HTML entities", echoValue.replace("/", "&#47;").replace("+", "&#x2b;").replace('"', "&quot;")],
  ["line breaks", `${echoValue.slice(0, 5)}\n${echoValue.slice(5)}`],
  ["hyphen grouping", echoValue.match(/.{1,4}/g)!.join("-")],
  ["comma separators", [...echoValue].join(",")],
  ["colon separators", [...echoValue].join(":")],
  ["zero-width spaces", [...echoValue].join("\u200b")],
  ["soft hyphens", [...echoValue].join("\u00ad")],
  ["numeric entities without semicolons", [...echoValue].map(c => `&#${c.charCodeAt(0)}`).join("")],
  ["colon-delimited hex", [...Buffer.from(echoValue)].map(byte => byte.toString(16).padStart(2, "0")).join(":")],
  ["base64 with user prefix", Buffer.from(`user:${echoValue}`).toString("base64")],
  ["hex", Buffer.from(echoValue).toString("hex")],
  ["upper case", echoValue.toUpperCase()],
  ["percent encoding", encodeURIComponent(echoValue)],
  ["form encoding", new URLSearchParams({ value: echoValue }).toString()],
  ["base64url", Buffer.from(echoValue).toString("base64url")],
  ["12-character fragment", echoValue.slice(-12)],
];

test.each(echoForms)("broker suppresses the entire response containing a %s credential echo", async (_form, echo) => {
  let authorization: string | null = null;
  const { server, ca } = await httpsFixture(request => {
    authorization = request.headers.get("Authorization");
    return new Response(`upstream error: ${echo}`, { status: 422 });
  });
  const f = await fixture({ fetch: (url, init) => {
    url.hostname = "localhost";
    url.port = String(server.port);
    return fetch(url, { ...init, tls: { ...init.tls, ca } });
  } });
  const { card, request } = f.ask({ ...base, consumer });
  const sealed = seal({ request, bind: card.data.bind, value: echoValue });
  expect(await f.service.handleCommand(f.command(card, "secret_provide", { delivery: "use", sealed }))).toEqual(ok);
  expect(await f.endpoint.callTool("secret_fetch", { ...fetchInput, request }, "run_a"))
    .toEqual({ content: [{ type: "text", text: "Secret tool call rejected." }], isError: true });
  expect(authorization as string | null).toBe(`Bearer ${echoValue}`);
});

test.skipIf(process.platform !== "linux")("Linux memory probe disables dumping in the daemon process", async () => {
  const delivery = join(import.meta.dir, "delivery.ts");
  const script = `
    import { dlopen, FFIType } from "bun:ffi";
    import { memoryProtected } from ${JSON.stringify(delivery)};
    const libc = dlopen("libc.so.6", {
      prctl: { args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64], returns: FFIType.i32 },
    });
    try {
      const getDumpable = () => libc.symbols.prctl(3, 0n, 0n, 0n, 0n);
      const before = getDumpable();
      const protectedMemory = await memoryProtected();
      console.log(JSON.stringify({ before, after: getDumpable(), protectedMemory }));
    } finally {
      libc.close();
    }
  `;
  const child = Bun.spawn({ cmd: [process.execPath, "-e", script], stdout: "pipe", stderr: "pipe", cwd: import.meta.dir });
  const [code, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(errors).toBe("");
  expect(code).toBe(0);
  const result = JSON.parse(output);
  expect(result).toMatchObject({ after: 0, protectedMemory: expect.any(Boolean) });
});
