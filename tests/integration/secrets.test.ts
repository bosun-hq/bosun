import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { canonicalBytes, sealBox } from "@bosun/crypto";
import { buildCommand } from "@bosun/identity";
import { b64u, type RecordBody } from "@bosun/protocol";
import { fakeQueryFn, sdk } from "../../apps/bosund/src/adapters/claude/fake-query.ts";
import { runtimeAdapterFactory } from "../../apps/bosund/src/adapters/factory.ts";
import { FakeRuntimeAdapter } from "../../apps/bosund/src/adapters/fake.ts";
import type { AdapterConfig } from "../../apps/bosund/src/adapters/types.ts";
import type { RuntimeLogin } from "../../apps/bosund/src/secrets/delivery.ts";
import { localhostTls } from "../../apps/bosund/src/secrets/localhost-tls.fixture.ts";
import { fixture, relayUrl, TestClient, until } from "../../apps/bosund/src/testing/e2e.ts";
import { MemoryDeviceKeyStore, MemoryLocalStore, saveDeviceKeys, WebLiveSession, type SecretItem } from "../../packages/client-core/src/index.ts";

const credential = "bosun-fixture-j7kC9nXq2";
const args = {
  label: "Fixture credential",
  reason: "Call the fixture API",
  consumer: { kind: "http", host: "api.example.test", header: "Authorization", scheme: "Bearer" },
};

class SecretAdapter extends FakeRuntimeAdapter {
  constructor(private readonly session: AdapterConfig, readonly secretLogin?: RuntimeLogin) {
    super(session);
  }

  async rpc(method: string, params?: Record<string, unknown>, authorization?: string) {
    const connection = this.session.secretMcp!;
    return fetch(connection.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: authorization ?? connection.headers.Authorization },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  }

  async call(name: string, input: unknown) {
    const response = await this.rpc("tools/call", { name, arguments: input });
    const message = await response.json() as { result: { isError?: boolean; content: [{ type: "text"; text: string }] } };
    return message.result;
  }
}

function decision(thread: string, card: RecordBody) {
  return { thread, item: card.item, request: card.data.request, bind: card.data.bind, origin: "user" };
}

