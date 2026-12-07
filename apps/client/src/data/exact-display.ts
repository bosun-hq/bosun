// What a native-mediated approval card shows (Antigravity, DSH): the action its signature is bound to, in a form that maps back to
// exactly one value. Nothing is trimmed, clipped, summarised or left out.
//
// Every scalar is a JSON literal: a string in quotes, with a backslash as `\\`, a quote as `\"`, a line break as `\n` (followed by a
// visual break that is not part of the text), and every character that would not show or would show as something else (a control,
// a bidirectional override, a zero-width or other format character, a separator, a space other than U+0020) as a JSON escape. A
// string that is not in Unicode NFC form also has each combining mark, conjoining jamo and character NFC would replace escaped, so
// canonically equivalent strings read differently. Numbers, booleans and null are bare, so `1` and `"1"` differ; empty arrays and
// objects are `[]` and `{}`, any other array or object is expanded field by field. The plain text of a value (spoken, copied,
// listed) is exactly the literal, and `JSON.parse` of it gives the value back. Escapes and quotes are `marked` spans drawn in their
// own style, which helps reading; the text alone is already unambiguous. Labels of the call's fields are full field paths
// (`rawInput.query`, `locations[0].line`, `rawInput["a.b"]`), a key that is not a plain name quoted by the same rules.

/** One run of a shown value. `mark`: an escape ("escape"), a quote, bracket or non-string value ("value"), or a visual line break
 * that is drawn but is not part of the text ("break"). */
export type ExactSpan = { text: string; mark?: "escape" | "value" | "break" };
/** One field: its label (a card label, or the field's full path) and its whole value. */
export type ExactRow = { label: ExactSpan[]; value: ExactSpan[] };
/** A group of rows; the card's own rows have no title. */
export type ExactSection = { title: string; rows: ExactRow[] };
/** What the card shows for the action: its title line, the note under it, plain notes on what an approval covers, and every
 * bound field. */
export type ExactView = { title: string; note: string; notes?: string[]; sections: ExactSection[] };

const NAMED_ESCAPES: Readonly<Record<string, string>> = { "\t": "\\t", "\r": "\\r", "\f": "\\f", "\b": "\\b", "\n": "\\n", "\"": "\\\"", "\\": "\\\\" };
const HIDDEN = /^[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}\p{Zl}\p{Zp}\p{Zs}]$/u;
// Characters that draw nothing although their category says otherwise: combining grapheme joiner, Hangul fillers, the braille
// blank, variation selectors, Mongolian free variation selectors.
const BLANK = /^[͏ᅟᅠ឴឵᠋-᠍᠏⠀ㅤ︀-️ﾠ\u{e0100}-\u{e01ef}]$/u;
// What canonical composition joins or reorders: combining marks and conjoining Hangul jamo.
const COMPOSING = /^[\p{M}ᄀ-ᇿꥠ-꥿ힰ-퟿]$/u;

/** Whether a character is shown as an escape rather than as itself, wherever it appears. */
export function hiddenChar(char: string): boolean {
  return char !== " " && char !== "\n" && (HIDDEN.test(char) || BLANK.test(char));
}

/** A character's JSON escape: `\t`, `\n`, `\"`, `\\` …, `‮`; one beyond the Basic Multilingual Plane as its surrogate pair. */
export function escapeOf(char: string): string {
  const named = NAMED_ESCAPES[char];
  if (named) return named;
  let out = "";
  for (let i = 0; i < char.length; i++) out += `\\u${char.charCodeAt(i).toString(16).padStart(4, "0")}`;
  return out;
}

/** A string as a quoted literal: quotes, literal runs, escapes, and a visual break after each `\n`. */
export function exactText(value: string): ExactSpan[] {
  const spans: ExactSpan[] = [{ text: "\"", mark: "value" }];
  const composed = value.normalize("NFC") === value;
  for (const char of value) {
    const escaped = char === "\"" || char === "\\" || char === "\n" || hiddenChar(char) ||
      (!composed && (COMPOSING.test(char) || char.normalize("NFC") !== char));
    if (escaped) {
      spans.push({ text: escapeOf(char), mark: "escape" });
      if (char === "\n") spans.push({ text: "\n", mark: "break" });
      continue;
    }
    const last = spans[spans.length - 1]!;
    if (!last.mark) last.text += char;
    else spans.push({ text: char });
  }
  spans.push({ text: "\"", mark: "value" });
  return spans;
}

