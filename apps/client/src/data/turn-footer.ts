// One agent turn is one assistant message (as in T3 Code and the Codex app): the commentary the agent writes between tool calls
// belongs to the turn and has no footer of its own; the one footer (machine · agent, copy, quote, time) sits under the turn's
// last assistant message, the final answer.
//
// A turn is what lies between two user messages, tied to the records' own identity, never to timing:
//   - a user message that is not a steer starts a new turn (a queued message, or a new prompt after an interrupted turn);
//   - a steer goes into the running turn (docs/protocol.md §5.9), so it does not end it;
//   - two assistant messages that both name a `run` and name different ones are different turns;
//   - one that names no run (a live frame, an imported record) joins the turn it sits in.
// A subagent's messages belong to its own card, not to the thread's turns.
import type { TimelineItem } from "./types";

export type TurnFooters = {
  /** The ids of the assistant messages that carry the footer: the last assistant message of each turn. */
  owners: ReadonlySet<string>;
  /** The owner of the turn at the end of the thread, if that turn has an assistant message: the one still open while it works. */
  tail: string | undefined;
  /** True when `tail` is also the last visible timeline item (not commentary already followed by tools or thinking). */
  tailIsLast: boolean;
};

export function turnFooters(items: readonly TimelineItem[]): TurnFooters {
  const owners = new Set<string>();
  let last: { id: string; run: string | undefined } | undefined;
  const close = () => {
    if (last) owners.add(last.id);
    last = undefined;
  };
  for (const item of items) {
    if (item.kind === "user" || item.kind === "task_result") {
      if (!item.steer && !item.subagent) close();
    } else if (item.kind === "assistant" && !item.subagent) {
      if (last && last.run !== undefined && item.run !== undefined && last.run !== item.run) close();
      last = { id: item.id, run: item.run ?? last?.run };
    }
  }
  const tail = last?.id;
  const tailIsLast = tail !== undefined && items[items.length - 1]?.id === tail;
  close();
  return { owners, tail, tailIsLast };
}
