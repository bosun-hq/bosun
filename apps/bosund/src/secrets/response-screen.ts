const WINDOW = 12;
const JSON_ESCAPE = /\\(?:u([\da-f]{4})|(["\\/bfnrt]))/gi;
const JSON_CHARS: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
const HTML_CHARS: Record<string, string> = {
  quot: '"', apos: "'", amp: "&", lt: "<", gt: ">", nbsp: " ", sol: "/", bsol: "\\", plus: "+",
  colon: ":", semi: ";", equals: "=", num: "#", percnt: "%", period: ".", lowbar: "_", hyphen: "-",
  excl: "!", dollar: "$", ast: "*", commat: "@", comma: ",", lpar: "(", rpar: ")", vert: "|",
};
const HTML_ENTITY = /&(?:#(x[\da-f]+|\d+);?|([a-z]{2,12});)/gi;
const SEPARATORS = /[-,:\s\u200b\u00ad]/g;

function compact(text: string): string {
  return text.replace(SEPARATORS, "");
}

function unescapeText(text: string): string {
  return text.replace(JSON_ESCAPE, (raw, hex: string | undefined, char: string | undefined) =>
    hex ? String.fromCharCode(parseInt(hex, 16)) : JSON_CHARS[char!] ?? raw)
    .replace(HTML_ENTITY, (raw, numeric: string | undefined, name: string | undefined) => {
      if (numeric) {
        const code = numeric[0]?.toLowerCase() === "x" ? parseInt(numeric.slice(1), 16) : parseInt(numeric, 10);
        return code <= 0x10ffff ? String.fromCodePoint(code) : raw;
      }
      return Object.hasOwn(HTML_CHARS, name!.toLowerCase()) ? HTML_CHARS[name!.toLowerCase()]! : raw;
    })
    // Credential headers contain printable ASCII. Decode percent bytes even inside otherwise invalid URL text.
    .replace(/%([\da-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

function credentialMatcher(secret: string): (text: string) => boolean {
  const folded = secret.toLowerCase();
  const condensed = compact(folded);
  const width = Math.min(WINDOW, folded.length);
  const windows = new Set<string>();
  const compactWindows = new Set<string>();
  for (let i = 0; i <= folded.length - width; i++) {
    const window = folded.slice(i, i + width);
    windows.add(window);
    const compactWindow = compact(window);
    if (compactWindow) compactWindows.add(compactWindow);
  }
  function matches(value: string, candidates: Set<string>, length: number): boolean {
    for (let i = 0; i <= value.length - length; i++) {
      if (candidates.has(value.slice(i, i + length))) return true;
    }
    return false;
  }
  // Removing separators can change a window's length. Still require a whole short
  // secret or a fragment that represents 12 original characters.
  const lengths = new Set([...compactWindows].map(window => window.length));
  return text => {
    const lower = text.toLowerCase();
    if (matches(lower, windows, width)) return true;
    const normalized = compact(lower);
    return (condensed !== "" && normalized.includes(condensed)) ||
      [...lengths].some(length => matches(normalized, compactWindows, length));
  };
}

/** Screen common credential echoes and fragments. Any match makes the entire upstream response unsafe. */
export function containsCredential(body: string, secret: string): boolean {
  const matches = credentialMatcher(secret);
  const views = new Set([body]);
  for (const text of [body, body.replace(/\+/g, " ")]) {
    const decoded = unescapeText(text);
    views.add(decoded);
    views.add(unescapeText(decoded));
  }
  const width = Math.min(WINDOW, Math.max(1, compact(secret).length));
  const base64 = new RegExp(`[a-z0-9+/_-]{${Math.ceil(width * 4 / 3)},}={0,2}`, "gi");
  const hex = new RegExp(`[a-f0-9]{${width * 2},}`, "gi");
  for (const text of views) {
    if (matches(text)) return true;
    // Keep dashes in a base64url view, where "-" is data, as well as a view
    // with grouping separators removed for hex and other wrapped encodings.
    for (const encoded of new Set([text, text.replace(/\s/g, ""), compact(text)])) {
      for (const [pattern, encoding, alignments] of [[base64, "base64", 4], [hex, "hex", 2]] as const) {
        for (const [token] of encoded.matchAll(pattern)) {
          // A wrapped token may be adjacent to other words once whitespace is removed.
          for (let offset = 0; offset < alignments; offset++) {
            const decoded = Buffer.from(token.slice(offset), encoding).toString("latin1");
            if (matches(decoded) || matches(unescapeText(decoded))) return true;
          }
        }
      }
    }
  }
  return false;
}
