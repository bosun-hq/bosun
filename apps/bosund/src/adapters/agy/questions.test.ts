// Antigravity's questions through the generic adapter and the hermetic fixture (protocol §10.5, Questions). The shipping
// version list is empty, so a relayed case runs a dialect that lists the fixture's version.
import { afterEach, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApprovalPolicyRule } from "../../approval-policy.ts";
import { openManagedAcpAdapter } from "../managed-acp/adapter.ts";
import type { ManagedAcpDialect } from "../managed-acp/dialect.ts";
import { ManagedAcpState } from "../managed-acp/state.ts";
import type { QuestionAnswer, RecordBody, RuntimeAdapter, StartRunInput } from "../types.ts";
import { AGY_DIALECT } from "./dialect.ts";
import {
  ABC, asked, END, fields, form, listedDialect, LISTED, multi, questionCall, reply, script, send, single, update,
} from "./questions.fixture.ts";
import { AGY_QUESTIONS } from "./questions.ts";
import type { GrantedEdit } from "./shapes.ts";
import { AGY_FOLLOW_UPS_VERIFIED, AGY_QUESTION_VERSIONS } from "./versions.ts";

type Json = Record<string, any>;

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

const timing = { openMs: 10_000, modeConfirmMs: 300, safeStopMs: 1_000, receiptMs: 2_000, termAfterMs: 500, killAfterMs: 500 };

interface Options {
  dialect?: ManagedAcpDialect<GrantedEdit>;
  /** The operator's `agyQuestions`. */
  setting?: unknown;
  /** What `agy --version` printed; null leaves it out. */
  discovered?: string | null;
  /** What `initialize` reports. */
  reported?: string;
  rules?: () => ApprovalPolicyRule[];
  failRecords?: () => boolean;
}

async function peer(options: Options = {}) {
  const cwd = realpathSync(await mkdtemp(join(tmpdir(), "bosun-agy-questions-")));
  cleanup.push(() => rm(cwd, { recursive: true, force: true }));
  const received = join(cwd, ".received.jsonl");
  const binary = join(cwd, "fake-agy.ts");
  const fixture = { received, argv: true, ...(options.reported && { version: options.reported }) };
  await writeFile(binary, `#!${process.execPath}\nObject.assign(globalThis, { agyFixture: ${JSON.stringify(fixture)} });\nawait import(${JSON.stringify(join(import.meta.dir, "fixture.ts"))});\n`);
  await chmod(binary, 0o700);
  const dialect = options.dialect ?? listedDialect();
  const state = new ManagedAcpState(dialect, { cacheDirectory: null, ...("setting" in options && { questions: options.setting }) });
  const records: RecordBody[] = [];
  const logs: string[] = [];
  let ids = 0;
  const adapter = await openManagedAcpAdapter(dialect, {
    thread: "thread", cwd, runtimeGen: "generation", binary, env: process.env, state, timing,
    ...(options.discovered !== null && { discoveredVersion: options.discovered ?? LISTED }),
    ...(options.rules && { approvalRules: options.rules }),
    sink: {
      record: record => {
        if (options.failRecords?.()) throw new Error("store is unavailable");
        records.push(record);
      },
      frame: () => {},
    },
    log: line => logs.push(line),
    newId: prefix => `${prefix}_${++ids}`,
  }) as RuntimeAdapter & { rulesChanged(): void };
  cleanup.push(() => adapter.close());
  const lines = async () => (await readFile(received, "utf8").catch(() => "")).split("\n").filter(Boolean).map(line => JSON.parse(line) as Json);

  const cards = () => {
    const latest = new Map<string, RecordBody>();
    for (const record of records) if (record.kind === "question") latest.set(record.item, record);
    return [...latest.values()];
  };
  const waiting = () => cards().filter(card => card.status === "waiting");
  const answer = (card: RecordBody, picks: Record<string, string[]> = { q1: ["B"] }, extra: Json = {}) => adapter.answer({
    item: card.item, request: String(card.data.request), bind: String(card.data.bind), origin: "user", by: "device",
    answer: Object.fromEntries(Object.entries(picks).map(([id, selected]): [string, QuestionAnswer] => [id, { selected, other: null, note: null }])),
    ...extra,
  });
  const until = async (condition: () => boolean | Promise<boolean>, what: string) => {
    for (let i = 0; i < 500; i++) {
      if (await condition()) return;
      await Bun.sleep(10);
    }
    throw new Error(`Timed out waiting for ${what}`);
  };
  /** A file a script waits for (`waitFile`): `open` lets it go on, once the test has seen what must come first. */
  const gate = { waitFile: join(cwd, ".gate") };
  return {
    adapter, state, records, logs, lines, cards, waiting, answer, until, gate,
    open: () => writeFile(gate.waitFile, ""),
    notices: () => records.filter(record => record.kind === "notice" && record.data.level === "warning").map(record => String(record.data.code)),
    rows: () => records.filter(record => record.kind === "tool_call"),
    followUps: () => cards().filter(card => card.data.delivery === "follow_up"),
    /** The lines Bosun wrote to the process: a request's method, or the reply it sent to one of the process's requests. */
    sent: async () => (await lines()).map(line => line.method ?? { id: line.id, ...(line.result ?? { error: line.error.code }) }),
    async turn(steps: object[], between?: () => Promise<void>, extra: Partial<StartRunInput> = {}) {
      const run = await adapter.startRun({
        run: "run", trigger: "user", delivery: "new", message: { item: "user", text: script(...steps), origin: "user", from: "device" }, ...extra,
      });
      if (!run.ok) throw new Error(run.code);
      await between?.();
      const outcome = await run.done;
      // Every reply the script waited for was the one it expected.
      expect((await lines()).filter(line => line.fixtureMismatch)).toEqual([]);
      return outcome;
    },
    async card(count = 1) {
      for (let i = 0; i < 500; i++) {
        if (waiting().length >= count) return waiting()[count - 1]!;
        await Bun.sleep(10);
      }
      throw new Error("Timed out waiting for a question card");
    },
  };
}

