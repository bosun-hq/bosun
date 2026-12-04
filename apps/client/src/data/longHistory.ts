// Deterministic history for the 5,000-message performance test with paragraphs, TypeScript,
// diffs, Markdown tables and lists.
import type { TimelineItem } from "./types";

let seed = 42;
const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
const pick = <T,>(xs: T[]) => xs[Math.floor(rand() * xs.length)]!;
const words =
  "the agent ran tests on dev-vm and found a signature mismatch in the callback handler while the client kept streaming tokens to the phone".split(
    " ",
  );
const sentence = (n: number) => Array.from({ length: n }, () => pick(words)).join(" ") + ".";
const para = (s: number) => Array.from({ length: s }, () => sentence(6 + Math.floor(rand() * 12))).join(" ");

const code = () =>
  "```ts\n" +
  Array.from({ length: 8 + Math.floor(rand() * 16) }, (_, i) => `const v${i} = await verify(body, sig${i}); // ${pick(words)}`).join("\n") +
  "\n```";
const diff = () =>
  "```diff\n@@ -88,7 +88,9 @@\n" +
  Array.from(
    { length: 6 + Math.floor(rand() * 10) },
    (_, i) => `${i % 3 === 0 ? "-" : i % 3 === 1 ? "+" : " "}    raw = request.body  # ${pick(words)}`,
  ).join("\n") +
  "\n```";
const table = () =>
  "| Check | Result | Time |\n|---|---|---|\n" +
  Array.from(
    { length: 3 + Math.floor(rand() * 5) },
    (_, i) => `| test_${i}_${pick(words)} | ${rand() > 0.2 ? "pass" : "fail"} | ${Math.floor(rand() * 900)} ms |`,
  ).join("\n");

/** `n` alternating user / assistant messages, ids `h0`…`h{n-1}`. */
export function longHistory(n: number): TimelineItem[] {
  seed = 42;
  const out: TimelineItem[] = [];
  for (let i = 0; i < n; i++) {
    if (i % 2 === 0) {
      out.push({ kind: "user", id: `h${i}`, md: sentence(5 + Math.floor(rand() * 20)) });
      continue;
    }
    const kind = rand();
    const md =
      kind < 0.35
        ? para(1 + Math.floor(rand() * 4))
        : kind < 0.55
          ? `${para(1)}\n\n${code()}\n\n${para(1)}`
          : kind < 0.7
            ? `${para(1)}\n\n${diff()}`
            : kind < 0.82
              ? `${para(1)}\n\n${table()}`
              : `**Plan**\n\n- ${sentence(8)}\n- ${sentence(9)}\n- ${sentence(7)}\n\n${para(2)}`;
    out.push({ kind: "assistant", id: `h${i}`, md, streaming: false });
  }
  return out;
}

/** A long streamed reply (~400 tokens, as the spike's tail). */
export function longReply(): string {
  seed = 7;
  return `${para(3)}\n\n${code()}\n\n${para(4)}\n\n${table()}\n\n${para(5)}`;
}
