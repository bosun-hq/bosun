// What a web address in a message is, read the way the platform reads it (`URL`, WHATWG): the host that is shown is the host that is
// asked, punycode included (`https://аpple.com` shows `xn--pple-43d.com`, never the lookalike), and an address that could be read two ways
// (a backslash, a tab or other control character, spaces) or that carries a login (`https://good.com@evil.com`) is refused, not shown
// with a host that may not be the real one. Also: whether the app's capabilities let it reach the host (`network.hosts` of nsh.json takes
// exact hosts, no wildcards, so for most hosts the answer is no).
import { openUrl } from "nsh";
import manifest from "../../nsh.json";

export type WebUrl =
  | { ok: true; href: string; host: string; secure: boolean; granted: boolean }
  | { ok: false; reason: "scheme" | "invalid" | "login" };

const AMBIGUOUS = /[\u0000- \u007f\\]/;
const granted = ((manifest.capabilities as { network?: { hosts?: string[] } }).network?.hosts ?? []).map((host) => host.toLowerCase());

/** Whether the app's network capability names `host` (as `host` or `host:port`, the way `URL.host` writes it). */
export function networkGranted(host: string): boolean {
  const h = host.toLowerCase();
  return granted.some((entry) => entry === h || entry === `${h}:443` || entry === `${h}:80`);
}

/** An http(s) address with a host and no login, read by `URL`. */
export function parseWebUrl(src: string): WebUrl {
  const text = src.trim();
  if (!/^https?:/i.test(text)) return { ok: false, reason: "scheme" };
  // `https:///x` and `https:x` are read by `URL` as having a host, by a person as having none: both refused.
  if (AMBIGUOUS.test(text) || !/^https?:\/\/[^/?#]/i.test(text)) return { ok: false, reason: "invalid" };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.host) return { ok: false, reason: "invalid" };
  if (url.username || url.password) return { ok: false, reason: "login" };
  return { ok: true, href: url.href, host: url.host, secure: url.protocol === "https:", granted: networkGranted(url.host) };
}

/** The URL when the system may be handed it: an http(s) URL as `parseWebUrl` reads it (what is handed over is the normalised address, the
 * host that was shown), or a mailto: address. Nothing else. */
export function externalLinkUrl(url: string): string | undefined {
  const link = url.trim();
  const web = parseWebUrl(link);
  if (web.ok) return web.href;
  // No control characters or spaces: such a string is not one URL.
  if (/^mailto:[^\s?#]+/i.test(link) && !/[\u0000- \u007f]/.test(link)) return link;
}

/** Hands an http(s) or mailto: link to the system; false when `url` is anything else (nothing is opened). Press-only: callers call it from a press. */
export function openExternalLink(url: string): boolean {
  const link = externalLinkUrl(url);
  if (!link) return false;
  void openUrl(link).catch(() => {});
  return true;
}