const CALL = questionCall("c1");
const done = update("c1", "tool_call_update", { status: "completed" });
const notRelayed = send({ id: "probe", method: "elicitation/create", params: { sessionId: "$S", toolCallId: "c1", mode: "form" } });

// ── the switch and the advertisement (§4.1) ──────────────────────────────────

test("no release relays any version yet, and no follow-up is written before the kit showed one is safe", () => {
  expect(AGY_QUESTION_VERSIONS).toEqual([]);
  expect(AGY_FOLLOW_UPS_VERIFIED).toBe(false);
  expect(AGY_QUESTIONS.versions).toBe(AGY_QUESTION_VERSIONS);
  expect(AGY_QUESTIONS.switchKey).toBe("agyQuestions");
  expect(AGY_DIALECT.questions).toBe(AGY_QUESTIONS);
});

const capabilities = async (p: Awaited<ReturnType<typeof peer>>) =>
  (await p.lines()).filter(line => line.method === "initialize").map(line => line.params.clientCapabilities);
const FORM = { elicitation: { form: {} } };

test("form elicitation is advertised only for a listed printed version with the switch on, and relayed only when reported too", async () => {
  const cases: [string, Options, object[], boolean][] = [
    ["listed", {}, [FORM], true],
    ["switch true", { setting: true }, [FORM], true],
    ["switch off", { setting: false }, [{}], false],
    ["switch unreadable", { setting: "no" }, [{}], false],
    ["shipping list", { dialect: AGY_DIALECT }, [{}], false],
    ["printed unlisted", { discovered: "1.5.26" }, [{}], false],
    ["nothing printed", { discovered: null }, [{}], false],
    ["reported unlisted", { reported: "1.5.26" }, [FORM, {}], false],
  ];
  for (const [what, options, advertised, relayed] of cases) {
    const p = await peer(options);
    expect([what, await capabilities(p)]).toEqual([what, advertised]);
    await p.turn([questionCall("c1"), form("e1", "c1"), ...(relayed ? [reply("e1", { action: "accept" })] : [reply("e1", { code: -32601 })]), done, END],
      relayed ? async () => { expect(await p.answer(await p.card())).toEqual({ ok: true }); } : undefined);
    expect([what, p.cards().filter(card => card.data.declinable).length]).toEqual([what, relayed ? 1 : 0]);
  }
});

