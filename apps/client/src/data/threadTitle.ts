// What a thread is called where a person reads it (sidebar, breadcrumb, window title, search): its own title,
// else the first line of its first prompt, else a placeholder. An id (`thr_…`) is never a name, so a title that is
// only an id counts as no title. Pure, no UI imports, nothing is fetched: the caller passes the prompt it already holds.

/** What a thread with neither a title nor a usable first prompt is called. A user title of exactly this text
 * reads as untitled, so a later first prompt may replace it. */
export const UNTITLED_THREAD = "新线程";

/** Longest prompt-derived title, in characters (code points, never inside a grapheme), ellipsis included. */
export const PROMPT_TITLE_MAX = 40;

// The ids the client meets, in the shapes their generators mint: `thr_`/`dev_`/`acc_` + 26 lowercase base32
// (packages/identity ids.ts, keys.ts), `prj_` + a slug (bosund projects.ts), `itm_` + a record id, `tsk_` + a UUID (or digits) with an
// optional `.aN` attempt suffix (bosund subtasks/tools.ts mints `tsk_` + a UUID), and UUIDs. A name
// that merely starts like one (`dev_server_fix`, `acc_balance`, `usr_alice`) is a name.
const ID_SHAPE = /^(?:(?:thr|dev|acc)_[a-z2-7]{26}|prj_[a-z0-9_-]{1,60}|itm_[a-z0-9]{8,}|tsk_(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9]+)(?:\.a[1-9][0-9]*)?|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/** True for a string that is an id and not a name. */
export function looksLikeId(value: string): boolean {
  return ID_SHAPE.test(value.trim());
}

