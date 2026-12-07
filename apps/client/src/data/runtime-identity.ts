// Which runtime a thread header or task record names, as the client labels it (§11.5).
import type { Runtime } from "./types";

const LABELS: Readonly<Record<string, Runtime>> = { claude: "Claude Code", codex: "Codex", dsh: "DSH", agy: "Antigravity" };
const KNOWN: ReadonlySet<string> = new Set(Object.values(LABELS));
const RUNTIME_ID = /^[A-Za-z0-9_.:-]{1,64}$/;

/**
 * The label for a runtime id. A header written before runtimes were named runs Claude Code. A runtime id this build does
 * not know is shown as the id itself: no catalog, permission cap or settings record is keyed by it, so the client offers
 * no model, effort or mode change for that thread. `labels` also accepts a label stored by an earlier cache.
 */
export function runtimeLabel(value: unknown, labels = false): Runtime {
  if (typeof value !== "string" || value === "") return "Claude Code";
  if (Object.hasOwn(LABELS, value)) return LABELS[value]!;
  if (labels && KNOWN.has(value)) return value as Runtime;
  return RUNTIME_ID.test(value) ? value as Runtime : "Claude Code";
}

/** A label this build knows: Claude Code, Codex, DSH or Antigravity. */
export function isKnownRuntime(label: string): boolean {
  return KNOWN.has(label);
}
