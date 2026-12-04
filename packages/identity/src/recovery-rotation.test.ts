import { expect, test } from "bun:test";
import { canonicalBytes, openSealedBox, sealBox, sha256 } from "@bosun/crypto";
import { b64u, fromB64u, ProtocolError } from "@bosun/protocol";
import {
  accountFromEntropy, accountSigner, addEntry, buildGrant, buildRecoveryRotationAbort, buildRecoveryRotationSupport,
  buildRecoveryRotationSupportRequest, committedAccountKey, createAccount, createDevice, createRecoveryReplacement,
  deviceSigner, DeviceList, entryHash, genesisEntry, joinRequest, keyEntry, MAX_RECOVERY_GENERATION, newKey, openGrant,
  parseDeviceEntry, parseGrant, parseRecoveryCode, parseRecoveryRotationAbort, RECOVERY_ROTATION_ABORT_DOMAIN,
  recoveryAuthV1Digest, recoveryCodeOf, RecoveryHistory, recoveryRotateEntry, recoveryRotationAbortDigest, restoreAccount,
  revokeEntry, verifyGrant, verifyRecoveryKeys, verifyRecoveryRotationAbort, verifyRecoveryRotationSupport,
  verifyRecoveryRotationSupportRequest, type AccountKeys, type GrantEnvelope, type RecoveryRotateEntry,
} from "./index.ts";
import { sign, without } from "./wire.ts";

const AT = 1_796_000_000_000;
const unhex = (value: string) => Uint8Array.from(Buffer.from(value, "hex"));

function errorCode(run: () => unknown): string | undefined {
  try { run(); } catch (error) { if (error instanceof ProtocolError) return error.code; throw error; }
}

function fixture() {
  const { keys: genesis } = createAccount();
  const author = createDevice("client");
  const machine = createDevice("machine");
  const list = new DeviceList(genesis.account);
  list.append(genesisEntry(genesis, joinRequest(author, genesis.account), AT));
  list.append(addEntry(list, deviceSigner(author), joinRequest(machine, genesis.account), AT));
  const material = newKey(genesis.account);
  const key = committedAccountKey(genesis.account, material);
  list.append(keyEntry(list, deviceSigner(author), key.key, key.commit, AT));
  return { author, genesis, key, list, machine };
}

test("B1 matches the published code, derivation and sealed history vectors", () => {
  const entropy = unhex("000102030405060708090a0b0c0d0e0f");
  const account = "acc_gb5ul3jgjppyqglcjs3ltasdu4";
  const code = "B1-gb5ul3jgjppyqglcjs3ltasdu4-000G-40R4-0M30-E209-185G-R38E-1WC9-M6F0";
  expect(recoveryCodeOf(entropy, account)).toBe(code);
  expect(parseRecoveryCode(code)).toEqual(entropy);
  const typed = " b1-gb5ul3jgjppyqglcjs3ltasdu4-OOOg 4or4 om3o e2o9 l85g r38e lwc9 m6fo ";
  const keys = restoreAccount(typed, account);
  expect(keys.account).toBe(account);
  expect(keys.recoveryVersion).toBe(1);
  expect(keys.root.seed).toEqual(unhex("a4b6d4d3112ef39615758de6ec50239e3224dcce0a909e3a3cbee9340f0c8164"));
  expect(keys.rbox.secretKey).toEqual(unhex("40ab732006a342e024724d31ee41f6a10ca3dbb009a1989c29b0eb65adc4196e"));
  const root = "6sPPwTayOBmjZs0-7nfgVg0BNv3ejoEQSLX5p_Ci4XE";
  const rbox = "_k3O4eFKrcDHxqhRHq-GEiZt6ziQh9tWjb7UDcKuyjs";
  expect(b64u(keys.root.publicKey)).toBe(root);
  expect(b64u(keys.rbox.publicKey)).toBe(rbox);

  const prev = "QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkI";
  const context = sha256(canonicalBytes(["bosun.recovery.history.v1", account, 1, prev, root, rbox]));
  expect(context).toEqual(unhex("d07aa3cbe0f61dbb3c87512d1a9238ec2db6776927c1f249f56b4d0232b7eaaf"));
  const link = "BLzS4NAPLM5f6PHGwvvsXAf6VuOqXIilaJl12Is_zgVn59Kv8aKJH8K47v7dgUS3Ou1itS5JFJEwMFO1x_INnktUNQyq8FIzzlizoejxDjYNs8Ei31R2EE0zUXOgZF3QoJIIENwJRgZJdVFRvre7dA";
  const historical = openSealedBox(keys.rbox.secretKey, fromB64u(link));
  expect(historical.subarray(0, 32)).toEqual(context);
  expect(historical.subarray(32)).toEqual(unhex("b58aa1b5bdfa2e71915e76146c2b8a44dde5748a0bffd61a4e9b8cd2ab47ec22"));

  expect(errorCode(() => restoreAccount(code.replace("B1", "B2")))).toBe("recovery_upgrade_required");
  expect(errorCode(() => restoreAccount(code.replace("gb5u", "GB5U")))).toBe("bad_recovery_code");
  expect(errorCode(() => restoreAccount(code.replace("M6F0", "M6F1")))).toBe("bad_recovery_code");
  expect(errorCode(() => restoreAccount(code, createAccount().keys.account))).toBe("wrong_account");
  expect(restoreAccount(recoveryCodeOf(entropy))).toEqual(accountFromEntropy(entropy));
});