// The ids no person writes as a name, in exactly the shapes their generators mint (packages/identity ids.ts; bosund thread.ts,
// run-progress.ts, subtasks/tools.ts): `thr_`/`dev_`/`acc_` + 26 base32, `itm_` + 26 base32 or a UUID, `tsk_` + a UUID with an optional
// attempt suffix, and UUIDs. A `prj_` id is a slug of the directory name (bosund projects/registry.ts), so it cannot be told from a
// project a person called `prj_notes`: projects are named through the registry (projects/label.ts), never by this check, and
// `itm_workspace`, `dev_server_fix` or `prj_notes` stay names. Used where text that was meant to be a name is checked before it is shown.
const OPAQUE_ID = /^(?:(?:thr|dev|acc)_[a-z2-7]{26}|itm_(?:[a-z2-7]{26}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|tsk_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\.a[1-9][0-9]*)?|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** True for a string that is one of the generated ids above and nothing a person would have typed. */
export function isOpaqueId(value: string): boolean {
  return OPAQUE_ID.test(value.trim());
}

/** A title that names the thread: not blank, not an id (nor the thread's own id), not the placeholder itself. */
export function hasOwnTitle(title: string | undefined | null, id?: string): title is string {
  const text = (title ?? "").trim();
  return text !== "" && text !== UNTITLED_THREAD && text !== id && !looksLikeId(text);
}

// --- credentials -------------------------------------------------------------------------------------------------
// A prompt may carry a key, and a title reaches the sidebar, the window title and the screen of a shared machine, so
// nothing that looks like a credential is promoted: a token-shaped word is dropped from the line, and a line that
// says "password is …" or holds a private key is cut where the secret starts.

const KEY_SHAPES = [
  /(?:^|[^A-Za-z0-9])(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/,
  /(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{16,}/,
  /xox[abprs]-[A-Za-z0-9-]{10,}/,
  /AKIA[0-9A-Z]{12,}/,
  /AIza[0-9A-Za-z_-]{20,}/,
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  /^[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@/i,
];

// Where the secret starts in a line: the text before it is kept, the rest never is.
const SECRET_FROM = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bbearer\s+[A-Za-z0-9._~+/=-]{12,}/i,
  // A password, whatever follows ("password: x", "password is x", "passwd=x").
  /\b(?:password|passwd|passphrase|pwd)s?\s*(?:[:=：]\s*\S{4,}|(?:is|was|are)\s+(?!(?:required|empty|wrong|invalid|incorrect|missing|too|not|correct|set|stored|saved|hashed|reset|expired|changed|ok|fine)\b)\S{4,})/i,
  /(?:密码|口令|密钥|秘钥|令牌)\s*(?:是|为|[:=：])\s*\S{3,}/,
  // A token or key: only when the value is long or mixes letters and digits ("token: 4000" is a number, not a key).
  /\b(?:secret|token|api[ _-]?key|apikey|credentials?)s?\s*(?:is|was|are|[:=：])\s*(?=\S*\d)(?=\S*[A-Za-z])\S{8,}/i,
  /\b(?:secret|token|api[ _-]?key|apikey|credentials?)s?\s*(?:is|was|are|[:=：])\s*\S{20,}/i,
];

/** Whether a word (punctuation already trimmed) is a key, a hash or a token rather than a name. Identifiers written
 * with letters in words (`fix-sidebar-title-flicker-2`, `UserAuthenticationServiceV2Impl`) are not. */
function secretWord(word: string): boolean {
  if (KEY_SHAPES.some((shape) => shape.test(word))) return true;
  if (word.length < 24 || !/^[A-Za-z0-9+/=_-]+$/.test(word)) return false;
  const count = (shape: RegExp) => (word.match(shape) ?? []).length / word.length;
  const digits = count(/[0-9]/g);
  // Separated words with a few digits are identifiers; mostly digits and letters is a key or a hash.
  if (/[-_]/.test(word)) return digits >= 0.3 && /[A-Za-z]/.test(word);
  if (/^[A-Za-z]{32,}$/.test(word)) return true;
  return digits >= 0.3 || (digits > 0 && count(/[A-Z]/g) >= 0.25 && count(/[a-z]/g) >= 0.25);
}

/** The part of a line that is safe to show, and whether anything was removed. */
function withoutSecrets(line: string): { text: string; found: boolean } {
  let found = false;
  let text = line;
  for (const shape of SECRET_FROM) {
    const at = text.search(shape);
    if (at !== -1) {
      text = text.slice(0, at);
      found = true;
    }
  }
  text = text.replace(/[^\s"'`()[\]{}<>,;]+/g, (word) => {
    if (!secretWord(word.replace(/^[.:!?]+|[.:!?]+$/g, ""))) return word;
    found = true;
    return "";
  });
  return { text, found };
}

// --- the prompt line ---------------------------------------------------------------------------------------------

// Control, bidirectional and zero-width characters have no place in a title (they hide text or reorder it). ZWJ and
// ZWNJ stay: emoji sequences and some scripts need them.
const INVISIBLE = /[\p{Cc}\p{Bidi_Control}\u200b\u2060\ufeff\u00ad\u2028\u2029]/gu;
// Of those, the ones that separate words (tab, vertical tab, form feed, NEL, line and paragraph separator) and the line breaks.
const SPACING = new Set([9, 0x0b, 0x0c, 0x85, 0x2028, 0x2029]);
const LINE_BREAKS = new Set([9, 10, 13, 0x0b, 0x0c, 0x85, 0x2028, 0x2029]);
const EXTENDS = /^[\p{M}\u200d\u200c\ufe0e\ufe0f\u{1f3fb}-\u{1f3ff}\u{e0020}-\u{e007f}]$/u;
const REGIONAL = /^[\u{1f1e6}-\u{1f1ff}]$/u;

/** One line of a prompt with its markdown and noise removed; empty when nothing readable is left. */
function plain(line: string): string {
  return line
    .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>\n]+>/g, "")
    .replace(/\[(?:附件|图片|文件|image|img|file|attachment)[^\]]*\]/gi, "")
    .replace(/(?:^|\s)@(?:file|image|attachment):\S+/gi, " ")
    .replace(/`+|\*+|~~|__/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** The first `max` characters of `chars`, never ending inside a combining, ZWJ, variation-selector, skin-tone or
 * flag sequence. */
function cut(chars: string[], max: number): string[] {
  let end = Math.min(max, chars.length);
  const regional = (at: number) => at >= 0 && at < chars.length && REGIONAL.test(chars[at]!);
  while (end > 0 && end < chars.length && (EXTENDS.test(chars[end]!) || chars[end - 1] === "\u200d")) end--;
  if (end > 0 && end < chars.length && regional(end - 1) && regional(end)) {
    let run = 0;
    while (regional(end - 1 - run)) run++;
    if (run % 2 === 1) end--;
  }
  return chars.slice(0, end);
}

/** The title a prompt gives its thread: its first readable line, whitespace collapsed, at most `max` characters.
 * Fenced code, quoted references and attachment markers are skipped. A credential-looking word is dropped from its
 * line; a line that held one is the last one considered, because what follows it is not safe to promote either.
 * Empty when there is nothing to show. */
export function promptTitle(prompt: string | undefined | null, max = PROMPT_TITLE_MAX): string {
  let fenced = false;
  for (const raw of (prompt ?? "").split(/\r?\n/)) {
    if (/^\s*(?:```|~~~)/.test(raw)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    // The composer's reference chips lead a message as `> ` lines: they quote something, they do not say what is asked.
    if (/^\s*>/.test(raw)) continue;
    const visible = raw.replace(INVISIBLE, (char) => (SPACING.has(char.codePointAt(0)!) ? " " : ""));
    const { text, found } = withoutSecrets(visible);
    const line = plain(text);
    if (!line || !/[\p{L}\p{N}]/u.test(line) || looksLikeId(line)) {
      if (found) return "";
      continue;
    }
    const chars = Array.from(line);
    return chars.length > max ? `${cut(chars, max - 1).join("").trimEnd()}…` : line;
  }
  return "";
}

