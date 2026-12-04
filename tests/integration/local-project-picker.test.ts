import { expect, test } from "bun:test";
import {
  accountKey, addEntry, buildDiscovery, committedAccountKey, createDevice, DeviceList, deviceSigner, joinRequest,
  keyActiveEntry, Keyring, localProjectAddChallenge, localProjectAddProof, openDiscovery, openLocalProjectAddProof,
  prepareFirstDevice, revokeEntry, verifyLocalProjectAddChallenge,
} from "@bosun/identity";
import { LiveSession } from "../../apps/client/src/data/live-session.ts";
import { MachineDirectory } from "../../apps/client/src/data/machine-directory.ts";
import { localProjectRegistration } from "../../apps/client/src/enrollment/local-project-registration.ts";
import { ClientIdentity } from "../../apps/client/src/identity/index.ts";

function nativePickerFixture(beforeResult?: () => Promise<void>) {
  const first = prepareFirstDevice();
  const client = first.device;
  const list = DeviceList.verify([first.genesis], { account: first.keys.account });
  const machine = createDevice("machine");
  const other = createDevice("machine");
  for (const device of [machine, other]) {
    list.append(addEntry(list, deviceSigner(client), joinRequest(device, list.account), Date.now()));
  }
  const issued: ReturnType<typeof localProjectAddChallenge>[] = [];
  const events: string[] = [];
  let connected: number | undefined;
  let cancel = false;
  let responseFromOther = false;
  let frame = 0;
  const folder = { path: "/fixture/work/picked", device: "7", inode: "9", birthtimeNs: "112358" };
  const bridge = localProjectRegistration({
    verifyLocalProjectMachine: (raw, selected) => verifyLocalProjectAddChallenge(list, raw, selected, Date.now()).machine,
    signPickedProject: (raw, selection, selected) => localProjectAddProof(list, client, raw, selection, selected, Date.now()),
  }, {
    async connect() {
      expect(connected).toBeUndefined();
      const id = issued.length + 1;
      events.push(`connect:${id}`);
      frame = 0;
      issued.push(localProjectAddChallenge(list, responseFromOther && id === 2 ? other : machine, Date.now()));
      return connected = id;
    },
    async receive(id) {
      expect(connected).toBe(id);
      if (frame++ === 0) return JSON.stringify(issued[id - 1]);
      await beforeResult?.();
      return JSON.stringify({ v: 0, t: "local_project_add_result", outcome: "applied", project: "prj_fixture" });
    },
    async send(id, bytes) {
      expect(connected).toBe(id);
      events.push(`proof:${id}`);
      const proof = openLocalProjectAddProof(list, JSON.parse(bytes), issued[id - 1]!, Date.now());
      expect(proof).toMatchObject({ path: folder.path, client: client.device,
        directory: { device: folder.device, inode: folder.inode, birthtimeNs: folder.birthtimeNs } });
    },
    async check(id) { expect(connected).toBe(id); },
    async close(id) {
      expect(connected).toBe(id);
      connected = undefined;
      events.push(`close:${id}`);
    },
    async pickProjectDirectory() {
      expect(connected).toBeUndefined();
      events.push("chooser");
      return cancel ? null : folder;
    },
  });
  return { issued, events, list, client, machine, other, bridge, cancel: () => { cancel = true; },
    replaceEndpoint: () => { responseFromOther = true; } };
}

test("the native picker closes the probe and signs its confirmation against a new machine challenge", async () => {
  const { bridge, events, issued, machine } = nativePickerFixture();
  try {
    expect(await bridge.picker.pick(machine.device)).toEqual({ ok: true, project: "prj_fixture", name: "picked" });
    expect(events).toEqual(["connect:1", "close:1", "chooser", "connect:2", "proof:2", "close:2"]);
    expect(issued[0]!.nonce).not.toBe(issued[1]!.nonce);
  } finally { bridge.close(); }
});