function signedRotation(entry: RecoveryRotateEntry, current: AccountKeys, replacement: AccountKeys, author: ReturnType<typeof createDevice>) {
  const fields = without(entry, "oldProof", "newProof", "sig");
  const oldProof = b64u(sign(current.root.seed, ["bosun.recovery.rotate.v1", "previous", fields]));
  const newProof = b64u(sign(replacement.root.seed, ["bosun.recovery.rotate.v1", "replacement", fields]));
  const body = { ...fields, oldProof, newProof };
  return { ...body, sig: b64u(sign(author.sign.seed, body)) };
}

test("a rotation requires a closed record, current and replacement proofs, and three distinct authorities", () => {
  const { author, genesis, list, machine } = fixture();
  const next = createRecoveryReplacement(list.account).keys;
  const entry = recoveryRotateEntry(list, { current: genesis, replacement: next, author, at: AT });
  const { kdf: _kdf, ...noKdf } = entry;
  expect(errorCode(() => parseDeviceEntry(noKdf))).toBe("invalid");
  expect(errorCode(() => parseDeviceEntry({ ...entry, kdf: "B0" }))).toBe("recovery_upgrade_required");
  expect(errorCode(() => parseDeviceEntry({ ...entry, history: entry.history.slice(1) }))).toBe("invalid");
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const tail = alphabet.indexOf(entry.history.at(-1)!);
  expect(errorCode(() => parseDeviceEntry({ ...entry, history: entry.history.slice(0, -1) + alphabet[tail + 1] }))).toBe("invalid");
  expect(errorCode(() => recoveryRotateEntry(list, { current: genesis, replacement: next, author: machine, at: AT }))).toBe("not_client");
  const initial = list.checkpoint();
  const badProof = { ...without(entry, "sig"), oldProof: entry.newProof, newProof: entry.oldProof };
  expect(errorCode(() => list.append({ ...badProof, sig: b64u(sign(author.sign.seed, badProof)) }))).toBe("bad_proof");
  const weakBox = signedRotation({ ...entry, rbox: b64u(new Uint8Array(32)) }, genesis, next, author);
  expect(errorCode(() => list.append(weakBox))).toBe("invalid");
  const reuseGenesis = signedRotation({ ...entry, root: b64u(genesis.root.publicKey) }, genesis, genesis, author);
  expect(errorCode(() => list.append(reuseGenesis))).toBe("invalid");
  expect(list.checkpoint()).toEqual(initial);

  list.append(entry);
  expect(list.account).toBe(genesis.account);
  expect(list.accountKeys).toEqual({ root: next.root.publicKey, rbox: next.rbox.publicKey });
  expect(list.recoveryGenerationAt(initial.seq)).toBe(0);
  expect(list.recoveryGenerationAt(entry.seq)).toBe(1);
  expect(errorCode(() => verifyRecoveryKeys(list, genesis))).toBe("recovery_integrity");
  const legacy = DeviceList.verify(list.entries.slice(0, -1), { account: list.account });
  const join = joinRequest(createDevice("client"), list.account);
  // Version-zero author fields are stale even if the attacker re-signs over the new predecessor.
  const obsolete = { ...without(addEntry(legacy, accountSigner(genesis), join, AT), "sig"), seq: entry.seq + 1, prev: list.checkpoint().hash };
  expect(errorCode(() => list.append({ ...obsolete, sig: b64u(sign(genesis.root.seed, obsolete)) }))).toBe("stale_recovery_generation");
  const added = addEntry(list, accountSigner(next), join, AT);
  expect(added.recoveryGeneration).toBe(1);
  list.append(added);
  expect(list.isActive(join.device)).toBeTrue();
});

function sealedEscrow(grant: GrantEnvelope, reader: AccountKeys, sealer: ReturnType<typeof createDevice>, body: object): GrantEnvelope {
  const header = without(grant, "sig", "ct");
  const ct = sealBox(reader.rbox.publicKey, canonicalBytes(body));
  return { ...header, ct: b64u(ct), sig: b64u(sign(sealer.sign.seed, header, ct)) };
}

