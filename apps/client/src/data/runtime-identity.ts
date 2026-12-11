// Which runtime a thread header or task record names, as the client labels it (§11.5).
import { DEFAULT_RUNTIME, runtimeById, runtimeByLabel } from "./runtime-registry";
import type { Runtime } from "./types";

const RUNTIME_ID = /^[A-Za-z0-9_.:-]{1,64}$/;

/**
 * The label for a runtime id. A header written before runtimes were named runs Claude Code. A runtime id this build does
 * not know is shown as the id itself: no catalog, permission cap or settings record is keyed by it, so the client offers
 * no model, effort or mode change for that thread. `labels` also accepts a label stored by an earlier cache.
 */
export function runtimeLabel(value: unknown, labels = false): Runtime {
  if (typeof value !== "string" || value === "") return DEFAULT_RUNTIME;
  const known = runtimeById(value);
  if (known) return known.label;
  if (labels && runtimeByLabel(value)) return value as Runtime;
  return RUNTIME_ID.test(value) ? value as Runtime : DEFAULT_RUNTIME;
}

/** A label this build knows (data/runtime-registry.ts). */
export function isKnownRuntime(label: string): boolean {
  return !!runtimeByLabel(label);
}