test("the native picker does not sign for a different machine or a cancelled selection", async () => {
  const remote = nativePickerFixture();
  const cancelled = nativePickerFixture();
  const replaced = nativePickerFixture();
  try {
    expect(await remote.bridge.picker.identify(remote.other.device)).toBeUndefined();
    expect(await remote.bridge.picker.pick(remote.other.device)).toEqual({ ok: false, reason: "unavailable" });
    expect(remote.events).toEqual(["connect:1", "close:1", "connect:2", "close:2"]);

    cancelled.cancel();
    expect(await cancelled.bridge.picker.pick(cancelled.machine.device)).toBeUndefined();
    expect(cancelled.events).toEqual(["connect:1", "close:1", "chooser"]);

    replaced.replaceEndpoint();
    expect(await replaced.bridge.picker.pick(replaced.machine.device)).toEqual({ ok: false, reason: "unavailable" });
    expect(replaced.events).toEqual(["connect:1", "close:1", "chooser", "connect:2", "close:2"]);
  } finally { remote.bridge.close(); cancelled.bridge.close(); replaced.bridge.close(); }
});

test("the project view merges local results by machine and reconciles them with sealed inventory", async () => {
  const { bridge, list, client, machine, other } = nativePickerFixture();
  bridge.close();
  const directory = new MachineDirectory();
  const at = Date.now();
  const { entry, material } = accountKey({ list, author: client, at });
  list.append(entry);
  const key = committedAccountKey(list.account, material);
  const ring = new Keyring(list.account);
  ring.add(key);
  directory.sync({ machines: [machine.device, other.device], key: key.key });
  const project = "prj_fixture";
  directory.addLocalProject(machine.device, project, "Picked folder");
  directory.addLocalProject(other.device, project, "Other machine folder");
  expect(await directory.projects()).toMatchObject([
    { machineId: machine.device, id: project, name: "Picked folder" },
    { machineId: other.device, id: project, name: "Other machine folder" },
  ]);
  const envelope = buildDiscovery({
    account: list.account, author: machine, seq: 1, accountKey: key,
    inventory: { at, name: "Local machine", projects: [{ id: project, name: "Canonical project" }] },
  });
  directory.apply(openDiscovery(envelope, { list, accountKeys: ring }));
  expect(await directory.projects()).toMatchObject([
    { machineId: machine.device, id: project, name: "Canonical project" },
    { machineId: other.device, id: project, name: "Other machine folder" },
  ]);
});

test.each([
  ["applies an offline result from an active signed writer", false],
  ["rejects an offline result from a writer revoked while it was pending", true],
] as const)("the live picker %s", async (_description, revoke) => {
  const returning = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { bridge, list, client, machine } = nativePickerFixture(() => {
    returning.resolve();
    return release.promise;
  });
  const at = Date.now();
  const { entry, material } = accountKey({ list, author: client, at });
  list.append(entry);
  list.append(keyActiveEntry(list, deviceSigner(client), material.key, at));
  const secrets = new Map<string, string>();
  const settings = new Map<string, string | null>();
  const identity = await ClientIdentity.installFirstDevice({
    secureStore: {
      async get(key) { return secrets.get(key) ?? null; },
      async set(key, value) { secrets.set(key, value); },
    },
    localStore: {
      async getSetting(_scope, key) { return settings.get(key) ?? null; },
      async setSetting(_scope, key, value) { settings.set(key, value); },
      async acceptFrame() { throw new Error("The picker fixture does not receive thread frames"); },
    },
  }, client, DeviceList.verify(list.entries, { account: list.account }), "wss://fixture.example");
  const empty = async () => [];
  const session = new LiveSession({
    identity, url: "wss://fixture.example", desktopProjectPicker: bridge.picker,
    store: {
      listThreads: empty, timeline: empty, timelineAfter: empty, timelineAround: empty,
      search: empty, searchThread: empty, threadState: empty, async applyProjection() {},
    },
  });
  try {
    const result = session.source.localProjectRegistration!.pick(machine.device);
    await returning.promise;
    if (revoke) await identity.applyDeviceEntry(revokeEntry(list, deviceSigner(client), machine.device, Date.now()));
    release.resolve();

    if (revoke) {
      expect(await result).toEqual({ ok: false, reason: "unavailable" });
      expect(await session.source.projectSource!.projects()).toEqual([]);
    } else {
      const project = { machineId: machine.device, id: "prj_fixture", name: "picked" };
      expect(await result).toMatchObject({ ok: true, project });
      expect(await session.source.projectSource!.projects()).toMatchObject([project]);
    }
  } finally {
    release.resolve();
    bridge.close();
    session.stop();
    await identity.retire();
  }
});
