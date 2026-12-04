// Which blocks of a message were written in front of the reader (#578). A long code block or table collapses behind an expand control
// only when it arrives complete (history, a reload); one that streamed in this app stays open for the rest of its life, because
// collapsing what a person was watching arrive is a jump. `SafeMarkdown` marks the blocks of a streaming message as they are numbered
// (before they are drawn); a row made again later, after the stream ended, still finds them marked. Keys are the blocks' own state keys
// (message id and place in the message); the set is bounded.
const MAX = 1_000;
const streamed = new Set<string>();

/** The state key of a code block of a message. */
export const codeStateKey = (id: string) => `code:${id}`;
/** The state key of a table (or other custom block) of a message: the message and the block's place among the custom blocks. */
export const tableStateKey = (scope: string, name: string, n: number | string) => `${scope}:${name}#${n}`;

export function markStreamed(key: string) {
  streamed.delete(key);
  streamed.add(key);
  for (const oldest of streamed) {
    if (streamed.size <= MAX) break;
    streamed.delete(oldest);
  }
}

export const wasStreamed = (key: string) => streamed.has(key);
