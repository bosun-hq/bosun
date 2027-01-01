import { expect, test } from "bun:test";
import { ProtocolError } from "@bosun/protocol";
import { openSitePage, DesktopBridgeDataSource, publishFlows, stale, versionKey, type ArtifactItem, type PublishPreview, type WebsitePublishPort } from "./index.ts";

const item = (version = 1): ArtifactItem => ({ kind: "artifact", id: "art_1", title: "站点", artifactKind: "site", version, bytes: 1, mime: "application/zip", state: "active", ts: 1 });
const preview: PublishPreview = { id: "here.now", destination: "here.now · 个人站点", account: "own", access: "public_link", files: [{ path: "index.html", size: 3, contentType: "text/html; charset=utf-8" }], skipped: [], digest: "d1" };

function port(over: Partial<WebsitePublishPort> = {}) {
  const calls: string[] = [];
  const value: WebsitePublishPort = {
    configured: async () => true,
    saveCredential: async () => {},
    deleteCredential: async () => {},
    preview: async () => { calls.push("preview"); return preview; },
    publish: async (_thread, _item, digest) => { calls.push(`publish ${digest}`); return "https://calm-sun.here.now/"; },
    clearUnknownCreate: async digest => { calls.push(`clear ${digest}`); },
    withdraw: async digest => { calls.push(`withdraw ${digest}`); },
    ...over,
  };
  return { value, calls };
}

test("nothing is published before the person confirmed the files, and a newer version needs a new list", async () => {
  const { value, calls } = port();
  const flow = publishFlows(value, "thr_1", "art_1");
  await flow.confirm(item());
  await flow.start(item());
  expect(calls).toEqual(["preview"]);
  expect(stale(flow.flow(), versionKey(item(2)))).toBe(true);
  await flow.confirm(item(2));
  expect(calls).toEqual(["preview"]);
  await flow.confirm(item());
  expect(calls).toEqual(["preview", "publish d1"]);
  expect(flow.flow()).toMatchObject({ step: "published", url: "https://calm-sun.here.now/" });
  // The panel that opens later sees the same one.
  expect(publishFlows(value, "thr_1", "art_1")).toBe(flow);
});

test("each failure says what comes next, and never the text of an error", async () => {
  const next = async (code: string) => {
    const { value } = port({ publish: async () => { throw new ProtocolError(code, "https://signed.example/?sig=secret"); } });
    const flow = publishFlows(value, "thr_1", "art_1");
    await flow.start(item());
    await flow.confirm(item());
    const now = flow.flow();
    if (now.step !== "failed") throw new Error(now.step);
    expect(now.message).not.toContain("secret");
    return now.next;
  };
  expect(await Promise.all(["interrupted", "manifest_changed", "credentials_rejected", "create_unknown", "busy", "too_large", "internal"].map(next)))
    .toEqual(["retry", "repreview", "settings", "check_site", "wait", "none", "repreview"]);

  const { value, calls } = port({ publish: async () => { throw new ProtocolError("create_unknown", ""); } });
  const flow = publishFlows(value, "thr_1", "art_1");
  await flow.start(item());
  await flow.confirm(item());
  await flow.clearUnknownCreate(item());
  expect([calls, flow.flow().step]).toEqual([["preview", "clear d1", "preview"], "confirm"]);

});

test("no key of one's own is no failure, and each reason before the preview has its own words", async () => {
  const without = publishFlows(port({ configured: async () => false }).value, "thr_1", "art_1");
  await without.start(item());
  expect(without.flow().step).toBe("confirm");

  const before = async (code: string) => {
    const flow = publishFlows(port({ preview: async () => { throw new ProtocolError(code, ""); } }).value, "thr_1", "art_1");
    await flow.start(item());
    const now = flow.flow();
    if (now.step !== "failed") throw new Error(now.step);
    return now;
  };
  const failures = await Promise.all(["service_unavailable", "signed_out", "device_refused", "settings_unread", "offline", "rate_limited", "service_failed"].map(before));
  expect(failures.map(failure => failure.next)).toEqual(["service", "service", "service", "service", "repreview", "repreview", "repreview"]);
  expect(new Set(failures.map(failure => failure.message)).size).toBe(failures.length);
});

test("a site in the account of Bosun can be taken down, and one in the person's own cannot be from here", async () => {
  const hosted = { ...preview, account: "bosun" as const, url: "https://calm-sun.here.now/" };
  let fail = true;
  const { value, calls } = port({ preview: async () => hosted, withdraw: async digest => {
    if (fail) throw new ProtocolError("offline", "");
    calls.push(`withdraw ${digest}`);
  } });
  const flow = publishFlows(value, "thr_1", "art_1");
  await flow.start(item());
  // It was published before, so there is nothing to confirm.
  expect(flow.flow()).toMatchObject({ step: "published", url: hosted.url });
  await flow.withdraw();
  expect(flow.flow()).toMatchObject({ step: "published", problem: expect.stringContaining("网络") });
  const unknown = publishFlows(port({ preview: async () => hosted, withdraw: async () => { throw new ProtocolError("site_unknown", ""); } }).value, "thr_1", "art_1");
  await unknown.start(item());
  await unknown.withdraw();
  expect(unknown.flow()).toMatchObject({ step: "published", problem: expect.stringContaining("仍能打开") });
  fail = false;
  await flow.withdraw();
  expect([calls, flow.flow().step]).toEqual([["withdraw d1"], "withdrawn"]);

  const own = port();
  const other = publishFlows(own.value, "thr_1", "art_1");
  await other.start(item());
  await other.confirm(item());
  await other.withdraw();
  expect([own.calls, other.flow().step]).toEqual([["preview", "publish d1"], "published"]);
});