test("historical and current escrow open with the current code while stale writes fail", () => {
  const { author, genesis, key, list, machine } = fixture();
  const zeroCheckpoint = list.checkpoint();
  const escrow = () => list.recipients({ clients: false })[0]!;
  const zero = buildGrant(key, escrow(), author, list);
  expect(zero.recoveryGeneration).toBeUndefined();
  const first = createRecoveryReplacement(list.account).keys;
  list.append(recoveryRotateEntry(list, { current: genesis, replacement: first, author, at: AT }));
  const one = buildGrant(key, escrow(), machine, list);
  const second = createRecoveryReplacement(list.account).keys;
  list.append(recoveryRotateEntry(list, { current: first, replacement: second, author, at: AT }));
  const two = buildGrant(key, escrow(), machine, list);
  expect([one.recoveryGeneration, two.recoveryGeneration]).toEqual([1, 2]);
  const history = new RecoveryHistory(list, second);
  for (const grant of [two, zero, one, zero]) {
    const opened = openGrant(grant, { list, reader: second, recoveryHistory: history });
    expect(opened.secret).toEqual(key.secret);
    opened.secret.fill(0);
  }
  history.close();
  expect(errorCode(() => openGrant(zero, { list, reader: second, recoveryHistory: history }))).toBe("recovery_integrity");
  expect(errorCode(() => openGrant(zero, { list, reader: first }))).toBe("recovery_integrity");
  expect(errorCode(() => verifyGrant(list, zero, { activeSealer: true }))).toBe("stale_recovery_generation");
  expect(errorCode(() => verifyGrant(list, one, { activeSealer: true }))).toBe("stale_recovery_generation");
  expect(verifyGrant(list, two, { activeSealer: true })).toEqual(two);
  expect(errorCode(() => parseGrant({ ...zero, recoveryGeneration: 0 }))).toBe("invalid");
  expect(errorCode(() => parseGrant({ ...two, to: author.device }))).toBe("invalid");
  const body = { account: list.account, scope: key.scope, key: key.key, secret: b64u(key.secret), recoveryGeneration: 2 };
  const stale = sealedEscrow(two, second, machine, { ...body, ckpt: zeroCheckpoint });
  expect(errorCode(() => openGrant(stale, { list, reader: second }))).toBe("stale_recovery_generation");
  const contradictory = sealedEscrow(two, second, machine, { ...body, ckpt: list.checkpoint(), recoveryGeneration: 1 });
  expect(errorCode(() => openGrant(contradictory, { list, reader: second }))).toBe("invalid");
  expect(errorCode(() => list.append(recoveryRotateEntry(list, { current: second, replacement: first, author, at: AT })))).toBe("invalid");
});

test("history refuses authenticated links with the wrong context or previous secret", () => {
  const { author, genesis, key, list } = fixture();
  const zero = buildGrant(key, list.recipients({ clients: false })[0]!, author, list);
  const first = createRecoveryReplacement(list.account).keys;
  const entry = recoveryRotateEntry(list, { current: genesis, replacement: first, author, at: AT });
  const context = sha256(canonicalBytes(["bosun.recovery.history.v1", entry.account, 1, entry.prev, entry.root, entry.rbox]));
  const badCiphertext = new Uint8Array(64);
  for (const plaintext of [
    badCiphertext,
    new Uint8Array([...context, ...first.rbox.secretKey]),
  ]) {
    const bogus = signedRotation({ ...entry, history: b64u(sealBox(first.rbox.publicKey, plaintext)) }, genesis, first, author);
    const armed = DeviceList.verify([...list.entries, bogus], { account: list.account });
    const history = new RecoveryHistory(armed, first);
    expect(errorCode(() => openGrant(zero, { list: armed, reader: first, recoveryHistory: history }))).toBe("recovery_integrity");
    expect(errorCode(() => history.open(armed, first, 1))).toBe("recovery_integrity");
  }
});

test("a recovery history can walk all supported generations and another rotation stops at the limit", () => {
  const { author, genesis, key, list } = fixture();
  const zero = buildGrant(key, list.recipients({ clients: false })[0]!, author, list);
  let current = genesis;
  for (let generation = 1; generation <= MAX_RECOVERY_GENERATION; generation++) {
    const replacement = createRecoveryReplacement(list.account).keys;
    list.append(recoveryRotateEntry(list, { current, replacement, author, at: AT }));
    current = replacement;
  }
  expect(list.recoveryGeneration).toBe(64);
  expect(openGrant(zero, { list, reader: current }).secret).toEqual(key.secret);
  const replacement = createRecoveryReplacement(list.account).keys;
  expect(errorCode(() => recoveryRotateEntry(list, { current, replacement, author, at: AT }))).toBe("rotation_limit");
});

