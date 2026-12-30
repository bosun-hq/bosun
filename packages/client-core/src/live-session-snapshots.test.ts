import { afterEach, describe, expect, test } from "bun:test";
import { b64u, type RecordBody } from "@bosun/protocol";
import { MemoryLocalStore, type WebLiveSession } from "./index.ts";
import { closeSessions, createAccountHarness, settle, until } from "./live-session-account.fixture.ts";
import { orderSnapshotItems } from "./snapshot-start.ts";

afterEach(closeSessions);

const id32 = "A".repeat(43);

type Harness = Awaited<ReturnType<typeof createAccountHarness>>;

/** A conversation with every kind of item, most of them written more than once. */
function talk(h: Harness, start = 1_700_000_000_000) {
  let ts = start;
  const add = (item: string, kind: string, status: RecordBody["status"], data: Record<string, unknown> = {}, run?: string) =>
    h.append({ item, kind, status, data, ts: (ts += 1000), ...(run ? { run } : {}) } as RecordBody);
  h.header({ createdAt: ts, home: "thr_home", continues: "thr_before", runtimeEpoch: 1 }, ts);
  add("workspace", "workspace", "completed", {
    id: h.thread, owner: h.machine.device, branch: `bosun/${h.thread}`, baseCommit: "a".repeat(40), pinned: false, state: "active", cleanAt: null, dirty: true,
  });
  add("u1", "user_message", "completed", { text: "first" });
  add("run1", "run", "running");
  add("a1", "assistant_message", "running", { text: "wor" }, "run1");
  add("u2", "user_message", "pending", { text: "sent later", queue: { position: 1 } });
  add("u3", "user_message", "pending", { text: "withdrawn", queue: { position: 2 } });
  add("u4", "user_message", "pending", { text: "still waiting", queue: { position: 3 } });
  add("think", "reasoning", "completed", { text: "hm", durationMs: 5 }, "run1");
  add("ok", "approval_request", "waiting", { type: "command", command: "make", request: "req_1", bind: "b" }, "run1");
  add("change", "file_change", "completed", { changes: [{ path: "/p/a.ts", kind: "add", diff: "+one\n" }] }, "run1");
  add("ok", "approval_request", "completed", { type: "command", command: "make", request: "req_1", bind: "b", resolution: { decision: "approve_once", at: ts, by: "dev_other" } }, "run1");
  add("task", "task", "running", { task: "task_1", title: "child", state: "running" }, "run1");
  add("project_context", "project_context", "completed", { rev: 1, goal: "old", rules: "", decisions: [] });
  add("project_context", "project_context", "completed", { rev: 2, goal: "new", rules: "none", decisions: [] });
  add("itm_brief", "thread_brief", "completed", { rev: 2, text: "do this", by: "agent" });
  add("itm_brief_before", "thread_brief", "completed", { rev: 1, text: "do that", by: "user" });
  add("itm_tkt_1", "project_ticket", "completed", { id: "tkt_1", rev: 1, title: "later", text: "", state: "open", by: "user", createdAt: 1 });
  add("result", "thread_result", "completed", { summary: "first result" }, "run1");
  add("a1", "assistant_message", "completed", { text: "work done" }, "run1");
  add("u3", "user_message", "cancelled", { text: "withdrawn", queue: { position: 2 } });
  add("run1", "run", "completed");
  add("ntc_switch", "notice", "completed", {
    code: "runtime_switched", runtimeEpoch: 1, from: { runtime: "codex", model: "gpt", effort: "max", mode: "auto_edit" },
    to: { runtime: "agy", model: "gemini", effort: null, mode: "auto_edit" },
  });
  add("u2", "user_message", "completed", { text: "sent later" }, "run2");
  add("run2", "run", "running");
  add("art_0123456789abcdef", "artifact", "completed", {
    artifact: "art_0123456789abcdef", version: 1, state: "active", title: "Report", artifactKind: "text", blob: id32, fileKey: id32, bytes: 1,
    sha256: id32, updatedAt: ts, replies: false,
  });
  add("task", "task", "completed", { task: "task_1", title: "child", state: "done", result: { summary: "good" } }, "run1");
  add("plan", "plan_review", "waiting", { request: "req_2", markdown: "1. a\n2. b", currentMode: "read_only" }, "run2");
  add("ask", "question", "waiting", { request: "req_3", questions: [{ id: "q", question: "Which?", options: [{ label: "x" }] }] }, "run2");
  add("secret", "secret_request", "completed", { request: "req_4", label: "TOKEN", bind: "b" }, "run2");
  add("a2", "assistant_message", "completed", { text: "again" }, "run2");
  add("result", "thread_result", "completed", { summary: "last result" }, "run2");
  add("run2", "run", "completed");
  add("run3", "run", "running");
  add("a3", "assistant_message", "running", { text: "cut o" }, "run3");
  add("run3", "run", "interrupted");
  add("itm_moved", "thread_moved", "completed", { to: "thr_AAAAAAAAAAAAAAAAAAAAAA", state: "moving" });
  h.header({ createdAt: ts, home: "thr_home", continues: "thr_before", runtimeEpoch: 1, title: "Named by the agent", mode: "full_access" }, ts);
}

