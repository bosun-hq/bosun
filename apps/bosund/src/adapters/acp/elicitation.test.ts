import { expect, test } from "bun:test";
import {
  hasSecretText, isSecretForm, isSecretText, SECRET_FALSE_POSITIVES, SECRET_MISSES, SECRET_REQUESTS, SECRET_TERMS,
} from "../../secrets/tools.ts";
import { computeQuestionBind } from "../bind.ts";
import type { QuestionAnswer, RecordBody, VerifiedAnswer } from "../types.ts";
import {
  AcpQuestions, cardQuestions, checkFormAnswer, FORM_CAPS, formContent, hasForbiddenCharacters, parseForm,
  type AcpQuestionIo, type FormKeys, type ParsedForm,
} from "./elicitation.ts";
import type { RpcId } from "./peer.ts";

type Json = Record<string, any>;

const formKeys: FormKeys = {
  parse(name) {
    const match = /^q([1-9]\d*)(_other)?$/.exec(name);
    return match ? { index: Number(match[1]), other: match[2] !== undefined } : undefined;
  },
};

const entry = (id: string, title: string) => ({ const: id, title });
const single = (title = "Which environment?", entries = [entry("1", "staging"), entry("2", "prod")]) =>
  ({ type: "string", title, oneOf: entries });
const multi = (title = "Which checks?", entries = [entry("1", "unit"), entry("2", "types"), entry("3", "lint")]) =>
  ({ type: "array", title, items: { anyOf: entries } });
const other = (about = "the question") => ({ type: "string", title: "Other", description: `Optional free-form answer to: ${about}` });
const form = (properties: Json = { q1: single(), q1_other: other() }, params: Json = {}): Json => ({
  sessionId: "session", toolCallId: "call", mode: "form", message: "",
  requestedSchema: { type: "object", properties }, ...params,
});
const pairs = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) =>
  [[`q${i + 1}`, single(`Question ${i + 1}`)], [`q${i + 1}_other`, other()]]).flat());

const parse = (params: Json) => parseForm(params, { formKeys });
const parsed = (params: Json): ParsedForm => {
  const result = parse(params);
  if (!result.ok) throw new Error(`refused: ${result.refusal}`);
  return result.form;
};
const refusal = (params: Json) => {
  const result = parse(params);
  return result.ok ? undefined : result.refusal;
};

// ── grammar ──────────────────────────────────────────────────────────────────

test("a form pairs fields by key, whatever the order of its members, and orders questions by index", () => {
  const properties = { q2_other: other(), q1_other: other(), q2: multi(), q1: single() };
  expect(parsed(form(properties)).questions).toEqual([
    { id: "q1", otherId: "q1_other", prompt: "Which environment?", multiSelect: false,
      options: [{ const: "1", label: "staging" }, { const: "2", label: "prod" }] },
    { id: "q2", otherId: "q2_other", prompt: "Which checks?", multiSelect: true,
      options: [{ const: "1", label: "unit" }, { const: "2", label: "types" }, { const: "3", label: "lint" }] },
  ]);
});

test("a card shows the titles and labels, offers other text, and shows no const, description or recommendation", () => {
  const properties = { q1: single("Pick one", [entry("a", "(Recommended) staging")]), q1_other: other("hidden words") };
  expect(cardQuestions(parsed(form(properties)))).toEqual([
    { id: "q1", header: "", prompt: "Pick one", multiSelect: false, allowOther: true, options: [{ label: "(Recommended) staging" }] },
  ]);
});

test("the message goes before the first question unless it is empty or repeats a title", () => {
  const properties = { q1: single("A"), q1_other: other(), q2: single("B"), q2_other: other() };
  const prompts = (message: string) => parsed(form(properties, { message })).questions.map(question => question.prompt);
  expect(prompts("Before we start")).toEqual(["Before we start\n\nA", "B"]);
  expect(prompts("")).toEqual(["A", "B"]);
  expect(prompts("  ")).toEqual(["A", "B"]);
  expect(prompts("B")).toEqual(["A", "B"]);
});

