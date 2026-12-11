import { describe, expect, test } from "bun:test";
import { ed25519PublicKey } from "@bosun/crypto";
import {
  buildRecord, canTransition, checkAppend, compareHlc, FakeAdapter, genesisHash, HlcClock, isTerminal, mergeMeta,
  b64u, LIMIT_ITEM, openRecord, parseFailure, parseLimit, parseLimitRecord, parseLimitResume, parseLimitWindow, ProtocolError, ThreadCursor,
  transition, type MetaState, type RecordBody,
} from "./index.ts";

const seed = new Uint8Array(32).fill(7);
const writer = { deviceId: "dev_writer", signingSeed: seed };
const threadKey = { id: "k1", key: new Uint8Array(32).fill(9) };
const keys = {
  thread: "thr_1",
  writer: { deviceId: "dev_writer", publicKey: ed25519PublicKey(seed) },
  threadKeys: (id: string) => (id === "k1" ? threadKey.key : undefined),
};
const otherSeed = new Uint8Array(32).fill(8);
const other = { deviceId: "dev_other", signingSeed: otherSeed };
const body = (item: string, kind: RecordBody["kind"] = "assistant_message"): RecordBody =>
  ({ item, kind, ts: 1, status: "completed", data: { text: `t ${item}`, n: 1.5 } });

function chain(n: number) {
  let prev = genesisHash();
  const out = [];
  for (let seq = 1; seq <= n; seq++) {
    const r = buildRecord({ thread: "thr_1", epoch: 0, seq, prev, body: body(`i${seq}`), threadKey, writer });
    out.push(r);
    prev = r.hash;
  }
  return out;
}

describe("records", () => {
  test("round trip: build, open, verify hash", () => {
    const [r] = chain(1);
    const opened = openRecord(JSON.parse(JSON.stringify(r!.envelope)), keys);
    expect(opened.supported && opened.body).toEqual(body("i1"));
    expect(opened.hash).toEqual(r!.hash);
  });
  test("tampered header fails the signature", () => {
    const [r] = chain(1);
    expect(() => openRecord({ ...r!.envelope, seq: 2 }, keys)).toThrow(ProtocolError);
  });
  test("tampered ciphertext fails", () => {
    const [r] = chain(1);
    const ct = r!.envelope.ct;
    const flipped = (ct[0] === "A" ? "B" : "A") + ct.slice(1);
    expect(() => openRecord({ ...r!.envelope, ct: flipped }, keys)).toThrow(/signature/);
  });
  test("unknown writer and missing key are rejected", () => {
    const [r] = chain(1);
    expect(() => openRecord({ ...r!.envelope, author: "dev_other" }, keys)).toThrow(/not the writer/);
    expect(() => openRecord(r!.envelope, { ...keys, threadKeys: () => undefined })).toThrow(/thread key/);
  });
  test("a valid signature from a known but different device is rejected for this thread", () => {
    const r = buildRecord({ thread: "thr_1", epoch: 0, seq: 1, prev: genesisHash(), body: body("x"), threadKey, writer: other });
    const known = new Map([["dev_writer", ed25519PublicKey(seed)], ["dev_other", ed25519PublicKey(otherSeed)]]);
    // dev_other is a known device and its signature verifies, but it is not this thread's writer.
    expect(() => openRecord(r.envelope, keys)).toThrow(/not the writer/);
    expect(openRecord(r.envelope, { ...keys, writer: { deviceId: "dev_other", publicKey: known.get("dev_other")! } }).supported).toBe(true);
    expect(() => openRecord(r.envelope, { ...keys, thread: "thr_2" })).toThrow(/belongs to/);
  });
  test("unknown item kind still verifies and returns the hash for the cursor", () => {
    const future = { item: "i9", kind: "hologram", ts: 1, status: "completed", data: {} } as unknown as RecordBody;
    const r = buildRecord({ thread: "thr_1", epoch: 0, seq: 1, prev: genesisHash(), body: future, threadKey, writer });
    const opened = openRecord(r.envelope, keys);
    expect(opened.supported).toBe(false);
    expect(opened.hash).toEqual(r.hash);
    if (!opened.supported) expect([opened.kind, opened.item]).toEqual(["hologram", "i9"]);
    const c = new ThreadCursor(0);
    expect(c.classify(opened.envelope)).toEqual({ action: "apply" });
    c.applied(1, opened.hash);
    expect(c.lastAppliedSeq).toBe(1);
  });
  test("binary fields are strict base64url with fixed widths", () => {
    const [r] = chain(1);
    const e = r!.envelope;
    for (const f of ["prev", "nonce", "sig", "ct"] as const) {
      expect(() => openRecord({ ...e, [f]: "A" }, keys)).toThrow(ProtocolError);
    }
    expect(() => openRecord({ ...e, nonce: e.nonce + "AA" }, keys)).toThrow(/24 bytes/);
    expect(() => openRecord({ ...e, sig: b64u(new Uint8Array(63)) }, keys)).toThrow(/64 bytes/);
    expect(() => openRecord({ ...e, ct: "AAAAAAAAAAAAAAAAAAAA" }, keys)).toThrow(/at least 16 bytes/);
    expect(() => openRecord({ ...e, prev: e.prev + "=" }, keys)).toThrow(/base64url/);
    expect(() => openRecord({ ...e, thread: "thr 1" }, keys)).toThrow(/id/);
    expect(() => openRecord({ ...e, ext: "x" }, keys)).toThrow(/unknown envelope field ext/);
  });
  test("unsupported version and bad fields are rejected", () => {
    const [r] = chain(1);
    expect(() => openRecord({ ...r!.envelope, v: 1 }, keys)).toThrow(/version/);
    expect(() => openRecord({ ...r!.envelope, seq: 0 }, keys)).toThrow(ProtocolError);
  });
});

