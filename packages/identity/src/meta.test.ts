import { expect, test } from "bun:test";
import { canonicalBytes, ed25519Sign, recordSigningHash, xchacha20poly1305Seal } from "@bosun/crypto";
import { b64u, buildMeta, fromB64u, META_FUTURE_MS, parseMetaEnvelope, type MetaUpdate } from "@bosun/protocol";
import type { DeviceIdentity } from "./account.ts";
import { DeviceList, deviceSigner, keyActiveEntry, revokeEntry } from "./device-list.ts";
import { account, ACTIVE, AT, device, fill, fixtureEntries, mac, mini, phone, vm } from "./fixture.ts";
import { accountKey, buildGrant, commitThreadKey, cutoffFor, Keyring, newKey, openGrant, threadKey, type CommittedKey } from "./keys.ts";
import { authenticateThreadMeta, buildThreadMeta, projectThreadMeta, stageThreadMetaProofs } from "./meta.ts";

function fixture() {
  const { entries } = fixtureEntries();
  const list = DeviceList.verify(entries.slice(0, ACTIVE), { account: account.account });
  const { thread, key } = threadKey({ list, writer: mini });
  const keyring = new Keyring(thread.thread);
  keyring.add(key);
  const context = { list, keyring };
  const hlc = (author: DeviceIdentity, wall = AT, n = 0) => ({ dev: author.device, wall, n });
  const seal = (author: DeviceIdentity, body: unknown, overrides: { thread?: string; key?: string } = {}) => {
    const nonce = fill(11, 24);
    const header = { v: 0, t: "meta", thread: thread.thread, author: author.device, key: key.key, nonce: b64u(nonce), ...overrides };
    const ct = xchacha20poly1305Seal(key.secret, nonce, canonicalBytes(body), canonicalBytes(header));
    return { ...header, ct: b64u(ct), sig: b64u(ed25519Sign(author.sign.seed, recordSigningHash(header, ct))) };
  };
  const write = (author: DeviceIdentity, update: MetaUpdate, headEpoch = 0) => buildThreadMeta(update, { ...context, author, headEpoch });
  const title = (author: DeviceIdentity, value: string, wall = AT) => write(author, { field: "title", value, hlc: hlc(author, wall) });
  const project = (proofs: unknown[], epoch = 0, now = AT) => projectThreadMeta(proofs, context, epoch, now);
  return { context, thread, entries, key, hlc, seal, write, title, project };
}

test("strict envelope and client membership reject forged and cross-thread proofs", () => {
  const f = fixture();
  const value = "private-title-sample";
  const update = { field: "title", value, hlc: f.hlc(mac) };
  const valid = f.title(mac, value);
  expect(JSON.stringify(valid)).not.toContain(value);
  const invalid = [
    { ...valid, value }, { ...valid, nonce: "A" }, { ...valid, ct: valid.ct + "=" }, { ...valid, v: 1 },
    { ...valid, sig: b64u(fill(0, 64)) }, { ...valid, author: phone.device }, { ...valid, key: "k2" },
    { ...valid, ct: b64u(Uint8Array.from(fromB64u(valid.ct), byte => byte ^ 1)) },
    f.seal(mac, update, { thread: "thr_other" }),
    f.seal(mini, { ...update, hlc: f.hlc(mini) }),
    f.seal(device("client", 14), update),
    f.seal(mac, { ...update, hlc: f.hlc(phone) }),
    f.seal(mac, { ...update, field: `draft:${phone.device}`, value: null }),
  ];
  for (const proof of invalid) expect(f.project([proof]).fields).toEqual({});
  expect(() => parseMetaEnvelope({ ...valid, seq: 1 })).toThrow();
  expect(() => parseMetaEnvelope(Object.create(valid))).toThrow();
  expect(() => f.write(mini, { ...update, field: "title" })).toThrow(/not a client/);
  expect(f.project([valid, ...invalid]).fields.title?.value).toBe(value);
});

