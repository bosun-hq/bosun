import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountIdOf, deviceIdOf } from "@bosun/identity";
import { BERTH_TOKEN, fakeBerth } from "./berth-fixture.ts";
import { CloudConfig, parseCloudConfig, parseCloudTokens } from "./cloud-config.ts";
import { cloudMachineStore } from "./cloud-machine-store.ts";
import { CLOUD_MACHINES_PATH, CloudMachines } from "./cloud-machines.ts";
import { Store } from "./store.ts";
import { testPostgresDatabase, testPostgresStore, testPostgresUrl } from "./test-postgres.ts";

const key = (name: string) => new Uint8Array(new Bun.CryptoHasher("sha256").update(name).digest());
const ALICE = accountIdOf(key("alice")), BOB = accountIdOf(key("bob"));
const DEVICE = deviceIdOf(key("machine"));
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const undo of cleanup.splice(0).reverse()) await undo(); });

async function until(done: () => unknown | Promise<unknown>) {
  for (let left = 200; !await done(); left--) {
    if (!left) throw new Error("timed out");
    await Bun.sleep(5);
  }
}

async function postgres() {
  const database = await testPostgresDatabase(testPostgresUrl!);
  cleanup.push(() => database.close());
  const store = await testPostgresStore(database.url);
  cleanup.push(() => store.close());
  return store;
}
function sqlite() {
  const store = new Store(":memory:");
  cleanup.push(() => store.db.close());
  return store;
}

