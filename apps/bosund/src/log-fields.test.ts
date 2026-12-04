import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addEntry, buildCommand, createAccount, createDevice, deviceSigner, genesisEntry, joinRequest, newThread,
} from "@bosun/identity";
import { Bosund } from "./bosund.ts";
import { SqliteEventLog } from "./eventlog.ts";
import { MachineIdentity } from "./identity.ts";
import { InventoryService, inventoryPaths } from "./inventory/index.ts";
import { StaticProjectRegistry } from "./projects.ts";
import type { RelayMessage } from "./relay-client.ts";
import { DaemonStore } from "./store.ts";
import { ThreadWriter, Uplink } from "./writer.ts";

const undisplayable = "synthetic-private-value";
const multiline = `${undisplayable}\r\nsynthetic-extra-line\u2028suffix`;
const oneLine = (message: string) => !/[\r\n\u2028\u2029]/.test(message);

function fixture(home = tmpdir(), inventory?: InventoryService) {
  const { keys } = createAccount();
  const client = createDevice("client");
  const machine = createDevice("machine");
  const store = new DaemonStore(new SqliteEventLog(":memory:"));
  const identity = new MachineIdentity(machine, keys.account, store.log.db);
  identity.extendList([genesisEntry(keys, joinRequest(client, keys.account), 1)]);
  identity.extendList([addEntry(identity.list, deviceSigner(client), joinRequest(machine, keys.account), 2)]);
  const logs: string[] = [];
  const bosund = new Bosund({
    home, store, identity, projects: new StaticProjectRegistry([]), log: (line) => logs.push(line),
    openAdapter: async () => { throw new Error("unexpected runtime"); },
    relay: inventory ? { url: "ws://127.0.0.1:1/ws" } : null,
    ...(inventory && { discovery: { name: "fixture", inventory } }),
  });
  const receiver = bosund as unknown as {
    onMessage(msg: RelayMessage): void;
    refreshRuntimeInventory(): void;
  };
  return { bosund, receiver, identity, client, store, logs };
}

test("relay errors and expiries log only categories and locally known bounded identifiers", async () => {
  const { bosund, receiver, identity, client, store, logs } = fixture();
  try {
    const known = "cmd_result_local";
    for (const id of [known, multiline, "x".repeat(129)]) {
      store.recordCommand({
        sender: client.device, id, digest: "synthetic", outcome: "rejected:invalid", resultId: id, result: "",
      }, 1);
      store.markResultQueued(id);
    }
    const send = (msg: RelayMessage) => receiver.onMessage({ v: 0, ...msg });
    send({ t: "error", code: "wrong_account", id: multiline });
    send({ t: "error", code: multiline });
    send({ t: "error", code: undisplayable });
    send({ t: "rejected", code: "key_conflict", scope: multiline });
    send({ t: "rejected", code: multiline, scope: multiline });
    send({ t: "rejected", code: multiline, account: identity.account, author: identity.machine.device });
    send({ t: "expired", id: known, to: multiline });
    send({ t: "expired", id: undisplayable });
    send({ t: "expired", id: multiline });
    send({ t: "expired", id: "x".repeat(129) });
    send({ t: "expired", id: { code: multiline } });

    const command = buildCommand({ list: identity.list, from: client, to: identity.machine.device, id: "cmd_valid", body: { op: "synthetic" } });
    await bosund.handleCommand({ ...command, id: undisplayable });

    expect(logs).toEqual([
      "relay error code=wrong_account",
      "relay error code=unknown",
      "relay error code=unknown",
      "grant rejected code=key_conflict",
      "grant rejected code=unknown",
      "runtime discovery rejected code=unknown",
      "relay expired id=cmd_result_local",
      "relay expired id=unknown",
      "relay expired id=unknown",
      "relay expired id=unknown",
      "relay expired id=unknown",
      "command dropped code=bad_signature",
    ]);
    expect(logs.every(oneLine)).toBe(true);
  } finally {
    store.close();
  }
});

test("an unknown rejection of an in-flight append still stops the uplink without printing the code", async () => {
  const { identity, store, logs } = fixture();
  try {
    const { thread, nonce } = newThread(identity.account, identity.machine.device);
    store.createThread({ thread, runtime: "fake", project: "", cwd: "/", model: null, mode: "read_only" }, 1);
    identity.createThreadKey(thread, nonce);
    const writer = new ThreadWriter(thread, store, identity, () => {});
    writer.write({ item: "itm_thread", kind: "thread", status: "completed", ts: 1, data: {} });
    const uplink = new Uplink(store, { connected: true, sendText: () => true, reset: () => {} }, line => logs.push(line));
    uplink.kick(thread);
    expect(uplink.sent).toBe(1);
    uplink.onResponse({ v: 0, t: "rejected", thread, epoch: 0, seq: 1, code: multiline });
    await uplink.flush(100);
    expect(store.uplink(thread)).toEqual({ epoch: 0, seq: 0, diverged: true, blocked: null });
    expect(logs).toEqual([`uplink stopped thread=${thread} code=unknown: relay and local log diverged`]);
    expect(logs.every(oneLine)).toBe(true);
  } finally {
    store.close();
  }
});

test("inventory refresh and cache filesystem failures emit one line with only a fixed category", async () => {
  const home = mkdtempSync(join(tmpdir(), "bosun-log-fields-"));
  const paths = inventoryPaths(home);
  paths.rateLimits = join(home, multiline);
  mkdirSync(paths.rateLimits);
  const cacheCodes: string[] = [];
  const inventory = new InventoryService({
    paths,
    sources: { claudeProjects: [], codexSessions: [] },
    probe: { env: { HOME: home, PATH: "" }, extraDirs: [], extraCandidates: {} },
    onPersistenceError: code => cacheCodes.push(code),
  });
  const { receiver, store, logs } = fixture(home, inventory);
  try {
    await inventory.refreshRuntimes();
    expect(cacheCodes).toEqual(["path_unavailable"]);

    inventory.refreshRuntimes = async () => {
      readFileSync(join(home, multiline, "missing"));
      return [];
    };
    inventory.refreshUsage = async () => { throw Object.assign(new Error(multiline), { code: multiline }); };
    receiver.refreshRuntimeInventory();
    // refreshRuntimeInventory schedules promise callbacks, just as its periodic production caller does.
    await Bun.sleep(0);
    expect([...logs].sort()).toEqual([
      "local usage scan failed code=unknown",
      "runtime inventory refresh failed code=path_unavailable",
    ]);
    expect(logs.every(oneLine)).toBe(true);
  } finally {
    inventory.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});
