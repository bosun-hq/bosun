// The runtime's thinking as one quiet line (Desktop-Thread, like a reasoning block): `思考了 12 秒` that opens to the text,
// `思考中` while it streams. A thought with no text (the runtime sent none, or redacted it) has nothing to open: it is plain
// text `已思考 12 秒` when the duration is known, and nothing at all otherwise. Pure, so the states are data.

export type ThoughtRow =
  /** A line that opens to the text. */
  | { mode: "text"; label: string; text: string }
  /** Still streaming: plain `思考中`, opening to the text once there is some. */
  | { mode: "streaming"; label: string; text: string }
  /** Nothing to open, but the duration is known: plain text. */
  | { mode: "plain"; label: string }
  /** Nothing to show and nothing to say. */
  | { mode: "none" };

/** The most a recorded reasoning duration may be (seven days, docs/protocol.md `reasoning`): anything above is not a duration. */
const LONGEST_MS = 604_800_000;

/** "12 秒", "1 分", "1 分 5 秒", "2 小时 3 分"; at least one second. Empty when the duration is unknown, invalid, zero or over the cap. */
export function thoughtDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0 || ms > LONGEST_MS) return "";
  const total = Math.max(1, Math.round(ms / 1000));
  if (total < 60) return `${total} 秒`;
  const minutes = Math.floor(total / 60) % 60;
  const seconds = total % 60;
  if (total < 3600) return `${minutes} 分${seconds ? ` ${seconds} 秒` : ""}`;
  // Hours read to the minute: the seconds are noise on a thought that long.
  const hours = Math.floor(total / 3600);
  return `${hours} 小时${minutes ? ` ${minutes} 分` : ""}`;
}

export function thoughtRow(input: { text?: string | undefined; streaming?: boolean | undefined; ms?: number | undefined }): ThoughtRow {
  const text = input.text?.trim() ? input.text : "";
  const duration = thoughtDuration(input.ms);
  if (input.streaming) return { mode: "streaming", label: "思考中", text };
  if (text) return { mode: "text", label: duration ? `思考了 ${duration}` : "思考过程", text };
  return duration ? { mode: "plain", label: `已思考 ${duration}` } : { mode: "none" };
}

/** Whether the row has text to open. */
export const opens = (row: ThoughtRow): row is Extract<ThoughtRow, { text: string }> => (row.mode === "text" || row.mode === "streaming") && row.text !== "";

/** A one-line preview of the provider's live summary, even when it has no heading. */
export function liveThoughtPreview(text: string | undefined): string | undefined {
  if (!text) return undefined;
  let last: string | undefined;
  const re = /\*\*([^\n*]{2,80})\*\*/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const clean = m[1]!.trim();
    if (clean) last = clean;
  }
  if (last) return last;
  const line = text.split("\n").findLast(value => value.trim() !== "")?.replace(/\*\*|__|`/g, "").trim();
  if (!line) return undefined;
  const chars = Array.from(line.slice(0, 161)).slice(0, 81);
  return chars.length > 80 ? `${chars.slice(0, 80).join("")}…` : line;
}

// --- consecutive thoughts are one row ---------------------------------------------------------------------------------------
// A runtime writes its thinking as several reasoning items in a row (Codex: four parts of one turn). With nothing visible
// between them they read as one thought: one row that keeps the first part's id, opens to all the texts, and says how long
// it all took only when every part has a duration to trust.

/** What one part gives the row: its text, whether it still streams, and its duration. */
export type ThoughtInput = { text?: string | undefined; streaming?: boolean | undefined; ms?: number | undefined };

/**
 * The row of a run of thoughts, first to last. Texts join in order with a blank line (a part with none adds nothing). The
 * row streams only while the LAST part does. The duration is the sum of the parts' and shows only when every part has a
 * valid one (a zero, an invalid or an over-cap part, or a sum over the cap, leaves it out: the line then reads 思考过程, and
 * a row with no text at all draws nothing). One part is exactly `thoughtRow`.
 */
export function thoughtGroupRow(parts: readonly ThoughtInput[]): ThoughtRow {
  if (parts.length === 1) return thoughtRow(parts[0]!);
  const text = parts.map(part => part.text?.trim() ?? "").filter(Boolean).join("\n\n");
  const trusted = parts.length > 0 && parts.every(part => thoughtDuration(part.ms) !== "");
  return thoughtRow({ text, streaming: !!parts.at(-1)?.streaming, ms: trusted ? parts.reduce((sum, part) => sum + part.ms!, 0) : undefined });
}
