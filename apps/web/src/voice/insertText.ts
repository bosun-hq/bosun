const CJK = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const WORD = /[\p{L}\p{N}]/u;

/** A space, where two pieces of text would else run into each other. Chinese needs none. */
function gap(left: string, right: string): string {
  const [from, to] = [left.at(-1), right[0]];
  return from && to && !/[\s([{"'`@/]/.test(from) && !CJK.test(from) && WORD.test(to) && !CJK.test(to) ? " " : "";
}

/** `said` put into `text` at `at`, and where the cursor goes. */
export function insertText(text: string, at: number, said: string): { text: string; cursor: number } {
  const before = text.slice(0, at);
  const after = text.slice(at);
  const head = before + gap(before, said) + said;
  return { text: head + gap(head, after) + after, cursor: head.length };
}
