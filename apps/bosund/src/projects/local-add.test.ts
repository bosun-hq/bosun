import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { canonicalBytes, ed25519Sign, sha256 } from "@bosun/crypto";
import {
  addEntry, createDevice, DeviceList, deviceSigner, joinRequest, localProjectAddProof,
  prepareFirstDevice, revokeEntry, verifyLocalProjectAddChallenge, type DeviceIdentity,
} from "@bosun/identity";
import { b64u } from "@bosun/protocol";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { bosunPaths } from "../config.ts";
import type { Runner } from "../exec.ts";
import { pinAccount } from "../identity.ts";
import { connectLocalPairing, requireLocalPeer } from "../local-pair.ts";
import { terminalDirectory } from "../terminal/cwd.ts";
import { serveLocalProjectAdd } from "./local-add.ts";
import { FileProjectRegistry, projectsFile } from "./registry.ts";

const unsupported = process.platform !== "darwin" && process.platform !== "linux";
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const rejected = { v: 0, t: "local_project_add_result", outcome: "rejected", reason: "unavailable" };
const noGit: Runner = async () => ({ exitCode: 128, stdout: "", stderr: "", timedOut: false });

async function fixture(run = noGit) {
  // Local sockets reject writable ancestors, including a sticky TMPDIR.
  const home = mkdtempSync(join(realpathSync(homedir()), ".bosun-padd-"));
  const root = join(home, "picked");
  const dir = join(home, "run");
  const paths = bosunPaths(join(home, "state"));
  mkdirSync(root);
  mkdirSync(dir, { mode: 0o700 });
  const pin = terminalDirectory(root)!;
  const directory = { device: pin.device, inode: pin.inode, birthtimeNs: pin.birthtimeNs };
  const first = prepareFirstDevice();
  const admin = first.device;
  const account = first.keys.account;
  const list = DeviceList.verify([first.genesis], { account });
  const client = createDevice("client");
  const machine = createDevice("machine");
  const other = createDevice("machine");
  for (const device of [client, machine, other]) {
    list.append(addEntry(list, deviceSigner(admin), joinRequest(device, account), Date.now()));
  }
  const reader = DeviceList.verify(list.entries, { account });
  const db = new Database(":memory:");
  pinAccount(db, account);
  db.run("INSERT INTO identity_state VALUES ('pair_relay', 'wss://fixture.example')");
  const identity = { account, machine, list, enrollmentFenced: false };
  const file = projectsFile(paths.home);
  const registry = new FileProjectRegistry(file, { env: { HOME: home, BOSUN_HOME: paths.home }, run });
  let tick = Date.now();
  let published = 0;
  const listener = await serveLocalProjectAdd(dir, paths, db, identity, registry, () => published++, () => tick)
    .catch(error => { db.close(); rmSync(home, { recursive: true, force: true }); throw error; });
  const revoke = () => list.append(revokeEntry(list, deviceSigner(admin), client.device, tick));
  const connect = async () => {
    const signal = AbortSignal.timeout(3_000);
    const link = await connectLocalPairing(dir, signal, "project-add.sock");
    const recv = async () => JSON.parse(decoder.decode(await link.receive(signal)));
    const challenge = await recv().catch(error => { link.close(); throw error; });
    const sign = (path = root) => localProjectAddProof(reader, client, challenge, { path, directory }, machine.device, tick);
    return {
      challenge, sign, close: link.close,
      async send(proof: unknown) { link.send(encoder.encode(JSON.stringify(proof))); return recv(); },
      async malformed(bytes: Uint8Array) { link.send(bytes); return recv(); },
    };
  };
  return {
    home, root, dir, file, machine, other, client, list, reader, identity, directory, registry, connect, revoke,
    now: () => tick, expire: () => { tick += 30_001; }, published: () => published,
    async close() { await listener.stop(); db.close(); rmSync(home, { recursive: true, force: true }); },
  };
}

function sign<T extends object>(device: DeviceIdentity, body: T) {
  return b64u(ed25519Sign(device.sign.seed, sha256(canonicalBytes(body))));
}

