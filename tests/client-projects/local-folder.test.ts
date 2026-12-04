// 选择文件夹 (#738, protocol §11.5.2 "Local folder registration") from the client's side: the verification of the
// daemon's signed challenge, the signed proof the trusted picker builds, the refusal mapping and the pure decisions
// the 新建项目 dialog makes (when the picker is offered, what each outcome says). Sockets are fakes; the bosund side
// has its own tests (apps/bosund/src/projects/local-add.test.ts). apps/client is ignored by `bun test`, so this lives here.
import { describe, expect, test } from "bun:test";
import {
  addEntry, createDevice, DeviceList, deviceSigner, joinRequest, localProjectAddChallenge, localProjectAddProof,
  openLocalProjectAddProof, prepareFirstDevice, readLocalProjectAddResult, revokeEntry, verifyLocalProjectAddChallenge,
  LOCAL_PROJECT_ADD_MS,
} from "@bosun/identity";
import type { AddProjectError, AddProjectResult, Project } from "../../apps/client/src/data/projects";
import { localProjectRegistration } from "../../apps/client/src/enrollment/local-project-registration";
import {
  chooseFolder, folderErrorMessage, folderErrorText, identifyLocalMachine, localFolderTarget, type LocalFolderPort,
} from "../../apps/client/src/projects/localFolder";

function accountFixture() {
  const first = prepareFirstDevice();
  const client = first.device;
  const list = DeviceList.verify([first.genesis], { account: first.keys.account });
  const machine = createDevice("machine");
  const other = createDevice("machine");
  for (const device of [machine, other]) list.append(addEntry(list, deviceSigner(client), joinRequest(device, list.account), Date.now()));
  return { first, client, list, machine, other, reader: () => DeviceList.verify(list.entries, { account: list.account }) };
}

const folder = { path: "/fixture/work/picked", device: "7", inode: "9", birthtimeNs: "112358" };
const selection = { path: folder.path, directory: { device: folder.device, inode: folder.inode, birthtimeNs: folder.birthtimeNs } };

describe("challenge verification", () => {
  test("an active machine's fresh challenge supplies the machine that offers the picker", () => {
    const { list, machine } = accountFixture();
    const now = Date.now();
    const challenge = localProjectAddChallenge(list, machine, now);
    expect(verifyLocalProjectAddChallenge(list, challenge, undefined, now).machine).toBe(machine.device);
    expect(verifyLocalProjectAddChallenge(list, challenge, machine.device, now).machine).toBe(machine.device);
  });

  test("a different selected machine, an expired or too distant expiry, and an altered challenge are refused", () => {
    const { list, machine, other } = accountFixture();
    const now = Date.now();
    const challenge = localProjectAddChallenge(list, machine, now);
    expect(() => verifyLocalProjectAddChallenge(list, challenge, other.device, now)).toThrow();
    expect(() => verifyLocalProjectAddChallenge(list, challenge, undefined, now + LOCAL_PROJECT_ADD_MS)).toThrow();
    // The deadline may be at most 30 s ahead.
    expect(() => verifyLocalProjectAddChallenge(list, challenge, undefined, now - 1)).toThrow();
    expect(() => verifyLocalProjectAddChallenge(list, { ...challenge, expiresAt: challenge.expiresAt - 1 }, undefined, now)).toThrow();
    expect(() => verifyLocalProjectAddChallenge(list, { ...challenge, nonce: challenge.nonce.replace(/^./, c => (c === "A" ? "B" : "A")) }, undefined, now)).toThrow();
    expect(() => verifyLocalProjectAddChallenge(list, { ...challenge, extra: 1 }, undefined, now)).toThrow();
    expect(() => verifyLocalProjectAddChallenge(list, null, undefined, now)).toThrow();
  });

  test("a machine that left the signed list, and a checkpoint ahead of the client's list, are refused", () => {
    const { list, client, machine, reader } = accountFixture();
    const now = Date.now();
    const stale = reader();
    // The daemon's list is ahead: this channel does not reconcile device lists.
    const extra = createDevice("machine");
    list.append(addEntry(list, deviceSigner(client), joinRequest(extra, list.account), now));
    const ahead = localProjectAddChallenge(list, machine, now);
    expect(() => verifyLocalProjectAddChallenge(stale, ahead, undefined, now)).toThrow();
    const fresh = localProjectAddChallenge(list, machine, now);
    list.append(revokeEntry(list, deviceSigner(client), machine.device, now));
    expect(() => verifyLocalProjectAddChallenge(list, fresh, undefined, now)).toThrow();
  });
});

