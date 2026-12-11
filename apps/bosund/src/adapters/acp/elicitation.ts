// ACP `elicitation/create` forms as Bosun question cards, with nothing in it that belongs to one runtime: a runtime brings its
// field naming, its question tool and its notices as `QuestionHooks`, and decides when a form may open a card. Three parts:
// the grammar (`parseForm`: a flat object of titled single or multi choices, each with a free-text partner, within caps), the
// answer a signed command turns into (`formContent`), and the open requests (`AcpQuestions`: every one is claimed exactly
// once, by an answer, a cancellation or the runtime's own `$/cancel_request`, and gets one native reply and one record).
import { isSecretForm } from "../../secrets/tools.ts";
import { computeQuestionBind, jsonValue, sameBind } from "../bind.ts";
import type { CommandResult, QuestionAnswer, RecordBody, VerifiedAnswer } from "../types.ts";
import { object, type RpcId } from "./peer.ts";

/** What a form and its answer may hold. Exceeding a cap refuses the whole form or answer; nothing is truncated. */
export const FORM_CAPS = {
  /** Question pairs of one form. */
  questions: 4,
  /** Choices of one question. */
  entries: 16,
  messageBytes: 4000,
  /** A question title, or a free-text field's title or description. */
  textBytes: 1000,
  optionTitleBytes: 512,
  /** The card's `questions` as JSON. */
  questionsBytes: 64 * 1024,
  /** Question cards open at once on one thread. */
  openCards: 4,
  /** Characters of one free-text answer. */
  otherCharacters: 4000,
} as const;

// C0 and C1 controls (and DEL), the bidirectional formatting characters, and lone surrogates, which no bind can encode.
const FORBIDDEN = /[\u0000-\u001f\u007f-\u009f؜‎‏‪-‮⁦-⁩\ud800-\udfff]/u;

/** Whether text may not be shown. A `multiline` text (a message, a description) may hold line feeds and tabs. */
export function hasForbiddenCharacters(text: string, multiline = false): boolean {
  return FORBIDDEN.test(multiline ? text.replace(/[\n\t]/g, "") : text);
}

// ── the runtime's part ───────────────────────────────────────────────────────

/** How a runtime names a form's fields: a choice field and its free-text partner share an index, counted from 1. */
export interface FormKeys {
  parse(name: string): { index: number; other: boolean } | undefined;
}

/** A call of the runtime's question tool, as its dialect reads the merged tool call. */
export interface QuestionToolCall {
  /** `exact`: exactly the shape the runtime documents with every string displayable, the only one shown as a follow-up. */
  shape: "exact" | "other";
  /** The `data` of one read-only `question` record per question; empty unless `exact`. */
  followUps(runtimeGen: string): Record<string, unknown>[];
  /** The `data` of a `tool_call` row that holds none of the call's input. */
  contentFreeRow(): Record<string, unknown>;
}

/** A notice as a runtime's dialect writes its others: the code under `notice`, with the record's text. */
export interface QuestionNotice {
  readonly notice: string;
  readonly text: string;
}

/**
 * Everything about questions that differs between ACP runtimes: the optional `questions` group of a runtime's dialect. A
 * runtime without it relays none.
 */
export interface QuestionHooks {
  /** Exact runtime versions whose questions are relayed. */
  readonly versions: readonly string[];
  /** The `config.json` key whose `false` turns the relay off. */
  readonly switchKey: string;
  /**
   * Whether a conformance run showed that an ordinary message runs a normal turn after an unanswered question. Until it
   * did, no follow-up record is written: the call is shown without its input instead.
   */
  readonly followUps: boolean;
  readonly formKeys: FormKeys;
  /** Undefined for a call of any other tool. Presentation only: it never loosens a grant rule. */
  questionTool(call: Readonly<Record<string, unknown>>): QuestionToolCall | undefined;
  /**
   * Why a permission request is refused before it becomes a card, from the merged tool call and the request's params:
   * `P1`, it is the question tool (notice `unavailable`); `P2`, it carries metadata (the dialect's own permission notice).
   */
  refusePermission(merged: Readonly<Record<string, unknown>>, params: Readonly<Record<string, unknown>>): "P1" | "P2" | undefined;
  readonly notices: {
    /** A question that is not shown or relayed. */
    readonly unavailable: QuestionNotice;
    /** A question the secret heuristic keeps off every surface. */
    readonly secret: QuestionNotice;
  };
}

// ── the form grammar ─────────────────────────────────────────────────────────

export interface FormQuestion {
  /** The choice field's name, which is also the card's question id. */
  id: string;
  /** The free-text partner's name. */
  otherId: string;
  prompt: string;
  multiSelect: boolean;
  /** In the form's order. `const` goes back to the runtime and is never shown or taken from a client. */
  options: readonly { const: string; label: string }[];
}