const tail = (h: Harness, item = "tail") => h.append({ ...h.text(item, "after the snapshot"), ts: 1_700_000_900_000 });

/** What a device shows that read every record. */
async function fullRead(h: Harness, item = "tail") {
  h.needsEpoch = true;
  const session = await h.connect(h.laptop);
  await until(() => h.items(session).includes(item));
  await settle();
  h.needsEpoch = false;
  return view(h, session);
}

function view(h: Harness, session: WebLiveSession) {
  const shown = structuredClone(session.thread(h.thread)!);
  // A full read keeps the title that the thread had when the card was written.
  for (const item of shown.items) if (item.kind === "subtask") item.parentThreadTitle = "";
  shown.summary.archived ??= false;
  return shown;
}

const subs = (h: Harness, from = h.phone) =>
  h.received.filter(({ from: device, msg }) => device === from.device && msg.t === "sub").map(({ msg }) => msg.epoch);

describe("a new device starts at the snapshot", () => {
  for (const place of ["in the record", "in blob parts"] as const) {
    test(`it shows what a full read shows, with the state ${place}`, async () => {
      const h = await createAccountHarness();
      talk(h);
      h.meta("title", "Named by a person");
      h.meta("pinned", true);
      const { state } = await h.snapshot(place === "in blob parts" ? { maxEnvelopeBytes: 2500 } : {});
      expect(Object.keys(state as object)).toContain(place === "in blob parts" ? "parts" : "inline");
      tail(h);
      const full = await fullRead(h);
      expect(full.items.map(item => item.id)).toEqual([
        "u1", "a1", "think", "ok", "change", "task_1", "ntc_switch", "u2", "art_0123456789abcdef", "plan", "ask", "secret", "a2", "result", "a3", "tail",
      ]);
      expect(full.queued.map(message => message.id)).toEqual(["u4"]);
      expect(full.summary).toMatchObject({ title: "Named by a person", pinned: true, homeThreadId: "thr_home", projectContext: { goal: "new" } });
      expect(full.summary).toMatchObject({ brief: { text: "do this" }, briefBefore: { text: "do that" }, tickets: [{ id: "tkt_1" }] });

      h.delivered.length = 0;
      const store = new MemoryLocalStore();
      const session = await h.connect(h.phone, store);
      await until(() => h.items(session).includes("tail"));
      await settle();
      expect(h.delivered).toEqual([{ epoch: 1, seq: 1 }, { epoch: 1, seq: 2 }]);
      expect(view(h, session)).toEqual(full);

      // It goes on from there, also after a restart.
      session.close();
      h.append(h.text("later", "written meanwhile"));
      h.delivered.length = 0;
      const again = await h.connect(h.phone, store);
      await until(() => h.items(again).includes("later"));
      await settle();
      expect(h.delivered).toEqual([{ epoch: 1, seq: 3 }]);
      expect(view(h, again)).toEqual(await fullRead(h, "later"));
    });
  }

  test("what arrives while the parts are read comes after them", async () => {
    const h = await createAccountHarness();
    talk(h);
    await h.snapshot({ maxEnvelopeBytes: 2500 });
    const session = await h.connect(h.phone);
    await until(() => subs(h).length > 0);
    h.publish({ ...h.text("a1", "a newer version") });
    h.publish(h.text("tail", "live"));
    h.meta("archived", true);
    await until(() => h.items(session).includes("tail") && session.thread(h.thread)?.summary.archived === true);
    expect(h.md(session, "a1")).toBe("a newer version");
    expect(h.items(session).slice(0, 2)).toEqual(["u1", "a1"]);
    expect(subs(h)).toEqual([undefined]);
  });

  test("a queued message that is sent later moves to where it was sent", async () => {
    const h = await createAccountHarness();
    talk(h);
    await h.snapshot();
    const session = await h.connect(h.phone);
    await until(() => session.thread(h.thread) !== undefined);
    tail(h);
    h.publish({ item: "u4", kind: "user_message", data: { text: "still waiting" } });
    await until(() => h.items(session).includes("u4"));
    expect(h.items(session).slice(-2)).toEqual(["tail", "u4"]);
    expect(session.thread(h.thread)!.queued).toEqual([]);
  });

  test("messages read on another device are read here", async () => {
    const h = await createAccountHarness();
    talk(h);
    h.meta("readUpTo", { epoch: 0, seq: 34 });
    await h.snapshot();
    const read = await h.connect(h.phone);
    await until(() => read.thread(h.thread) !== undefined);
    await settle();
    expect(read.thread(h.thread)!.summary.unread).toBe(0);
    h.publish(h.text("new", "news"));
    await until(() => read.thread(h.thread)!.summary.unread === 1);
  });
});