test("a version advertised form but not reported listed is closed before any session call and opened once more", async () => {
  const p = await peer({ reported: "1.5.26" });
  expect((await p.lines()).map(line => line.method).slice(0, 3)).toEqual(["initialize", "initialize", "session/new"]);
  expect(p.adapter.isClosed).toBe(false);
  expect((await p.turn([END])).status).toBe("completed");
});

// ── the card and its answer (§4.3, §4.5) ─────────────────────────────────────

test("a form that names the run's question call becomes one card, and the signed answer is sent as accept", async () => {
  const p = await peer();
  const result = await p.turn([
    CALL, update("c1", "tool_call_update", { status: "pending" }), form("e1", "c1"),
    reply("e1", { action: "accept", content: { q1: "2" } }), update("c1", "tool_call_update", { status: "in_progress" }), done, END,
  ], async () => {
    const card = await p.card();
    expect(card).toMatchObject({ run: "run", native: { item: "c1", requestId: "e1" }, data: { declinable: true, questions: [
      { id: "q1", header: "", prompt: "Which option do you prefer?", multiSelect: false, allowOther: true,
        options: [{ label: "A" }, { label: "B" }, { label: "C" }] },
    ] } });
    expect(await p.answer(card)).toEqual({ ok: true });
  });
  expect(result.status).toBe("completed");
  expect(p.cards().map(card => card.status)).toEqual(["completed"]);
  // The card stands for the call: no tool row, no follow-up, no notice, and never an approval.
  expect(p.rows()).toEqual([]);
  expect(p.notices()).toEqual([]);
  expect(p.records.some(record => record.kind === "approval_request")).toBe(false);
});

test("several forms, a multi choice, other text and a decline; a sub-agent's question arrives on the same session", async () => {
  const p = await peer();
  const colours = fields(multi("Which colours?", ["Red", "Green", "Blue"]));
  await p.turn([
    update("s1", "tool_call", { name: "invoke_subagent", kind: "other", status: "in_progress", rawInput: { Prompt: "p" } }),
    update("s1", "tool_call_update", { status: "completed" }),
    questionCall("c1", [asked("Which colours?", ["Red", "Green", "Blue"], true)], { status: "pending" }),
    form("e1", "c1", colours), reply("e1", { action: "accept", content: { q1: ["1", "3"], q1_other: "Teal" } }),
    questionCall("c2"), form("e2", "c2"), reply("e2", { action: "decline" }), END,
  ], async () => {
    expect(await p.answer(await p.card(), {}, { answer: { q1: { selected: ["Blue", "Red"], other: "Teal", note: null } } })).toEqual({ ok: true });
    expect(await p.answer(await p.card(), {}, { decline: true })).toEqual({ ok: true });
  });
  expect(p.cards().map(card => card.status)).toEqual(["completed", "declined"]);
  expect(p.notices()).toEqual([]);
});

test("only the signed answer for that card, in this process generation, is sent: the first one wins", async () => {
  const p = await peer();
  const stale = { ok: false, code: "stale_question" } as const;
  await p.turn([CALL, form("e1", "c1"), reply("e1", { action: "accept" }), done, END], async () => {
    const card = await p.card();
    expect(await p.answer(card, { q1: ["B"] }, { bind: "forged" })).toEqual(stale);
    expect(await p.answer(card, { q1: ["B"] }, { request: "qst_none" })).toEqual(stale);
    expect(await p.answer(card, { q1: ["B"] }, { item: "itm_other" })).toEqual(stale);
    expect(await p.answer(card, { q1: ["nope"] })).toMatchObject({ code: "invalid_answer" });
    const [first, second] = await Promise.all([p.answer(card), p.answer(card, { q1: ["C"] })]);
    expect([first, second]).toEqual([{ ok: true }, stale]);
  });
  expect(await p.answer(p.cards()[0]!)).toEqual(stale);
});

// ── forms that open nothing (§4.4) ───────────────────────────────────────────