describe("proof construction", () => {
  test("the picker's confirmation is signed over the whole challenge and carries the opened directory identity", () => {
    const { list, client, machine } = accountFixture();
    const now = Date.now();
    const challenge = localProjectAddChallenge(list, machine, now);
    const proof = localProjectAddProof(list, client, challenge, selection, machine.device, now);
    expect(Object.keys(proof).sort()).toEqual(["ckpt", "client", "directory", "path", "sig", "t", "v"]);
    expect(proof.client).toBe(client.device);
    expect(proof.directory).toEqual(selection.directory);
    expect(openLocalProjectAddProof(list, proof, challenge, now)).toMatchObject({ client: client.device, path: folder.path });
    // Bound to this challenge and to every field: another challenge, a moved path or another identity do not verify.
    const later = localProjectAddChallenge(list, machine, now + 1);
    expect(() => openLocalProjectAddProof(list, proof, later, now)).toThrow();
    expect(() => openLocalProjectAddProof(list, { ...proof, path: "/fixture/other" }, challenge, now)).toThrow();
    expect(() => openLocalProjectAddProof(list, { ...proof, directory: { ...proof.directory, inode: "10" } }, challenge, now)).toThrow();
  });

  test("a different machine's challenge, a revoked client and malformed selections are never signed", () => {
    const { list, client, machine, other } = accountFixture();
    const now = Date.now();
    const challenge = localProjectAddChallenge(list, machine, now);
    expect(() => localProjectAddProof(list, client, challenge, selection, other.device, now)).toThrow();
    for (const bad of [
      { ...selection, path: `/fixture/a\0b` },
      { ...selection, path: `/${"x".repeat(4096)}` },
      { ...selection, path: "/fixture/\uD800" },
      { path: selection.path, directory: { ...selection.directory, inode: "-1" } },
      { path: selection.path, directory: { ...selection.directory, birthtimeNs: "0" } },
      { path: selection.path, directory: { device: "1", inode: "2" } },
    ]) expect(() => localProjectAddProof(list, client, challenge, bad as never, machine.device, now)).toThrow();
    // A machine device cannot sign as the client.
    expect(() => localProjectAddProof(list, machine, challenge, selection, machine.device, now)).toThrow();
    list.append(revokeEntry(list, deviceSigner(client), other.device, now));
    expect(localProjectAddProof(list, client, challenge, selection, machine.device, now).client).toBe(client.device);
  });
});

describe("result frames", () => {
  const reasons = ["not_absolute", "not_found", "not_directory", "not_readable", "inside_bosun_home", "too_broad", "unavailable"] as const;
  test.each(reasons)("%s is a refusal with no path", reason => {
    expect(readLocalProjectAddResult({ v: 0, t: "local_project_add_result", outcome: "rejected", reason }))
      .toEqual({ v: 0, t: "local_project_add_result", outcome: "rejected", reason });
  });
  test("applied and duplicate carry the project id; anything else is malformed", () => {
    const project = `prj_${"a".repeat(26)}`;
    for (const outcome of ["applied", "duplicate"] as const) {
      expect(readLocalProjectAddResult({ v: 0, t: "local_project_add_result", outcome, project })).toMatchObject({ outcome, project });
    }
    expect(() => readLocalProjectAddResult({ v: 0, t: "local_project_add_result", outcome: "rejected", reason: "git_required" })).toThrow();
    expect(() => readLocalProjectAddResult({ v: 0, t: "local_project_add_result", outcome: "rejected", reason: "not_found", path: "/x" })).toThrow();
    expect(() => readLocalProjectAddResult({ v: 0, t: "local_project_add_result", outcome: "applied", project: "x" })).toThrow();
  });
});