test("closed values enforce Unicode and draft limits on signed input", () => {
  const f = fixture();
  const hlc = f.hlc(mac);
  const draft = (value: unknown) => f.seal(mac, { field: `draft:${mac.device}`, value, hlc });
  const valid = { text: "汉".repeat(21_845) + "a", refs: [{ ref: "ref_23", label: "sample" }], attachments: [] };
  expect(f.project([draft(valid)]).newestDraft?.value).toEqual(valid);
  expect(f.project([f.title(mac, "☁️".repeat(100))]).fields.title?.value).toBe("☁️".repeat(100));
  const invalid = [
    draft({ ...valid, text: valid.text + "a" }),
    draft({ ...valid, attachments: [{ id: "att_1", name: "name" }] }),
    draft({ ...valid, refs: Array(33).fill({ ref: "ref_23" }) }),
    draft({ ...valid, refs: Array(32).fill({ ref: "ref_23", label: "a".repeat(512) }) }),
    draft({ ...valid, refs: [{ ref: "ref_23", extra: true }] }),
    f.seal(mac, { field: "title", value: "😀".repeat(201), hlc }),
    f.seal(mac, { field: "archived", value: "true", hlc }),
    f.seal(mac, { field: "readUpTo", value: { epoch: 1, seq: -1 }, hlc }),
    f.seal(mac, { field: "readUpTo", value: { epoch: 1, seq: 1.5 }, hlc }),
    f.seal(mac, { field: "readUpTo", value: { epoch: 0, seq: 6, item: "x" }, hlc }),
    f.seal(mac, { field: "pinned", value: true, hlc: { ...hlc, n: 2 ** 53 } }),
    f.seal(mac, { field: "pinned", value: true, hlc, extra: true }),
  ];
  for (const proof of invalid) expect(f.project([proof]).fields).toEqual({});
  expect(f.project([f.seal(mac, { field: "toString", value: "ignored", hlc })]).fields).toEqual({});
});

test("concurrent and duplicate updates, catching up, skew, and clears converge", () => {
  const f = fixture();
  const sameClock = f.title(mac, "Z");
  const competing = f.title(phone, "C");
  const reusedClock = f.title(mac, "A");
  const future = f.title(phone, "Future", AT + META_FUTURE_MS + 10);
  const read = (epoch: number, seq: number, wall: number) =>
    f.write(mac, { field: "readUpTo", value: { epoch, seq }, hlc: f.hlc(mac, wall) });
  const draft = (author: DeviceIdentity, text: string | null, n: number) =>
    f.write(author, { field: `draft:${author.device}`,
      value: text === null ? null : { text, refs: [], attachments: [] }, hlc: f.hlc(author, AT, n) });
  const proofs = [
    sameClock, competing, reusedClock, future, read(0, 30_000, AT), read(1, 3, AT - 1), read(1, 4, AT - 2),
    draft(mac, "from desktop", 0), draft(phone, "from phone", 1), draft(phone, null, 2),
    f.write(mac, { field: "pinned", value: true, hlc: f.hlc(mac) }),
    f.write(phone, { field: "archived", value: false, hlc: f.hlc(phone) }),
  ];
  const expected = f.project(proofs);
  expect(expected.fields.title?.value).toBe(mac.device > phone.device ? "Z" : "C");
  expect(expected.fields.readUpTo?.value).toEqual({ epoch: 1, seq: 4 });
  expect(expected.newestDraft).toMatchObject({ author: mac.device, value: { text: "from desktop" } });
  expect(expected.retryAt).toBe(AT + 10);
  expect(f.project([...proofs].reverse())).toEqual(expected);
  const lagging = proofs.slice(4);
  expect(f.project(lagging).fields.title).toBeUndefined();
  expect(f.project([...lagging, ...proofs.slice(0, 4), sameClock])).toEqual(expected);
  expect(f.project(proofs, 0, AT + 9)).toEqual(expected);
  expect(f.project(proofs, 0, AT + 10)).toMatchObject({ fields: { title: { value: "Future" } }, retryAt: null });
  expect(f.project([reusedClock, sameClock]).fields.title?.value).toBe("Z");
});

test("admitted read proofs survive clock rollback but still lose eligibility on revocation", () => {
  const f = fixture();
  const early = f.write(mac, { field: "readUpTo", value: { epoch: 0, seq: 1 }, hlc: f.hlc(mac) });
  const late = f.write(phone, { field: "readUpTo", value: { epoch: 0, seq: 2 }, hlc: f.hlc(phone, AT + META_FUTURE_MS + 10) });
  const title = f.title(phone, "future title", AT + META_FUTURE_MS + 10);
  const admitted = new Set<string>();
  const admission = { admitted, remember: (signature: string) => { admitted.add(signature); } };
  const project = (now: number) => projectThreadMeta([early, late, title], f.context, 0, now, admission);
  expect(project(AT).fields.readUpTo?.value).toEqual({ epoch: 0, seq: 1 });
  expect(admitted.has(late.sig)).toBe(false);
  expect(project(AT + 10).fields.readUpTo?.value).toEqual({ epoch: 0, seq: 2 });
  expect(admitted.has(late.sig)).toBe(true);
  expect(project(AT).fields.title).toBeUndefined();
  expect(project(AT).fields.readUpTo?.value).toEqual({ epoch: 0, seq: 2 });
  f.context.list.append(f.entries[ACTIVE]!);
  expect(project(AT).fields.readUpTo?.value).toEqual({ epoch: 0, seq: 1 });
});