test("a signed client grant reaches only the requesting native session; HTTPS echoes are screened", async () => {
  const { key, cert, ca } = await localhostTls();
  const f = await fixture();
  const received: (string | null)[] = [];
  const https = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    tls: { cert, key },
    fetch(request) {
      const authorization = request.headers.get("Authorization");
      received.push(authorization);
      return new Response(new URL(request.url).pathname === "/echo" ? authorization : "fixture resource");
    },
  });
  const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list);
  try {
    const stale = join(f.dir, "secrets", "gen_crashed");
    mkdirSync(stale, { recursive: true });
    const staleFile = join(stale, "old");
    await Bun.write(staleFile, credential);
    const adapters = new Map<string, SecretAdapter>();
    const { bosund, store } = await f.bosund({
      openAdapter: async (_, config) => {
        const adapter = new SecretAdapter(config);
        adapters.set(config.thread, adapter);
        return adapter;
      },
      secretTestOptions: {
        verifyMemoryProtection: async () => true,
        fetch: (url, init) => {
          expect(url.host).toBe(args.consumer.host);
          return fetch(new URL(url.pathname + url.search, `https://localhost:${https.port}`), {
            ...init, tls: { ...init.tls, ca },
          });
        },
      },
    });
    expect(await Bun.file(staleFile).exists()).toBe(false);
    const thread = await f.createThread();
    const other = await f.createThread();
    for (const id of [thread, other]) {
      expect(await f.client.call({ op: "send", thread: id, text: "hold", delivery: "new" }))
        .toMatchObject({ outcome: "accepted", disposition: "dispatched" });
    }
    const adapter = adapters.get(thread)!;
    const otherAdapter = adapters.get(other)!;
    const init = await adapter.rpc("initialize", { protocolVersion: "2025-06-18" });
    expect(await init.json()).toMatchObject({ result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } });
    const list = await adapter.rpc("tools/list");
    expect(await list.json()).toMatchObject({ result: { tools: [
      { name: "request_secret" }, { name: "secret_fetch" },
      { name: "bosun_thread_read", annotations: { readOnlyHint: true } },
      { name: "bosun_search", annotations: { readOnlyHint: true } },
      { name: "bosun_thread_list", annotations: { readOnlyHint: true } },
    ] } });
    expect((await adapter.rpc("tools/list", {}, "Bearer unknown")).status).toBe(404);
    const requested = adapter.call("request_secret", args);
    const card = await f.client.waitFor(thread, r => r.kind === "secret_request" && r.status === "waiting");
    expect(card.run).toBe(adapter.activeRunId!);
    expect(card.data).toMatchObject({ target: f.machine.device, runtimeGen: adapter.runtimeGen, consumer: args.consumer, login: null });
    const ref = decision(thread, card);
    const command = {
      ...ref, op: "secret_provide", delivery: "use",
      sealed: b64u(sealBox(f.machine.box.publicKey, canonicalBytes({ request: ref.request, bind: ref.bind, value: credential }))),
    };
    const fetchArgs = { request: ref.request, method: "GET", path: "/resource" };
    expect(await adapter.call("secret_fetch", fetchArgs)).toHaveProperty("isError", true);
    expect(await f.client.call({ ...command, thread: "thr_unknown" })).toMatchObject({ outcome: "rejected", reason: "not_target" });
    expect(await f.client.call({ ...command, thread: other })).toMatchObject({ outcome: "rejected", reason: "stale_secret" });
    expect(await f.client.call({ ...command, bind: "wrong" })).toMatchObject({ outcome: "rejected", reason: "stale_secret" });
    expect(await f.client.call({ ...command, origin: "agent" })).toMatchObject({ outcome: "rejected", reason: "stale_secret" });
    expect(await f.client.call({ ...command, delivery: "runtime_login" }))
      .toMatchObject({ outcome: "rejected", reason: "delivery_not_offered" });

    await peer.connect();
    expect(await peer.call(command)).toMatchObject({ outcome: "rejected", reason: "not_client" });
    const logStart = f.logs.length;
    const forged = await f.client.command(command, { as: f.peer });
    await until(() => f.logs.slice(logStart).some(line => line.endsWith("command dropped code=bad_signature")));
    expect(f.logs.slice(logStart).join("\n")).not.toContain(forged);
    expect(store.ledger(f.client.keys.device, forged)).toBeNull();
    expect(f.client.results.has(forged)).toBe(false);
    expect(received).toEqual([]);

    const provided = await f.client.call(command);
    expect(provided).toMatchObject({ outcome: "accepted", disposition: "applied", item: card.item });
    expect(store.ledger(f.client.keys.device, provided.id)?.outcome).toBe("accepted:applied");
    expect(await requested).toMatchObject({ content: [{ text: JSON.stringify({ status: "provided", request: ref.request, delivery: "use" }) }] });
    await f.client.waitFor(thread, r => r.item === card.item && r.status === "completed");
    const replay = buildCommand({ list: f.client.list, from: f.client.keys, to: f.machine.device, id: provided.id, body: command });
    const beforeReplay = store.ledger(f.client.keys.device, provided.id);
    await bosund.handleCommand({ ...replay });
    expect(store.ledger(f.client.keys.device, provided.id)?.result).toBe(beforeReplay?.result);
    expect(f.client.bodies(thread).filter(r => r.item === card.item)).toHaveLength(2);
    expect(await f.client.call(command)).toMatchObject({ outcome: "rejected", reason: "already_resolved" });
    expect(await otherAdapter.call("secret_fetch", fetchArgs)).toHaveProperty("isError", true);
    expect(await adapter.call("secret_fetch", { ...fetchArgs, thread: other })).toHaveProperty("isError", true);
    expect(await adapter.call("secret_fetch", { ...fetchArgs, path: "//api.other.test/resource" })).toHaveProperty("isError", true);
    expect(received).toEqual([]);
    expect(await adapter.call("secret_fetch", fetchArgs))
      .toMatchObject({ content: [{ text: JSON.stringify({ status: 200, body: "fixture resource" }) }] });
    expect(await adapter.call("secret_fetch", { ...fetchArgs, path: "/echo" }))
      .toEqual({ isError: true, content: [{ type: "text", text: "Secret tool call rejected." }] });
    expect(received).toEqual([`Bearer ${credential}`, `Bearer ${credential}`]);

    expect(await f.client.call({ ...ref, op: "secret_delete" })).toMatchObject({ outcome: "accepted" });
    await f.client.waitFor(thread, r => r.item === card.item && r.status === "cancelled" && r.data.reason === "deleted");
    expect(await adapter.call("secret_fetch", fetchArgs)).toHaveProperty("isError", true);
    const declined = adapter.call("request_secret", args);
    const next = await f.client.waitFor(thread, r => r.kind === "secret_request" && r.status === "waiting");
    expect(await f.client.call({ ...decision(thread, next), op: "secret_decline" })).toMatchObject({ outcome: "accepted" });
    expect(await declined).toMatchObject({ isError: true, content: [{ text: "declined by user" }] });

    expect(f.client.alerts).toEqual([]);
    for (const transcript of [f.client.bodies(thread), [...f.client.results.values()], f.logs]) {
      expect(JSON.stringify(transcript)).not.toContain(credential);
    }
    for (const filename of ["state.db", "state.db-wal", "relay.db", "relay.db-wal"]) {
      const file = Bun.file(join(f.dir, filename));
      if (await file.exists()) expect(await file.text()).not.toContain(credential);
    }
  } finally {
    peer.disconnect();
    await f.cleanup();
    await https.stop(true);
  }
}, 15_000);

