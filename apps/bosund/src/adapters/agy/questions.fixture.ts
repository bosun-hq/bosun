// The Antigravity CLI's question shapes, redacted from the recorded behaviour of the CLI (the structure is the capture's;
// the words are short stand-ins), and a dialect that lists the fixture's version, which no release does.
import type { ManagedAcpDialect } from "../managed-acp/dialect.ts";
import { AGY_DIALECT } from "./dialect.ts";
import type { GrantedEdit } from "./shapes.ts";

export const LISTED = "1.5.25";

/** The agy dialect with questions relayed for the fixture's version. The shipping list is empty. */
export function listedDialect(changes: { followUps?: boolean; versions?: readonly string[] } = {}): ManagedAcpDialect<GrantedEdit> {
  return { ...AGY_DIALECT, questions: { ...AGY_DIALECT.questions!, versions: [LISTED], followUps: false, ...changes } };
}

export const asked = (question: string, options: string[], multi = false) => ({ question, options, is_multi_select: multi });

/** The announcement of an `ask_question` call: `rawInput` and `args` say the same. */
export function questionCall(toolCallId: string, questions: object[] = [asked("Which option do you prefer?", ["A", "B", "C"])],
  fields: object = {}) {
  return update(toolCallId, "tool_call", {
    name: "ask_question", kind: "other", title: "Question", status: "in_progress", rawInput: { questions }, args: { questions }, ...fields,
  });
}

export function update(toolCallId: string, sessionUpdate: "tool_call" | "tool_call_update", fields: object) {
  return { method: "session/update", params: { sessionId: "$S", update: { sessionUpdate, toolCallId, ...fields } } };
}

const consts = (titles: string[]) => titles.map((title, index) => ({ const: String(index + 1), title }));
export const single = (title: string, options: string[]) => ({ type: "string", title, oneOf: consts(options) });
export const multi = (title: string, options: string[]) => ({ type: "array", title, items: { anyOf: consts(options) } });
export const other = (title: string) => ({ type: "string", title: "Other", description: `Optional free-form answer to: ${title}` });

/** `q<N>` and `q<N>_other` for each field, in the captured order. */
export function fields(...choices: { title: string }[]): Record<string, object> {
  return Object.fromEntries(choices.flatMap((choice, index) =>
    [[`q${index + 1}`, choice], [`q${index + 1}_other`, other(choice.title)]]));
}

export const ABC = fields(single("Which option do you prefer?", ["A", "B", "C"]));

/** An `elicitation/create` request as captured: exactly these params, no `_meta`. */
export function form(id: string, toolCallId: string | undefined, properties: object = ABC, params: object = {}) {
  return { id, method: "elicitation/create", params: {
    sessionId: "$S", ...(toolCallId !== undefined && { toolCallId }), mode: "form", message: "",
    requestedSchema: { type: "object", properties }, ...params,
  } };
}

export const send = (message: object) => ({ send: message });
export const reply = (id: string, expect: object) => ({ wait: id, expect });
export const END = { end: { stopReason: "end_turn" } };
export const script = (...steps: object[]) => "script:" + JSON.stringify({ steps });