test("only a form is read: a URL request is refused before anything else", () => {
  expect(refusal({ sessionId: "s", mode: "url", url: "https://example.invalid", message: "Enter your password" })).toBe("mode");
  expect(refusal(form(undefined, { mode: undefined }))).toBe("mode");
});

test("anything outside the captured structure is refused", () => {
  const ok = single();
  const bad: [string, Json][] = [
    ["an unpaired choice", { q1: ok }],
    ["an unpaired free-text field", { q1_other: other() }],
    ["another key", { q1: ok, q1_other: other(), extra: other() }],
    ["a gap", { q1: ok, q1_other: other(), q3: ok, q3_other: other() }],
    ["a start at 2", { q2: ok, q2_other: other() }],
    ["no field", {}],
    ["a number", { q1: { type: "number", title: "N" }, q1_other: other() }],
    ["a boolean", { q1: { type: "boolean", title: "B" }, q1_other: other() }],
    ["an enum", { q1: { type: "string", title: "E", enum: ["a"] }, q1_other: other() }],
    ["a default", { q1: { ...ok, default: "1" }, q1_other: other() }],
    ["a description on the choice", { q1: { ...ok, description: "d" }, q1_other: other() }],
    ["no title", { q1: { type: "string", oneOf: ok.oneOf }, q1_other: other() }],
    ["a blank title", { q1: single("   "), q1_other: other() }],
    ["a multi choice with more in items", { q1: { ...multi(), items: { ...multi().items, type: "string" } }, q1_other: other() }],
    ["no entry", { q1: single("t", []), q1_other: other() }],
    ["an entry with another key", { q1: single("t", [{ const: "1", title: "a", description: "d" } as any]), q1_other: other() }],
    ["an empty const", { q1: single("t", [entry("", "a")]), q1_other: other() }],
    ["a repeated const", { q1: single("t", [entry("1", "a"), entry("1", "b")]), q1_other: other() }],
    ["a blank option title", { q1: single("t", [entry("1", " ")]), q1_other: other() }],
    ["a repeated option title", { q1: single("t", [entry("1", "a"), entry("2", "a")]), q1_other: other() }],
    ["a typed free-text field", { q1: ok, q1_other: { type: "array" } }],
    ["a free-text field with choices", { q1: ok, q1_other: { type: "string", oneOf: ok.oneOf } }],
  ];
  for (const [what, properties] of bad) expect([what, refusal(form(properties))]).toEqual([what, "grammar"]);
  expect(refusal(form(undefined, { requestedSchema: { type: "object", properties: pairs(1), required: ["q1"] } }))).toBe("grammar");
  expect(refusal(form(undefined, { requestedSchema: { type: "array", properties: pairs(1) } }))).toBe("grammar");
  expect(refusal(form(undefined, { requestedSchema: undefined }))).toBe("grammar");
  expect(refusal(form(undefined, { message: undefined }))).toBe("grammar");
  expect(refusal(form(undefined, { _meta: { note: 1 } }))).toBe("grammar");
  // The tool call binding is the caller's check, not the grammar's.
  expect(refusal(form(undefined, { toolCallId: undefined }))).toBeUndefined();
});

test("a free-text field's own words are optional", () => {
  expect(refusal(form({ q1: single(), q1_other: { type: "string" } }))).toBeUndefined();
});

test("two names for one field are refused, however lenient the runtime's key pattern", () => {
  const lenient: FormKeys = { parse: name => ({ index: 1, other: name.endsWith("other") }) };
  const result = parseForm(form({ a: single(), b: single(), other: other() }), { formKeys: lenient });
  expect(result).toEqual({ ok: false, refusal: "grammar" });
});

// ── caps ─────────────────────────────────────────────────────────────────────

test("more pairs than a card holds is its own refusal, only when the form is otherwise within the grammar", () => {
  expect(parsed(form(pairs(FORM_CAPS.questions))).questions).toHaveLength(4);
  expect(refusal(form(pairs(FORM_CAPS.questions + 1)))).toBe("too_many");
  expect(refusal(form({ ...pairs(5), q5: { type: "number", title: "n" } }))).toBe("grammar");
  expect(refusal(form({ ...pairs(5), q5: single("x".repeat(FORM_CAPS.textBytes + 1)) }))).toBe("grammar");
});

