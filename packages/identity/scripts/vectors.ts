// Generates packages/identity/vectors.json (protocol §11 cross-language vectors). Run: bun run --filter @bosun/identity vectors
// Everything except the sealed-box grant ciphertext is deterministic (Ed25519 signatures are deterministic, nonces are
// fixed); vectors.test.ts regenerates and compares those parts, and opens the grant.
import { canonicalize } from "@bosun/crypto";
import { b64u } from "@bosun/protocol";
import {
  accountSigner, addEntry, buildDiscovery, buildGrant, commitThreadKey, deviceFromSecrets, deviceSigner, DeviceList, entryHash,
  joinRequest, keyCommit, keyEntry, recoveryCodeOf, revokeEntry, threadIdOf, type DeviceEntry, type KeyMaterial,
} from "../src/index.ts";
import { account, ACCOUNT_KEY, ACTIVE, AT, ENTROPY, fill, fixtureEntries, mac, mini, phone, vm } from "../src/fixture.ts";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

export const THREAD = { account: account.account, writer: mini.device, nonce: b64u(fill(0x16, 16)) };
export const THREAD_KEY: KeyMaterial = { scope: threadIdOf(THREAD), key: "k1", secret: fill(0x24), fromEpoch: 0 };
export const DISC_NONCE = fill(0x18, 24);
export const INVENTORY = { name: "Mac mini", at: AT, runtimes: [{ id: "claude", version: "2.1.0", loggedIn: true }] };

function invalidCases(entries: DeviceEntry[]) {
  const stranger = deviceFromSecrets("client", fill(9), fill(109));
  const active = DeviceList.verify(entries.slice(0, ACTIVE), { account: account.account });
  const full = DeviceList.verify(entries, { account: account.account });
  const head = { seq: full.head!.seq, hash: b64u(full.head!.hash) };
  const extra = (e: DeviceEntry) => [...clone(entries.slice(0, ACTIVE)), e];
  const forged = addEntry(active, deviceSigner(stranger), joinRequest(stranger, account.account), AT + 9);
  const fork = revokeEntry(active, deviceSigner(mac), vm.device, AT + 5);
  const cutoffItem = { thread: THREAD_KEY.scope, epoch: 0, seq: 1, hash: b64u(fill(0x33)), keys: [{ key: "k1", commit: keyCommit(THREAD_KEY.secret), fromEpoch: 0 }] };
  return [
    { name: "relay-inserts-device-signed-by-unknown-key", entries: extra(forged), error: "unknown_author" },
    { name: "relay-claims-existing-client-as-author", entries: extra({ ...forged, author: mac.device }), error: "bad_signature" },
    { name: "relay-claims-account-root-as-author", entries: extra({ ...forged, author: account.account }), error: "bad_signature" },
    { name: "machine-adds-client", entries: extra(addEntry(active, deviceSigner(mini), joinRequest(stranger, account.account), AT + 9)), error: "not_client" },
    { name: "machine-commits-account-key", entries: extra(keyEntry(active, deviceSigner(mini), "k2", keyCommit(fill(0x43)), AT + 9)), error: "not_client" },
    { name: "account-key-id-committed-twice", entries: extra(keyEntry(active, deviceSigner(mac), "k1", keyCommit(fill(0x43)), AT + 9)), error: "key_conflict" },
    { name: "cutoff-on-client-revocation", entries: extra(revokeEntry(active, deviceSigner(mac), phone.device, AT + 9, [cutoffItem])), error: "invalid" },
    { name: "revoked-client-adds-device", entries: [...clone(entries), addEntry(full, deviceSigner(phone), joinRequest(stranger, account.account), AT + 9)], error: "revoked_author" },
    { name: "proof-for-another-device-box-key", entries: extra(addEntry(active, deviceSigner(mac), { ...joinRequest(stranger, account.account), box: b64u(mini.box.publicKey) }, AT + 9)), error: "bad_proof" },
    { name: "re-add-existing-device", entries: extra(addEntry(active, deviceSigner(mac), joinRequest(mini, account.account), AT + 9)), error: "duplicate_device" },
    { name: "entry-dropped-from-middle", entries: [...clone(entries.slice(0, 2)), ...clone(entries.slice(3))], error: "seq_conflict" },
    { name: "unknown-envelope-field", entries: [...clone(entries.slice(0, ACTIVE)), { ...clone(entries[ACTIVE]!), note: "x" }], error: "invalid" },
    { name: "rollback-to-older-head", entries: clone(entries.slice(0, ACTIVE)), trusted: head, error: "rollback" },
    { name: "fork-at-verified-seq", entries: extra(fork), trusted: head, error: "fork" },
  ];
}

