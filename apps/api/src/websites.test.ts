import { afterEach, describe, expect, test } from "bun:test";
import { fakeHereNow } from "./here-now-fixture.ts";
import { Websites, WEBSITES_DELETE_PATH, WEBSITES_FINALIZE_PATH, WEBSITES_PATH } from "./websites.ts";

const KEY = "synthetic-server-key";
let hereNow: ReturnType<typeof fakeHereNow>;
afterEach(() => hereNow?.stop());

function service({ allowed = true, account = "acct_a" } = {}) {
  const log: Record<string, unknown>[] = [];
  const websites = new Websites({ apiKey: KEY, origin: hereNow.origin, log: entry => log.push(entry) }, () => allowed);
  const as = (name: string) => async (path: string, body: unknown) => {
    const request = new Request(`http://api.test${path}`, { method: "POST", body: JSON.stringify(body) });
    const response = await websites.handleRequest(request, path, async () => ({ ok: true, member: { account: name } }) as never);
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  return { as, call: as(account), log };
}
const file = (path: string, text: string, contentType = "text/html; charset=utf-8") =>
  ({ path, size: Buffer.byteLength(text), contentType, hash: new Bun.CryptoHasher("sha256").update(text).digest("hex") });
async function send(uploads: { path: string; url: string }[], texts: Record<string, string>) {
  for (const { path, url } of uploads) expect((await fetch(url, { method: "PUT", body: texts[path]! })).status).toBe(200);
}

describe("websites with the key of the server", () => {
  test("a page goes live, its next version keeps the address, and it can be deleted", async () => {
    hereNow = fakeHereNow();
    const { call, log } = service();
    const texts = { "index.html": "<h1>1", "a.css": "h1{}" };
    const first = await call(WEBSITES_PATH, { files: [file("index.html", texts["index.html"]), file("a.css", texts["a.css"], "text/css; charset=utf-8")], title: "潮汐" });
    expect(first.status).toBe(200);
    await send(first.body.uploads, texts);
    const { site, version } = first.body;
    const live = await call(WEBSITES_FINALIZE_PATH, { site, version });
    expect(live).toEqual({ status: 200, body: { url: "https://calm-sun-1.here.now/" } });
    expect(hereNow.calls[0]).toMatchObject({ key: `Bearer ${KEY}`, client: "bosun/api", body: { displayName: "潮汐" } });
    expect(JSON.stringify([first, live, log])).not.toContain(KEY);

    const second = await call(WEBSITES_PATH, { files: [file("index.html", "<h1>2"), file("a.css", texts["a.css"], "text/css; charset=utf-8")], site });
    expect(second.body.site).toBe(site);
    expect(second.body.uploads.map((upload: { path: string }) => upload.path)).toEqual(["index.html"]);
    await send(second.body.uploads, { "index.html": "<h1>2" });
    expect((await call(WEBSITES_FINALIZE_PATH, { site, version: second.body.version })).body).toEqual(live.body);
    expect(hereNow.sites.get("calm-sun-1")!.live.get("index.html")).toBe("<h1>2");

    expect(await call(WEBSITES_DELETE_PATH, { site })).toEqual({ status: 200, body: { deleted: true } });
    expect((await call(WEBSITES_DELETE_PATH, { site })).status).toBe(200);
    expect(hereNow.sites.size).toBe(0);
    // Its next version makes a new site.
    expect((await call(WEBSITES_PATH, { files: [file("index.html", "<h1>3")], site })).body.site).not.toBe(site);
    expect(log.filter(entry => entry.ev === "website_published")).toEqual(Array(2).fill({ ev: "website_published", account: "acct_a", slug: "calm-sun-1" }));
  });

  test("an account cannot change or delete the site of another", async () => {
    hereNow = fakeHereNow();
    const { as } = service();
    const { site, version } = (await as("acct_a")(WEBSITES_PATH, { files: [file("index.html", "a")] })).body;
    const other = as("acct_b");
    expect((await other(WEBSITES_FINALIZE_PATH, { site, version })).status).toBe(404);
    expect((await other(WEBSITES_DELETE_PATH, { site })).status).toBe(404);
    expect((await other(WEBSITES_PATH, { files: [file("index.html", "b")], site })).body.site).not.toBe(site);
    expect((await as("acct_a")(WEBSITES_DELETE_PATH, { site: "../../other" })).status).toBe(404);
    expect(hereNow.sites.has("calm-sun-1")).toBe(true);
  });

  test("refuses what is not a site, and says nothing about the key when here.now refuses it", async () => {
    hereNow = fakeHereNow();
    const { call, log } = service();
    const page = file("index.html", "a");
    for (const files of [[], [file("a.html", "a")], [page, page], [page, file("../a.html", "a")], [page, file(".env", "a")], [{ ...page, size: 60 * 1024 * 1024 }], [{ ...page, hash: "x" }]]) {
      expect(await call(WEBSITES_PATH, { files })).toEqual({ status: 400, body: { code: "invalid" } });
    }
    expect(hereNow.calls).toEqual([]);
    hereNow.state.refuse = 401;
    expect(await call(WEBSITES_PATH, { files: [page] })).toEqual({ status: 502, body: { code: "unavailable" } });
    expect(log).toEqual([{ ev: "website_failed", account: "acct_a", step: "prepare", http: 401, reason: "refused" }]);
    hereNow.state.refuse = 429;
    expect((await call(WEBSITES_PATH, { files: [page] })).body.code).toBe("rate_limited");
    const busy = service({ allowed: false });
    expect((await busy.call(WEBSITES_PATH, { files: [page] })).status).toBe(429);
  });
});