test("rotation gates keys and re-evaluation drops revoked winners", () => {
  const f = fixture();
  const original = f.title(mac, "Original");
  const oldWinner = f.title(phone, "Revoked", AT + 1);
  const key = commitThreadKey(newKey(f.thread.thread, { key: "k2", fromEpoch: 1 }), f.thread, mini);
  f.context.keyring.add(key);
  const next = { field: "title", value: "After rotation", hlc: f.hlc(mac, AT + 2) } as const;
  expect(() => f.write(mac, next)).toThrow(/committed thread key for the applied epoch/);
  const rotated = f.write(mac, next, 1);
  expect(rotated.key).toBe("k2");
  expect(f.project([original, oldWinner, rotated]).fields.title?.value).toBe("Revoked");
  expect(f.project([original, oldWinner, rotated], 1).fields.title?.value).toBe("After rotation");
  expect(authenticateThreadMeta(rotated, f.context).open(0)).toBeUndefined();
  expect(authenticateThreadMeta(original, f.context).open(1)?.value).toBe("Original");
  const deferredProof = authenticateThreadMeta(oldWinner, f.context);
  f.context.list.append(f.entries[ACTIVE]!);
  expect(() => deferredProof.open(1)).toThrow(/revoked/);
  expect(f.project([original, oldWinner], 1).fields.title?.value).toBe("Original");
  expect(() => f.write(phone, { ...next, hlc: f.hlc(phone) }, 1)).toThrow(/revoked/);

  // A fresh receiver with only the new key can authenticate the original envelope but cannot project it.
  const keyring = new Keyring(f.thread.thread);
  keyring.add(key);
  const fresh = { ...f.context, keyring };
  expect(projectThreadMeta([original], fresh, 1).fields).toEqual({});
  keyring.add(f.key);
  expect(projectThreadMeta([original], fresh, 1).fields.title?.value).toBe("Original");
});

test("verified client revocation requires an eligible writer grant and its applied epoch before signing", () => {
  const f = fixture();
  const { list, keyring } = f.context;
  const recipient = { id: mac.device, box: mac.box.publicKey };
  const install = (key: CommittedKey, sealer: DeviceIdentity) => {
    keyring.add(openGrant(buildGrant(key, recipient, sealer, list), { list, reader: mac }));
  };
  install(f.key, mini);
  const previous = f.title(mac, "Before revocation");
  list.append(revokeEntry(list, deviceSigner(mac), phone.device, AT + 1));
  const update = { field: "title", value: "After rotation", hlc: f.hlc(mac, AT + 5) } as const;
  expect(() => f.write(mac, update)).toThrow(expect.objectContaining({ code: "rotation_pending" }));
  expect(f.project([previous]).fields.title?.value).toBe("Before revocation");

  const nextAccount = accountKey({ list, author: mac, at: AT + 2 });
  list.append(nextAccount.entry);
  list.append(keyActiveEntry(list, deviceSigner(mac), nextAccount.material.key, AT + 3));
  expect(list.accountKeyPublicationSuspended).toBe(false);
  install(f.key, mac); // A client can re-grant retained history after revocation.
  install(f.key, mini); // A later writer re-seal cannot replace known older evidence.
  expect(() => f.write(mac, update)).toThrow(expect.objectContaining({ code: "rotation_pending" }));

  const next = commitThreadKey(newKey(f.thread.thread, { key: "k2", fromEpoch: 1 }), f.thread, mini);
  install(next, mac);
  expect(() => f.write(mac, update, 1)).toThrow(expect.objectContaining({ code: "rotation_pending" }));
  install(next, mini);
  expect(() => f.write(mac, update)).toThrow(expect.objectContaining({ code: "missing_key" }));
  const rotated = f.write(mac, update, 1);
  expect(rotated.key).toBe("k2");
  expect(f.project([previous, rotated], 1, AT + 5).fields.title?.value).toBe("After rotation");
});