test("both clients and machines attest to one live rotation checkpoint", () => {
  const { author, list, machine } = fixture();
  const expiresAt = AT + 299_999;
  const request = buildRecoveryRotationSupportRequest(list, author, { expiresAt });
  expect(verifyRecoveryRotationSupportRequest(list, request, AT)).toEqual(request);
  expect(errorCode(() => verifyRecoveryRotationSupportRequest(list, request, expiresAt))).toBe("support_expired");
  expect(errorCode(() => verifyRecoveryRotationSupportRequest(list, request, AT - 2))).toBe("invalid_support");
  expect(errorCode(() => verifyRecoveryRotationSupportRequest(list, { ...request, trailing: true }, AT))).toBe("invalid");
  const support = buildRecoveryRotationSupport(list, machine, request);
  expect(verifyRecoveryRotationSupport(list, support, request, AT)).toEqual(support);
  expect(errorCode(() => verifyRecoveryRotationSupport(list, { ...support, device: author.device }, request, AT))).toBe("invalid_support");
  const competing = buildRecoveryRotationSupportRequest(list, author, { expiresAt });
  expect(errorCode(() => verifyRecoveryRotationSupport(list, support, competing, AT))).toBe("invalid_support");
  list.append(addEntry(list, deviceSigner(author), joinRequest(createDevice("machine"), list.account), AT));
  expect(errorCode(() => verifyRecoveryRotationSupportRequest(list, request, AT))).toBe("invalid_support");
  expect(errorCode(() => verifyRecoveryRotationSupport(list, support, request, AT))).toBe("invalid_support");

  const challenge = { relay: "wss://recovery.example.test", account: list.account, nonce: request.nonce, at: AT, generation: 2 };
  expect(recoveryAuthV1Digest(challenge)).toEqual(sha256(canonicalBytes({ v: 0, t: "relay_recovery_auth_v1", ...challenge })));
  expect(recoveryAuthV1Digest(challenge)).not.toEqual(recoveryAuthV1Digest({ ...challenge, generation: 1 }));
});

test("recovery rotation abort binds the author device signature to account, seq and entry hash", () => {
  const { author, genesis, list, machine } = fixture();
  const secondClient = createDevice("client");
  list.append(addEntry(list, deviceSigner(author), joinRequest(secondClient, list.account), AT));
  const replacement = createRecoveryReplacement(list.account).keys;
  const entry = recoveryRotateEntry(list, { current: genesis, replacement, author, at: AT });
  const hash = entryHash(entry);

  expect(recoveryRotationAbortDigest(entry)).toEqual(
    sha256(canonicalBytes([RECOVERY_ROTATION_ABORT_DOMAIN, entry.account, entry.seq, b64u(hash), "abort"])),
  );

  const abort = buildRecoveryRotationAbort(entry, author);
  expect(parseRecoveryRotationAbort(abort)).toEqual(abort);
  expect(verifyRecoveryRotationAbort(list, abort)).toEqual({ abort, hash });

  expect(errorCode(() => buildRecoveryRotationAbort(entry, secondClient))).toBe("unauthorized");
  expect(errorCode(() => parseRecoveryRotationAbort({ ...abort, extra: true }))).toBe("invalid");
  expect(errorCode(() => parseRecoveryRotationAbort({ entry: list.entries[0], sig: abort.sig }))).toBe("invalid");
  expect(errorCode(() => verifyRecoveryRotationAbort(list, {
    entry,
    sig: b64u(sign(secondClient.sign.seed, [RECOVERY_ROTATION_ABORT_DOMAIN, entry.account, entry.seq, b64u(hash), "abort"])),
  }))).toBe("bad_signature");

  const tamperedEntry = { ...entry, sig: b64u(sign(secondClient.sign.seed, without(entry, "sig"))) };
  expect(errorCode(() => verifyRecoveryRotationAbort(list, buildRecoveryRotationAbort(tamperedEntry, author)))).toBe("bad_signature");

  const machineEntry = { ...without(entry, "sig"), author: machine.device };
  const signedByMachine = { ...machineEntry, sig: b64u(sign(machine.sign.seed, machineEntry)) } as RecoveryRotateEntry;
  expect(errorCode(() => verifyRecoveryRotationAbort(list, buildRecoveryRotationAbort(signedByMachine, machine)))).toBe("not_client");

  const otherAccount = createAccount().keys;
  const otherList = DeviceList.verify([genesisEntry(otherAccount, joinRequest(createDevice("client"), otherAccount.account), AT)], {
    account: otherAccount.account,
  });
  expect(errorCode(() => verifyRecoveryRotationAbort(otherList, abort))).toBe("wrong_account");

  list.append(revokeEntry(list, deviceSigner(secondClient), author.device, AT));
  expect(errorCode(() => verifyRecoveryRotationAbort(list, abort))).toBe("revoked_device");
});
