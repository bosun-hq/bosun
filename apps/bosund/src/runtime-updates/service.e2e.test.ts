// `runtime_update_checks_set` and what a writer publishes and logs, on a real relay and signed device list. The machine
// is a temporary prefix with a global npm install; the registry is a fake.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync } from "node:fs"; // Bun does not expose filesystem permission changes.
import { buildCommand, CLIENT_ONLY_OPS, Keyring, openDiscovery, SENSITIVE_OPS } from "@bosun/identity";
import { MAX_RUNTIME_UPDATE_CHECKS_TTL_MS, RUNTIME_UPDATE_CHECKS_SET } from "@bosun/protocol";
import { bosunPaths } from "../config.ts";
import type { DiscoveryInventory } from "../inventory/discovery.ts";
import { fixture, type Fixture, TestClient, until } from "../testing/e2e.ts";
import type { RuntimeUpdatesHost } from "./service.ts";
import { CLAUDE_PACKAGE, machine, type Machine } from "./testkit.ts";

let m: Machine;
let f: Fixture;
let offset: number;
let requests: string[];
let tick: (() => void) | undefined;

beforeEach(async () => {
  m = machine();
  m.nodeInstall(m.prefix);
  m.npmInstall(CLAUDE_PACKAGE, "claude", "2.0.0");
  // A value that must never leave the machine, in the environment the checks read.
  m.env.BOSUN_FIXTURE_SECRET = "environment-value-5f1c";
  offset = 0;
  requests = [];
  tick = undefined;
  f = await fixture({ signedRelay: true, activatedAccountKey: true });
});
afterEach(async () => {
  await f.cleanup();
  m.cleanup();
});

const inventory = (): DiscoveryInventory => ({
  refreshRuntimes: async () => [],
  inventory: () => [{
    id: "claude", name: "Claude Code", installed: true, path: `${m.prefix}/bin/claude`, version: "2.0.0", login: "logged_in",
    accounts: [], health: { ok: true } as ReturnType<DiscoveryInventory["inventory"]>[number]["health"],
  }],
  rateLimits: () => [], quotaSink: () => () => {}, accountFor: () => "runtime-updates-fixture",
});

const host = (patch: Partial<RuntimeUpdatesHost> = {}): RuntimeUpdatesHost => ({
  env: m.env, localOff: false, fs: m.fs, brewPrefixes: [m.brew], appCandidates: [], extraDirs: () => [], candidates: () => ({}),
  systemRoots: { include: [], exclude: [] }, brewSystemEnv: `${m.root}/etc/homebrew/brew.env`,
  fetch: async url => { requests.push(url.href); return new Response(JSON.stringify({ latest: "2.1.0" })); },
  random: () => 0, schedule: run => { tick = run; return () => { if (tick === run) tick = undefined; }; },
  ...patch,
});

const start = (patch: Partial<RuntimeUpdatesHost> | null = {}) => f.bosund({
  discovery: { name: "Update fixture", inventory: inventory() }, now: () => Date.now() + offset,
  ...(patch && { runtimeUpdates: host(patch) }),
});

const set = (enabled: boolean, ifRevision: number, expiresAt = Date.now() + offset + 30_000) =>
  ({ op: RUNTIME_UPDATE_CHECKS_SET, enabled, ifRevision, expiresAt });

function discovery() {
  const keys = new Keyring(f.account);
  keys.add(f.accountMaterial);
  const messages = () => f.client.inbox.filter(message => message.t === "disc" && message.author === f.machine.device);
  // One subscription: the relay then pushes every newer record to this client.
  f.client.ws!.send(JSON.stringify({ v: 0, t: "discs", account: f.account }));
  const latest = () => {
    const row = messages().at(-1);
    return row && openDiscovery(row, { list: f.client.list, accountKeys: keys }).inventory;
  };
  return async (accept: (value: NonNullable<ReturnType<typeof latest>>) => boolean) => {
    let found: ReturnType<typeof latest>;
    await until(() => { found = latest(); return !!found && accept(found); }, 3000, "discovery");
    return found!;
  };
}