describe("cursor and relay append", () => {
  test("applies in order, drops duplicates, fetches on gaps", () => {
    const rs = chain(4);
    const c = new ThreadCursor(0);
    expect(c.classify(rs[0]!.envelope)).toEqual({ action: "apply" });
    c.applied(1, rs[0]!.hash);
    expect(c.classify(rs[0]!.envelope)).toEqual({ action: "drop" });
    expect(c.classify(rs[2]!.envelope)).toEqual({ action: "fetch", after: 1 });
    expect(c.classify(rs[1]!.envelope)).toEqual({ action: "apply" });
    c.applied(2, rs[1]!.hash);
    expect(c.lastAppliedSeq).toBe(2);
  });
  test("detects a broken chain", () => {
    const rs = chain(2);
    const c = new ThreadCursor(0);
    c.applied(1, new Uint8Array(32).fill(1)); // wrong head
    expect(c.classify(rs[1]!.envelope)).toEqual({ action: "chain_break" });
  });
  test("relay accepts only head + 1 with the right prev", () => {
    const rs = chain(2);
    expect(checkAppend({ seq: 0, hash: genesisHash() }, rs[0]!.envelope)).toEqual({ ok: true });
    expect(checkAppend({ seq: 0, hash: genesisHash() }, rs[1]!.envelope)).toEqual({ ok: false, code: "seq_conflict" });
    expect(checkAppend({ seq: 1, hash: genesisHash() }, rs[1]!.envelope)).toEqual({ ok: false, code: "prev_mismatch" });
    expect(checkAppend({ seq: 1, hash: rs[0]!.hash }, rs[1]!.envelope)).toEqual({ ok: true });
  });
  test("epoch switch: real seq-1 snapshot verified against the closed head", () => {
    const rs = chain(3);
    const head = rs[2]!;
    const snapBody = (over: Record<string, unknown> = {}): RecordBody =>
      ({ item: "snap", kind: "snapshot", ts: 2, status: "completed", data: { fromEpoch: 0, upToSeq: 3, headHash: b64u(head.hash), ...over } });
    const snap = buildRecord({ thread: "thr_1", epoch: 1, seq: 1, prev: head.hash, body: snapBody(), threadKey, writer });
    // relay: seq 1 of the new epoch checks against the closed epoch's head
    expect(checkAppend({ seq: 0, hash: head.hash }, snap.envelope)).toEqual({ ok: true });
    const c = new ThreadCursor(0);
    for (const r of rs) { expect(c.classify(r.envelope)).toEqual({ action: "apply" }); c.applied(r.envelope.seq, r.hash); }
    expect(c.classify(snap.envelope)).toEqual({ action: "enter_epoch" });
    expect(c.enterEpoch(openRecord(snap.envelope, keys))).toEqual({ entered: true });
    expect([c.epoch, c.lastAppliedSeq]).toEqual([1, 1]);
    const next = buildRecord({ thread: "thr_1", epoch: 1, seq: 2, prev: snap.hash, body: body("e1"), threadKey, writer });
    expect(c.classify(next.envelope)).toEqual({ action: "apply" });
  });
  test("snapshot observed before the old epoch's tail: fetch the tail, then enter", () => {
    const rs = chain(2);
    const snap = buildRecord({ thread: "thr_1", epoch: 1, seq: 1, prev: rs[1]!.hash, threadKey, writer,
      body: { item: "s", kind: "snapshot", ts: 2, status: "completed", data: { fromEpoch: 0, upToSeq: 2, headHash: b64u(rs[1]!.hash) } } });
    const c = new ThreadCursor(0);
    c.applied(1, rs[0]!.hash);
    expect(c.classify(snap.envelope)).toEqual({ action: "enter_epoch" });
    const opened = openRecord(snap.envelope, keys);
    expect(c.enterEpoch(opened)).toEqual({ entered: false, fetch: { epoch: 0, after: 1 } });
    expect(c.epoch).toBe(0);
    expect(c.classify(rs[1]!.envelope)).toEqual({ action: "apply" });
    c.applied(2, rs[1]!.hash);
    expect(c.enterEpoch(opened)).toEqual({ entered: true });
    expect([c.epoch, c.lastAppliedSeq]).toEqual([1, 1]);
  });
  test("epoch switch rejects a wrong predecessor or a body that does not close our head", () => {
    const rs = chain(3);
    const head = rs[2]!;
    const atHead = () => new ThreadCursor(0, 3, head.hash);
    // header prev chains to seq 2, not our head
    const wrongPrev = buildRecord({ thread: "thr_1", epoch: 1, seq: 1, prev: rs[1]!.hash, threadKey, writer,
      body: { item: "s", kind: "snapshot", ts: 2, status: "completed", data: { fromEpoch: 0, upToSeq: 3, headHash: b64u(head.hash) } } });
    expect(atHead().classify(wrongPrev.envelope)).toEqual({ action: "enter_epoch" });
    expect(() => atHead().enterEpoch(openRecord(wrongPrev.envelope, keys))).toThrow(/does not match its header|chain/);
    // authenticated body claims a different head
    const wrongBody = buildRecord({ thread: "thr_1", epoch: 1, seq: 1, prev: head.hash, threadKey, writer,
      body: { item: "s", kind: "snapshot", ts: 2, status: "completed", data: { fromEpoch: 0, upToSeq: 2, headHash: b64u(head.hash) } } });
    expect(() => atHead().enterEpoch(openRecord(wrongBody.envelope, keys))).toThrow(/before our head/);
    // body and header agree but chain to a different seq-3 record: mismatch once we reached the end
    const forkHead = buildRecord({ thread: "thr_1", epoch: 0, seq: 3, prev: rs[1]!.hash, body: body("fork"), threadKey, writer });
    const forked = buildRecord({ thread: "thr_1", epoch: 1, seq: 1, prev: forkHead.hash, threadKey, writer,
      body: { item: "s", kind: "snapshot", ts: 2, status: "completed", data: { fromEpoch: 0, upToSeq: 3, headHash: b64u(forkHead.hash) } } });
    expect(() => atHead().enterEpoch(openRecord(forked.envelope, keys))).toThrow(/does not chain/);
    // not a snapshot
    const notSnap = buildRecord({ thread: "thr_1", epoch: 1, seq: 1, prev: head.hash, body: body("x"), threadKey, writer });
    expect(() => atHead().enterEpoch(openRecord(notSnap.envelope, keys))).toThrow(/snapshot/);
    // a fresh client starts from a verified snapshot
    const good = buildRecord({ thread: "thr_1", epoch: 1, seq: 1, prev: head.hash, threadKey, writer,
      body: { item: "s", kind: "snapshot", ts: 2, status: "completed", data: { fromEpoch: 0, upToSeq: 3, headHash: b64u(head.hash) } } });
    expect(ThreadCursor.fromSnapshot(openRecord(good.envelope, keys)).epoch).toBe(1);
  });
});

