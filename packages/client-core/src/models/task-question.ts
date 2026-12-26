import type { TaskQuestion } from "../types.ts";

/** An open question of a subtask, from its card. */
export function readTaskQuestion(value: unknown): TaskQuestion | undefined {
  const { id, options, answer } = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  if (typeof id !== "string" || !id || answer) return undefined;
  const known = Array.isArray(options) ? options.filter((o): o is string => typeof o === "string" && o.trim() !== "") : [];
  return { id, options: [...new Set(known)] };
}