describe("without a usable snapshot", () => {
  test("a wrong or missing part, or wrong content, leads back to the full history", async () => {
    const cases: Parameters<Harness["snapshot"]>[0][] = [
      { tamper: data => { data.items = 1; } },
      { tamper: data => { data.state = { carry: true }; data.meta = { inline: [] }; } },
      { maxEnvelopeBytes: 2500 },
      { maxEnvelopeBytes: 2500 },
    ];
    for (const [i, options] of cases.entries()) {
      const h = await createAccountHarness();
      talk(h);
      await h.snapshot(options);
      if (i === 2) h.blobs.clear();
      if (i === 3) for (const bytes of h.blobs.values()) bytes[bytes.length - 1]! ^= 1;
      tail(h);
      const session = await h.connect(h.phone);
      await until(() => h.items(session).includes("tail"));
      await settle();
      expect(subs(h)).toEqual([undefined, 0]);
      expect(view(h, session)).toEqual(await fullRead(h));
    }
  });

  test("the snapshot before it is used if the latest one fails", async () => {
    const h = await createAccountHarness();
    talk(h);
    await h.snapshot();
    h.append(h.text("between", "in epoch 1"));
    await h.snapshot({ tamper: data => { data.items = 1; } });
    tail(h);
    const session = await h.connect(h.phone);
    await until(() => h.items(session).includes("tail"));
    await settle();
    expect(subs(h)).toEqual([undefined, 1]);
    expect(h.delivered.every(({ epoch }) => epoch > 0)).toBe(true);
    expect(view(h, session)).toEqual(await fullRead(h));
  });
});

test("a device that has a position reads on from it", async () => {
  const h = await createAccountHarness();
  talk(h);
  const store = new MemoryLocalStore();
  const before = await h.connect(h.phone, store);
  await until(() => before.thread(h.thread)?.summary.title === "Named by the agent");
  before.close();
  h.append(h.text("missed", "before the snapshot"));
  await h.snapshot();
  tail(h);
  h.received.length = 0;
  h.delivered.length = 0;
  const after = await h.connect(h.phone, store);
  await until(() => h.items(after).includes("tail"));
  expect(subs(h)).toEqual([0]);
  expect(h.delivered[0]!.epoch).toBe(0);
  expect(h.items(after).slice(-2)).toEqual(["missed", "tail"]);
});

test("reading everything again after a snapshot start keeps the messages at their place", async () => {
  const h = await createAccountHarness();
  talk(h);
  await h.snapshot();
  const store = new MemoryLocalStore();
  const before = await h.connect(h.phone, store);
  await until(() => before.thread(h.thread) !== undefined);
  await settle();
  before.close();
  await store.applyProjection({ cursors: [{ threadId: h.thread, epoch: 1, seq: 1, headHash: b64u(new Uint8Array(32)), contiguous: true }] });
  tail(h);
  for (const restart of [false, true]) {
    const session = await h.connect(h.phone, store);
    await until(() => h.items(session).includes("tail"));
    await settle();
    // Only the first record of a queued message is known then.
    expect(h.items(session).slice(0, 7), restart ? "after a restart" : "").toEqual(["u1", "a1", "u2", "think", "ok", "change", "task_1"]);
    expect(h.items(session)).toHaveLength(16);
    session.close();
  }
});

test("the thread of a removed machine starts at the snapshot before its cutoff", async () => {
  for (const usable of [true, false]) {
    const h = await createAccountHarness();
    talk(h);
    await h.snapshot(usable ? {} : { tamper: data => { data.items = 1; } });
    tail(h);
    h.removeMachine();
    h.append(h.text("forged", "written after the removal"));
    const session = await h.connect(h.phone);
    await until(() => h.items(session).includes("tail"));
    expect(h.items(session)).toHaveLength(16);
    expect(h.items(session)).not.toContain("forged");
    expect(subs(h)).toEqual(usable ? [1] : [1, 0]);
    expect(session.thread(h.thread)!.summary).toMatchObject({ waiting: [], running: false, location: { machineRemoved: true } });
  }
});

test("a snapshot under a key that arrives later is read once the key is here", async () => {
  const h = await createAccountHarness();
  talk(h);
  h.rotate();
  tail(h);
  await h.snapshot();
  h.forgetFirstKey();
  const session = await h.connect(h.phone);
  await until(() => h.items(session).includes("tail"));
  expect(h.items(session)).toHaveLength(16);
  expect(subs(h)).toEqual([undefined]);
});

test("messages that were not queued keep their place", () => {
  const item = (id: string, kind: string, ts: number, status = "completed") => ({ item: id, kind, ts, status, data: {} }) as RecordBody;
  const order = (items: RecordBody[]) => orderSnapshotItems(items).map(body => body.item);
  // The reply that a message steered was still being written, so it ended later.
  expect(order([item("a", "assistant_message", 9), item("u", "user_message", 5), item("b", "command", 7)])).toEqual(["a", "u", "b"]);
  // Two queued messages, sent one after the other.
  expect(order([
    item("u1", "user_message", 4), item("u2", "user_message", 6), item("a", "command", 3), item("b", "command", 5), item("c", "command", 7),
  ])).toEqual(["a", "u1", "b", "u2", "c"]);
});