test("runtime login uses the adapter command and a new generation revokes a held file", async () => {
  const f = await fixture();
  try {
    const output = join(f.dir, "fake-runtime-auth");
    const adapters: SecretAdapter[] = [];
    await f.bosund({
      secretTestOptions: { verifyMemoryProtection: async () => true },
      openAdapter: async (_, config) => {
        const adapter = new SecretAdapter(config, {
          runtime: "claude",
          argv: [process.execPath, "-e", "await Bun.write(process.argv[1], Bun.stdin.stream())", output],
        });
        adapters.push(adapter);
        return adapter;
      },
    });
    const thread = await f.createThread();
    const send = () => f.client.call({ op: "send", thread, text: "hold", delivery: "new" });
    const firstRun = (await send()).run!;
    const adapter = adapters[0]!;
    const provide = (card: RecordBody, delivery: string) => {
      const ref = decision(thread, card);
      return f.client.call({
        ...ref, op: "secret_provide", delivery,
        sealed: b64u(sealBox(f.machine.box.publicKey, canonicalBytes({ request: ref.request, bind: ref.bind, value: credential }))),
      });
    };
    const login = adapter.call("request_secret", args);
    const loginCard = await f.client.waitFor(thread, r => r.kind === "secret_request" && r.status === "waiting");
    expect(loginCard.data.login).toEqual({ runtime: "claude" });
    expect(await provide(loginCard, "runtime_login")).toMatchObject({ outcome: "accepted" });
    expect(await login).toMatchObject({ content: [{ text: expect.stringContaining("runtime_login") }] });
    expect(await Bun.file(output).text()).toBe(credential);
    expect(await adapter.call("secret_fetch", { request: loginCard.data.request, method: "GET", path: "/" })).toHaveProperty("isError", true);
    await f.client.waitFor(thread, r => r.item === loginCard.item && r.status === "completed");

    const file = adapter.call("request_secret", args);
    const fileCard = await f.client.waitFor(thread, r => r.kind === "secret_request" && r.status === "waiting");
    expect(await provide(fileCard, "file")).toMatchObject({ outcome: "accepted" });
    const { path } = JSON.parse((await file).content[0].text) as { path: string };
    expect(await Bun.file(path).text()).toBe(credential);

    expect(await f.client.call({ op: "interrupt", thread, run: firstRun, force: true })).toMatchObject({ outcome: "accepted" });
    await send();
    await until(() => adapters.length === 2 && adapters[1]!.activeRunId !== null);
    expect(adapters[1]!.runtimeGen).not.toBe(adapter.runtimeGen);
    await f.client.waitFor(thread, r => r.item === fileCard.item && r.status === "cancelled" && r.data.reason === "runtime_restarted");
    expect(await Bun.file(path).exists()).toBe(false);
    expect(await f.client.call({ ...decision(thread, fileCard), op: "secret_delete" }))
      .toMatchObject({ outcome: "rejected", reason: "stale_secret" });
    expect(await Bun.file(output).text()).toBe(credential);
  } finally {
    await f.cleanup();
  }
}, 15_000);

