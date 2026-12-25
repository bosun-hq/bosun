import type { QuestionPrompt } from "../types.ts";

/** Reads the `questions` array of a signed `question` record. */
export function parseQuestionPrompts(raw: unknown): QuestionPrompt[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((q): q is Record<string, unknown> => Boolean(q && typeof q === "object"))
    .map((q, idx) => ({
      id: typeof q.id === "string" ? q.id : `q_${idx}`,
      header: typeof q.header === "string" ? q.header : "确认项",
      prompt: typeof q.prompt === "string" ? q.prompt : "",
      multiSelect: Boolean(q.multiSelect ?? q.multi_select),
      allowOther: Boolean(q.allowOther ?? q.allow_other),
      options: Array.isArray(q.options)
        ? (q.options as Record<string, unknown>[]).map(o => ({
            label: typeof o.label === "string" ? o.label : "",
            ...(typeof o.description === "string" ? { description: o.description } : {}),
            ...(o.recommended === true ? { recommended: true } : {}),
            ...(typeof o.preview === "string" && o.preview ? { preview: o.preview } : {}),
          }))
        : [],
    }));
}