/** The name a record's own title gives: its first non-empty line as written (angle brackets, backticks and markdown stay), with
 * only control characters, extra whitespace and credential-looking words removed, cut at `max` characters. Empty when the line is
 * blank, an id, a quoted reference or a code fence (those are not what the work is called). */
export function explicitTitle(title: string | undefined | null, max = PROMPT_TITLE_MAX): string {
  const line = (title ?? "").split(/\r?\n/)
    .map((part) => part.replace(INVISIBLE, (char) => (SPACING.has(char.codePointAt(0)!) ? " " : "")).trim()).find(Boolean) ?? "";
  if (/^(?:>|```|~~~)/.test(line)) return "";
  const clean = withoutSecrets(line).text.replace(/\s+/g, " ").trim();
  if (!clean || !/[\p{L}\p{N}]/u.test(clean) || looksLikeId(clean)) return "";
  const chars = Array.from(clean);
  return chars.length > max ? `${cut(chars, max - 1).join("").trimEnd()}…` : clean;
}

/** The first non-empty line of a title, control characters removed: a multi-line title shows its first line. */
function titleLine(title: string): string {
  return (title.replace(INVISIBLE, (char) => (LINE_BREAKS.has(char.codePointAt(0)!) ? "\n" : "")).split("\n")
    .map((line) => line.trim()).find(Boolean)) ?? "";
}

/** The name to show for a thread: its title (first line) when it has one, else its first prompt, else the
 * placeholder (`fallback`, for a row that is not a thread, such as a subtask). */
export function threadDisplayTitle(
  { title, firstPrompt, id, fallback = UNTITLED_THREAD }: { title?: string | null | undefined; firstPrompt?: string | null | undefined; id?: string | undefined; fallback?: string | undefined },
): string {
  const own = titleLine(title ?? "");
  if (hasOwnTitle(own, id)) return own;
  return promptTitle(firstPrompt) || fallback;
}

/** True when `threadDisplayTitle` would name the thread by its prompt: a title the thread was not given, which stays
 * off the lock screen and out of notifications. */
export function namedByPrompt({ title, firstPrompt, id }: { title?: string | null | undefined; firstPrompt?: string | null | undefined; id?: string | undefined }): boolean {
  return !hasOwnTitle(titleLine(title ?? ""), id) && promptTitle(firstPrompt) !== "";
}

/** The title an OS notification may show for a thread: one the thread was given. A name taken from the first prompt, or
 * the placeholder, is not one, so the notification keeps its neutral title. */
export function notifiableTitle(thread: { title: string; id: string; promptTitled?: true | undefined }): string | undefined {
  return thread.promptTitled || !hasOwnTitle(thread.title, thread.id) ? undefined : thread.title;
}