export interface ParsedForm {
  /** Ordered by field index. */
  questions: readonly FormQuestion[];
}

export type FormRefusal =
  /** Not a form: a URL is never opened, shown or followed. */
  | "mode"
  /** The secret heuristic matched. */
  | "secret"
  /** Outside the grammar, over a cap, or holding a character that may not be shown. */
  | "grammar"
  /** Exactly the grammar, with more question pairs than a card holds. */
  | "too_many";

export type FormResult = { ok: true; form: ParsedForm } | { ok: false; refusal: FormRefusal };

const PARAMS = new Set(["sessionId", "toolCallId", "mode", "message", "requestedSchema"]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

const only = (value: unknown, ...keys: string[]): value is Record<string, unknown> =>
  isRecord(value) && Object.keys(value).every(key => keys.includes(key));

const exactly = (value: unknown, ...keys: string[]): value is Record<string, unknown> =>
  only(value, ...keys) && keys.every(key => Object.hasOwn(value, key));

const shown = (value: unknown, bytes: number, multiline = false): value is string =>
  typeof value === "string" && Buffer.byteLength(value) <= bytes && !hasForbiddenCharacters(value, multiline);

const titled = (value: unknown, bytes: number): value is string => shown(value, bytes) && value.trim() !== "";

function choices(values: unknown): { const: string; label: string }[] | undefined {
  if (!Array.isArray(values) || values.length < 1 || values.length > FORM_CAPS.entries) return;
  const entries: { const: string; label: string }[] = [];
  for (const value of values) {
    if (!exactly(value, "const", "title")) return;
    const { const: id, title } = value;
    if (typeof id !== "string" || id === "" || hasForbiddenCharacters(id) || !titled(title, FORM_CAPS.optionTitleBytes)) return;
    if (entries.some(entry => entry.const === id || entry.label === title)) return;
    entries.push({ const: id, label: title });
  }
  return entries;
}

function choiceField(field: unknown): { title: string; multiSelect: boolean; options: { const: string; label: string }[] } | undefined {
  if (!isRecord(field) || !titled(field.title, FORM_CAPS.textBytes)) return;
  const multiSelect = field.type === "array";
  if (multiSelect ? !exactly(field, "type", "title", "items") || !exactly(field.items, "anyOf")
    : field.type !== "string" || !exactly(field, "type", "title", "oneOf")) return;
  const options = choices(multiSelect ? object(field.items).anyOf : field.oneOf);
  return options && { title: field.title, multiSelect, options };
}

/** The free-text partner. Its words are not shown (the card has its own input), but are bounded like any other. */
function otherField(field: unknown): boolean {
  return only(field, "type", "title", "description") && field.type === "string" &&
    (field.title === undefined || shown(field.title, FORM_CAPS.textBytes)) &&
    (field.description === undefined || shown(field.description, FORM_CAPS.textBytes, true));
}

function questions(params: Record<string, unknown>, keys: FormKeys): FormQuestion[] | undefined {
  const { message, requestedSchema: schema } = params;
  if (!Object.keys(params).every(key => PARAMS.has(key)) || !shown(message, FORM_CAPS.messageBytes, true)) return;
  if (!exactly(schema, "type", "properties") || schema.type !== "object" || !isRecord(schema.properties)) return;
  const pairs = new Map<number, { choice?: [string, unknown]; other?: [string, unknown] }>();
  for (const [name, field] of Object.entries(schema.properties)) {
    const key = keys.parse(name);
    if (!key || !Number.isSafeInteger(key.index) || key.index < 1 || hasForbiddenCharacters(name)) return;
    const pair = pairs.get(key.index) ?? {};
    const role = key.other ? "other" : "choice";
    if (pair[role]) return;
    pair[role] = [name, field];
    pairs.set(key.index, pair);
  }
  if (pairs.size === 0) return;
  const found: FormQuestion[] = [];
  const titles: string[] = [];
  for (let index = 1; index <= pairs.size; index++) {
    const { choice, other } = pairs.get(index) ?? {};
    if (!choice || !other || !otherField(other[1])) return;
    const field = choiceField(choice[1]);
    if (!field) return;
    titles.push(field.title);
    found.push({ id: choice[0], otherId: other[0], prompt: field.title, multiSelect: field.multiSelect, options: field.options });
  }
  // The runtime's message goes before the first question, unless it only repeats a title.
  if (message.trim() && !titles.includes(message)) found[0]!.prompt = `${message}\n\n${found[0]!.prompt}`;
  return found;
}

/** The `questions` of the card: what the person is shown and what the bind covers. */
export function cardQuestions(form: ParsedForm) {
  return form.questions.map(question => ({
    id: question.id, header: "", prompt: question.prompt, multiSelect: question.multiSelect, allowOther: true,
    options: question.options.map(({ label }) => ({ label })),
  }));
}

/**
 * Reads the params of an `elicitation/create` request. The caller has already checked the session and that a run accepts
 * requests. `mode` and `secret` are decided first; whether the named tool call may open a card is the caller's to check
 * before it reports `grammar` or `too_many`.
 */
export function parseForm(params: Record<string, unknown>, hooks: Pick<QuestionHooks, "formKeys">): FormResult {
  if (params.mode !== "form") return { ok: false, refusal: "mode" };
  if (isSecretForm(params)) return { ok: false, refusal: "secret" };
  const found = questions(params, hooks.formKeys);
  if (!found) return { ok: false, refusal: "grammar" };
  const form = { questions: found };
  if (Buffer.byteLength(JSON.stringify(cardQuestions(form))) > FORM_CAPS.questionsBytes) return { ok: false, refusal: "grammar" };
  if (found.length > FORM_CAPS.questions) return { ok: false, refusal: "too_many" };
  return { ok: true, form };
}

// ── answers ──────────────────────────────────────────────────────────────────

/** Why a signed answer does not fit the card, naming the question and the rule and never a value; null when it fits. */
export function checkFormAnswer(form: ParsedForm, answer: Readonly<Record<string, QuestionAnswer>>): string | null {
  const ids = new Set(form.questions.map(question => question.id));
  if (Object.keys(answer).some(key => !ids.has(key))) return "unknown question id";
  for (const question of form.questions) {
    const { id } = question;
    const given = Object.hasOwn(answer, id) ? answer[id] : undefined;
    if (!given) return `no answer (${id})`;
    const { selected, other, note } = given;
    const labels = new Set(question.options.map(option => option.label));
    if (!Array.isArray(selected) || selected.some(label => !labels.has(label))) return `selected option not offered (${id})`;
    if (new Set(selected).size !== selected.length) return `duplicate selection (${id})`;
    if (!question.multiSelect && selected.length > 1) return `single choice only (${id})`;
    if (other !== null && typeof other !== "string") return `other must be text (${id})`;
    // The code unit count bounds the work before characters are counted.
    if (other && (other.length > FORM_CAPS.otherCharacters * 2 || [...other].length > FORM_CAPS.otherCharacters)) {
      return `other is too long (${id})`;
    }
    if (note !== null) return `note is not accepted (${id})`;
    if (selected.length === 0 && !other) return `no answer (${id})`;
  }
  return null;
}

/** `content` of an `accept` reply, for an answer `checkFormAnswer` accepted. */
export function formContent(form: ParsedForm, answer: Readonly<Record<string, QuestionAnswer>>): Record<string, string | string[]> {
  return Object.fromEntries(form.questions.flatMap(question => {
    const { selected, other } = answer[question.id]!;
    const values = question.options.filter(option => selected.includes(option.label)).map(option => option.const);
    const fields: [string, string | string[]][] = [];
    if (values.length) fields.push([question.id, question.multiSelect ? values : values[0]!]);
    if (other) fields.push([question.otherId, other]);
    return fields;
  }));
}

// ── open requests ────────────────────────────────────────────────────────────

/** What the adapter gives the open requests: its transport and its records. */
export interface AcpQuestionIo<Run> {
  runtimeGen: string;
  reply(id: RpcId, result: object): void;
  reject(id: RpcId, code: number, message: string): void;
  record(run: Run, kind: RecordBody["kind"], status: RecordBody["status"], data: RecordBody["data"],
    item?: string, ids?: Partial<RecordBody["native"]>): RecordBody;
  emit(record: RecordBody): void;
  newId(prefix: string): string;
  now(): number;
}

/** Why Bosun closed a card itself: the turn went on without an answer, or the native request can no longer be answered. */
export type QuestionCloseReason = "skipped" | "runtime_restarted";

interface OpenQuestion<Run> {
  request: string;
  run: Run;
  id: RpcId;
  form: ParsedForm;
  record: RecordBody;
}

/** JSON-RPC "request cancelled", the answer to a request the runtime itself cancelled. */
const REQUEST_CANCELLED = -32800;

/**
 * The open `elicitation/create` requests of one adapter. The `pending` entry is the only claim: whoever removes it writes the
 * native reply and then the terminal record, synchronously, so an answer, a cancellation and a teardown can never both
 * reach a request. An entry whose record could not be written stays in `closing` until `flushClosing` writes it.
 */
export class AcpQuestions<Run> {
  private pending = new Map<string, OpenQuestion<Run>>();
  private closing = new Map<string, OpenQuestion<Run>>();

  constructor(private readonly io: AcpQuestionIo<Run>) {}

  /** Cards waiting for an answer. */
  get openCount(): number {
    return this.pending.size;
  }

  /**
   * Publishes one card for one native request. False when no card was published (`openCards` are already open, or the
   * record could not be written): the request is not held, and the caller answers it `cancel`.
   */
  open(run: Run, id: RpcId, toolCallId: string, form: ParsedForm): boolean {
    if (this.pending.size >= FORM_CAPS.openCards) return false;
    const io = this.io;
    const request = io.newId("qst");
    const { runtimeGen } = io;
    const questions = cardQuestions(form);
    const record = io.record(run, "question", "waiting", {
      request, questions, answer: null, declinable: true, bind: computeQuestionBind({ request, questions, runtimeGen }), runtimeGen,
    }, io.newId("itm"), { item: toolCallId, requestId: id });
    this.pending.set(request, { request, run, id, form, record });
    try {
      io.emit(record);
    } catch {
      this.pending.delete(request);
      return false;
    }
    return true;
  }

  /** A signed answer or decline. Neither is a grant: nothing here touches an approval. */
  answer(input: VerifiedAnswer): CommandResult {
    const entry = this.pending.get(input.request);
    if (!entry || entry.record.item !== input.item || input.origin !== "user") return { ok: false, code: "stale_question" };
    const expected = computeQuestionBind({ request: entry.request, questions: cardQuestions(entry.form), runtimeGen: this.io.runtimeGen });
    if (!sameBind(expected, input.bind)) return { ok: false, code: "stale_question" };
    const decline = input.decline === true;
    const problem = decline
      ? Object.keys(input.answer).length ? "a decline carries no answer" : null
      : checkFormAnswer(entry.form, input.answer);
    if (problem) return { ok: false, code: "invalid_answer", message: problem };
    this.claim(entry);
    try {
      this.io.reply(entry.id, decline ? { action: "decline" } : { action: "accept", content: formContent(entry.form, input.answer) });
    } catch {
      this.write(entry, "cancelled", { reason: "runtime_restarted" });
      return { ok: false, code: "runtime_error" };
    }
    const written = this.write(entry, decline ? "declined" : "completed", {
      ...(!decline && { answer: jsonValue(input.answer) }), resolution: { by: input.by, at: this.io.now() },
    });
    return written ? { ok: true } : { ok: false, code: "runtime_error" };
  }

  /**
   * Closes every open card, answering its request `cancel` when `reply` is set (it is not once the process is gone).
   * False if a reply or a record could not be written.
   */
  cancelAll(reason: QuestionCloseReason, reply: boolean): boolean {
    let done = true;
    for (const entry of [...this.pending.values()]) {
      this.claim(entry);
      done = this.close(entry, reason, reply ? () => this.io.reply(entry.id, { action: "cancel" }) : undefined) && done;
    }
    return done;
  }

  /** `$/cancel_request`: closes the card of that request and answers it with an error. False when it names no open card. */
  cancelRequest(id: unknown): boolean {
    const entry = [...this.pending.values()].find(candidate => candidate.id === id);
    if (!entry) return false;
    this.claim(entry);
    this.close(entry, "skipped", () => this.io.reject(entry.id, REQUEST_CANCELLED, "Request cancelled"));
    return true;
  }

  /** Writes the records that failed earlier, as cancelled: their requests were already claimed. */
  flushClosing(): void {
    for (const entry of [...this.closing.values()]) this.write(entry, "cancelled", { reason: "runtime_restarted" });
  }

  private claim(entry: OpenQuestion<Run>): void {
    this.pending.delete(entry.request);
    this.closing.set(entry.request, entry);
  }

  private close(entry: OpenQuestion<Run>, reason: QuestionCloseReason, reply: (() => void) | undefined): boolean {
    let delivered = true;
    try {
      reply?.();
    } catch {
      delivered = false;
    }
    const written = this.write(entry, "cancelled", { reason: delivered ? reason : "runtime_restarted" });
    return delivered && written;
  }

  /** The terminal record of a claimed entry. False, with the entry kept, if it could not be written. */
  private write(entry: OpenQuestion<Run>, status: RecordBody["status"], data: object): boolean {
    try {
      this.io.emit({ ...entry.record, status, ts: this.io.now(), data: { ...entry.record.data, ...data } });
    } catch {
      return false;
    }
    this.closing.delete(entry.request);
    return true;
  }
}
