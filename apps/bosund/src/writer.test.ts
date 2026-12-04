// Envelope budget (#113 item 8): the exact compact UTF-8 envelope is measured before the seq or chain head
// advances. Boundaries are tested one byte below, at and above the cap, with multibyte and token-heavy
// content, and against the real relay's 1 MiB message limit.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs"; // no Bun-native temp dir helper
import { tmpdir } from "node:os";
import { join } from "node:path";
import { envelopeBytes, MAX_ENVELOPE_BYTES, openRecord, type RecordBody } from "@bosun/protocol";
import { startRelay } from "../../account/src/server.ts";
import { SqliteEventLog } from "./eventlog.ts";
import { createDevice } from "@bosun/identity";
import type { IdentityProvider } from "./identity.ts";
import { DaemonStore } from "./store.ts";
import { until } from "./testing/e2e.ts";
import { cutUtf8, RecordTooLargeError, ThreadWriter } from "./writer.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0)) await c();
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "bosun-writer-"));
  const store = new DaemonStore(new SqliteEventLog(join(dir, "state.db")));
  const machine = createDevice("machine");
  const threadKey = { id: "k1", key: crypto.getRandomValues(new Uint8Array(32)) };
  // The writer only needs the machine keys and the current thread key.
  const identity = { machine, threadKey: () => threadKey } as unknown as IdentityProvider;
  cleanup.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const writer = (thread: string, maxBytes?: number) =>
    new ThreadWriter(thread, store, identity, () => {}, { ...(maxBytes !== undefined && { maxBytes }), runProgress: true });
  const open = (thread: string, seq: number) => {
    const env = store.envelopeAt(thread, 0, seq)!;
    const opened = openRecord(env, { thread, writer: { deviceId: machine.device, publicKey: machine.sign.publicKey }, threadKeys: (id) => (id === threadKey.id ? threadKey.key : undefined) });
    if (!opened.supported) throw new Error("unsupported");
    return { env, body: opened.body };
  };
  return { dir, store, identity, machine, writer, open };
}

const msg = (text: string, kind: RecordBody["kind"] = "assistant_message"): RecordBody =>
  ({ item: "itm_1", kind, run: "run_1", ts: 1, status: "completed", data: { text } });

test("cutUtf8 never splits a code point", () => {
  expect(cutUtf8("aé你🚢", 1)).toBe("a");
  expect(cutUtf8("aé你🚢", 2)).toBe("a");
  expect(cutUtf8("aé你🚢", 3)).toBe("aé");
  expect(cutUtf8("aé你🚢", 6)).toBe("aé你");
  expect(cutUtf8("aé你🚢", 9)).toBe("aé你");
  expect(cutUtf8("aé你🚢", 10)).toBe("aé你🚢");
});

test("one byte below, at and above the cap (multibyte text)", () => {
  const t = setup();
  const text = "Grüße 世界 🚢 ".repeat(200);
  // Same thread id length everywhere: the header is part of the measured envelope.
  const size = t.writer("thr_m1").measure(msg(text));
  // below: cap = size + 1; at: cap = size; above: cap = size - 1.
  for (const [thread, delta, intact] of [["thr_b1", 1, true], ["thr_a1", 0, true], ["thr_o1", -1, false]] as const) {
    const cap = size + delta;
    const w = t.writer(thread, cap);
    expect(w.measure(msg(text))).toBe(size);
    const env = w.write(msg(text));
    expect(envelopeBytes(env)).toBeLessThanOrEqual(cap);
    const { body } = t.open(thread, 1);
    if (intact) {
      expect(body.data).toEqual({ text });
      expect(envelopeBytes(env)).toBe(size);
    } else {
      expect(body.data.truncated).toEqual({ originalBytes: size, fields: ["text"] });
      const cut = String(body.data.text);
      expect(text.startsWith(cut.slice(0, -1))).toBe(true); // a prefix, cut on a code point
      expect(cut.endsWith("…")).toBe(true);
    }
    expect(w.headSeq).toBe(1); // exactly one record, no skipped seq
  }
});

test("token-heavy content that strings alone cannot shrink becomes a small oversize stand-in", () => {
  const t = setup();
  const tokens = Array.from({ length: 4000 }, (_, i) => ({ t: "kw", v: `a${i % 10}` }));
  const body: RecordBody = { item: "itm_tok", kind: "file_change", run: "run_1", ts: 1, status: "completed", data: { tokens } };
  const w = t.writer("thr_tok", 8192);
  const size = w.measure(body);
  expect(size).toBeGreaterThan(8192);
  w.write(body);
  expect(t.open("thr_tok", 1).body).toMatchObject({ kind: "file_change", status: "completed", data: { omitted: "record_too_large", originalBytes: size } });
});