test("E1 and E3: another session's form and a URL are cancelled, and no URL is shown", async () => {
  const p = await peer();
  await p.turn([
    CALL, form("e1", "c1", ABC, { sessionId: "other" }), reply("e1", { action: "cancel" }),
    send({ id: "e2", method: "elicitation/create", params: { sessionId: "$S", toolCallId: "c1", mode: "url", url: "https://example.invalid/x", message: "Sign in" } }),
    reply("e2", { action: "cancel" }), END,
  ]);
  expect(p.notices()).toEqual(["agy_question_unavailable"]);
  expect(p.cards().filter(card => card.status === "waiting")).toEqual([]);
  expect(JSON.stringify(p.records.filter(record => record.kind !== "user_message"))).not.toContain("example.invalid");
});

test("E2: a form after an interrupt is cancelled", async () => {
  const p = await peer();
  await p.turn([CALL, { waitCancel: true }, form("e1", "c1"), reply("e1", { action: "cancel" }), { end: { stopReason: "cancelled" } }], async () => {
    await Bun.sleep(200);
    expect(await p.adapter.interrupt({ run: "run" })).toEqual({ ok: true });
  });
  expect(p.cards()).toEqual([]);
  expect(p.notices()).toContain("agy_question_unavailable");
});

test("a form read in the same chunk as the turn's result opens no card and is cancelled", async () => {
  const p = await peer();
  // The run ends before the reply can be awaited inside the script, so the reply is read from what the process received.
  const result = await p.turn([CALL, { together: [{ end: { stopReason: "end_turn" } }, form("e1", "c1")] }, reply("e1", { action: "cancel" })]);
  expect(result.status).toBe("completed");
  await p.until(async () => (await p.sent()).some(line => line.id === "e1"), "the reply");
  expect((await p.sent()).find(line => line.id === "e1")).toEqual({ id: "e1", action: "cancel" });
  expect(p.cards()).toEqual([]);
});

test("E5a: a form must name a question call first reported in this run, not ended, with no earlier form", async () => {
  const p = await peer();
  // A previous run's question call.
  await p.turn([questionCall("old"), END]);
  await p.turn([
    update("t1", "tool_call", { name: "run_command", kind: "execute", status: "pending", rawInput: { CommandLine: "ls" } }),
    form("a", undefined), reply("a", { action: "cancel" }),
    form("b", "t1"), reply("b", { action: "cancel" }),
    update("old", "tool_call_update", { status: "in_progress" }),
    form("c", "old"), reply("c", { action: "cancel" }),
    questionCall("c1"), update("c1", "tool_call_update", { status: "completed" }),
    form("d", "c1"), reply("d", { action: "cancel" }),
    questionCall("c2"), form("e", "c2"), form("f", "c2"), reply("f", { action: "cancel" }), reply("e", { action: "accept" }), END,
  ], async () => {
    const card = await p.card();
    // The repeat is refused and the first card stands.
    await Bun.sleep(200);
    expect(p.waiting()).toEqual([card]);
    expect(await p.answer(card)).toEqual({ ok: true });
  });
  expect(p.cards().filter(card => card.data.declinable)).toHaveLength(1);
});

test("E5b, E5c and E5d: outside the grammar, five questions and a fifth open card are cancelled", async () => {
  const p = await peer();
  const five = fields(...[1, 2, 3, 4, 5].map(n => single(`Question ${n}`, ["a", "b"])));
  const calls = [1, 2, 3, 4, 5].flatMap(n => [questionCall(`c${n}`), form(`e${n}`, `c${n}`)]);
  await p.turn([
    questionCall("n1"), form("x", "n1", { q1: { type: "number", title: "How many?" }, q1_other: { type: "string" } }), reply("x", { action: "cancel" }),
    questionCall("n2"), form("y", "n2", five), reply("y", { action: "cancel" }),
    ...calls, reply("e5", { action: "cancel" }), p.gate, END,
  ], async () => {
    await p.card(4);
    expect(p.waiting()).toHaveLength(4);
    await p.open();
  });
  // The turn's result closes the four open cards, each answered `cancel`.
  expect(p.cards().filter(card => card.data.declinable).map(card => [card.status, card.data.reason]))
    .toEqual(Array(4).fill(["cancelled", "skipped"]));
});

// ── secrets (§4.8) ───────────────────────────────────────────────────────────

const SECRET = "Please provide your API key";

