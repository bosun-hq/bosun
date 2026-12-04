// Deep links of notifications (BOS-408): `bosun://thread/<thread>?item=<item>` opens a thread at an
// item, `bosun://usage` the usage page. A notification's id carries its link, so a press opens the
// right place even when it starts the app anew. Links are untrusted input (any app can make one):
// ids are checked against a strict alphabet, and anything else is refused.
import type { ThreadId } from "../data/types";

export type DeepLink = { kind: "thread"; threadId: ThreadId; itemId?: string } | { kind: "usage" } | { kind: "threads" };

const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const SCHEME = "bosun://";

export function threadLink(threadId: ThreadId, itemId?: string): DeepLink {
  return itemId ? { kind: "thread", threadId, itemId } : { kind: "thread", threadId };
}

export function formatLink(link: DeepLink): string {
  if (link.kind !== "thread") return `${SCHEME}${link.kind}`;
  const base = `${SCHEME}thread/${encodeURIComponent(link.threadId)}`;
  return link.itemId ? `${base}?item=${encodeURIComponent(link.itemId)}` : base;
}

/** The link in `url`, or null when it is not one of ours. A `#fragment` (the notification's
 * coalescing key) is ignored. */
export function parseLink(url: string): DeepLink | null {
  if (typeof url !== "string" || url.length > 1024 || !url.startsWith(SCHEME)) return null;
  const rest = url.slice(SCHEME.length).split("#")[0]!;
  const queryAt = rest.indexOf("?");
  const path = queryAt < 0 ? rest : rest.slice(0, queryAt);
  if ((path === "usage" || path === "threads") && queryAt < 0) return { kind: path };
  const parts = path.split("/");
  if (parts.length !== 2 || parts[0] !== "thread") return null;
  const threadId = decode(parts[1]!);
  if (!threadId || !ID.test(threadId)) return null;
  if (queryAt < 0) return { kind: "thread", threadId };
  const params = rest.slice(queryAt + 1).split("&");
  if (params.length !== 1 || !params[0]!.startsWith("item=")) return null;
  const itemId = decode(params[0]!.slice(5));
  if (!itemId || !ID.test(itemId)) return null;
  return { kind: "thread", threadId, itemId };
}

function decode(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}