export function generateVectors() {
  const { entries, list } = fixtureEntries();
  const devices = { phone, mac, mini, vm };
  const threadKey = commitThreadKey(THREAD_KEY, THREAD, mini);
  const grant = buildGrant(threadKey, { id: mac.device, box: mac.box.publicKey }, mini, list);
  const disc = buildDiscovery({ account: account.account, author: mini, seq: 1, accountKey: ACCOUNT_KEY, inventory: INVENTORY, nonce: DISC_NONCE });
  const writerRevoke = revokeEntry(list, deviceSigner(mac), mini.device, AT + 6, [{ thread: THREAD_KEY.scope, epoch: 0, seq: 2, hash: b64u(fill(0x33)), keys: [{ key: "k1", commit: keyCommit(THREAD_KEY.secret), fromEpoch: 0 }] }]);
  return {
    version: 2,
    notes: [
      "docs/protocol.md section 11. Hex for secrets and raw keys; wire objects exactly as sent (base64url, no padding).",
      "deviceList.entries verify in order from an empty list pinned to deviceList.account; hashes[i] = sha256(JCS(entries[i])).",
      "Signatures: Ed25519 over sha256(JCS(object without sig)); grant and disc sign sha256(JCS(header) || ct).",
      "thread.id = 'thr_' + base32(sha256(JCS({v:0,t:'thread_id',account,writer,nonce})))[0:26]; keyCommit = sha256('bosun/key-commit/v0' || secret).",
      "thread.ksig = Ed25519 by the writer over sha256(JCS({v:0,t:'key',account,scope,key,fromEpoch,commit,writer,nonce})).",
      "grant.envelope.ct is a libsodium sealed box (random ephemeral key): open it with the recipient box secret; the body's secret must match commit.",
      "deviceListInvalid: each case must fail with the given error code (with trusted = the head verified earlier).",
    ],
    recovery: {
      entropy: hex(ENTROPY), code: recoveryCodeOf(ENTROPY), account: account.account,
      kdf: "HKDF-SHA256(ikm = entropy, salt = 'bosun/recovery/v0', info = 'account-sign' | 'account-box', 32)",
      rootSeed: hex(account.root.seed), rootPublicKey: hex(account.root.publicKey),
      rboxSecretKey: hex(account.rbox.secretKey), rboxPublicKey: hex(account.rbox.publicKey),
    },
    devices: Object.fromEntries(Object.entries(devices).map(([name, d]) => [name, {
      role: d.role, signSeed: hex(d.sign.seed), signPublicKey: hex(d.sign.publicKey),
      boxSecretKey: hex(d.box.secretKey), boxPublicKey: hex(d.box.publicKey), device: d.device,
    }])),
    deviceList: {
      account: account.account,
      entries: clone(entries),
      hashes: entries.map((e) => b64u(entryHash(e))),
      active: { client: [mac.device], machine: [mini.device, vm.device] },
      revoked: [phone.device],
      accountKey: { key: ACCOUNT_KEY.key, secret: hex(ACCOUNT_KEY.secret), commit: keyCommit(ACCOUNT_KEY.secret) },
      checkpoint: list.checkpoint(),
    },
    deviceListInvalid: invalidCases(entries),
    recoveryAdd: clone(addEntry(list, accountSigner(account), joinRequest(deviceFromSecrets("client", fill(10), fill(110)), account.account), AT + 6)),
    writerRevokeWithCutoff: clone(writerRevoke),
    thread: {
      descriptor: THREAD, id: THREAD_KEY.scope, key: THREAD_KEY.key, secret: hex(THREAD_KEY.secret), fromEpoch: 0,
      commit: threadKey.commit, ksig: threadKey.authority!.ksig,
    },
    grant: {
      reader: "mac", sealer: "mini",
      bodyWithoutCkpt: canonicalize({ account: account.account, scope: THREAD_KEY.scope, key: THREAD_KEY.key, secret: b64u(THREAD_KEY.secret) }),
      envelope: clone(grant),
    },
    discovery: {
      author: "mini", accountKey: { key: ACCOUNT_KEY.key, secret: hex(ACCOUNT_KEY.secret) }, nonce: hex(DISC_NONCE),
      inventory: INVENTORY, envelope: clone(disc),
    },
  };
}

if (import.meta.main) {
  const path = new URL("../vectors.json", import.meta.url).pathname;
  await Bun.write(path, `${JSON.stringify(generateVectors(), null, 2)}\n`);
  console.log(`wrote ${path}`);
}