test("each cap holds at its limit and refuses the form one past it, truncating nothing", () => {
  const options = (count: number) => Array.from({ length: count }, (_, i) => entry(String(i), `option ${i}`));
  const cases: [string, (size: number) => Json, number][] = [
    ["entries", size => form({ q1: single("t", options(size)), q1_other: other() }), FORM_CAPS.entries],
    ["message bytes", size => form(undefined, { message: "m".repeat(size) }), FORM_CAPS.messageBytes],
    ["title bytes", size => form({ q1: single("t".repeat(size)), q1_other: other() }), FORM_CAPS.textBytes],
    ["other title bytes", size => form({ q1: single(), q1_other: { type: "string", title: "t".repeat(size) } }), FORM_CAPS.textBytes],
    ["description bytes", size => form({ q1: single(), q1_other: { type: "string", description: "d".repeat(size) } }), FORM_CAPS.textBytes],
    ["option title bytes", size => form({ q1: single("t", [entry("1", "o".repeat(size))]), q1_other: other() }), FORM_CAPS.optionTitleBytes],
  ];
  for (const [what, build, cap] of cases) {
    expect([what, refusal(build(cap))]).toEqual([what, undefined]);
    expect([what, refusal(build(cap + 1))]).toEqual([what, "grammar"]);
  }
  // Bytes, not characters.
  expect(refusal(form({ q1: single("字".repeat(333)), q1_other: other() }))).toBeUndefined();
  expect(refusal(form({ q1: single("字".repeat(334)), q1_other: other() }))).toBe("grammar");
});

test("the card's questions are bounded as JSON", () => {
  const wide = (title: number) => Object.fromEntries(Array.from({ length: 4 }, (_, q) => [
    [`q${q + 1}`, single(`t${q}`.padEnd(1000, "t"), Array.from({ length: 16 }, (_, i) => entry(String(i), `${i}`.padEnd(title, "\\"))))],
    [`q${q + 1}_other`, other()],
  ]).flat());
  // Each backslash is two bytes of JSON: within every per-field cap, over the total.
  expect(refusal(form(wide(400)))).toBeUndefined();
  expect(refusal(form(wide(512)))).toBe("grammar");
});

// ── forbidden characters ─────────────────────────────────────────────────────

const forbidden = ["\u0000", "\u0007", "\u001b", "\r", "\u007f", "\u0085", "\u009f", "؜", "‎", "‏",
  "‪", "‮", "⁦", "⁩", "\ud800", "\udc00"];

test("controls, bidirectional formatting and lone surrogates refuse the form wherever they are", () => {
  const places: [string, (bad: string) => Json][] = [
    ["message", bad => form(undefined, { message: `a${bad}b` })],
    ["title", bad => form({ q1: single(`a${bad}b`), q1_other: other() })],
    ["option title", bad => form({ q1: single("t", [entry("1", `a${bad}b`)]), q1_other: other() })],
    ["const", bad => form({ q1: single("t", [entry(`a${bad}b`, "o")]), q1_other: other() })],
    ["other title", bad => form({ q1: single(), q1_other: { type: "string", title: `a${bad}b` } })],
    ["description", bad => form({ q1: single(), q1_other: { type: "string", description: `a${bad}b` } })],
  ];
  for (const [where, build] of places) {
    for (const bad of [...forbidden, "\n", "\t"]) {
      const multiline = (where === "message" || where === "description") && (bad === "\n" || bad === "\t");
      expect([where, bad.charCodeAt(0), refusal(build(bad))]).toEqual([where, bad.charCodeAt(0), multiline ? undefined : "grammar"]);
    }
  }
  expect(hasForbiddenCharacters("emoji 😀 and 中文 are fine")).toBe(false);
});

// ── the secret heuristic ─────────────────────────────────────────────────────

const positions = (text: string): [string, Json][] => [
  ["message", form(undefined, { message: text })],
  ["field name", form({ [text]: single(), q1_other: other() })],
  ["title", form({ q1: single(text), q1_other: other() })],
  ["option title", form({ q1: single("t", [entry("1", text)]), q1_other: other() })],
  ["multi option title", form({ q1: multi("t", [entry("1", text)]), q1_other: other() })],
  ["other title", form({ q1: single(), q1_other: { type: "string", title: text } })],
  ["description", form({ q1: single(), q1_other: other(text) })],
];