test("an oversize approval card is refused (cancelled, no bind), never previewed; authoritative kinds throw before seq moves", () => {
  const t = setup();
  const w = t.writer("thr_ap", 4096);
  w.write({
    item: "itm_ap", kind: "approval_request", run: "run_1", ts: 1, status: "waiting",
    data: { request: "apr_1", type: "file_change", runtimeGen: "gen_1", bind: "b".repeat(43), action: { changes: [{ path: "x", diff: "+".repeat(10_000) }] } },
  });
  const { body } = t.open("thr_ap", 1);
  expect(body.status).toBe("cancelled");
  expect(body.data).toEqual({ request: "apr_1", type: "file_change", runtimeGen: "gen_1", reason: "record_too_large", originalBytes: expect.any(Number) });

  expect(() => w.write({ item: "itm_thread", kind: "thread", ts: 1, status: "completed", data: { pad: "x".repeat(10_000) } })).toThrow(RecordTooLargeError);
  expect(w.headSeq).toBe(1);
  w.write(msg("after"));
  expect(w.headSeq).toBe(2);
  expect(t.store.lastEnvelope("thr_ap")!.seq).toBe(2);
});

test("real relay: an envelope of exactly MAX_ENVELOPE_BYTES is appended; one byte more is never sent and the relay would drop it", async () => {
  const t = setup();
  const relay = startRelay({ dbPath: join(t.dir, "relay.db"), devToken: "tok" });
  cleanup.unshift(() => relay.stop());
  // Find a thread id padding and text length whose seq-2 envelope is exactly the cap (base64url skips sizes).
  let found: { thread: string; n: number } | null = null;
  for (let pad = 0; pad < 4 && !found; pad++) {
    const thread = `thr_x${"p".repeat(pad)}`;
    const w = t.writer(thread);
    w.write({ item: "itm_thread", kind: "thread", ts: 1, status: "completed", data: {} });
    let lo = 1, hi = MAX_ENVELOPE_BYTES;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (w.measure(msg("a".repeat(mid))) < MAX_ENVELOPE_BYTES) lo = mid + 1; else hi = mid;
    }
    if (w.measure(msg("a".repeat(lo))) === MAX_ENVELOPE_BYTES) found = { thread, n: lo };
  }
  expect(found).not.toBeNull();
  const { thread, n } = found!;
  const w = t.writer(thread); // reopens at seq 1
  const exact = w.write(msg("a".repeat(n)));
  expect(envelopeBytes(exact)).toBe(MAX_ENVELOPE_BYTES);
  const over = w.write(msg("a".repeat(n + 2)));
  expect(envelopeBytes(over)).toBeLessThanOrEqual(MAX_ENVELOPE_BYTES);
  expect(t.open(thread, 3).body.data.truncated).toBeDefined();

  const ws = new WebSocket(`ws://127.0.0.1:${relay.port}/ws`);
  const got: Record<string, unknown>[] = [];
  let closed = 0;
  ws.onmessage = (e) => got.push(JSON.parse(String(e.data)));
  ws.onclose = (e) => { closed = e.code; };
  await new Promise((r) => (ws.onopen = r));
  ws.send(JSON.stringify({ v: 0, t: "hello", device: t.machine.device, token: "tok" }));
  for (const rec of t.store.envelopesAfter(thread, 0, 0, 10)) ws.send(rec.text);
  await until(() => got.filter((m) => m.t === "appended").length === 3, 5000, "appended");
  // The relay's limit is the same number: a raw message one byte larger closes the socket.
  ws.send(`${JSON.stringify(exact).slice(0, -1)} }`);
  await until(() => closed !== 0, 5000, "relay closes on MAX + 1");
  expect([1006, 1009]).toContain(closed); // Bun drops the connection on an oversized frame
  expect(got.filter((m) => m.t === "appended")).toHaveLength(3);
});

test("progress follows the confirmed run and the highest-priority unresolved blocker", () => {
  const t = setup();
  const thread = "thr_progress";
  const w = t.writer(thread);
  const run: RecordBody = { item: "run1", kind: "run", ts: 10, status: "running", data: { startedAt: 10 } };
  const turn = () => t.store.runItems(thread, run.item, "run_progress").find(body => body.data.type === "turn");
  w.write({ ...run, item: "unconfirmed", status: "failed", data: { startedAt: 9, endedAt: 9 } });
  w.write({ ...run, status: "pending" });
  expect(turn()).toBeUndefined();
  w.write(run);
  const first = turn()!;
  expect(first).toMatchObject({ ts: 10, status: "running", data: { type: "turn", startedAt: 10 } });
  expect(first).not.toHaveProperty("native");
  const blockers = [
    ["question", "question"], ["plan_review", "plan_review"], ["secret_request", "secret_request"], ["approval_request", "approval"],
  ] as const;
  for (const [kind, reason] of blockers) {
    w.write({ item: kind, run: run.item, kind, ts: 11, status: "waiting", data: {} });
    expect(turn()).toMatchObject({ item: first?.item, status: "waiting", data: { waitingFor: reason } });
  }
  w.write({ item: "stale", run: "unconfirmed", kind: "approval_request", ts: 12, status: "waiting", data: {} });
  for (const [index, [kind]] of [...blockers].reverse().entries()) {
    w.write({ item: kind, run: run.item, kind, ts: 13, status: "completed", data: {} });
    expect(turn()?.data.waitingFor).toBe(blockers[2 - index]?.[1]);
  }
  expect(turn()?.status).toBe("running");

  const waiting: RecordBody = { item: "oversize", run: run.item, kind: "approval_request", ts: 14, status: "waiting",
    data: { body: "x".repeat(10_000) } };
  const bounded = t.writer(thread, 1024);
  bounded.write(waiting);
  expect(t.store.item(thread, waiting.item)?.status).toBe("cancelled");
  expect(turn()?.status).toBe("running");
  const dead = bounded.write({ ...run, ts: 15, status: "failed", data: { startedAt: 10, endedAt: 15 } });
  expect(t.open(thread, dead.seq - 1).body).toEqual({ ...first, status: "failed", ts: 15, data: { type: "turn", startedAt: 10, endedAt: 15 } });
});