describe("hlc and meta", () => {
  test("ticks are strictly increasing and observe remote clocks", () => {
    let now = 1000;
    const a = new HlcClock("dev_a", () => now);
    const t1 = a.tick(), t2 = a.tick();
    expect(compareHlc(t1, t2)).toBe(-1);
    a.observe({ wall: 5000, n: 3, dev: "dev_b" });
    const t3 = a.tick();
    expect(t3.wall).toBe(5000);
    expect(t3.n).toBeGreaterThan(3);
  });
  test("last writer wins per field; readUpTo only moves forward", () => {
    let s: MetaState = {};
    s = mergeMeta(s, { field: "title", value: "A", hlc: { wall: 2, n: 0, dev: "a" } });
    s = mergeMeta(s, { field: "title", value: "B", hlc: { wall: 1, n: 0, dev: "b" } });
    expect(s.title!.value).toBe("A");
    s = mergeMeta(s, { field: "title", value: "C", hlc: { wall: 2, n: 0, dev: "b" } });
    expect(s.title!.value).toBe("C");
    s = mergeMeta(s, { field: "readUpTo", value: { epoch: 0, seq: 9 }, hlc: { wall: 1, n: 0, dev: "a" } });
    s = mergeMeta(s, { field: "readUpTo", value: { epoch: 0, seq: 3 }, hlc: { wall: 9, n: 0, dev: "b" } });
    expect(s.readUpTo!.value).toEqual({ epoch: 0, seq: 9 });
  });
});