test("every term matches in every position of a form, and refuses it", () => {
  for (const term of [...SECRET_TERMS.latin, ...SECRET_TERMS.upperCase, ...SECRET_TERMS.cjk]) {
    for (const [where, params] of positions(`Enter the ${term} now`)) {
      expect([term, where, isSecretForm(params), refusal(params)]).toEqual([term, where, true, "secret"]);
    }
  }
});

test("Latin terms match across camel, snake and kebab case; CJK terms match without spaces", () => {
  for (const text of ["apiKey", "APIKey", "api_key", "API-KEY", "api.key", "ApiKey", "PassWord", "passWord", "sshKey", "SSHKey",
    "clientSecret", "oauth2Token", "session_id", "sessionId", "one_time_code", "2FA", "TOTP", "ＰＡＳＳＷＯＲＤ", "Your PIN?",
    "请输入你的密码然后继续", "这是API密钥吗", "把验证码发给我",
    "apiKeys", "API_KEYS", "APIKeys", "sshKeys", "sessionIds", "PassWords", "OTPs", "Your PINs?"]) {
    expect([text, isSecretText(text)]).toEqual([text, true]);
  }
  // Whole words only: a term inside another word, or a lower-case pin, is not one.
  for (const text of ["tokenizer settings", "secretary", "monkey", "opinion", "pin the version", "Pin it", "keyboard access",
    "the private keynote", "密集的口号",
    // A bare key is no term, so its plural is none either; nor are lower-case pins.
    "Which arrow keys scroll the list?", "Press any key", "Drop the pins on the map", "two tokenizers"]) {
    expect([text, isSecretText(text)]).toEqual([text, false]);
  }
});

test("the heuristic refuses these harmless questions", () => {
  for (const text of SECRET_FALSE_POSITIVES) expect([text, isSecretText(text)]).toEqual([text, true]);
});

test("the heuristic refuses these requests for credentials", () => {
  for (const text of SECRET_REQUESTS) expect([text, isSecretText(text)]).toEqual([text, true]);
});

test("the heuristic misses these requests: a change here is a change to what Bosun relays", () => {
  for (const text of SECRET_MISSES) expect([text, isSecretText(text)]).toEqual([text, false]);
});

test("explicit markers refuse a form at any depth, whatever its words", () => {
  const markers: Json[] = [
    { format: "password" }, { format: "email" }, { writeOnly: true }, { isSecret: true }, { secret: true }, { sensitive: true },
    { _meta: { secret: false } }, { _meta: { x: { apiKey: 1 } } },
  ];
  for (const marker of markers) {
    for (const params of [
      form(undefined, marker),
      form({ q1: { ...single(), ...marker }, q1_other: other() }),
      form({ q1: single(), q1_other: { ...other(), ...marker } }),
      form({ q1: single("t", [{ ...entry("1", "o"), ...marker } as any]), q1_other: other() }),
    ]) expect([marker, isSecretForm(params), refusal(params)]).toEqual([marker, true, "secret"]);
  }
  for (const harmless of [{ writeOnly: false }, { sensitive: "yes" }, { _meta: { source: "cli" } }]) {
    expect(isSecretForm(form(undefined, harmless))).toBe(false);
  }
});

test("a const, the session id and the tool call id are not read as text", () => {
  expect(isSecretForm(form({ q1: single("t", [entry("token", "o")]), q1_other: other() }, { sessionId: "secret", toolCallId: "password" }))).toBe(false);
});

test("any value's strings and names can be judged, for a call of any shape", () => {
  expect(hasSecretText({ questions: [{ question: "Your password?" }] })).toBe(true);
  expect(hasSecretText({ extra: { api_key: 1 } })).toBe(true);
  expect(hasSecretText({ questions: [{ question: "Which environment?", options: ["a"] }] })).toBe(false);
  const deep = (depth: number): unknown => depth ? { a: deep(depth - 1) } : "password";
  expect(hasSecretText(deep(12))).toBe(true);
});