test("E4: a secret form is cancelled, nothing of the call is written, and one notice says so", async () => {
  const p = await peer({ dialect: listedDialect({ followUps: true }) });
  await p.turn([
    questionCall("c1"), form("e1", "c1", fields(single(SECRET, ["Environment variable", "Later"]))), reply("e1", { action: "cancel" }),
    form("e2", "c1"), reply("e2", { action: "cancel" }), done, END,
  ]);
  expect(p.notices()).toEqual(["agy_secret_unsupported"]);
  expect(p.records.filter(record => record.kind === "question" || record.kind === "tool_call")).toEqual([]);
});

test("a call whose own strings are secret is refused whatever its form says, and whatever its shape", async () => {
  const shapes: [string, object][] = [
    ["captured", questionCall("c1", [asked(SECRET, ["a"])])],
    ["nine questions", questionCall("c1", Array.from({ length: 9 }, () => asked(SECRET, ["a"])))],
    ["an extra key", questionCall("c1", [asked("Which?", ["a"])], { rawInput: { questions: [], password: "x" }, args: undefined })],
    ["forbidden characters", questionCall("c1", [asked(`${SECRET}‮`, ["a"])])],
    ["over cap", questionCall("c1", [asked(`${SECRET} ${"x".repeat(2000)}`, ["a"])])],
    ["in the title", questionCall("c1", [asked("Which?", ["a"])], { title: "Your password" })],
  ];
  for (const [what, call] of shapes) {
    for (const relayed of [true, false]) {
      const p = await peer({ dialect: listedDialect({ followUps: true }), ...(!relayed && { setting: false }) });
      await p.turn([call, ...(relayed ? [form("e1", "c1"), reply("e1", { action: "cancel" })] : []), END]);
      expect([what, relayed, p.notices()]).toEqual([what, relayed, ["agy_secret_unsupported"]]);
      expect([what, relayed, p.records.filter(record => record.kind === "question" || record.kind === "tool_call")]).toEqual([what, relayed, []]);
      // Logs hold names only.
      expect(p.logs.join("\n")).not.toContain("API key");
      expect(JSON.stringify(p.records.filter(record => record.kind === "notice"))).not.toContain("API key");
    }
  }
});

// ── permission requests for the question tool, and metadata (§4.4) ───────────

const ONE_TIME = [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }];
const permission = (id: string, toolCallId: string, options: object[] = ONE_TIME, params: object = {}) =>
  send({ id, method: "session/request_permission", params: { sessionId: "$S", toolCall: { toolCallId }, options, ...params } });
const command = (toolCallId: string) =>
  update(toolCallId, "tool_call", { name: "run_command", kind: "execute", status: "pending", rawInput: { CommandLine: "touch x" } });
const approvals = (records: RecordBody[]) => records.filter(record => record.kind === "approval_request");

test("P1: the question tool never gets an approval card, relayed or not, and a reported completion fails closed", async () => {
  for (const setting of [true, false]) {
    const p = await peer({ setting });
    await p.turn([CALL, permission("p1", "c1"), reply("p1", { outcome: "cancelled" }), END]);
    expect(approvals(p.records)).toEqual([]);
    // One notice for the call: the refusal's, not a second for the row.
    expect(p.notices()).toEqual(["agy_question_unavailable"]);
    expect(p.rows().map(row => [row.status, row.data.input])).toEqual([["cancelled", { withheld: "question not shown" }]]);
    expect(p.state.versionGate(LISTED)).toBeUndefined();
  }
  const p = await peer();
  await p.turn([CALL, permission("p1", "c1"), reply("p1", { outcome: "cancelled" }), done, { waitCancel: true }, { end: { stopReason: "cancelled" } }]);
  expect(p.state.versionGate(LISTED)?.state).toBe("quarantined");
});