describe("task state machine", () => {
  test("normal path with approval and input", () => {
    let s = transition("requested", "accepted");
    s = transition(s, "running");
    s = transition(s, "waiting_approval");
    s = transition(s, "running");
    s = transition(s, "waiting_input");
    s = transition(s, "stalled");
    s = transition(s, "running");
    s = transition(s, "done");
    expect(isTerminal(s)).toBe(true);
  });
  test("cancel rules (§8.1a)", () => {
    const carried = { carriedFirstTurn: true, reason: "delivery_unconfirmed" };
    expect(canTransition("accepted", "failed")).toBe(false);
    expect(canTransition("accepted", "failed", { reason: carried.reason })).toBe(false);
    expect(canTransition("accepted", "failed", { ...carried, reason: "transport_error" })).toBe(false);
    expect(canTransition("accepted", "failed", carried)).toBe(true);
    expect(canTransition("accepted", "failed", { ...carried, by: "parent" })).toBe(false);
    expect(canTransition("accepted", "failed", { ...carried, by: "parent", terminalAck: true })).toBe(true);
    expect(canTransition("not_delivered", "cancelled")).toBe(false);
    expect(canTransition("requested", "cancelled", { by: "parent", revoked: true })).toBe(false);
    expect(canTransition("not_delivered", "cancelling", { by: "parent" })).toBe(true);
    expect(canTransition("cancelling", "cancelled", { by: "parent" })).toBe(false);
    expect(canTransition("cancelling", "cancelled", { by: "parent", revoked: true })).toBe(true);
    expect(canTransition("cancelling", "cancelled", { by: "parent", terminalAck: true })).toBe(true);
    expect(canTransition("running", "cancelled", { by: "parent" })).toBe(false);
    expect(canTransition("running", "cancelled", { by: "target" })).toBe(true);
    // cancellation races: the target's authoritative outcome wins (§8.1a)
    expect(canTransition("cancelling", "declined")).toBe(true);
    expect(canTransition("cancelling", "not_started")).toBe(true);
    expect(canTransition("running", "cancelling")).toBe(true);
    expect(canTransition("cancelling", "done")).toBe(true);
    expect(canTransition("cancelling", "done", { by: "parent" })).toBe(false);
    expect(canTransition("cancelling", "failed", { by: "parent", revoked: true })).toBe(false);
    expect(canTransition("cancelling", "failed", { by: "parent", terminalAck: true })).toBe(true);
    expect(canTransition("cancelling", "declined", { by: "parent", terminalAck: true })).toBe(true);
    expect(canTransition("cancelling", "not_started", { by: "parent", revoked: true })).toBe(false);
    expect(canTransition("cancelling", "running")).toBe(false);
    expect(() => transition("done", "running")).toThrow(/cannot go/);
  });
});