// ── answers ──────────────────────────────────────────────────────────────────

const two = () => parsed(form({ q1: single(), q1_other: other(), q2: multi(), q2_other: other() }));
const pick = (selected: string[], text: string | null = null, note: string | null = null): QuestionAnswer =>
  ({ selected, other: text, note });

test("content holds the listed consts in the form's order and the other text as typed", () => {
  const card = two();
  const content = (q1: QuestionAnswer, q2: QuestionAnswer) => formContent(card, { q1, q2 });
  expect(content(pick(["prod"]), pick(["lint", "unit"]))).toEqual({ q1: "2", q2: ["1", "3"] });
  expect(content(pick(["staging"], "A"), pick(["types"], " B "))).toEqual({ q1: "1", q1_other: "A", q2: ["2"], q2_other: " B " });
  expect(content(pick([], "only text"), pick([], "x"))).toEqual({ q1_other: "only text", q2_other: "x" });
});

test("an answer that does not fit is refused by question and rule, never by value", () => {
  const card = two();
  const good = { q1: pick(["prod"]), q2: pick(["unit"]) };
  const check = (change: Record<string, unknown>) => checkFormAnswer(card, { ...good, ...change } as Record<string, QuestionAnswer>);
  expect(check({})).toBeNull();
  expect(check({ q3: pick(["VALUE"]) })).toBe("unknown question id");
  expect(checkFormAnswer(card, { q1: good.q1 })).toBe("no answer (q2)");
  expect(check({ q1: pick(["VALUE"]) })).toBe("selected option not offered (q1)");
  expect(check({ q1: pick(["prod", "staging"]) })).toBe("single choice only (q1)");
  expect(check({ q2: pick(["unit", "unit"]) })).toBe("duplicate selection (q2)");
  expect(check({ q1: pick([]) })).toBe("no answer (q1)");
  expect(check({ q1: pick([], "") })).toBe("no answer (q1)");
  expect(check({ q1: { selected: ["prod"], other: 4, note: null } })).toBe("other must be text (q1)");
  expect(check({ q1: pick(["prod"], null, "VALUE") })).toBe("note is not accepted (q1)");
  expect(check({ q1: pick([], "字".repeat(FORM_CAPS.otherCharacters)) })).toBeNull();
  expect(check({ q1: pick([], "😀".repeat(FORM_CAPS.otherCharacters)) })).toBeNull();
  expect(check({ q1: pick([], "x".repeat(FORM_CAPS.otherCharacters + 1)) })).toBe("other is too long (q1)");
});

// ── open requests ────────────────────────────────────────────────────────────

function harness() {
  const replies: [RpcId, object][] = [];
  const rejects: [RpcId, number][] = [];
  const records: RecordBody[] = [];
  const fail = { reply: false, record: false };
  let ids = 0;
  const io: AcpQuestionIo<string> = {
    runtimeGen: "gen_1",
    reply: (id, result) => { if (fail.reply) throw new Error("gone"); replies.push([id, result]); },
    reject: (id, code) => { if (fail.reply) throw new Error("gone"); rejects.push([id, code]); },
    record: (run, kind, status, data, item, native) =>
      ({ item: item!, kind, run, ts: 1, status, data, native: native as NonNullable<RecordBody["native"]> }),
    emit: record => { if (fail.record) throw new Error("full"); records.push(record); },
    newId: prefix => `${prefix}_${++ids}`,
    now: () => 2,
  };
  const questions = new AcpQuestions<string>(io);
  const open = (id: RpcId = 7, parsedForm = parsed(form())) => {
    expect(questions.open("run_1", id, `call_${id}`, parsedForm)).toBe(true);
    const card = records.at(-1)!;
    const command = (change: Partial<VerifiedAnswer> = {}): VerifiedAnswer => ({
      item: card.item, request: String(card.data.request), bind: String(card.data.bind),
      answer: { q1: pick(["prod"]) }, origin: "user", by: "dev_phone", ...change,
    });
    return { card, command };
  };
  const terminal = () => records.filter(record => record.status !== "waiting");
  return { questions, replies, rejects, records, fail, open, terminal, io };
}