/** A leaf value: a string as its literal; a number, boolean, null, [] or {} bare and marked. */
function scalar(value: unknown): ExactSpan[] {
  if (typeof value === "string") return exactText(value);
  if (value === null) return [{ text: "null", mark: "value" }];
  if (typeof value === "number") return [{ text: Object.is(value, -0) ? "-0" : String(value), mark: "value" }];
  if (typeof value === "boolean" || typeof value === "bigint") return [{ text: String(value), mark: "value" }];
  if (Array.isArray(value)) return [{ text: "[]", mark: "value" }];
  if (typeof value === "object") return [{ text: "{}", mark: "value" }];
  return [{ text: String(value), mark: "value" }];
}

/** Whether a key is written as `.key`: a plain name in NFC with no character that would be escaped. */
const plainKey = (key: string) =>
  /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(key) && key.normalize("NFC") === key && ![...key].some(hiddenChar);

/** A path segment for a key: `.key` for a plain name, `["key"]` with the key as a quoted literal otherwise. */
function keySpans(key: string): ExactSpan[] {
  if (plainKey(key)) return [{ text: `.${key}` }];
  return [{ text: "[", mark: "value" }, ...exactText(key), { text: "]", mark: "value" }];
}

/** Merges adjacent unmarked spans. */
function joined(spans: ExactSpan[]): ExactSpan[] {
  const out: ExactSpan[] = [];
  for (const span of spans) {
    const last = out[out.length - 1];
    if (last && !last.mark && !span.mark) last.text += span.text;
    else out.push({ ...span });
  }
  return out;
}

/**
 * Every leaf of a value as a row, in the order given, labelled with its full path from `root`: an object's keys, an array's
 * indexes. Empty objects and arrays are leaves. Iterative, so a deeply nested value cannot exhaust the stack.
 */
export function exactFields(root: string | ExactSpan[], value: unknown): ExactRow[] {
  type Path = { parent: Path | undefined; spans: ExactSpan[] };
  const rows: ExactRow[] = [];
  // Each step links to its parent, so a deep value costs one path per leaf, not a copy per level.
  const stack: { path: Path; value: unknown }[] = [{ path: { parent: undefined, spans: typeof root === "string" ? [{ text: root }] : root }, value }];
  const label = (path: Path) => {
    const parts: ExactSpan[][] = [];
    for (let at: Path | undefined = path; at; at = at.parent) parts.push(at.spans);
    return joined(parts.reverse().flat());
  };
  while (stack.length) {
    const { path, value: current } = stack.pop()!;
    const children: { path: Path; value: unknown }[] = [];
    if (Array.isArray(current)) current.forEach((entry, index) => children.push({ path: { parent: path, spans: [{ text: `[${index}]` }] }, value: entry }));
    else if (current !== null && typeof current === "object") {
      for (const [key, entry] of Object.entries(current)) children.push({ path: { parent: path, spans: keySpans(key) }, value: entry });
    }
    if (!children.length) {
      if (current !== undefined) rows.push({ label: label(path), value: scalar(current) });
      continue;
    }
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
  }
  return rows;
}

/** A card row: the card's own label and the field's value, a structured value expanded under the label like any other field. */
const own = (label: string, value: unknown): ExactRow[] => exactFields(label, value);

/** The fields of a native call the card names in its own rows or sections; every other field is shown under 其他字段. */
const NAMED = new Set(["toolCallId", "name", "kind", "title", "rawInput", "args", "locations"]);
/** The fields of a bound tool action the card shows elsewhere: the server (the card's runtime) and the call itself. */
const ACTION_SHOWN = new Set(["server", "input"]);

/**
 * The card's own rows for the fields of a bound action other than its call: the request's name (请求名称), the directory (目录)
 * and every other field under `action`. `skip` names fields shown elsewhere on the card.
 */