describe("usage limits (§3.3, §5.2, §5.7)", () => {
  const weekly = { kind: "weekly", minutes: 10_080, bucket: "codex", slot: "secondary" };
  const limitFailure = { class: "usage_limit", retryable: true, message: "Weekly limit reached", window: weekly, account: "acct_7f2c", resetAt: 1_795_580_000_000 };
  const limit = { pauseId: "pause_1", account: "acct_7f2c", window: { kind: "five_hour", bucket: "five_hour" }, resetAt: 1_795_580_000_000, autoResume: true, resumeAt: 1_795_580_042_000, postponed: 0 };
  const resume = { op: "limit_resume", thread: "thr_child", pauseId: "pause_1", attempt: "tsk_3.a1", enabled: true, origin: "user" };

  test("failure: usage_limit carries window, account and a nullable resetAt", () => {
    expect(parseFailure(limitFailure)).toEqual(limitFailure as never);
    expect(parseFailure({ ...limitFailure, resetAt: null, window: { kind: "unknown" } })).toMatchObject({ resetAt: null, window: { kind: "unknown" } });
    expect(parseFailure({ class: "provider_error", retryable: true, message: "Codex provider failed" })).toEqual({ class: "provider_error", retryable: true, message: "Codex provider failed" });
    // §2: unknown data fields are ignored and dropped, not rejected
    expect(parseFailure({ ...limitFailure, native: { code: 1 } })).toEqual(limitFailure as never);
  });
  test("window: kind by duration, bucket and slot kept apart", () => {
    expect(parseLimitWindow(weekly)).toEqual(weekly as never);
    expect(parseLimitWindow({ kind: "five_hour" })).toEqual({ kind: "five_hour" });
    expect(parseLimitWindow({ kind: "five_hour", minutes: 300, bucket: "codex", slot: "primary" }).minutes).toBe(300);
    expect(parseLimitWindow({ kind: "other", minutes: 1440, bucket: "codex_gpt" })).toEqual({ kind: "other", minutes: 1440, bucket: "codex_gpt" });
    expect(parseLimitWindow({ kind: "unknown", bucket: "seven_day_opus" }).bucket).toBe("seven_day_opus");
  });
  test("window: rejects bad kinds, durations, slots and unknown fields", () => {
    expect(() => parseLimitWindow("weekly")).toThrow(/window must be an object/);
    expect(() => parseLimitWindow({ kind: "primary" })).toThrow(/kind must be one of/);
    expect(() => parseLimitWindow({ kind: "seven_day" })).toThrow(/kind must be one of/);
    expect(() => parseLimitWindow({ kind: "other" })).toThrow(/needs minutes/);
    expect(() => parseLimitWindow({ kind: "other", minutes: 300 })).toThrow(/named kind/);
    expect(() => parseLimitWindow({ kind: "weekly", minutes: 300 })).toThrow(/must be 10080 minutes/);
    expect(() => parseLimitWindow({ kind: "five_hour", minutes: 10_080 })).toThrow(/must be 300 minutes/);
    expect(() => parseLimitWindow({ kind: "unknown", minutes: 60 })).toThrow(/no minutes/);
    expect(() => parseLimitWindow({ kind: "other", minutes: 0 })).toThrow(/minutes must be an integer/);
    expect(() => parseLimitWindow({ kind: "other", minutes: 90.5 })).toThrow(/minutes must be an integer/);
    expect(() => parseLimitWindow({ kind: "weekly", slot: "tertiary" })).toThrow(/slot must be one of/);
    expect(() => parseLimitWindow({ kind: "weekly", bucket: "" })).toThrow(/bucket/);
    expect(() => parseLimitWindow({ kind: "weekly", bucket: "b".repeat(129) })).toThrow(/bucket exceeds/);
    expect(() => parseLimitWindow({ ...weekly, model: "gpt" })).toThrow(/unknown window field model/);
  });
  test("failure: rejects bad window, account, resetAt and misplaced limit fields", () => {
    expect(() => parseFailure({ ...limitFailure, window: "weekly" })).toThrow(/window must be an object/);
    expect(() => parseFailure({ ...limitFailure, window: { kind: "secondary" } })).toThrow(/kind must be one of/);
    expect(() => parseFailure({ ...limitFailure, window: undefined })).toThrow(/window/);
    expect(() => parseFailure({ ...limitFailure, account: "user@example.com" })).toThrow(/account/);
    expect(() => parseFailure({ ...limitFailure, resetAt: -1 })).toThrow(/resetAt must be an integer/);
    expect(() => parseFailure({ ...limitFailure, resetAt: 1.5 })).toThrow(/resetAt must be an integer/);
    expect(() => parseFailure({ ...limitFailure, resetAt: "1795580000000" })).toThrow(/resetAt/);
    const { resetAt: _r, ...noReset } = limitFailure;
    expect(() => parseFailure(noReset)).toThrow(/resetAt is required/);
    expect(() => parseFailure({ class: "provider_error", retryable: true, message: "m", resetAt: 1 })).toThrow(/only allowed for usage_limit/);
    expect(() => parseFailure({ class: "provider_error", retryable: true, message: "m", window: weekly })).toThrow(/only allowed for usage_limit/);
    expect(() => parseFailure({ ...limitFailure, class: "rate_limited" })).toThrow(/class must be one of/);
    expect(() => parseFailure({ ...limitFailure, retryable: "yes" })).toThrow(/retryable/);
  });
  test("limit data: valid shapes", () => {
    expect(parseLimit(limit)).toEqual(limit as never);
    expect(parseLimit({ ...limit, attempt: "tsk_3.a1", postponed: 3 })).toMatchObject({ attempt: "tsk_3.a1", postponed: 3 });
    expect(parseLimit({ ...limit, resetAt: null, autoResume: false, resumeAt: null })).toMatchObject({ autoResume: false });
    expect(parseLimit({ ...limit, autoResume: false, resumeAt: null }).resumeAt).toBeNull();
    expect(parseLimit({ ...limit, resumeAt: limit.resetAt }).resumeAt).toBe(limit.resetAt);
    expect(parseLimit({ ...limit, extra: 1 })).toEqual(limit as never); // §2: ignored and dropped
    const unknownDispatch = { ...limit, autoResume: false, resumeAt: null, dispatch: { state: "unknown", run: "run_8" } };
    expect(parseLimit(unknownDispatch).dispatch).toEqual({ state: "unknown", run: "run_8" });
  });
  test("limit data: rejects bad enums, times and broken invariants", () => {
    expect(() => parseLimit({ ...limit, window: { kind: "hourly" } })).toThrow(/kind must be one of/);
    expect(() => parseLimit({ ...limit, dispatch: { state: "unknown", run: "run_8" } })).toThrow(/dispatch is unknown/);
    expect(() => parseLimit({ ...limit, autoResume: false, resumeAt: null, dispatch: { state: "refused", run: "run_8" } })).toThrow(/dispatch state/);
    expect(() => parseLimit({ ...limit, autoResume: false, resumeAt: null, dispatch: { state: "unknown" } })).toThrow(/run/);
    expect(() => parseLimit({ ...limit, resetAt: -5 })).toThrow(/resetAt must be an integer/);
    expect(() => parseLimit({ ...limit, resetAt: 1_795_580_000_000.5 })).toThrow(/resetAt must be an integer/);
    expect(() => parseLimit({ ...limit, resumeAt: -1 })).toThrow(/resumeAt must be an integer/);
    expect(() => parseLimit({ ...limit, postponed: 4 })).toThrow(/postponed exceeds 3/);
    expect(() => parseLimit({ ...limit, postponed: -1 })).toThrow(/postponed/);
    expect(() => parseLimit({ ...limit, autoResume: false })).toThrow(/exactly when autoResume/);
    expect(() => parseLimit({ ...limit, resumeAt: null })).toThrow(/exactly when autoResume/);
    expect(() => parseLimit({ ...limit, resetAt: null })).toThrow(/needs a resetAt/);
    expect(() => parseLimit({ ...limit, resumeAt: limit.resetAt - 1 })).toThrow(/before resetAt/);
    expect(() => parseLimit({ ...limit, account: "" })).toThrow(/account/);
  });
  test("limit record: fixed item, a run, a limit status; survives seal and open", () => {
    const rec: RecordBody = { item: LIMIT_ITEM, kind: "limit", run: "run_7", ts: 1, status: "waiting", data: limit };
    expect(parseLimitRecord(rec).data).toEqual(limit as never);
    for (const status of ["completed", "cancelled"] as const) expect(parseLimitRecord({ ...rec, status }).status).toBe(status);
    expect(() => parseLimitRecord({ ...rec, status: "failed" })).toThrow(/limit status/);
    expect(() => parseLimitRecord({ ...rec, item: "itm_other" })).toThrow(/itm_limit/);
    expect(() => parseLimitRecord({ ...rec, run: undefined })).toThrow(/needs run/);
    expect(() => parseLimitRecord({ ...rec, kind: "notice" })).toThrow(/not a limit/);
    const r = buildRecord({ thread: "thr_1", epoch: 0, seq: 1, prev: genesisHash(), body: rec, threadKey, writer });
    const opened = openRecord(r.envelope, keys);
    expect(opened.supported && parseLimitRecord(opened.body).data.resumeAt).toBe(limit.resumeAt);
  });
  test("limit_resume: valid bodies", () => {
    expect(parseLimitResume(resume)).toEqual(resume as never);
    expect(parseLimitResume({ op: "limit_resume", thread: "thr_1", pauseId: "pause_1", run: "run_7", enabled: false, origin: "user" })).toMatchObject({ run: "run_7", enabled: false });
    expect(parseLimitResume({ ...resume, now: true }).now).toBe(true);
    expect(parseLimitResume({ ...resume, now: false }).now).toBe(false);
  });
  test("limit_resume: closed body, exactly one target, user origin", () => {
    const sealedBody = { ...resume, ckpt: { account: "acct_fixture", seq: 3, hash: "checkpoint_fixture" } };
    expect(() => parseLimitResume(sealedBody)).toThrow(/unknown limit_resume field ckpt/);
    const { ckpt: _checkpoint, ...operation } = sealedBody;
    expect(parseLimitResume(operation)).toEqual(resume as never);
    expect(() => parseLimitResume({ ...resume, run: "run_7" })).toThrow(/exactly one of run and attempt/);
    const { attempt: _a, ...neither } = resume;
    expect(() => parseLimitResume(neither)).toThrow(/exactly one of run and attempt/);
    expect(() => parseLimitResume({ ...resume, resumeAt: 1 })).toThrow(/unknown limit_resume field resumeAt/);
    expect(() => parseLimitResume({ ...resume, origin: "agent" })).toThrow(/origin must be user/);
    expect(() => parseLimitResume({ ...resume, op: "approve" })).toThrow(/op must be/);
    expect(() => parseLimitResume({ ...resume, enabled: "true" })).toThrow(/enabled must be a boolean/);
    expect(() => parseLimitResume({ ...resume, enabled: false, now: true })).toThrow(/now requires enabled/);
    expect(() => parseLimitResume({ ...resume, thread: "thr 1" })).toThrow(/thread/);
    expect(() => parseLimitResume({ ...resume, attempt: "" })).toThrow(/attempt/);
  });
  test("paused attempt state (§8.2)", () => {
    expect(canTransition("running", "paused")).toBe(true);
    expect(canTransition("stalled", "paused")).toBe(true);
    for (const to of ["running", "cancelling", "cancelled"] as const) expect(canTransition("paused", to)).toBe(true);
    expect(canTransition("paused", "done")).toBe(false);
    expect(canTransition("paused", "failed")).toBe(false); // session gone: stays paused for the user (§5.7)
    expect(canTransition("paused", "stalled")).toBe(false);
    expect(canTransition("waiting_approval", "paused")).toBe(false);
    expect(canTransition("accepted", "paused")).toBe(false);
    expect(canTransition("cancelling", "paused")).toBe(false);
    expect(canTransition("paused", "cancelling", { by: "parent" })).toBe(true);
    expect(canTransition("paused", "cancelled", { by: "parent" })).toBe(false);
    expect(isTerminal("paused")).toBe(false);
  });
});

test("fake adapter yields a scripted run with increasing timestamps", () => {
  const bodies = [...FakeAdapter.simpleRun("thr_1").run()];
  expect(bodies.map((b) => b.kind)).toEqual(["user_message", "run", "assistant_message", "approval_request", "approval_request", "command", "run"]);
  for (let i = 1; i < bodies.length; i++) expect(bodies[i]!.ts).toBeGreaterThan(bodies[i - 1]!.ts);
});