test("a card holds the questions, may be declined, and binds them to this runtime generation", () => {
  const h = harness();
  const { card } = h.open();
  const questions = cardQuestions(parsed(form()));
  expect(card).toMatchObject({ kind: "question", status: "waiting", run: "run_1", native: { item: "call_7", requestId: 7 } });
  expect(card.data).toEqual({
    request: "qst_1", questions, answer: null, declinable: true, runtimeGen: "gen_1",
    bind: computeQuestionBind({ request: "qst_1", questions, runtimeGen: "gen_1" }),
  });
  // Golden vector (§11.7): the bind of this card.
  expect(card.data.bind).toBe("1MBAc4SzTHXO1wB3cQ5SOuKPo_9ruJuRRjCpQyY3m98");
  expect(h.questions.openCount).toBe(1);
  expect(h.replies).toEqual([]);
});

test("a signed answer replies once with accept and completes the card", () => {
  const h = harness();
  const { command } = h.open();
  expect(h.questions.answer(command())).toEqual({ ok: true });
  expect(h.replies).toEqual([[7, { action: "accept", content: { q1: "2" } }]]);
  expect(h.terminal()).toHaveLength(1);
  expect(h.terminal()[0]).toMatchObject({ status: "completed",
    data: { answer: { q1: { selected: ["prod"], other: null, note: null } }, resolution: { by: "dev_phone", at: 2 } } });
  expect(h.questions.openCount).toBe(0);
});

test("a signed decline replies decline and records the card declined with no answer", () => {
  const h = harness();
  const { command } = h.open();
  expect(h.questions.answer(command({ decline: true }))).toMatchObject({ ok: false, code: "invalid_answer" });
  expect(h.questions.answer(command({ decline: true, answer: {} }))).toEqual({ ok: true });
  expect(h.replies).toEqual([[7, { action: "decline" }]]);
  expect(h.terminal()[0]).toMatchObject({ status: "declined", data: { answer: null, resolution: { by: "dev_phone", at: 2 } } });
});

test("nothing is replied for a forged bind, an old generation, another card's request or a sender that is not the user", () => {
  const h = harness();
  const first = h.open(7);
  const second = h.open(8);
  const stale = { ok: false, code: "stale_question" };
  const { command } = first;
  for (const change of [
    { bind: "forged" },
    { bind: computeQuestionBind({ request: command().request, questions: cardQuestions(parsed(form())), runtimeGen: "gen_0" }) },
    { bind: second.command().bind },
    { request: second.command().request },
    { item: second.command().item },
    { request: "qst_none" },
    { origin: "agent" as "user" },
  ]) expect(h.questions.answer(command(change))).toEqual(stale as never);
  // An invalid answer leaves the card waiting.
  expect(h.questions.answer(command({ answer: {} }))).toEqual({ ok: false, code: "invalid_answer", message: "no answer (q1)" });
  expect(h.replies).toEqual([]);
  expect(h.terminal()).toEqual([]);
  expect(h.questions.openCount).toBe(2);
});

test("the first answer wins: a second client's, and a decline after it, are stale", () => {
  const h = harness();
  const { command } = h.open();
  expect(h.questions.answer(command())).toEqual({ ok: true });
  expect(h.questions.answer(command({ answer: { q1: pick(["staging"]) }, by: "dev_laptop" }))).toEqual({ ok: false, code: "stale_question" });
  expect(h.questions.answer(command({ decline: true, answer: {} }))).toEqual({ ok: false, code: "stale_question" });
  expect(h.replies).toHaveLength(1);
  expect(h.terminal()).toHaveLength(1);
});

test("closing answers every open request cancel, once, and a later answer is stale", () => {
  const h = harness();
  const cards = [h.open(7), h.open("8")];
  expect(h.questions.cancelAll("skipped", true)).toBe(true);
  expect(h.replies).toEqual([[7, { action: "cancel" }], ["8", { action: "cancel" }]]);
  expect(h.terminal().map(record => [record.status, record.data.reason])).toEqual([["cancelled", "skipped"], ["cancelled", "skipped"]]);
  for (const { command } of cards) expect(h.questions.answer(command())).toEqual({ ok: false, code: "stale_question" });
  expect(h.questions.cancelAll("skipped", true)).toBe(true);
  expect(h.replies).toHaveLength(2);
});

