// What is the Antigravity CLI's own about its questions (protocol §10.5, Questions): the versions whose questions are
// relayed, how its forms name their fields, how its question tool `ask_question` reads, which permission requests are
// refused before a card, and the notice codes. The grammar, the open requests and the heuristic are `adapters/acp/` and
// `secrets/tools.ts`; the routing is the generic managed-ACP adapter's.
import { AGY } from "../../runtimes/agy.ts";
import { FORM_CAPS, hasForbiddenCharacters, type QuestionHooks, type QuestionToolCall } from "../acp/elicitation.ts";
import { sha256B64u } from "../bind.ts";
import { AGY_FOLLOW_UPS_VERIFIED, AGY_QUESTION_VERSIONS } from "./versions.ts";

type Json = Record<string, unknown>;

/** The CLI's question tool. */
export const AGY_QUESTION_TOOL = "ask_question";

/** The most questions one call of the tool carries in the documented shape. */
const TOOL_QUESTIONS = 8;

interface Asked {
  question: string;
  options: string[];
  is_multi_select: boolean;
}

const isRecord = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);

const exactly = (value: unknown, ...keys: string[]): value is Json =>
  isRecord(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

const absent = (value: unknown) => value === undefined || value === null || (Array.isArray(value) && value.length === 0);

const shown = (value: unknown, bytes: number): value is string =>
  typeof value === "string" && value.trim() !== "" && Buffer.byteLength(value) <= bytes && !hasForbiddenCharacters(value);

const isAsked = (value: unknown): value is Asked =>
  exactly(value, "question", "options", "is_multi_select") && typeof value.is_multi_select === "boolean" &&
  shown(value.question, FORM_CAPS.textBytes) && Array.isArray(value.options) && value.options.length <= FORM_CAPS.entries &&
  value.options.every(option => shown(option, FORM_CAPS.optionTitleBytes));

/** The questions of a call in exactly the captured shape, every string displayable; undefined for anything else. */
function asked(call: Readonly<Json>): Asked[] | undefined {
  const { kind, rawInput, args, locations, content } = call;
  if (kind !== "other" || !absent(locations) || !absent(content) || !exactly(rawInput, "questions")) return;
  const { questions } = rawInput;
  if (!Array.isArray(questions) || questions.length < 1 || questions.length > TOOL_QUESTIONS || !questions.every(isAsked)) return;
  // `args`, when present, says exactly what `rawInput` says.
  if (args !== undefined && !Bun.deepEquals(args, rawInput, true)) return;
  if (Buffer.byteLength(JSON.stringify(questions)) > FORM_CAPS.questionsBytes) return;
  return questions;
}

function questionTool(call: Readonly<Json>): QuestionToolCall | undefined {
  if (call.name !== AGY_QUESTION_TOOL) return;
  const questions = asked(call);
  const digest = sha256B64u(String(call.toolCallId)).slice(0, 26);
  return {
    shape: questions ? "exact" : "other",
    followUps: runtimeGen => (questions ?? []).map((question, index) => ({
      request: `qft_${digest}_${index}`,
      questions: [{
        id: "q1", header: "", prompt: question.question, multiSelect: question.is_multi_select, allowOther: true,
        options: question.options.map(label => ({ label })),
      }],
      answer: null, delivery: "follow_up", runtimeGen,
    })),
    contentFreeRow: () => ({ server: AGY.id, name: AGY_QUESTION_TOOL, input: { withheld: "question not shown" }, output: null }),
  };
}

export const AGY_QUESTIONS: QuestionHooks = {
  versions: AGY_QUESTION_VERSIONS,
  switchKey: "agyQuestions",
  followUps: AGY_FOLLOW_UPS_VERIFIED,
  // `q<N>` is a choice and `q<N>_other` its free-text partner.
  formKeys: {
    parse(name) {
      const match = /^q([1-9][0-9]*)(_other)?$/.exec(name);
      return match ? { index: Number(match[1]), other: match[2] !== undefined } : undefined;
    },
  },
  questionTool,
  refusePermission(merged, params) {
    // The question tool is never approvable, and no listed version sends metadata Bosun would have to show.
    if (merged.name === AGY_QUESTION_TOOL) return "P1";
    const options = Array.isArray(params.options) ? params.options : [];
    if (Object.hasOwn(params, "_meta") || options.some(option => isRecord(option) && Object.hasOwn(option, "_meta"))) return "P2";
  },
  notices: {
    unavailable: { notice: "agy_question_unavailable", text: "A question from Antigravity could not be shown; Bosun did not answer it for you" },
    secret: { notice: "agy_secret_unsupported", text: "A question from Antigravity reads as asking for a credential, so Bosun did not show or answer it" },
  },
};