/** Let the first-request window pass and run the scheduler once. */
async function lookup() {
  const before = requests.length;
  offset += 10 * 60_000 + 1;
  await until(() => !!tick);
  tick!();
  await until(() => requests.length > before);
}

test("the op is for clients only and sensitive", () => {
  expect(CLIENT_ONLY_OPS.has(RUNTIME_UPDATE_CHECKS_SET)).toBe(true);
  expect(SENSITIVE_OPS.has(RUNTIME_UPDATE_CHECKS_SET)).toBe(true);
});

test("off until signed on; a lookup publishes the offer; off again removes every version", async () => {
  const daemon = await start();
  const published = discovery();
  const off = await published(value => !!value.runtimes && !!value.runtimeUpdateChecks);
  expect(off.runtimeUpdateChecks).toEqual({ v: 1, enabled: false, revision: 0, localOff: false });
  expect(off.runtimes![0]).not.toHaveProperty("update");
  expect(requests).toEqual([]);
  expect(tick).toBeUndefined();

  expect(await f.client.call(set(true, 0))).toMatchObject({ outcome: "accepted", disposition: "applied" });
  await published(value => value.runtimeUpdateChecks?.enabled === true);
  await lookup();
  const offered = await published(value => value.runtimes![0]!.update !== undefined);
  expect(requests).toEqual(["https://registry.npmjs.org/-/package/%40anthropic-ai%2Fclaude-code/dist-tags"]);
  expect(offered.runtimes![0]!.update).toMatchObject({ status: "newer", offer: "2.1.0", hint: "command", kind: "npm_global" });

  // Nothing local leaves the machine: no path, prefix or environment value.
  const plain = JSON.stringify(offered);
  for (const local of [m.root, "node_modules", "environment-value-5f1c", "npm-cli.js"]) expect(plain).not.toContain(local);

  expect(await f.client.call(set(false, 1))).toMatchObject({ outcome: "accepted" });
  const after = await published(value => value.runtimeUpdateChecks?.revision === 2);
  expect(after.runtimes![0]).not.toHaveProperty("update");
  expect(daemon.store.log.db.query("SELECT * FROM bosun_runtime_update_latest").all()).toEqual([]);
  expect(daemon.store.log.db.query("SELECT * FROM bosun_runtime_update_requests").all()).toHaveLength(1);

  const logged = f.logs.join("\n");
  expect(logged).toContain("runtime-update-checks set enabled=true revision=1");
  expect(logged).toContain("runtime-update-check source=npm status=200");
  for (const private_ of ["registry.npmjs.org", "claude-code", "2.1.0", m.root, "environment-value-5f1c"]) {
    expect(logged).not.toContain(private_);
  }
});

test("revision, same value, deadline and replay", async () => {
  const daemon = await start();
  const revision = () => daemon.store.log.db.query<{ revision: number; generation: number }, []>(
    "SELECT revision, generation FROM bosun_runtime_update_checks").get();
  const rejected = (reason: string) => ({ outcome: "rejected", reason });

  // The same value as a verified absence writes nothing.
  expect(await f.client.call(set(false, 0))).toMatchObject({ outcome: "accepted", disposition: "applied" });
  expect(revision()).toBeNull();
  expect(await f.client.call(set(true, 4))).toMatchObject(rejected("stale_revision"));
  expect(await f.client.call(set(true, 0, Date.now() - 1))).toMatchObject(rejected("expired"));
  expect(await f.client.call(set(true, 0, Date.now() + MAX_RUNTIME_UPDATE_CHECKS_TTL_MS + 30_000))).toMatchObject(rejected("invalid"));
  expect(await f.client.call({ ...set(true, 0), extra: 1 })).toMatchObject(rejected("invalid"));
  const { enabled: _enabled, ...missing } = set(true, 0);
  expect(await f.client.call(missing)).toMatchObject(rejected("invalid"));
  expect(revision()).toBeNull();

  const envelope = (body: ReturnType<typeof set>) =>
    buildCommand({ list: f.client.list, from: f.client.keys, to: f.machine.device, id: "cmd_replay_1", body }) as unknown as Record<string, unknown>;
  const body = set(true, 0);
  await daemon.bosund.handleCommand(envelope(body));
  const stored = daemon.store.ledger(f.client.keys.device, "cmd_replay_1")!;
  expect(stored.outcome).toBe("accepted:applied");
  expect(revision()).toEqual({ revision: 1, generation: 1 });
  // An exact replay, as after a lost ACK, returns the stored result even past the deadline and changes nothing.
  offset += 120_000;
  await daemon.bosund.handleCommand(envelope(body));
  expect(daemon.store.ledger(f.client.keys.device, "cmd_replay_1")).toMatchObject({ outcome: stored.outcome, resultId: stored.resultId });
  expect(revision()).toEqual({ revision: 1, generation: 1 });
  // The same id with other content is dropped.
  await daemon.bosund.handleCommand(envelope(set(false, 1)));
  expect(revision()).toEqual({ revision: 1, generation: 1 });
  expect(f.logs.some(line => line.includes("id=cmd_replay_1 ") && line.endsWith("code=id_reused"))).toBe(true);
  expect(await f.client.call(set(true, 1))).toMatchObject({ outcome: "accepted" });
  expect(revision()).toEqual({ revision: 1, generation: 1 });
});

