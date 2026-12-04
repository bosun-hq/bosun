import { expect, test } from "bun:test";
import { canonicalBytes, ed25519Sign, sealBox, sha256 } from "@bosun/crypto";
import { b64u, envelopeBytes } from "@bosun/protocol";
import {
  buildCommand, buildDiscovery, checkThreadDeleteDeadline, CLIENT_ONLY_OPS, committedAccountKey, DeviceList, deviceSigner,
  hasThreadDeleteWelcome, Keyring, newThread, openCommand, openDiscovery, parseThreadDeleteCommand, parseThreadDeleted,
  parseThreadDeletions, parseThreadDeletionsPage, parseThreadDeleteResult, parseThreadDeleteState, parseThreadDeleteStatus,
  revokeEntry, SENSITIVE_OPS, signThreadDeleted, verifyThreadDeleted, THREAD_DELETE_MAX_TTL_MS, type ThreadDeleted,
} from "./index.ts";
import { account, ACCOUNT_KEY, AT, fill, fixtureEntries, mac, mini, vm } from "./fixture.ts";
import { sign, without } from "./wire.ts";

const head = { epoch: 1, seq: 8, hash: b64u(fill(4)) };

function fixture() {
  const { list } = fixtureEntries();
  const thread = newThread(list.account, mini.device);
  const marker = signThreadDeleted(list, mini, thread.thread, thread.nonce, head);
  return { list, marker };
}

test("thread deletion is a closed client-only sensitive command with a bounded fresh deadline", () => {
  const { list, marker } = fixture();
  const body = { op: "thread_delete" as const, thread: marker.thread, expiresAt: AT + 1 };
  const env = buildCommand({ list, from: mac, to: mini.device, id: "deletion", body });
  const command = parseThreadDeleteCommand(openCommand(env, { list, me: mini }).body);
  expect(command).toEqual({ ...body, ckpt: list.checkpoint() });
  expect(CLIENT_ONLY_OPS.has(body.op) && SENSITIVE_OPS.has(body.op)).toBe(true);
  expect(() => openCommand(buildCommand({ list, from: vm, to: mini.device, id: "other", body }), { list, me: mini }))
    .toThrow(expect.objectContaining({ code: "not_client" }));

  const header = without(env, "ct", "sig");
  const ct = sealBox(mini.box.publicKey, canonicalBytes(body));
  expect(() => openCommand({ ...header, ct: b64u(ct), sig: b64u(sign(mac.sign.seed, header, ct)) }, { list, me: mini }))
    .toThrow(expect.objectContaining({ code: "missing_checkpoint" }));

  checkThreadDeleteDeadline(command, AT);
  checkThreadDeleteDeadline({ ...command, expiresAt: AT + THREAD_DELETE_MAX_TTL_MS }, AT);
  expect(() => checkThreadDeleteDeadline(command, AT + 1)).toThrow(expect.objectContaining({ code: "expired" }));
  expect(() => checkThreadDeleteDeadline(command, AT - THREAD_DELETE_MAX_TTL_MS)).toThrow(expect.objectContaining({ code: "invalid" }));
  for (const invalid of [{ ...command, expiresAt: Infinity }, { ...command, expiresAt: AT + 0.5 }, { ...command, cascade: true },
    { ...command, thread: "thr_short" }, { ...command, ckpt: { ...command.ckpt, extra: true } }]) {
    expect(() => parseThreadDeleteCommand(invalid)).toThrow();
  }
});