test("P2: a request with metadata gets no card; any other tool name still gets the generic card", async () => {
  const p = await peer();
  const warned = [{ ...ONE_TIME[0]!, _meta: { warning: "w" } }, ONE_TIME[1]!];
  await p.turn([
    command("t1"), permission("p1", "t1", warned), reply("p1", { outcome: "cancelled" }),
    command("t2"), permission("p2", "t2", ONE_TIME, { _meta: null }), reply("p2", { outcome: "cancelled" }),
    update("q1", "tool_call", { name: "ask_user", kind: "other", status: "pending", rawInput: { question: "Which file?" } }),
    permission("p3", "q1"), reply("p3", { optionId: "deny" }), END,
  ], async () => {
    for (let i = 0; i < 500 && approvals(p.records).length === 0; i++) await Bun.sleep(10);
    const card = approvals(p.records)[0]!;
    expect(card.native).toMatchObject({ item: "q1" });
    expect(await p.adapter.resolveApproval({ request: String(card.data.request), bind: String(card.data.bind), decision: "decline",
      scope: "once", by: "device" })).toEqual({ ok: true });
  });
  expect(approvals(p.records).map(record => record.native!.item)).toEqual(["q1", "q1"]);
  expect(p.notices()).toEqual(["agy_permission_unavailable", "agy_permission_unavailable"]);
});

test("a duplicate carrying metadata of a granted call leaves the grant as it was", async () => {
  const p = await peer();
  const warned = [{ ...ONE_TIME[0]!, _meta: {} }, ONE_TIME[1]!];
  const result = await p.turn([
    command("t1"), permission("p1", "t1"), reply("p1", { optionId: "allow" }),
    permission("p2", "t1", warned), reply("p2", { outcome: "cancelled" }),
    update("t1", "tool_call_update", { status: "completed", rawOutput: "" }), END,
  ], async () => {
    for (let i = 0; i < 500 && approvals(p.records).length === 0; i++) await Bun.sleep(10);
    const card = approvals(p.records)[0]!;
    await p.adapter.resolveApproval({ request: String(card.data.request), bind: String(card.data.bind), decision: "approve_once",
      scope: "once", by: "device" });
  });
  expect(result.status).toBe("completed");
  expect(p.notices()).toEqual(["agy_permission_unavailable"]);
  expect(p.state.versionGate(LISTED)).toBeUndefined();
});

// ── the presentation gate and follow-ups (§4.2, §4.7) ────────────────────────

test("a question call writes nothing while its run goes on; unrelayed, it ends as a row without its input", async () => {
  const p = await peer({ setting: false });
  await p.turn([CALL, update("c1", "tool_call_update", { status: "pending" }), p.gate, END], async () => {
    // The run was confirmed by the call's first report.
    expect(p.records.filter(record => record.kind !== "user_message" && record.kind !== "run")).toEqual([]);
    await p.open();
  });
  expect(p.rows()).toMatchObject([{ status: "cancelled", native: { item: "c1" },
    data: { server: "agy", name: "ask_question", input: { withheld: "question not shown" }, output: null } }]);
  expect(p.notices()).toEqual(["agy_question_unavailable"]);
  expect(JSON.stringify(p.records.filter(record => record.kind !== "user_message"))).not.toContain("Which option");
  // Its later reports go nowhere.
  await p.turn([done, END]);
  expect(p.rows()).toHaveLength(1);
});

test("once the kit showed it safe, an unrelayed question ends as one follow-up per question, after the run", async () => {
  const p = await peer({ dialect: listedDialect({ followUps: true }), setting: false });
  await p.turn([questionCall("c1", [asked("Which one?", ["A", "B"]), asked("Which checks?", ["unit"], true)]), END]);
  expect(p.followUps().map(card => card.status)).toEqual(["completed", "completed"]);
  expect(p.followUps()[1]!.data).toEqual({
    request: expect.stringMatching(/^qft_[A-Za-z0-9_-]{26}_1$/), answer: null, delivery: "follow_up", runtimeGen: "generation",
    questions: [{ id: "q1", header: "", prompt: "Which checks?", multiSelect: true, allowOther: true, options: [{ label: "unit" }] }],
  });
  expect(p.records.findIndex(record => record.kind === "run" && record.status === "completed"))
    .toBeLessThan(p.records.findIndex(record => record.kind === "question"));
  expect(p.rows()).toEqual([]);
  expect(p.notices()).toEqual([]);
  expect(await p.answer(p.followUps()[0]!)).toEqual({ ok: false, code: "stale_question" });
});

