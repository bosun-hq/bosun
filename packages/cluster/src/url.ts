/** Accepts standalone redis:// and rediss:// URLs. The URL can hold a password, so errors never quote it. */
export function parseRedisUrl(raw: string): string {
  const url = URL.parse(raw.trim());
  if (!url || (url.protocol !== "redis:" && url.protocol !== "rediss:") || !url.hostname || url.hash ||
      !/^\/?\d*$/.test(url.pathname)) {
    throw new Error("The Redis URL must be redis://host:port/db or rediss://host:port/db");
  }
  return url.href;
}