test("a machine cannot sign the change", async () => {
  const daemon = await start();
  const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list, true);
  try {
    await peer.connect();
    expect(await peer.call(set(true, 0))).toMatchObject({ outcome: "rejected", reason: "not_client" });
    expect(daemon.store.log.db.query("SELECT * FROM bosun_runtime_update_checks").all()).toEqual([]);
  } finally { peer.disconnect(); }
});

test("the saved value is published again after a restart", async () => {
  const first = await start();
  expect(await f.client.call(set(true, 0))).toMatchObject({ outcome: "accepted" });
  await first.bosund.stop();
  first.store.close();
  await start();
  const value = await discovery()(value => value.runtimeUpdateChecks?.revision === 1);
  expect(value.runtimeUpdateChecks).toMatchObject({ enabled: true });
});

test("the operator's switch stores the value, asks nothing and clears the cache at startup", async () => {
  const first = await start();
  expect(await f.client.call(set(true, 0))).toMatchObject({ outcome: "accepted" });
  await lookup();
  await until(() => first.store.log.db.query("SELECT * FROM bosun_runtime_update_latest").all().length === 1);
  await first.bosund.stop();
  first.store.close();

  requests = [];
  tick = undefined;
  const second = await start({ localOff: true });
  expect(second.store.log.db.query("SELECT * FROM bosun_runtime_update_latest").all()).toEqual([]);
  expect(second.store.log.db.query("SELECT generation FROM bosun_runtime_update_checks").get()).toEqual({ generation: 2 });
  const published = discovery();
  const value = await published(value => value.runtimeUpdateChecks?.localOff === true);
  expect(value.runtimeUpdateChecks).toEqual({ v: 1, enabled: true, revision: 1, localOff: true });
  expect(value.runtimes?.[0]).not.toHaveProperty("update");
  expect(await f.client.call(set(false, 1))).toMatchObject({ outcome: "accepted" });
  expect(await f.client.call(set(true, 2))).toMatchObject({ outcome: "accepted" });
  expect(tick).toBeUndefined();
  expect(requests).toEqual([]);
});

test("unreadable state answers unavailable, advertises nothing and asks nothing", async () => {
  await start();
  const published = discovery();
  await published(value => !!value.runtimeUpdateChecks);
  const state = bosunPaths(f.dir).stateDb;
  chmodSync(state, 0o644);
  try {
    expect(await f.client.call(set(true, 0))).toMatchObject({ outcome: "rejected", reason: "unavailable" });
    expect(requests).toEqual([]);
  } finally { chmodSync(state, 0o600); }
});

test("a writer without the feature offers no switch and answers unsupported_op", async () => {
  await start(null);
  const value = await discovery()(value => !!value.runtimes);
  expect(value).not.toHaveProperty("runtimeUpdateChecks");
  expect(await f.client.call(set(true, 0))).toMatchObject({ outcome: "rejected", reason: "unsupported_op" });
});
