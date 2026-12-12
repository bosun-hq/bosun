// The one place sign-in opens the system browser: the GitHub or Google consent page, reached only through the account service's own
// `/v0/auth/oauth/start` (docs/protocol.md, Native OAuth sign-in). Account management itself never opens a web page.
import { openUrl } from "nsh";

/** Opens the provider sign-in that `startUrl` begins; any other address is refused. */
export async function openOAuthSignIn(startUrl: string): Promise<{ opened: boolean }> {
  const url = URL.parse(startUrl);
  const loopback = url !== null && (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]");
  if (!url || url.pathname !== "/v0/auth/oauth/start" || url.username || url.password || url.hash ||
      !(url.protocol === "https:" || (url.protocol === "http:" && loopback))) return { opened: false };
  return openUrl(url.href);
}