for (const [kind, open] of [["SQLite", sqlite], ...(testPostgresUrl ? [["PostgreSQL", postgres] as const] : [])] as const) {
  describe(`cloud machines on ${kind}`, () => {
    async function service(berth: ReturnType<typeof fakeBerth>, over: { client?: boolean; budget?: boolean } = {}) {
      const log: Record<string, unknown>[] = [];
      const clock = { now: 1_000_000 }, disabled = new Set<string>();
      const store = cloudMachineStore(await open());
      const start = () => new CloudMachines({ ...berth.options, log: entry => log.push(entry) }, store, {
        relay: "wss://api.test", now: () => clock.now, budget: () => over.budget ?? true,
        isClient: async () => over.client ?? true, enabled: async account => !disabled.has(account),
        background: work => void work.catch(() => {}),
      });
      const cloud = start();
      cleanup.push(() => cloud.close());
      const send = async (account: string, body: unknown, to = cloud) => {
        const request = new Request(`http://api.test${CLOUD_MACHINES_PATH}`, { method: "POST", body: JSON.stringify(body) });
        const response = await to.handleRequest(request, async () => ({ ok: true, member: { account, device: "d_client" } }) as never);
        return { status: response.status, body: await response.json() as Record<string, any> };
      };
      const state = async (account = ALICE) => (await send(account, { op: "list" })).body.machines[0];
      return { cloud, store, send, state, log, clock, disabled, start };
    }
    /** A machine that signs in with its ticket, as bosund does. */
    const joins = (made: () => CloudMachines, device = DEVICE) => async ({ stdin }: { stdin: string }) => await made().redeem(stdin, device) ? 0 : 1;

    test("a person without the permission gets the same answer as from a server without the feature", async () => {
      const berth = fakeBerth([ALICE]);
      const { send } = await service(berth);
      for (const body of [{ op: "list" }, { op: "create", agent: "claude" }, { op: "delete", agent: "claude" }, "x"]) {
        expect(await send(BOB, body)).toEqual({ status: 404, body: { code: "not_found" } });
      }
      const machine = await service(berth, { client: false });
      expect((await machine.send(ALICE, { op: "create", agent: "claude" })).status).toBe(404);
      const busy = await service(berth, { budget: false });
      expect((await busy.send(ALICE, { op: "list" })).status).toBe(429);
      expect(berth.calls).toEqual([]);
      expect((await send(ALICE, { op: "list" })).body).toEqual({ agents: ["claude", "codex"], machines: [] });
    });

    test("makes a machine that signs in with a ticket, sleeps, wakes and is deleted", async () => {
      const berth = fakeBerth([ALICE], { memoryMb: 3072 });
      const { cloud, send, state, log } = await service(berth);
      const runs: { argv: string[]; stdin: string }[] = [];
      berth.state.exec = async run => { runs.push(run); return joins(() => cloud)(run); };
      const made = await send(ALICE, { op: "create", agent: "claude" });
      expect(made).toEqual({ status: 200, body: { agents: ["claude", "codex"], machines: [{ agent: "claude", name: "Claude Code Sandbox", state: "starting" }] } });
      await until(async () => (await state()).state === "running");
      expect(await state()).toEqual({ agent: "claude", name: "Claude Code Sandbox", state: "running", device: DEVICE });

      const { body: spec } = berth.calls.find(call => call.method === "POST" && call.path === "")!;
      expect(spec).toMatchObject({
        template: "bosun-claude-code", memory_mb: 3072, storage_mode: "volume", lifecycle_mode: "persistent", idle_action: "stop",
        runtime_mode: "runsc", network_mode: "internet",
      });
      const ticket = runs[0]!.stdin;
      expect(runs[0]!.argv).toEqual(["/usr/local/bin/bosun", "login", "--ticket", "--if-needed", "--name", "Claude Code Sandbox", "--relay", "wss://api.test"]);
      expect(await cloud.redeem(ticket, DEVICE)).toBeUndefined();
      // Neither the account nor the secrets go where they are not needed.
      expect(JSON.stringify(berth.calls.map(call => ({ ...call, body: { ...call.body, stdin: undefined } })))).not.toContain(ALICE);
      const said = JSON.stringify([made, await state(), log]);
      for (const secret of [ticket, BERTH_TOKEN, berth.origin]) expect(said).not.toContain(secret);

      expect((await send(ALICE, { op: "create", agent: "claude" })).body.code).toBe("exists");
      await send(ALICE, { op: "stop", agent: "claude" });
      await until(async () => berth.sandboxes.get("sbx_1")!.status === "stopped");
      await until(async () => (await state()).state === "sleeping");
      await send(ALICE, { op: "start", agent: "claude" });
      await until(async () => berth.sandboxes.get("sbx_1")!.status === "running" && (await state()).state === "running");
      await send(ALICE, { op: "delete", agent: "claude" });
      await until(async () => (await send(ALICE, { op: "list" })).body.machines.length === 0);
      expect(berth.sandboxes.size).toBe(0);
      expect((await send(ALICE, { op: "start", agent: "claude" })).body.code).toBe("no_machine");
      expect((await send(ALICE, { op: "start", agent: "other" })).status).toBe(400);
      expect((await send(ALICE, { op: "explode", agent: "claude" })).status).toBe(400);
    });

    test("refuses a sandbox that is smaller or would lose its data", async () => {
      const berth = fakeBerth([ALICE]);
      berth.state.demo = true;
      const { send, state } = await service(berth);
      await send(ALICE, { op: "create", agent: "codex" });
      await until(async () => (await state()).state === "failed");
      expect((await state()).error).toBe("limited");
      expect(berth.sandboxes.size).toBe(0);
    });

    test("another try uses the sandbox of the last one, and a lost one is made again with new keys", async () => {
      const berth = fakeBerth([ALICE]);
      const { cloud, send, state } = await service(berth);
      berth.state.exec = () => 1;
      await send(ALICE, { op: "create", agent: "codex" });
      await until(async () => (await state()).state === "failed");
      expect((await state()).error).toBe("join_failed");
      // It joined, but the answer got lost.
      berth.state.exec = async run => { await joins(() => cloud)(run); return 1; };
      await send(ALICE, { op: "create", agent: "codex" });
      await until(async () => (await state()).state === "failed");
      expect(berth.sandboxes.size).toBe(1);
      const other = deviceIdOf(key("other"));
      berth.sandboxes.clear();
      berth.state.exec = joins(() => cloud, other);
      await send(ALICE, { op: "create", agent: "codex" });
      await until(async () => (await state()).state === "running");
      expect((await state()).device).toBe(other);
      expect([...berth.sandboxes.keys()]).toEqual(["sbx_2"]);
    });

    test("finds a sandbox that was made before the server could write it down", async () => {
      const berth = fakeBerth([ALICE]);
      const { send, state, store } = await service(berth);
      berth.state.refuse = { on: "create", status: 429, code: "rate_limited" };
      await send(ALICE, { op: "create", agent: "claude" });
      await until(async () => (await state()).state === "failed");
      expect((await state()).error).toBe("rate_limited");
      const [row] = await store.list(ALICE);
      const spec = berth.calls.find(call => call.method === "POST")!.body!;
      berth.sandboxes.set("sbx_lost", { ...spec, id: "sbx_lost", status: "stopped", external_user_id: row!.id });
      delete berth.state.refuse;
      await send(ALICE, { op: "create", agent: "claude" });
      await until(async () => (await state()).state === "running");
      expect([...berth.sandboxes.keys()]).toEqual(["sbx_lost"]);
    });

    test("a ticket lapses, and stops with the permission", async () => {
      const berth = fakeBerth([ALICE]);
      const { cloud, send, state, clock } = await service(berth);
      berth.state.exec = async run => { clock.now += 6 * 60_000; return joins(() => cloud)(run); };
      await send(ALICE, { op: "create", agent: "claude" });
      await until(async () => (await state()).state === "failed");
      expect((await state()).error).toBe("join_failed");
      for (const bad of [undefined, "", 7, "a".repeat(43)]) expect(await cloud.redeem(bad, DEVICE)).toBeUndefined();
    });

    test("the connection has a limit for all accounts together", async () => {
      const berth = fakeBerth([ALICE, BOB], { maxMachines: 1 });
      const { send } = await service(berth);
      expect((await send(ALICE, { op: "create", agent: "claude" })).status).toBe(200);
      expect(await send(BOB, { op: "create", agent: "claude" })).toEqual({ status: 409, body: { code: "full" } });
    });

    test("wakes a machine with the newest image, and with its old one when that does not start", async () => {
      const berth = fakeBerth([ALICE]);
      const { cloud, send, state } = await service(berth);
      berth.state.exec = joins(() => cloud);
      await send(ALICE, { op: "create", agent: "codex" });
      await until(async () => (await state()).state === "running");
      const sandbox = berth.sandboxes.get("sbx_1")!;
      const nap = async () => {
        await send(ALICE, { op: "stop", agent: "codex" });
        await until(async () => sandbox.status === "stopped" && (await state()).state === "sleeping");
        await send(ALICE, { op: "start", agent: "codex" });
        await until(async () => sandbox.status === "running" && (await state()).state === "running");
        expect((await state()).error).toBeUndefined();
      };
      berth.state.image = "bosun:2";
      await nap();
      expect(sandbox.image).toBe("bosun:2");
      berth.state.image = berth.state.broken = "bosun:3";
      await nap();
      expect(sandbox.image).toBe("bosun:2");
      // A Berth that can't change images still wakes it.
      berth.state.refuse = { on: "PATCH", status: 404, code: "not_found" };
      await nap();
      expect(sandbox.image).toBe("bosun:2");
    });
    test("upkeep renews machines, and puts those to sleep that lost the permission", async () => {
      const berth = fakeBerth([ALICE, BOB]);
      const { cloud, send, state, disabled, store, start } = await service(berth);
      for (const account of [ALICE, BOB]) {
        await send(account, { op: "create", agent: "claude" });
        await until(async () => (await state(account)).state === "running");
      }
      const renewals = () => berth.calls.filter(call => call.path.endsWith("/timeout")).length;
      await cloud.sweep();
      await cloud.sweep();
      expect(renewals()).toBe(2);
      disabled.add(BOB);
      await cloud.sweep();
      await until(async () => (await state(BOB)).state === "sleeping");
      // Settings are read again after a few seconds, or by a new process.
      berth.state.config = undefined;
      const without = start();
      expect((await send(ALICE, { op: "list" }, without)).status).toBe(404);
      berth.state.config = { enabled: true, connections: { main: { url: berth.origin, org: "org_test", project: "prj_test", allowedAccounts: [] } } };
      const removed = start();
      await removed.sweep();
      await until(() => [...berth.sandboxes.values()].every(item => item.status === "stopped"));
      expect((await store.list()).map(row => row.asleep)).toEqual([true, true]);
      without.close();
      removed.close();
    });

    test("upkeep ends what a stopped process left behind", async () => {
      const berth = fakeBerth([ALICE]);
      const { cloud, send, state, store, clock } = await service(berth);
      berth.state.hold = new Promise(() => {});
      await send(ALICE, { op: "create", agent: "claude" });
      expect((await send(ALICE, { op: "delete", agent: "claude" })).body.code).toBe("busy");
      clock.now += 16 * 60_000;
      await cloud.sweep();
      expect(await state()).toMatchObject({ state: "failed", error: "interrupted" });
      const [row] = await store.list(ALICE);
      berth.sandboxes.set("sbx_x", { id: "sbx_x", status: "running", external_user_id: row!.id });
      berth.state.refuse = { on: "DELETE", status: 500, code: "internal" };
      await send(ALICE, { op: "delete", agent: "claude" });
      await until(async () => (await state())?.error === "delete_failed");
      delete berth.state.refuse;
      clock.now += 2 * 60_000;
      await cloud.sweep();
      expect(await store.list()).toEqual([]);
      expect(berth.sandboxes.size).toBe(0);
    });

    test("says that it does not know while Berth is away", async () => {
      const berth = fakeBerth([ALICE]);
      const { send, state } = await service(berth);
      berth.state.exec = () => 0;
      await send(ALICE, { op: "create", agent: "claude" });
      await until(async () => (await state()).state === "running");
      berth.state.down = true;
      await Bun.sleep(3_050);
      expect((await state()).state).toBe("unknown");
    }, 10_000);
  });
}