test.skipIf(unsupported)("private socket proves the local machine and persists one canonical result across concurrent proofs", async () => {
  const f = await fixture();
  try {
    const path = join(f.dir, "project-add.sock");
    const alias = join(f.home, "alias");
    symlinkSync(f.root, alias);
    const probe = await f.connect();
    try {
      expect(verifyLocalProjectAddChallenge(f.reader, probe.challenge, f.machine.device, f.now()).machine).toBe(f.machine.device);
      expect(() => verifyLocalProjectAddChallenge(f.reader, probe.challenge, f.other.device, f.now())).toThrow();
      expect(() => verifyLocalProjectAddChallenge(f.reader, { ...probe.challenge, expiresAt: f.now() + 30_001 }, undefined, f.now())).toThrow();
    } finally { probe.close(); }
    const socket = createConnection({ path });
    try {
      await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
      requireLocalPeer(socket);
      expect(() => requireLocalPeer(socket, process.getuid!() + 1)).toThrow("same kernel peer UID");
    } finally { socket.destroy(); }
    chmodSync(path, 0o660);
    await expect(connectLocalPairing(f.dir, AbortSignal.timeout(3_000), "project-add.sock")).rejects.toThrow();
    chmodSync(path, 0o600);

    const [original, aliased] = await Promise.all([f.connect(), f.connect()]);
    try {
      expect(original.challenge.nonce).not.toBe(aliased.challenge.nonce);
      const received = await Promise.all([original.send(original.sign()), aliased.send(aliased.sign(alias))]);
      expect(received.map(row => row.outcome).sort()).toEqual(["applied", "duplicate"]);
      for (const reply of received) expect(reply).toEqual({
        v: 0, t: "local_project_add_result", outcome: reply.outcome, project: "prj_picked",
      });
    } finally { original.close(); aliased.close(); }
    expect(f.published()).toBe(1);
    expect(JSON.parse(readFileSync(f.file, "utf8")).projects).toMatchObject([{ path: f.root, source: "picked" }]);
    expect(f.registry.terminalDirectory("prj_picked")).toEqual({ path: f.root, ...f.directory });
  } finally { await f.close(); }
});

test.skipIf(unsupported)("proofs bind the signed challenge, current role and recognized account checkpoint", async () => {
  const f = await fixture();
  try {
    const old = await f.connect();
    const replayer = old.sign();
    old.close();
    async function refuses(change: (proof: ReturnType<typeof old.sign>, challenge: object) => unknown) {
      const socket = await f.connect();
      try { expect(await socket.send(change(socket.sign(), socket.challenge))).toEqual(rejected); }
      finally { socket.close(); }
    }
    await refuses(() => replayer);
    await refuses(({ sig: _, ...proof }) => proof);
    await refuses(proof => ({ ...proof, path: f.home }));
    await refuses(proof => ({ ...proof, directory: { ...proof.directory, path: f.root } }));
    await refuses(proof => ({ ...proof, challenge: {} }));
    await refuses(({ sig: _, ...proof }, challenge) => {
      const forged = { ...proof, client: f.other.device };
      return { ...forged, sig: sign(f.other, { ...forged, challenge }) };
    });
    await refuses(({ sig: _, ...proof }, challenge) => ({
      ...proof, sig: sign(f.client, { ...proof, challenge: { ...challenge, machine: f.other.device } }),
    }));
    await refuses(({ sig: _, ckpt: _ckpt, ...proof }, challenge) => ({
      ...proof, sig: sign(f.client, { ...proof, challenge }),
    }));
    for (const ckpt of [
      { ...f.reader.checkpoint(), seq: f.reader.checkpoint().seq + 1 },
      { ...f.reader.checkpoint(), hash: b64u(new Uint8Array(32)) },
      { ...f.reader.checkpoint(), account: prepareFirstDevice().keys.account },
    ]) {
      await refuses(({ sig: _, ...proof }, challenge) => {
        const changed = { ...proof, ckpt };
        return { ...changed, sig: sign(f.client, { ...changed, challenge }) };
      });
    }
    expect(f.list.frozen).toBe(false);
    const expired = await f.connect();
    const signed = expired.sign();
    f.expire();
    try { expect(await expired.send(signed)).toEqual(rejected); }
    finally { expired.close(); }
    const revoked = await f.connect();
    try {
      const proof = revoked.sign();
      f.revoke();
      expect(await revoked.send(proof)).toEqual(rejected);
    } finally { revoked.close(); }
    f.list.restoreFreeze(f.reader.checkpoint());
    await expect(f.connect()).rejects.toThrow();
    expect(f.registry.list()).toEqual([]);
  } finally { await f.close(); }
});

test.skipIf(unsupported)("the registry write guard rejects a client revoked during a Git probe", async () => {
  const probe = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const f = await fixture(async (...args) => { probe.resolve(); await release.promise; return noGit(...args); });
  try {
    const socket = await f.connect();
    try {
      const response = socket.send(socket.sign());
      await probe.promise;
      f.revoke();
      release.resolve();
      expect(await response).toEqual(rejected);
      expect(f.registry.list()).toEqual([]);
      expect(f.published()).toBe(0);
    } finally { socket.close(); }
  } finally { release.resolve(); await f.close(); }
});

test.skipIf(unsupported)("framing rejects malformed UTF-8, oversized frames and pipelined proofs", async () => {
  const f = await fixture();
  try {
    const invalid = await f.connect();
    try { expect(await invalid.malformed(Uint8Array.of(0xc0, 0x80))).toEqual(rejected); }
    finally { invalid.close(); }
    const large = await f.connect();
    try { await expect(large.malformed(new Uint8Array(16 * 1024 + 1))).rejects.toThrow(); }
    finally { large.close(); }
    const second = await f.connect();
    try {
      const frame = JSON.stringify(second.sign());
      await expect(second.malformed(encoder.encode(frame + "\n" + frame))).rejects.toThrow();
    } finally { second.close(); }
    expect(f.registry.list()).toEqual([]);
  } finally { await f.close(); }
});
