const PAGES = new Set(["threads", "tasks", "usage", "settings"]);
const ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** Turns a `bosun://` link into the page's own route. Anything else opens nothing. */
export function mobileLinkRoute(link: unknown): string | null {
  if (typeof link !== "string") return null;
  const match = /^bosun:\/\/([a-z]+)(?:\/([^/?#]*))?\/?(?:\?([^#]*))?$/.exec(link);
  if (!match) return null;
  const [, page = "", id = "", query = ""] = match;
  if (page === "thread") {
    if (!ID.test(id)) return null;
    const item = new URLSearchParams(query).get("item");
    return `/thread/${id}${item && ID.test(item) ? `?item=${encodeURIComponent(item)}` : ""}`;
  }
  return PAGES.has(page) && !id ? (page === "threads" ? "/" : `/${page}`) : null;
}