test("relayed, a follow-up follows only no form at all or one refused for its question count", async () => {
  const five = fields(...[1, 2, 3, 4, 5].map(n => single(`Question ${n}`, ["a", "b"])));
  const cases: [string, object[], "follow_up" | "row"][] = [
    ["no form", [], "follow_up"],
    ["five questions", [form("e1", "c1", five)], "follow_up"],
    ["five questions, then another form", [form("e1", "c1", five), form("e2", "c1")], "row"],
    ["outside the grammar", [form("e1", "c1", { q1: { type: "number", title: "n" } })], "row"],
    ["a URL", [form("e1", "c1", ABC, { mode: "url" })], "row"],
    ["another session", [form("e1", "c1", ABC, { sessionId: "other" })], "row"],
  ];
  for (const [what, forms, expected] of cases) {
    const p = await peer({ dialect: listedDialect({ followUps: true }) });
    await p.turn([CALL, ...forms, END]);
    expect([what, p.followUps().length, p.rows().length]).toEqual([what, expected === "follow_up" ? 1 : 0, expected === "row" ? 1 : 0]);
  }
});

test("no follow-up where no next message can run, and none for a call outside the captured shape", async () => {
  let ruled = false;
  const p = await peer({ dialect: listedDialect({ followUps: true }), setting: false,
    rules: () => ruled ? [{ id: "r", effect: "deny" } as ApprovalPolicyRule] : [] });
  await p.turn([CALL, { waitCancel: true }, { end: { stopReason: "cancelled" } }], async () => {
    await Bun.sleep(200);
    ruled = true;
    p.adapter.rulesChanged();
  });
  expect(p.followUps()).toEqual([]);
  expect(p.rows()).toHaveLength(1);

  for (const call of [
    questionCall("c1", Array.from({ length: 9 }, () => asked("Which?", ["a"]))),
    questionCall("c1", [asked("Which?", ["a"])], { args: { questions: [] } }),
    questionCall("c1", [asked("Which?", ["a"])], { kind: "execute" }),
    questionCall("c1", [asked("Which\u0007?", ["a"])]),
    questionCall("c1", [asked("Which?", ["x".repeat(513)])]),
  ]) {
    const q = await peer({ dialect: listedDialect({ followUps: true }), setting: false });
    await q.turn([call, done, END]);
    expect(q.rows().map(row => [row.status, row.data.input])).toEqual([["completed", { withheld: "question not shown" }]]);
    expect(q.followUps()).toEqual([]);
    expect(q.records.some(record => record.kind === "command")).toBe(false);
  }
});

// ── lifecycle (§4.6) ─────────────────────────────────────────────────────────

test("an interrupt sends session/cancel, then cancels each form, then each permission", async () => {
  const p = await peer();
  const result = await p.turn([
    CALL, form("e1", "c1"), command("t1"), permission("p1", "t1"), { waitCancel: true },
    reply("e1", { action: "cancel" }), reply("p1", { outcome: "cancelled" }),
    update("c1", "tool_call_update", { status: "failed" }), { end: { stopReason: "cancelled" } },
  ], async () => {
    await p.card();
    for (let i = 0; i < 500 && approvals(p.records).length === 0; i++) await Bun.sleep(10);
    expect(await p.adapter.interrupt({ run: "run" })).toEqual({ ok: true });
  });
  expect(result.status).toBe("interrupted");
  expect((await p.sent()).slice(-3)).toEqual(["session/cancel", { id: "e1", action: "cancel" }, { id: "p1", outcome: { outcome: "cancelled" } }]);
  expect(p.cards().map(card => [card.status, card.data.reason])).toEqual([["cancelled", "skipped"]]);
  // A held cancel followed by `failed` is no breach: the call never entered permission tracking.
  expect(p.state.versionGate(LISTED)).toBeUndefined();
});