/** The native port with a scripted daemon: one signed challenge per connection, then the given result frame. */
function nativeFixture(reply: (id: number) => string | null | Error, options: { machine?: "machine" | "other"; connect?: boolean | (() => boolean); pick?: boolean } = {}) {
  const f = accountFixture();
  const events: string[] = [];
  const proofs: unknown[] = [];
  let open: number | undefined;
  let connections = 0;
  let frame = 0;
  const signer = options.machine === "other" ? f.other : f.machine;
  const bridge = localProjectRegistration({
    verifyLocalProjectMachine: (raw, selected) => verifyLocalProjectAddChallenge(f.list, raw, selected, Date.now()).machine,
    signPickedProject: (raw, picked, selected) => localProjectAddProof(f.list, f.client, raw, picked, selected, Date.now()),
  }, {
    async connect() {
      const ready = typeof options.connect === "function" ? options.connect() : options.connect;
      if (ready === false) throw new Error("no endpoint");
      expect(open).toBeUndefined();
      open = ++connections;
      frame = 0;
      events.push("connect");
      return open;
    },
    async receive(id) {
      if (frame++ === 0) return JSON.stringify(localProjectAddChallenge(f.list, signer, Date.now()));
      const next = reply(id);
      if (next instanceof Error) throw next;
      return next;
    },
    async send(_id, bytes) { events.push("proof"); proofs.push(JSON.parse(bytes)); },
    async check() {},
    async close() { open = undefined; events.push("close"); },
    async pickProjectDirectory() {
      events.push("chooser");
      return options.pick === false ? null : folder;
    },
  });
  return { ...f, bridge, events, proofs };
}
const result = (body: object) => JSON.stringify({ v: 0, t: "local_project_add_result", ...body });
const prj = `prj_${"b".repeat(26)}`;

describe("native bridge", () => {
  test.each(["not_absolute", "not_found", "not_directory", "not_readable", "inside_bosun_home", "too_broad", "unavailable"] as const)(
    "a %s refusal reaches the dialog as the same reason", async reason => {
      const f = nativeFixture(() => result({ outcome: "rejected", reason }));
      try {
        expect(await f.bridge.picker.pick(f.machine.device)).toEqual({ ok: false, reason });
        expect(f.proofs).toHaveLength(1);
      } finally { f.bridge.close(); }
    });

  test("a new folder and a duplicate are both successes named after the folder, and a non-Git folder needs nothing more", async () => {
    for (const outcome of ["applied", "duplicate"]) {
      const f = nativeFixture(() => result({ outcome, project: prj }));
      try { expect(await f.bridge.picker.pick(f.machine.device)).toEqual({ ok: true, project: prj, name: "picked" }); }
      finally { f.bridge.close(); }
    }
  });

  test("the chooser opens only after the probe closed, and the signed proof is sent on a fresh connection", async () => {
    const f = nativeFixture(() => result({ outcome: "applied", project: prj }));
    try {
      await f.bridge.picker.pick(f.machine.device);
      expect(f.events).toEqual(["connect", "close", "chooser", "connect", "proof", "close"]);
    } finally { f.bridge.close(); }
  });

  test("a cancelled chooser signs nothing; a closed socket or a malformed answer reads as unavailable", async () => {
    const cancelled = nativeFixture(() => null, { pick: false });
    const closed = nativeFixture(() => new Error("closed"));
    const garbled = nativeFixture(() => "not json");
    const wrong = nativeFixture(() => result({ outcome: "rejected", reason: "git_required" }));
    try {
      expect(await cancelled.bridge.picker.pick(cancelled.machine.device)).toBeUndefined();
      expect(cancelled.proofs).toEqual([]);
      for (const f of [closed, garbled, wrong]) expect(await f.bridge.picker.pick(f.machine.device)).toEqual({ ok: false, reason: "unavailable" });
    } finally { for (const f of [cancelled, closed, garbled, wrong]) f.bridge.close(); }
  });

  test("no endpoint, or a challenge from another machine than the selected one, offers nothing and never opens the chooser", async () => {
    const absent = nativeFixture(() => null, { connect: false });
    const swapped = nativeFixture(() => null, { machine: "other" });
    try {
      expect(await absent.bridge.picker.identify()).toBeUndefined();
      expect(await absent.bridge.picker.pick(absent.machine.device)).toEqual({ ok: false, reason: "unavailable" });
      expect(await swapped.bridge.picker.identify(swapped.machine.device)).toBeUndefined();
      expect(await swapped.bridge.picker.identify()).toBe(swapped.other.device);
      expect(await swapped.bridge.picker.pick(swapped.machine.device)).toEqual({ ok: false, reason: "unavailable" });
      expect(absent.events).not.toContain("chooser");
      expect(swapped.events).not.toContain("chooser");
    } finally { absent.bridge.close(); swapped.bridge.close(); }
  });
});

