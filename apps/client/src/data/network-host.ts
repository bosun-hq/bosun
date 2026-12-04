// The host a Claude Code sandbox asks to reach (tool `SandboxNetworkAccess`, input `{ host }`; the auto-mode classifier's
// own call adds `port`), and the rules for any text the agent supplies and a card shows. The host is UNTRUSTED text: it is
// drawn as plain text, never as a link, with no invisible or direction-changing character in it, in its ASCII (punycode)
// form so a look-alike letter cannot pass for a Latin one, and whole: a long host wraps, it is never cut in the middle or
// at its registrable end. Pure text; nothing is logged.

/** Claude Code's name for the network permission the sandbox asks for. */
export const SANDBOX_NETWORK_TOOL = "SandboxNetworkAccess";
/** What the card is titled. */
export const NETWORK_TITLE = "允许访问网络";

/** Control (C0, DEL, C1), format (bidi marks and isolates, zero-width, BOM, tags) and line or paragraph separators. */
const UNTRUSTED = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** `text` without any character that can hide or reorder what is shown, and whether any was there. */
export function stripUntrusted(text: string): { text: string; removed: boolean } {
  const clean = text.replace(UNTRUSTED, "");
  return { text: clean, removed: clean.length !== text.length };
}

/** `text` cut to at most `max` characters with an ellipsis, never between the halves of a surrogate pair. */
export function clipText(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return `${text.slice(0, end)}…`;
}

/** One untrusted value on one line: line breaks and tabs become a space, anything else invisible is removed. */
export function plainValue(text: string): string {
  return stripUntrusted(text.replace(/\s+/g, " ")).text;
}

export type NetworkHost = {
  /** What the main line says: the host, and `:port` where there is one. */
  text: string;
  /** Why it is not exactly what was sent, in words; absent when it is. */
  note?: string;
};

const REMOVED = "已移除不可见字符";
const PUNYCODE = "已转为 ASCII（punycode）形式";
const UNPARSED = "无法解析为主机名，按原样显示";
const NO_HOST = "没有给出主机名";

/** Past this a host or a search query is cut for the card, with a visible note; the whole input stays in 查看原始参数. */
export const HOST_LIMIT = 2_048;

/** The note of a text cut at a limit: never silent. */
export const cutNote = (full: number): string => `已截断，共 ${full} 字符，完整内容在 查看原始参数`;

/** `text` cut at `limit` characters, not between the halves of a surrogate pair. */
export function cutAt(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const last = text.charCodeAt(limit - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit);
}

const NON_ASCII = /[^\x00-\x7f]/;
const HALF_WIDTH = "已转为半角";
const DOT = "末尾的点已保留";
const STILL_NON_ASCII = "含非 ASCII 字符";

const HOST = /^(?:(?:\*\.)?[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.?|\[[0-9a-f:.]+\])$/;

/** The hostname `new URL` makes of a host: lower case, punycode, a number in its canonical form; undefined when it is not a hostname. */
function punycoded(host: string): string | undefined {
  try {
    const name = new URL(`http://${host}`).hostname;
    return HOST.test(name) ? name : undefined;
  } catch {
    return undefined;
  }
}

/** The port the input names (a number or its digits), if it is one a connection can use. */
const portOf = (value: unknown): string | undefined => {
  const digits = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  return /^\d{1,5}$/.test(digits) && Number(digits) >= 1 && Number(digits) <= 65535 ? String(Number(digits)) : undefined;
};

/** The host and port of a `SandboxNetworkAccess` input, ready to show. A host that does not parse is shown as sent
 * (cleaned of invisible characters) and says so; a missing host says so. */
export function sandboxNetworkTarget(input: unknown): NetworkHost {
  const fields = input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
  const full = typeof fields.host === "string" ? fields.host : "";
  const sent = cutAt(full, HOST_LIMIT);
  const { text: cleaned, removed } = stripUntrusted(sent);
  const raw = cleaned.trim();
  /** The result: its text, and the notes (what was removed, what was converted) in words, when there are any. */
  const result = (text: string, ...more: string[]): NetworkHost => {
    const note = [...(removed ? [REMOVED] : []), ...(sent.length < full.length ? [cutNote(full.length)] : []), ...more].join("；");
    return note ? { text, note } : { text };
  };
  if (!raw) return result(NO_HOST);
  // "[::1]:8080", "example.com:8443" or a bare address.
  const bracket = /^(\[[^\]]*\])(?::(\d{1,5}))?$/.exec(raw);
  const suffixed = /^([^:]+):(\d{1,5})$/.exec(raw);
  const hostPart = bracket?.[1] ?? suffixed?.[1] ?? (/^[0-9a-fA-F:.]*:[0-9a-fA-F:.]*$/.test(raw) ? `[${raw}]` : raw);
  const written = bracket?.[2] ?? suffixed?.[2];
  const field = portOf(fields.port);
  const unparsed = (): NetworkHost => {
    // The name on its own, when it parses, still goes to ASCII; whatever non-ASCII is left says so.
    const lead = /^[^\s/?#@\\%^|<>:]+/.exec(raw)?.[0] ?? "";
    const ascii = lead && NON_ASCII.test(lead) ? punycoded(lead) : undefined;
    const text = ascii ? ascii + raw.slice(lead.length) : raw;
    return result(text, UNPARSED, ...(ascii ? [ascii.includes("xn--") ? PUNYCODE : HALF_WIDTH] : []), ...(NON_ASCII.test(text) ? [STILL_NON_ASCII] : []));
  };
  // A port that is not 1 to 65535, or a colon that is not a port's, is not something to guess at.
  if ((fields.port !== undefined && fields.port !== null && field === undefined) || (written !== undefined && portOf(written) === undefined) ||
      (!hostPart.startsWith("[") && hostPart.includes(":"))) return unparsed();
  if (!hostPart || /[\s/?#@\\%^|<>]/.test(hostPart)) return unparsed();
  const hostname = punycoded(hostPart);
  if (!hostname) return unparsed();
  const notes: string[] = [];
  if (NON_ASCII.test(hostPart)) notes.push(hostname.includes("xn--") ? PUNYCODE : HALF_WIDTH);
  // Only where the name was rewritten beyond letter case (a number in hex, octal or short form, a compressed address): the original too.
  else if (hostname !== hostPart.toLowerCase()) notes.push(`已规范化，原写法 ${hostPart}`);
  if (hostname.endsWith(".") && !hostname.endsWith("..")) notes.push(DOT);
  // A port written with leading zeros is shown as the number it is, and says so.
  for (const digits of [typeof fields.port === "number" ? "" : typeof fields.port === "string" ? fields.port.trim() : "", written ?? ""]) {
    if (/^0\d/.test(digits) && portOf(digits)) notes.push(`已规范化，原写法 端口 ${digits}`);
  }
  // Two ports that disagree are both shown, the one the input names as its own first.
  const portWritten = portOf(written);
  if (field && portWritten && field !== portWritten) notes.push(`主机名里写的端口是 ${portWritten}，参数里的端口是 ${field}，两者不一致`);
  const port = field ?? portWritten;
  return result(port ? `${hostname}:${port}` : hostname, ...notes);
}