test("deletion result shape depends on the outcome and binds positive or uncertain replies to the requested thread", () => {
  const { list, marker } = fixture();
  const base = { op: "command_result" as const, replyTo: "deletion", at: AT, ckpt: list.checkpoint() };
  const accepted = { ...base, outcome: "accepted", disposition: "applied", thread: marker.thread } as const;
  const indeterminate = { ...base, outcome: "indeterminate", reason: "delivery_unknown", thread: marker.thread } as const;
  const rejected = { ...base, outcome: "rejected", reason: "unknown_thread" } as const;
  for (const valid of [accepted, indeterminate, rejected]) {
    expect(parseThreadDeleteResult(valid, marker.thread)).toEqual(valid);
  }
  for (const invalid of [{ ...accepted, deleted: true }, { ...accepted, disposition: "queued" },
    { ...accepted, thread: newThread(list.account, mini.device).thread }, { ...accepted, ckpt: undefined },
    { ...indeterminate, reason: "busy" }, { ...rejected, thread: marker.thread }, { ...rejected, reason: "list_behind" }]) {
    expect(() => parseThreadDeleteResult(invalid, marker.thread)).toThrow();
  }
});

test("a detached marker proves writer, thread, checkpoint and final position without a thread key", () => {
  const { list, marker } = fixture();
  const header = without(marker, "sig");
  expect(marker.sig).toBe(b64u(ed25519Sign(mini.sign.seed, sha256(canonicalBytes(header)))));
  const digest = b64u(sha256(canonicalBytes(marker)));
  const pin = { writer: marker.writer, tnonce: marker.tnonce };
  expect(verifyThreadDeleted({ sig: marker.sig, ...header }, { list, pin }).digest).toBe(digest);
  expect(verifyThreadDeleted(marker, { list, pin, cursor: head }).marker).toEqual(marker);
  expect(verifyThreadDeleted(marker, { list, cursor: { epoch: 0, seq: 99, hash: b64u(fill(7)) } }).digest).toBe(digest);
  expect(verifyThreadDeleted(marker, { list, cursor: { ...head, seq: 7, hash: b64u(fill(7)) } }).digest).toBe(digest);
  for (const cursor of [{ ...head, seq: 9 }, { ...head, epoch: 2, seq: 1 }, { ...head, hash: b64u(fill(7)) }]) {
    expect(() => verifyThreadDeleted(marker, { list, cursor })).toThrow(expect.objectContaining({ code: "head_mismatch" }));
  }
  expect(() => verifyThreadDeleted(marker, { list, pin: { ...pin, writer: vm.device } })).toThrow();
  expect(() => verifyThreadDeleted({ ...marker, sig: b64u(sign(vm.sign.seed, header)) }, { list })).toThrow();
  expect(() => verifyThreadDeleted({ ...marker, tnonce: b64u(fill(3, 16)) }, { list })).toThrow();
  expect(() => verifyThreadDeleted(marker, { list: new DeviceList("acc_" + "a".repeat(26)) })).toThrow(expect.objectContaining({ code: "wrong_account" }));
  const noncanonical = head.hash.slice(0, -1) + "B";
  for (const invalid of [{ ...marker, ct: "" }, { ...marker, head: { ...head, prev: head.hash } },
    { ...marker, head: { ...head, hash: noncanonical } }, { ...marker, head: { ...head, seq: 0 } },
    { ...marker, head: { ...head, epoch: Number.MAX_SAFE_INTEGER + 1 } }, { ...marker, sig: marker.sig + "=" }]) {
    expect(() => parseThreadDeleted(invalid)).toThrow();
  }
});

test("historical first sight requires authenticated journal admission and a pre-revocation checkpoint", () => {
  const { list, marker } = fixture();
  const behind = DeviceList.verify(list.entries.slice(0, -1), { account: list.account });
  expect(() => verifyThreadDeleted(marker, { list: behind })).toThrow(expect.objectContaining({ code: "list_behind" }));
  expect(behind.frozen).toBe(false);
  const signAt = (ckpt: ThreadDeleted["ckpt"], key = mini) => {
    const header = { ...without(marker, "sig"), ckpt };
    return { ...header, sig: b64u(sign(key.sign.seed, header)) };
  };
  const badHash = { ...marker.ckpt, hash: b64u(fill(9)) };
  expect(() => verifyThreadDeleted(signAt(badHash, vm), { list })).toThrow(expect.objectContaining({ code: "bad_signature" }));
  expect(list.frozen).toBe(false);
  const other = DeviceList.verify(list.entries, { account: list.account });
  expect(() => verifyThreadDeleted(signAt(badHash), { list: other })).toThrow(expect.objectContaining({ code: "fork" }));
  expect(other.frozen).toBe(true);

  const inactive = DeviceList.verify(list.entries.slice(0, 2), { account: list.account }).checkpoint();
  expect(() => verifyThreadDeleted(signAt(inactive), { list })).toThrow(expect.objectContaining({ code: "not_writer" }));
  list.append(revokeEntry(list, deviceSigner(mac), mini.device, AT + 10));
  expect(() => verifyThreadDeleted(marker, { list })).toThrow(expect.objectContaining({ code: "revoked_device" }));
  expect(verifyThreadDeleted(marker, { list, source: "authenticated_journal" }).marker).toEqual(marker);
  expect(() => verifyThreadDeleted(signAt(list.checkpoint()), { list, source: "authenticated_journal" }))
    .toThrow(expect.objectContaining({ code: "revoked_device" }));
});