test("a process that is gone gets no reply", () => {
  const h = harness();
  h.open();
  expect(h.questions.cancelAll("runtime_restarted", false)).toBe(true);
  expect(h.replies).toEqual([]);
  expect(h.terminal()[0]!.data.reason).toBe("runtime_restarted");
});

test("$/cancel_request answers its own request with -32800, and loses to an answer that came first", () => {
  const h = harness();
  const first = h.open(7);
  const second = h.open(8);
  expect(h.questions.cancelRequest("7")).toBe(false);
  expect(h.questions.cancelRequest(undefined)).toBe(false);
  expect(h.questions.cancelRequest(7)).toBe(true);
  expect(h.rejects).toEqual([[7, -32800]]);
  expect(h.questions.answer(first.command())).toEqual({ ok: false, code: "stale_question" });
  expect(h.questions.answer(second.command())).toEqual({ ok: true });
  expect(h.questions.cancelRequest(8)).toBe(false);
  expect(h.rejects).toHaveLength(1);
  expect(h.replies).toHaveLength(1);
  expect(h.terminal().map(record => record.status)).toEqual(["cancelled", "completed"]);
});

test("a reply that cannot be written leaves one record, cancelled, and reports a runtime error", () => {
  const h = harness();
  const { command } = h.open();
  h.fail.reply = true;
  expect(h.questions.answer(command())).toEqual({ ok: false, code: "runtime_error" });
  h.questions.flushClosing();
  expect(h.terminal().map(record => [record.status, record.data.reason, record.data.answer])).toEqual([["cancelled", "runtime_restarted", null]]);

  const closing = harness();
  closing.open(7);
  closing.open(8);
  closing.fail.reply = true;
  expect(closing.questions.cancelAll("skipped", true)).toBe(false);
  expect(closing.terminal().map(record => record.data.reason)).toEqual(["runtime_restarted", "runtime_restarted"]);
});

test("a record that cannot be written is flushed later as cancelled, exactly once", () => {
  const h = harness();
  const { command } = h.open();
  h.fail.record = true;
  expect(h.questions.answer(command())).toEqual({ ok: false, code: "runtime_error" });
  // Claimed: the request has its one reply and nothing can send another.
  expect(h.replies).toHaveLength(1);
  expect(h.questions.openCount).toBe(0);
  expect(h.questions.answer(command())).toEqual({ ok: false, code: "stale_question" });
  expect(h.questions.cancelRequest(7)).toBe(false);
  h.questions.flushClosing();
  expect(h.terminal()).toEqual([]);
  h.fail.record = false;
  h.questions.flushClosing();
  h.questions.flushClosing();
  expect(h.terminal().map(record => [record.status, record.data.reason])).toEqual([["cancelled", "runtime_restarted"]]);
  expect(h.replies).toHaveLength(1);
});

test("a record failure while closing still answers every request", () => {
  const h = harness();
  h.open(7);
  h.open(8);
  h.fail.record = true;
  expect(h.questions.cancelAll("skipped", true)).toBe(false);
  expect(h.replies).toHaveLength(2);
  h.fail.record = false;
  h.questions.flushClosing();
  expect(h.terminal()).toHaveLength(2);
});

test("no card is published past the open cap, or when it cannot be written", () => {
  const h = harness();
  for (let id = 1; id <= FORM_CAPS.openCards; id++) h.open(id);
  expect(h.questions.open("run_1", 9, "call_9", parsed(form()))).toBe(false);
  expect(h.questions.openCount).toBe(FORM_CAPS.openCards);
  expect(h.records).toHaveLength(FORM_CAPS.openCards);
  const failing = harness();
  failing.fail.record = true;
  expect(failing.questions.open("run_1", 1, "call_1", parsed(form()))).toBe(false);
  expect(failing.questions.openCount).toBe(0);
  failing.fail.record = false;
  failing.questions.flushClosing();
  expect(failing.records).toEqual([]);
  expect(failing.replies).toEqual([]);
});