test("the web client's answers to a secret request are accepted by the daemon", async () => {
  const f = await fixture({ signedRelay: true, secondClient: true });
  let web: WebLiveSession | undefined;
  try {
    const adapters: SecretAdapter[] = [];
    await f.bosund({
      secretTestOptions: { verifyMemoryProtection: async () => true },
      openAdapter: async (_, config) => {
        const adapter = new SecretAdapter(config);
        adapters.push(adapter);
        return adapter;
      },
    });
    const thread = await f.createThread();
    await f.client.call({ op: "send", thread, text: "hold", delivery: "new" });
    const adapter = adapters[0]!;

    const keyStore = new MemoryDeviceKeyStore();
    await saveDeviceKeys(keyStore, f.peer);
    web = new WebLiveSession({
      relayUrl: relayUrl(f.relay.port!),
      accountId: f.account,
      keyStore,
      localStore: new MemoryLocalStore(),
      allowInsecureLoopback: true,
    });
    await web.start();
    await web.waitForAuth(5_000);
    const session = web;
    const cards = () => (session.thread(thread)?.items ?? []).filter((i): i is SecretItem => i.kind === "secret");
    const asked = async (input: unknown) => {
      const before = cards().length;
      const result = adapter.call("request_secret", input);
      await until(() => cards().length === before + 1 && cards().at(-1)!.state === "waiting", 5000, "secret card");
      return { result, id: cards().at(-1)!.id };
    };
    const card = (id: string) => cards().find(c => c.id === id)!;

    const used = await asked({ ...args, ttlSec: 1800 });
    expect(card(used.id)).toMatchObject({ consumer: { kind: "http", host: args.consumer.host }, login: null, ttlHours: 0.5 });
    // Not offered: the machine's refusal reaches the person and the request stays open.
    await expect(session.provideSecret(thread, used.id, credential, "runtime_login")).rejects.toThrow();
    expect(card(used.id).state).toBe("waiting");
    await session.provideSecret(thread, used.id, credential, "use");
    expect(await used.result).toMatchObject({ content: [{ text: expect.stringContaining('"delivery":"use"') }] });
    await until(() => card(used.id).state === "saved", 5000, "saved card");
    expect(card(used.id).deliveredMode).toBe("use");

    const value = 'line "one"\n密钥';
    const file = await asked({ label: args.label, reason: args.reason });
    await session.provideSecret(thread, file.id, value, "file");
    const { path } = JSON.parse((await file.result).content[0].text) as { path: string };
    expect(await Bun.file(path).text()).toBe(value);

    const refused = await asked(args);
    await session.declineSecret(thread, refused.id);
    expect(await refused.result).toMatchObject({ isError: true, content: [{ text: "declined by user" }] });
    await until(() => card(refused.id).state === "declined", 5000, "declined card");
  } finally {
    web?.close();
    await f.cleanup();
  }
}, 20_000);

test("Claude cancels native secret prompts and gives the agent the Bosun tool name", async () => {
  const f = await fixture();
  try {
    const responses = Promise.withResolvers<unknown[]>();
    const { fn } = fakeQueryFn(async (query) => {
      await query.nextInput();
      const denied = await query.canUseTool("AskUserQuestion",
        { questions: [{ question: credential, isSecret: true }] }, { toolUseID: "native_secret_prompt" });
      const cancelled = await query.options.onElicitation!({
        serverName: "fixture", message: credential, requestedSchema: { properties: { key: { format: "password" } } },
      }, { requestId: "native_secret_elicitation", signal: new AbortController().signal });
      responses.resolve([denied, cancelled]);
      query.emit(sdk.result());
    });
    await f.bosund({ openAdapter: runtimeAdapterFactory({ discover: async () => [], claude: { query: fn } }) });
    const thread = await f.createThread("claude");
    expect(await f.client.call({ op: "send", thread, text: "Prompt fixture", delivery: "new" }))
      .toMatchObject({ outcome: "accepted" });
    await f.client.waitFor(thread, r => r.kind === "run" && r.status === "completed");
    expect(await responses.promise).toMatchObject([
      { behavior: "deny", message: expect.stringContaining("request_secret") }, { action: "cancel" },
    ]);
    const records = f.client.bodies(thread);
    expect(records.filter(r => r.kind === "notice" && r.data.code === "native_secret_unsupported")).toHaveLength(2);
    expect(records.some(r => r.kind === "question")).toBe(false);
    expect(JSON.stringify(records)).not.toContain(credential);
  } finally {
    await f.cleanup();
  }
});