describe("settings of cloud machines", () => {
  const tokens = parseCloudTokens(JSON.stringify({ main: { url: "https://berth.test", token: BERTH_TOKEN } }));
  const entry = { url: "https://berth.test", org: "org_1", project: "prj_1", allowedAccounts: [ALICE] };
  const read = (raw: unknown) => {
    const problems: string[] = [];
    return { connections: parseCloudConfig(raw, tokens, problem => problems.push(problem)), problems };
  };

  test("a token is sent only to the address it was stored for", () => {
    expect(read({ enabled: true, connections: { main: entry } }).connections).toHaveLength(1);
    expect(read({ enabled: true, connections: { main: { ...entry, url: "https://evil.test" } } })).toEqual({ connections: [], problems: ["token_for_another_address"] });
    expect(read({ enabled: true, connections: { other: entry } })).toEqual({ connections: [], problems: ["no_token"] });
    expect(read({ enabled: true, connections: { main: { ...entry, url: "http://berth.test" } } }).problems).toEqual(["invalid_connection"]);
  });

  test("is off unless it is turned on, and leaves out what is wrong", () => {
    for (const raw of [undefined, null, {}, { connections: { main: entry } }, { enabled: "yes", connections: { main: entry } }]) expect(read(raw).connections).toEqual([]);
    const mixed = read({ enabled: true, connections: { bad: { ...entry, org: "../x" }, main: { ...entry, allowedAccounts: [ALICE, "koya"] } } });
    expect(mixed.problems).toEqual(["invalid_connection", "invalid_account"]);
    expect([...mixed.connections[0]!.allowed]).toEqual([ALICE]);
    for (const text of ["", "[]", '{"main":"x"}', '{"main":{"url":"http://berth.test","token":"bmt_0123456789abcdef"}}']) expect(() => parseCloudTokens(text)).toThrow("BOSUN_API_BERTH_TOKENS");
  });

  test("come from a local file too, and an unreadable file gives access to nobody", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cloud-config-"));
    cleanup.push(() => rmSync(dir, { recursive: true }));
    const file = join(dir, "config.json");
    const log: unknown[] = [];
    const open = () => new CloudConfig({ file }, tokens, () => { throw new Error("no network"); }, problem => log.push(problem));
    expect(await open().read()).toBeUndefined();
    expect(log).toEqual([{ ev: "cloud_config", problem: "unreadable_file" }]);
    await Bun.write(file, JSON.stringify({ cloudMachines: { enabled: true, connections: { main: entry } } }));
    expect(await open().read()).toHaveLength(1);
  });
});