test("progress aliases persist and survive replay, enforce one shared cap, and interrupt orphans on recovery", () => {
  const t = setup();
  const thread = "thr_children";
  let w = t.writer(thread);
  const ctx = { session: "provider-session", generation: "generation", run: "run1" };
  const firstRun: RecordBody = { item: ctx.run, kind: "run", ts: 10, status: "running", data: { startedAt: 10 } };
  w.write(firstRun);
  const progress = () => t.store.runItems(thread, ctx.run, "run_progress");
  const child = () => progress().find(body => body.data.type === "subagent");
  w.progress!.observe({ ...ctx, type: "subagent", spawnId: "fixture-spawn-id", at: 11, status: "pending" });
  const id = child()!.item;
  w.write({ item: "subagent-card", kind: "subagent", ts: 11, status: "running", data: {} });
  w.progress!.observe({ ...ctx, type: "subagent", nativeId: "fixture-secret", spawnId: "fixture-spawn-id",
    at: 12, status: "running", childItem: "subagent-card" });
  w.progress!.observe({ ...ctx, type: "subagent", nativeId: "fixture-secret", at: 13, status: "completed" });
  const head = w.headSeq;
  w = t.writer(thread);
  w.progress!.observe({ ...ctx, run: "wrong-run", type: "subagent", nativeId: "fixture-secret", at: 16, status: "failed" });
  w.progress!.observe({ ...ctx, type: "subagent", nativeId: "different-child", spawnId: "fixture-spawn-id",
    at: 17, status: "running" });
  expect(w.headSeq).toBe(head);
  expect(child()).toMatchObject({ item: id, run: ctx.run, status: "completed",
    data: { type: "subagent", title: "Subagent", childItem: "subagent-card", spawnedAt: 11, startedAt: 12, endedAt: 13 } });
  expect(JSON.stringify(child())).not.toContain("fixture-secret");

  for (let i = 0; i < 64; i++) {
    w.progress!.observe({ ...ctx, type: "background", nativeId: `job:${i}`, at: 17,
      status: "running", name: "Background command" });
  }
  expect(progress()).toHaveLength(65); // one turn, one subagent, 63 background items
  w.progress!.observe({ ...ctx, type: "background", nativeId: "job:0", at: 18, status: "completed", name: "Background command" });
  expect(w.progress!.recover(20)).toBe(true);
  expect(w.progress!.recover(21)).toBe(false);
  expect(progress().filter(body => body.status === "interrupted")).toHaveLength(63);
  expect(progress().find(body => body.data.type === "background" && body.status === "completed")?.data.endedAt).toBe(18);
  const canonical = t.store.item(thread, ctx.run)!;
  expect(canonical).toMatchObject({ status: "interrupted", data: { startedAt: 10, endedAt: 20 } });
  expect(t.store.itemPosition(thread, canonical.item)?.seq).toBe(w.headSeq);
  expect(child()?.data.endedAt).toBe(13);
  expect(t.open(thread, w.headSeq - 1).body.status).toBe("interrupted");
});

test("progress drops optional fields to fit the wire budget and skips oversize without gaps", () => {
  const t = setup();
  const thread = "thr_bound";
  const w = t.writer(thread);
  const record: RecordBody = {
    item: "progress", kind: "run_progress", run: "run1", ts: 1, status: "running",
    data: { type: "subagent", title: "界".repeat(40), childItem: "copious".repeat(700), startedAt: 1 },
  };
  expect(w.measure(record)).toBeGreaterThan(4096);
  expect(w.writeProgress(record)).toBe(true);
  expect(t.open(thread, 1).body.data).toEqual({ type: "subagent", startedAt: 1 });
  expect(w.writeProgress({ ...record, run: "r".repeat(4096) })).toBe(false);
  expect(w.headSeq).toBe(1);
  expect(w.writeProgress({ ...record, data: { type: "subagent", prompt: "forbidden" } })).toBe(false);
  expect(w.headSeq).toBe(1);
});