export function exactActionRows(action: Record<string, unknown>, skip: ReadonlySet<string> = ACTION_SHOWN): ExactRow[] {
  return Object.entries(action).filter(([key]) => !skip.has(key)).flatMap(([key, value]) =>
    key === "name" ? own("请求名称", value) : key === "cwd" ? own("目录", value)
      : exactFields([{ text: "action" }, ...keySpans(key)], value));
}

/**
 * The sections of a native tool call (`action.input` of an Antigravity or DSH `tool` approval): the card's own rows (tool, kind,
 * title, call id, then `ownRows`), the call's input (`rawInput`, `args`), each location with all its fields, and every other
 * field of the call under `call`. A call that is not an object, or is an empty one, is shown whole as `action.input`, so an
 * explicit `{}` differs from an omitted call.
 */
export function exactCallSections(call: unknown, ownRows: ExactRow[] = []): ExactSection[] {
  if (call === null || typeof call !== "object" || Array.isArray(call) || Object.keys(call).length === 0) {
    return [{ title: "", rows: ownRows }, { title: "调用输入", rows: exactFields("action.input", call) }]
      .filter(section => section.rows.length);
  }
  const fields = call as Record<string, unknown>;
  const sections: ExactSection[] = [{ title: "", rows: [
    ...own("工具", fields.name), ...own("类型", fields.kind), ...own("标题", fields.title), ...own("调用 ID", fields.toolCallId),
    ...ownRows,
  ] }];
  const input = [...exactFields("rawInput", fields.rawInput), ...exactFields("args", fields.args)];
  if (input.length) sections.push({ title: "调用输入", rows: input });
  const locations = exactFields("locations", fields.locations);
  if (locations.length) sections.push({ title: "位置", rows: locations });
  const rest = Object.entries(fields).filter(([key]) => !NAMED.has(key))
    .flatMap(([key, value]) => exactFields([{ text: "call" }, ...keySpans(key)], value));
  if (rest.length) sections.push({ title: "其他字段", rows: rest });
  return sections.filter(section => section.rows.length);
}

/** The sections of a bound tool action: its call, with the action's own other fields (name, directory …) among the card's rows. */
export function exactToolSections(action: Record<string, unknown>): ExactSection[] {
  return exactCallSections(action.input, exactActionRows(action));
}

/**
 * The sections of a typed native approval (a command or a file change): the directory, the bound action and each change. With
 * `boundCwd` the directory is the action's own `cwd`, the one the signature covers; otherwise the record's `cwd`.
 */
export function exactTypedSections(data: Record<string, unknown>, boundCwd = false): ExactSection[] {
  const action = data.action;
  const fields = action !== null && typeof action === "object" && !Array.isArray(action) ? action as Record<string, unknown> : undefined;
  const cwd = boundCwd ? fields?.cwd : data.cwd;
  const shown = boundCwd && fields ? Object.fromEntries(Object.entries(fields).filter(([key]) => key !== "cwd")) : action;
  const sections: ExactSection[] = [{ title: "", rows: own("目录", cwd) }];
  const bound = exactFields("action", shown);
  if (bound.length) sections.push({ title: "批准的操作", rows: bound });
  const changes = exactFields("changes", data.changes);
  if (changes.length) sections.push({ title: "改动", rows: changes });
  return sections.filter(section => section.rows.length);
}

/** Spans as text, for a screen reader and for places that take a string: exactly the literal, without the visual breaks. */
export function spansText(spans: readonly ExactSpan[]): string {
  return spans.map(span => span.mark === "break" ? "" : span.text).join("");
}

/** A view's rows as `[label, value]` strings, for places that list rows as text. */
export function exactArgs(view: ExactView): [string, string][] {
  return view.sections.flatMap(section => section.rows.map((row): [string, string] => [spansText(row.label), spansText(row.value)]));
}

/** Everything a view shows, as plain text, one line per row: two views that differ anywhere give different text. */
export function exactPlainText(view: ExactView): string {
  const lines = [view.title, view.note, ...(view.notes ?? [])];
  for (const section of view.sections) {
    if (section.title) lines.push(section.title);
    for (const row of section.rows) lines.push(`${spansText(row.label)}：${spansText(row.value)}`);
  }
  return lines.join("\n");
}
