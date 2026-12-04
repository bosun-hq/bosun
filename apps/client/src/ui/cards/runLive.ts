// Whether a tool run is live. Liveness comes from the turn (data/tool-run.ts `liveRuns`, a memo of the store): while the thread
// works, the runs after the last message that started a turn are the turn's, and the trailing one is where the agent is.
// A call that says "running" in any other run, or once the thread is idle, is a record that never settled and never spins.
import type { TimelineItem } from "../../data/types";
import type { Store } from "../../store";

export type RunLife = { /** A call of it may really be running. */ turn: boolean; /** The agent is working in it. */ trailing: boolean };
const NONE: RunLife = { turn: false, trailing: false };

const known = new WeakMap<readonly TimelineItem[], Set<string>>();

/** `running`: whether the run holds a call that is still running; only such a run outside the turn is looked up further. */
export function runLife(store: Store, id: string, running: boolean): RunLife {
  if (!store.working()) return NONE;
  const runs = store.liveRuns();
  if (runs.ids.has(id)) return { turn: true, trailing: runs.trailing === id };
  if (!running) return NONE;
  // A run the thread's own rows do not hold is a subagent's transcript, which works while the thread does.
  const items = store.displayItems();
  let ids = known.get(items);
  if (!ids) known.set(items, ids = new Set(items.map(item => item.id)));
  return ids.has(id) ? NONE : { turn: true, trailing: false };
}
