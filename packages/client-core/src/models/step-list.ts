import type { StepListItem } from "../types.ts";

const STATES = { completed: "done", running: "running" } as const;

/** A `plan` record: the steps that an agent works through, or a plan it wrote as a text. */
export function stepListItem(id: string, status: unknown, data: Record<string, unknown>, ts: number): StepListItem | null {
  const steps = (Array.isArray(data.steps) ? data.steps : []).flatMap(row => {
    const { text, status } = (row ?? {}) as { text?: unknown; status?: unknown };
    if (typeof text !== "string" || !text.trim()) return [];
    return [{ text, state: (Object.hasOwn(STATES, String(status)) && STATES[status as keyof typeof STATES]) || "pending" as const }];
  });
  const md = typeof data.text === "string" ? data.text : "";
  return steps.length || md.trim() ? { kind: "step_list", id, md, steps, active: status === "running", ts } : null;
}