describe("what the dialog offers", () => {
  const port: LocalFolderPort = { identify: async () => "mini", pick: async () => undefined };
  const machines = [{ id: "mini" }, { id: "dock" }];

  test("only for a verified local machine the account lists, and not while another machine is selected", () => {
    expect(localFolderTarget({ port, local: "mini", machines, selected: null })).toBe("mini");
    expect(localFolderTarget({ port, local: "mini", machines, selected: "mini" })).toBe("mini");
    expect(localFolderTarget({ port, local: "mini", machines, selected: "dock" })).toBeNull();
    expect(localFolderTarget({ port, local: undefined, machines, selected: null })).toBeNull();
    expect(localFolderTarget({ port: undefined, local: "mini", machines, selected: null })).toBeNull();
    expect(localFolderTarget({ port, local: "ghost", machines, selected: null })).toBeNull();
    expect(localFolderTarget({ port, local: "mini", machines: [], selected: null })).toBeNull();
  });

  test("a port that throws, or none, identifies no machine", async () => {
    expect(await identifyLocalMachine(undefined)).toBeUndefined();
    expect(await identifyLocalMachine({ ...port, identify: async () => { throw new Error("boom"); } })).toBeUndefined();
    expect(await identifyLocalMachine(port)).toBe("mini");
  });

  test("an initially unavailable local daemon can still offer its verified folder picker", async () => {
    let probes = 0;
    const { bridge, machine, other, events } = nativeFixture(() => null, { connect: () => ++probes > 1 });
    const port = { identify: bridge.picker.identify, pick: async () => undefined };
    const machines = [{ id: machine.device }, { id: other.device }];
    try {
      const local = await identifyLocalMachine(port, AbortSignal.timeout(1_000));
      expect(localFolderTarget({ port, local, machines, selected: machine.device })).toBe(machine.device);
      expect(localFolderTarget({ port, local, machines, selected: other.device })).toBeNull();
      expect(probes).toBe(2);
      expect(events).toEqual(["connect", "close"]);
    } finally { bridge.close(); }
  });

  test("closing the dialog cancels an in-flight local machine check", async () => {
    const closed = new AbortController();
    const result = Promise.withResolvers<string>();
    const pending = identifyLocalMachine({ ...port, identify: () => result.promise }, closed.signal);
    closed.abort();
    result.resolve("mini");
    expect(await pending).toBeUndefined();
  });
});

describe("what a pick says", () => {
  const project = (id: string, machineId = "mini", name = "picked"): Project => ({ id, machineId, name, remote: null, branch: null, runtimes: [], lastUsedAt: null });
  const port = (answer: AddProjectResult | undefined | Error): LocalFolderPort => ({
    identify: async () => "mini",
    pick: async () => { if (answer instanceof Error) throw answer; return answer; },
  });

  test("a new project is added; a project the view lists for the same (machine, project) was already there", async () => {
    const picked = project("prj_x");
    expect(await chooseFolder(port({ ok: true, project: picked }), "mini", [])).toEqual({ kind: "added", project: picked, text: "已添加 picked" });
    // The same id on another machine is a different project.
    expect(await chooseFolder(port({ ok: true, project: picked }), "mini", [project("prj_x", "dock")])).toMatchObject({ kind: "added" });
    expect(await chooseFolder(port({ ok: true, project: picked }), "mini", [project("prj_x")])).toEqual({ kind: "existing", project: picked, text: "picked 已在项目中" });
  });

  test("a cancelled chooser is silent and a thrown error is unavailable", async () => {
    expect(await chooseFolder(port(undefined), "mini", [])).toEqual({ kind: "cancelled" });
    expect(await chooseFolder(port(new Error("x")), "mini", [])).toEqual({ kind: "error", reason: "unavailable", text: folderErrorText.unavailable });
  });

  test("each refusal has its own copy in Chinese and none echoes a path", () => {
    const reasons: AddProjectError[] = ["not_absolute", "not_found", "not_directory", "not_readable", "inside_bosun_home", "too_broad", "unavailable"];
    const texts = reasons.map(folderErrorMessage);
    expect(new Set(texts).size).toBe(reasons.length);
    for (const text of Object.values(folderErrorText)) {
      expect(text).toMatch(/[一-鿿]/);
      expect(text).not.toContain("/");
    }
  });
});