test("machine removal fences only affected or unproven bootstrap keys", () => {
  const f = fixture();
  const previous = f.title(mac, "Existing history");
  f.context.list.append(revokeEntry(f.context.list, deviceSigner(mac), vm.device, AT + 1));
  const update = { field: "pinned", value: true, hlc: f.hlc(mac, AT + 2) } as const;
  const context = { ...f.context, author: mac, headEpoch: 0 };
  expect(buildThreadMeta(update, { ...context, parentWriter: null }).key).toBe("k1");
  expect(buildThreadMeta(update, { ...context, parentWriter: mini.device }).key).toBe("k1");
  expect(() => buildThreadMeta(update, { ...context, parentWriter: vm.device }))
    .toThrow(expect.objectContaining({ code: "rotation_pending" }));
  expect(() => buildThreadMeta(update, context)).toThrow(expect.objectContaining({ code: "rotation_pending" }));
  expect(f.project([previous]).fields.title?.value).toBe("Existing history");

  const next = commitThreadKey(newKey(f.thread.thread, { key: "k2", fromEpoch: 1 }), f.thread, mini);
  f.context.keyring.add(next);
  expect(buildThreadMeta(update, { ...context, headEpoch: 1, parentWriter: vm.device }).key).toBe("k2");
});

test("a valid author signature cannot replace the thread key", () => {
  const f = fixture();
  const wrongKey = buildMeta({
    thread: f.thread.thread, key: { id: f.key.key, key: fill(99) },
    author: { deviceId: mac.device, signingSeed: mac.sign.seed },
    update: { field: "pinned", value: true, hlc: f.hlc(mac) },
  });
  expect(() => authenticateThreadMeta(wrongKey, f.context).open(0)).toThrow(/does not decrypt/);
  expect(f.project([wrongKey]).fields).toEqual({});
});

test("a cached key omitted from a revoked writer's signed cutoff cannot open metadata", () => {
  const f = fixture();
  const original = f.title(mac, "Original");
  const anchored = cutoffFor(f.context.keyring, { epoch: 0, seq: 1, hash: fill(42) });
  const key = commitThreadKey(newKey(f.thread.thread, { key: "k2", fromEpoch: 1 }), f.thread, mini);
  f.context.keyring.add(key);
  const unauthorized = f.write(mac, { field: "title", value: "Unretained", hlc: f.hlc(mac, AT + 1) }, 1);
  expect(f.project([original, unauthorized], 1).fields.title?.value).toBe("Unretained");
  f.context.list.append(revokeEntry(f.context.list, deviceSigner(mac), mini.device, AT + 2, [anchored]));
  expect(() => f.write(mac, { field: "pinned", value: true, hlc: f.hlc(mac) }, 1))
    .toThrow(expect.objectContaining({ code: "revoked_device" }));
  expect(f.project([original, unauthorized], 1).fields.title?.value).toBe("Original");
  expect(() => authenticateThreadMeta(unauthorized, f.context).open(1)).toThrow(/outside the revoked writer's cutoff/);

  const keyring = new Keyring(f.thread.thread);
  keyring.add(key);
  const context = { ...f.context, keyring };
  const retained = stageThreadMetaProofs([original, unauthorized], context, 1);
  expect(retained).toEqual([original]);
  expect(projectThreadMeta(retained, context, 1, AT).fields).toEqual({});
  keyring.add(f.key);
  expect(projectThreadMeta(retained, context, 1, AT).fields.title?.value).toBe("Original");
});

test("ticket and workStatus seal, validate, LWW-merge, and clear to null", () => {
  const f = fixture();
  const t1 = f.write(mac, { field: "ticket", value: "BOS-412", hlc: f.hlc(mac, AT) });
  const s1 = f.write(mac, { field: "workStatus", value: "review", hlc: f.hlc(mac, AT + 1) });
  expect(JSON.stringify(t1)).not.toContain("BOS-412");
  expect(JSON.stringify(s1)).not.toContain("review");
  const projected = f.project([t1, s1], 0, AT + 2);
  expect(projected.fields.ticket?.value).toBe("BOS-412");
  expect(projected.fields.workStatus?.value).toBe("review");

  const t2 = f.write(phone, { field: "ticket", value: null, hlc: f.hlc(phone, AT + 5) });
  const s2 = f.write(phone, { field: "workStatus", value: "done", hlc: f.hlc(phone, AT + 5) });
  const updated = f.project([t1, s1, t2, s2], 0, AT + 5);
  expect(updated.fields.ticket?.value).toBeNull();
  expect(updated.fields.workStatus?.value).toBe("done");

  // Invalid ticket / workStatus values are rejected by schema validation.
  const bad = [
    f.seal(mac, { field: "ticket", value: "   ", hlc: f.hlc(mac, AT + 10) }),
    f.seal(mac, { field: "ticket", value: "A".repeat(65), hlc: f.hlc(mac, AT + 10) }),
    f.seal(mac, { field: "ticket", value: "BOS\n412", hlc: f.hlc(mac, AT + 10) }),
    f.seal(mac, { field: "workStatus", value: "bogus", hlc: f.hlc(mac, AT + 10) }),
  ];
  expect(f.project(bad, 0, AT + 10).fields).toEqual({});
});