test("status and replay codecs match the expected digest and cursor and enforce row and byte limits", () => {
  const { list, marker } = fixture();
  const { digest } = verifyThreadDeleted(marker, { list });
  const query = parseThreadDeleteStatus({ v: 0, t: "thread_delete_status", thread: marker.thread, digest });
  const state = { ...query, t: "thread_delete_state", state: "purged" };
  expect(parseThreadDeleteState(state, query).state).toBe("purged");
  expect(() => parseThreadDeleteState({ ...state, digest: b64u(fill(8)) }, query)).toThrow();
  expect(() => parseThreadDeleteState({ ...state, state: "complete" }, query)).toThrow();
  expect(() => parseThreadDeleteState({ ...state, seq: 1 }, query)).toThrow();

  const request = parseThreadDeletions({ v: 0, t: "thread_deletions", id: b64u(fill(5, 16)), after: 0 });
  const page = { ...request, t: "thread_deletions_page" as const, next: 1, head: 2, entries: [marker] };
  expect(parseThreadDeletionsPage(page, request)).toEqual(page);
  const oversized = { ...page, next: 128, head: 128, entries: Array<ThreadDeleted>(128).fill(marker) };
  expect(envelopeBytes(oversized)).toBeGreaterThan(32 * 1_024);
  for (const invalid of [{ ...page, next: 0, entries: [] }, { ...page, after: 1 }, { ...page, next: 2 },
    { ...page, id: b64u(fill(4, 16)) }, { ...page, head: 0 }, oversized,
    { ...page, next: 129, head: 129, entries: [...oversized.entries, marker] }]) {
    expect(() => parseThreadDeletionsPage(invalid, request)).toThrow();
  }
});

test("deletion capability requires a verified machine inventory and literal booleans", () => {
  const { list } = fixture();
  const key = committedAccountKey(account.account, ACCOUNT_KEY);
  const accountKeys = new Keyring(list.account);
  accountKeys.add(key);
  for (const value of [true, false, undefined, "true", 1]) {
    for (const author of [mini, mac]) {
      // A sender can sign malformed inventory. The receiver must decline the capability.
      const inventory = { name: "Fixture", at: AT, ...(value === undefined ? {} : { threadDeletion: value }) };
      const envelope = buildDiscovery({ account: list.account, accountKey: key, author, seq: 1,
        inventory: inventory as Parameters<typeof buildDiscovery>[0]["inventory"] });
      expect(openDiscovery(envelope, { list, accountKeys }).inventory.threadDeletion)
        .toBe(value === true && author === mini ? true : undefined);
    }
    expect(hasThreadDeleteWelcome({ v: 0, t: "welcome", threadDelete: value }, "device")).toBe(value === true);
  }
  for (const mode of ["direct", "recovery", "pair", "dev", undefined]) {
    expect(hasThreadDeleteWelcome({ v: 0, t: "welcome", threadDelete: true }, mode)).toBe(false);
  }
  expect(hasThreadDeleteWelcome({ v: 1, t: "welcome", threadDelete: true }, "device")).toBe(false);
});
