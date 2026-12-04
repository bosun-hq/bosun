import { describe, expect, test } from "bun:test";
import { canonicalize, openSealedBox, sha256 } from "@bosun/crypto";
import { b64u, fromB64u, ProtocolError } from "@bosun/protocol";
import { generateVectors } from "../scripts/vectors.ts";
import vectors from "../vectors.json";
import {
  accountFromEntropy, deviceFromSecrets, DeviceList, keyCommit, Keyring, openDiscovery, openGrant, parseRecoveryCode, threadIdOf,
  verifyKeyAuthority, type Role,
} from "./index.ts";

const unhex = (h: string) => Uint8Array.from(Buffer.from(h, "hex"));

describe("identity vectors (vectors.json)", () => {
  test("deterministic parts regenerate byte for byte", () => {
    const fresh = generateVectors() as Record<string, unknown>;
    for (const k of ["recovery", "devices", "deviceList", "deviceListInvalid", "recoveryAdd", "writerRevokeWithCutoff", "thread", "discovery"]) {
      expect(fresh[k]).toEqual((vectors as Record<string, unknown>)[k]);
    }
    expect((fresh.grant as { bodyWithoutCkpt: string }).bodyWithoutCkpt).toBe(vectors.grant.bodyWithoutCkpt);
  });

  test("recovery code and account derivation", () => {
    const r = vectors.recovery;
    expect(parseRecoveryCode(r.code)).toEqual(unhex(r.entropy));
    const a = accountFromEntropy(unhex(r.entropy));
    expect(a.account).toBe(r.account);
    expect(Buffer.from(a.root.publicKey).toString("hex")).toBe(r.rootPublicKey);
    expect(Buffer.from(a.rbox.publicKey).toString("hex")).toBe(r.rboxPublicKey);
  });

  test("device ids", () => {
    for (const d of Object.values(vectors.devices)) {
      expect(deviceFromSecrets(d.role as Role, unhex(d.signSeed), unhex(d.boxSecretKey)).device).toBe(d.device);
    }
  });

  test("valid device list, its hashes and a recovery add", () => {
    const v = vectors.deviceList;
    const list = DeviceList.verify(v.entries, { account: v.account });
    expect(v.entries.map((e) => b64u(sha256(new TextEncoder().encode(canonicalize(e)))))).toEqual(v.hashes);
    expect(b64u(list.head!.hash)).toBe(v.hashes.at(-1)!);
    expect(list.active("client").map((d) => d.device)).toEqual(v.active.client);
    expect(list.active("machine").map((d) => d.device).sort()).toEqual([...v.active.machine].sort());
    for (const id of v.revoked) expect(list.isActive(id)).toBe(false);
    expect(list.accountKeyCommit(v.accountKey.key)).toBe(keyCommit(unhex(v.accountKey.secret)));
    expect(list.accountKeyCommit(v.accountKey.key)).toBe(v.accountKey.commit);
    expect(list.checkpoint()).toEqual(v.checkpoint);
    const withRecovery = DeviceList.verify(v.entries, { account: v.account });
    withRecovery.append(vectors.recoveryAdd);
    expect(withRecovery.get(vectors.recoveryAdd.device)?.addedBy).toBe(v.account);
    list.append(vectors.writerRevokeWithCutoff);
    expect(list.cutoff(vectors.devices.mini.device, vectors.thread.id)?.seq).toBe(2);
  });

  test("thread id, key commitment and writer signature", () => {
    const t = vectors.thread;
    expect(threadIdOf(t.descriptor)).toBe(t.id);
    expect(keyCommit(unhex(t.secret))).toBe(t.commit);
    const list = DeviceList.verify(vectors.deviceList.entries, { account: vectors.deviceList.account });
    verifyKeyAuthority(list, { account: t.descriptor.account, scope: t.id, key: t.key, fromEpoch: t.fromEpoch, commit: t.commit, authority: { writer: t.descriptor.writer, tnonce: t.descriptor.nonce, ksig: t.ksig } });
  });

  for (const c of vectors.deviceListInvalid) {
    test(`invalid device list: ${c.name}`, () => {
      const trusted = "trusted" in c && c.trusted ? { seq: c.trusted.seq, hash: fromB64u(c.trusted.hash) } : null;
      let code = "";
      try { DeviceList.verify(c.entries, { account: vectors.deviceList.account, trusted }); } catch (e) { if (e instanceof ProtocolError) code = e.code; else throw e; }
      expect(code).toBe(c.error);
    });
  }

  test("grant opens to the documented body", () => {
    const list = DeviceList.verify(vectors.deviceList.entries, { account: vectors.deviceList.account });
    const d = vectors.devices.mac;
    const reader = deviceFromSecrets("client", unhex(d.signSeed), unhex(d.boxSecretKey));
    const body = JSON.parse(new TextDecoder().decode(openSealedBox(reader.box.secretKey, fromB64u(vectors.grant.envelope.ct))));
    const { ckpt, ...rest } = body;
    expect(canonicalize(rest)).toBe(vectors.grant.bodyWithoutCkpt);
    expect(ckpt).toEqual(vectors.deviceList.checkpoint);
    expect(openGrant(vectors.grant.envelope, { list, reader }).key).toBe("k1");
  });

  test("discovery record decrypts to the documented inventory", () => {
    const list = DeviceList.verify(vectors.deviceList.entries, { account: vectors.deviceList.account });
    const ring = new Keyring(vectors.deviceList.account);
    ring.add({ scope: vectors.deviceList.account, key: vectors.discovery.accountKey.key, secret: unhex(vectors.discovery.accountKey.secret), fromEpoch: 0 });
    expect(openDiscovery(vectors.discovery.envelope, { list, accountKeys: ring }).inventory).toEqual(vectors.discovery.inventory);
  });
});
