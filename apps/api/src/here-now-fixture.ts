/** A stand-in for here.now with the parts of its API that Bosun uses. */
export function fakeHereNow() {
  type Upload = { path: string; hash: string };
  type Site = { live: Map<string, string>; next?: { version: string; files: Upload[] } };
  const sites = new Map<string, Site>();
  const stored = new Map<string, string>();
  const calls: { method: string; path: string; key: string | null; client: string | null; body?: Record<string, unknown> }[] = [];
  const state: { refuse?: number } = {};
  let count = 0;
  const server: ReturnType<typeof Bun.serve> = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/upload/")) {
      const bytes = await request.bytes();
      const hash = url.pathname.slice("/upload/".length);
      // A client may leave the hash out. Then the link names the file.
      if (/^[0-9a-f]{64}$/.test(hash) && new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== hash) return new Response(null, { status: 400 });
      stored.set(hash, new TextDecoder().decode(bytes));
      return new Response(null);
    }
    const text = await request.text();
    const body = text ? JSON.parse(text) : undefined;
    calls.push({ method: request.method, path: url.pathname, key: request.headers.get("authorization"), client: request.headers.get("x-herenow-client"), ...(body && { body }) });
    if (state.refuse) return Response.json({ error: "refused" }, { status: state.refuse });
    const [, slug, finalize] = /^\/api\/v1\/publish(?:\/([a-z0-9-]+)(\/finalize)?)?$/.exec(url.pathname) ?? [];
    const known = slug === undefined ? undefined : sites.get(slug);
    if (slug !== undefined && !known) return Response.json({ error: "not_found" }, { status: 404 });
    if (request.method === "DELETE") { sites.delete(slug!); return Response.json({ success: true }); }
    const siteUrl = (name: string): string => `https://${name}.here.now/`;
    if (finalize) {
      const { next } = known!;
      if (!next || next.version !== body.versionId || next.files.some(file => !stored.has(file.hash))) return Response.json({ error: "missing" }, { status: 400 });
      known!.live = new Map(next.files.map(file => [file.path, stored.get(file.hash)!]));
      return Response.json({ success: true, siteUrl: siteUrl(slug!), currentVersionId: next.version, publishStatus: { state: "live" } });
    }
    const name = slug ?? `calm-sun-${++count}`;
    const version = `ver_${++count}`;
    const files = (body.files as Upload[]).map(file => ({ ...file, hash: file.hash ?? `${version}/${file.path}` }));
    sites.set(name, { live: known?.live ?? new Map(), next: { version, files } });
    return Response.json({ slug: name, siteUrl: siteUrl(name), upload: {
      versionId: version, finalizeUrl: `${server.url.origin}/api/v1/publish/${name}/finalize`, skipped: files.filter(file => stored.has(file.hash)).map(file => file.path),
      uploads: files.filter(file => !stored.has(file.hash)).map(file => ({ path: file.path, method: "PUT", url: `${server.url.origin}/upload/${file.hash}`, headers: {} })),
    } });
  } });
  return { origin: server.url.origin, sites, calls, state, stop: () => server.stop(true) };
}