test("a stop, a prompt result, a prompt error, a lost process and a close each end an open card once", async () => {
  const open = [CALL, form("e1", "c1")];
  const cases: [string, object[], (p: Awaited<ReturnType<typeof peer>>) => Promise<unknown>, string, boolean][] = [
    ["mode drift", [{ waitCancel: true }, reply("e1", { action: "cancel" }), { end: { stopReason: "cancelled" } }],
      async () => {}, "skipped", true],
    ["rules", [{ waitCancel: true }, reply("e1", { action: "cancel" }), { end: { stopReason: "cancelled" } }],
      async () => {}, "skipped", true],
    ["prompt result", [END], async () => {}, "skipped", true],
    ["prompt error", [{ end: { error: { code: -32603, message: "failed" } } }], async () => {}, "runtime_restarted", true],
    ["process exit", [{ exit: 3 }], async () => {}, "runtime_restarted", false],
    ["close", [{ hang: true }], p => p.adapter.close(), "runtime_restarted", false],
  ];
  for (const [what, rest, act, reason, replied] of cases) {
    let ruled = false;
    const p = await peer({ rules: () => ruled ? [{ id: "r", effect: "ask" } as ApprovalPolicyRule] : [] });
    const drift = what === "mode drift" ? [send({ method: "session/update",
      params: { sessionId: "$S", update: { sessionUpdate: "current_mode_update", currentModeId: "plan" } } })] : [];
    await p.turn([...open, p.gate, ...drift, ...rest], async () => {
      await p.card();
      await p.open();
      if (what === "rules") { ruled = true; p.adapter.rulesChanged(); }
      await act(p);
    });
    expect([what, p.cards().map(card => [card.status, card.data.reason])]).toEqual([what, [["cancelled", reason]]]);
    const cancelled = async () => (await p.sent()).some(line => typeof line === "object" && line.action === "cancel");
    // The process notes a reply when it reads it, which may be after the turn is over here.
    if (replied) await p.until(cancelled, `${what}: the cancel reply`);
    expect([what, await cancelled()]).toEqual([what, replied]);
    // A late answer finds no request.
    expect(await p.answer(p.cards()[0]!)).toEqual({ ok: false, code: "stale_question" });
  }
});

test("$/cancel_request closes its card with -32800, and loses to an answer that came first", async () => {
  const p = await peer();
  await p.turn([
    CALL, form("e1", "c1"), p.gate, send({ method: "$/cancel_request", params: { requestId: "e1" } }), reply("e1", { code: -32800 }),
    questionCall("c2"), form("e2", "c2"), reply("e2", { action: "accept" }), send({ method: "$/cancel_request", params: { requestId: "e2" } }), END,
  ], async () => {
    await p.card();
    await p.open();
    await p.until(() => p.waiting()[0]?.native?.item === "c2", "the second card");
    expect(await p.answer(await p.card())).toEqual({ ok: true });
  });
  expect(p.cards().map(card => [card.status, card.data.reason])).toEqual([["cancelled", "skipped"], ["completed", undefined]]);
});

test("a record that cannot be written leaves one terminal record, written at the next finalisation", async () => {
  let fail = false;
  const p = await peer({ failRecords: () => fail });
  await p.turn([CALL, form("e1", "c1"), reply("e1", { action: "accept" }), { sleep: 300 }, END], async () => {
    const card = await p.card();
    fail = true;
    expect(await p.answer(card)).toEqual({ ok: false, code: "runtime_error" });
    expect(await p.answer(card)).toEqual({ ok: false, code: "stale_question" });
    fail = false;
  });
  expect(p.records.filter(record => record.kind === "question" && record.status !== "waiting").map(record => [record.status, record.data.reason]))
    .toEqual([["cancelled", "runtime_restarted"]]);
});

test("a call that is answered, declined or cancelled and then completes is no breach", async () => {
  const p = await peer();
  await p.turn([
    questionCall("c1"), form("e1", "c1"), reply("e1", { action: "accept" }), update("c1", "tool_call_update", { status: "completed" }),
    questionCall("c2"), form("e2", "c2"), reply("e2", { action: "decline" }), update("c2", "tool_call_update", { status: "completed" }),
    questionCall("c3"), form("e3", "c3", fields(single(SECRET, ["a"]))), reply("e3", { action: "cancel" }),
    update("c3", "tool_call_update", { status: "completed" }), END,
  ], async () => {
    expect(await p.answer(await p.card())).toEqual({ ok: true });
    expect(await p.answer(await p.card(), {}, { decline: true })).toEqual({ ok: true });
  });
  expect(p.state.versionGate(LISTED)).toBeUndefined();
});