test("the site of an earlier version can be taken down beside the new one", async () => {
  let fail = true;
  const { value, calls } = port({ preview: async () => ({ ...preview, earlier: [{ digest: "d0", url: "https://old-sun.here.now/" }] }), withdraw: async digest => {
    if (fail) throw new ProtocolError("offline", "");
    calls.push(`withdraw ${digest}`);
  } });
  const flow = publishFlows(value, "thr_1", "art_1");
  await flow.start(item(2));
  expect(await flow.withdrawEarlier("d0")).toContain("网络");
  expect(flow.flow()).toMatchObject({ step: "confirm", preview: { earlier: [{ digest: "d0" }] } });
  fail = false;
  expect(await flow.withdrawEarlier("d0")).toBeUndefined();
  expect(flow.flow()).toMatchObject({ step: "confirm", preview: { digest: "d1", earlier: [] } });
  expect(calls).toEqual(["withdraw d0"]);
});

test("the desktop app does the work, and only where it says that it can", async () => {
  const actions: Record<string, unknown>[] = [];
  const open = (websitePublishing: boolean) => new DesktopBridgeDataSource({ baseUrl: "http://127.0.0.1:45679", token: "t", client: "bosun-desktop", websitePublishing }, {
    state: { connectionState: "connected", authState: { kind: "signed_in", account_id: "acc_1", device_id: "dev_1" }, machines: [], projects: [], threads: [], attention: [], subtasks: [], settings: {} },
    threadDetails: {},
  } as never, {
    fetchImpl: (async (_url: unknown, init?: { body?: string }) => {
      const action = init?.body ? JSON.parse(init.body) : {};
      if (action.kind !== "websitePublish") return new Response("{}", { status: 404 });
      actions.push(action);
      if (action.step === "publish") return Response.json({ ok: false, code: "interrupted" }, { status: 400 });
      return Response.json({ ok: true, outcome: { configured: true } });
    }) as never,
  });
  const none = open(false);
  expect(none.websites).toBeUndefined();
  none.close();
  const bridge = open(true);
  expect(await bridge.websites!.configured()).toBe(true);
  await expect(bridge.websites!.publish("thr_1", item(3), "d1")).rejects.toMatchObject({ code: "interrupted" });
  expect(actions).toEqual([{ kind: "websitePublish", step: "status" }, { kind: "websitePublish", step: "publish", threadId: "thr_1", artifactId: "art_1", version: 3, digest: "d1" }]);
  bridge.close();
});

function tar(files: Record<string, string>): Uint8Array {
  const parts: Uint8Array[] = [];
  const text = (value: string) => new TextEncoder().encode(value);
  for (const [path, body] of Object.entries(files)) {
    const header = new Uint8Array(512);
    header.set(text(path), 0);
    header.set(text(text(body).length.toString(8).padStart(11, "0")), 124);
    header.fill(32, 148, 156);
    header[156] = 48;
    header.set(text("ustar\0"), 257);
    header.set(text(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0`), 148);
    const content = new Uint8Array(Math.ceil(text(body).length / 512) * 512);
    content.set(text(body));
    parts.push(header, content);
  }
  return new Uint8Array(Buffer.concat([...parts, new Uint8Array(1024)]));
}

test("links lead to the other pages of a site and nowhere else", async () => {
  const archive = tar({ "index.html": "home", "about.html": "about", "docs/index.html": "docs", "docs/a.html": "a", "x.css": "a{}" });
  const go = async (from: string, address: string) => {
    const page = await openSitePage(archive, from, address);
    return page && [page.path, page.html];
  };
  expect(await go("index.html", "about.html?x=1#part")).toEqual(["about.html", "about"]);
  expect(await go("index.html", "about")).toEqual(["about.html", "about"]);
  expect(await go("index.html", "docs/")).toEqual(["docs/index.html", "docs"]);
  expect(await go("index.html", "docs")).toEqual(["docs/index.html", "docs"]);
  expect(await go("docs/index.html", "./a.html")).toEqual(["docs/a.html", "a"]);
  expect(await go("docs/a.html", "./")).toEqual(["docs/index.html", "docs"]);
  expect(await go("docs/a.html", "..")).toEqual(["index.html", "home"]);
  expect(await go("docs/a.html", "/")).toEqual(["index.html", "home"]);
  expect(await go("docs/a.html", "?q=1")).toEqual(["docs/a.html", "a"]);
  for (const address of ["none.html", "x.css", "../../etc/passwd", "https://example.com/about.html", "//example.com/"]) expect(await go("index.html", address)).toBeUndefined();
});
