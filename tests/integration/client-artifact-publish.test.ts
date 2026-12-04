import { expect, spyOn, test } from "bun:test";
import { b64u, ProtocolError } from "@bosun/protocol";
import { sha256 } from "@bosun/crypto";
import { buildSiteTar } from "../../apps/bosund/src/artifacts/pack";
import { createArtifactPublishPort, PublishFailure, publishFailureMessages } from "../../apps/client/src/data/artifact-publish";
import { hereNowPublisher } from "../../apps/client/src/data/here-now";
import type { ArtifactItem } from "../../apps/client/src/data/types";

const key = "synthetic-local-test-key";
const signed = "synthetic-signature";
const encode = (text: string) => new TextEncoder().encode(text);
const fixture = {
  "index.html": encode('<link rel="stylesheet" href="style.css"><img src="pixel.png"><script src="app.js"></script>'),
  "style.css": encode("body{background:#eee}"),
  "app.js": encode("document.title='Bosun publish test'"),
  "pixel.png": Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX2cAAAAASUVORK5CYII="), c => c.charCodeAt(0)),
};

function rewriteTarHeader(tar: Uint8Array, original: string, name: string, type = 48) {
  for (let offset = 0; offset < tar.length; offset += 512) {
    const header = tar.subarray(offset, offset + 512);
    if (!encode(original).every((byte, i) => header[i] === byte) || header[original.length] !== 0) continue;
    header.fill(0, 0, 100);
    header.set(encode(name));
    header[156] = type;
    header.fill(32, 148, 156);
    header.set(encode(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0") + "\0 "), 148);
    return;
  }
  throw new Error("Missing fixture header");
}

function content() {
  const { tar } = buildSiteTar([
    ...Object.entries(fixture).map(([path, bytes]) => ({ path, bytes })),
    ...["hidden.css", "escape.css", "linked.css", "credentials.js", "notes.txt"].map(path => ({ path, bytes: encode("excluded") })),
  ]);
  rewriteTarHeader(tar, "hidden.css", ".private/hidden.css");
  rewriteTarHeader(tar, "escape.css", "../escape.css");
  rewriteTarHeader(tar, "linked.css", "linked.css", 50);
  return tar;
}

function setup({ interrupt = false, retryFinalize = false, reject = false } = {}) {
  const bytes = content();
  const artifact = {
    artifact: "art_example", state: "active", version: 1, entry: "index.html",
    artifactKind: "site", bytes: bytes.length, sha256: b64u(sha256(bytes)),
  } as ArtifactItem;
  const counts = { create: 0, finalize: 0, refresh: 0 };
  const received = new Map<string, Uint8Array>();
  const attempts: string[] = [];
  const stored = new Map<string, string>();
  let live = false;
  let version = 1;
  const vault = {
    async get(slot: string) { return stored.get(slot) ?? null; },
    async set(slot: string, value: string) { stored.set(slot, value); },
    async delete(slot: string) { stored.delete(slot); },
  };
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request, server) {
      const url = new URL(request.url);
      const origin = server.url.origin;
      const plan = () => ({
        versionId: "version-1",
        uploads: Object.keys(fixture).map(path => ({ path, method: "PUT", url: origin + "/upload/" + path + "?sig=" + signed })),
        finalizeUrl: origin + "/api/v1/publish/example/finalize",
        expiresInSeconds: 3600,
      });
      if (url.pathname.startsWith("/api/")) {
        expect(request.headers.get("authorization")).toBe("Bearer " + key);
        expect(request.headers.get("x-herenow-client")).toBe("bosun/artifact-publish");
      }
      if (url.pathname === "/api/v1/publish") {
        counts.create++;
        if (reject) return new Response(key + signed, { status: 401 });
        const payload = await request.json() as { files: { path: string }[] };
        expect(payload.files.map(file => file.path).sort()).toEqual(Object.keys(fixture).sort());
        return Response.json({ slug: "example", upload: plan() });
      }
      if (url.pathname.endsWith("/uploads/refresh")) {
        counts.refresh++;
        return Response.json({ upload: plan() });
      }
      if (url.pathname.startsWith("/upload/")) {
        expect(request.headers.has("authorization")).toBe(false);
        expect(url.searchParams.get("sig")).toBe(signed);
        const path = url.pathname.slice(8);
        attempts.push(path);
        if (interrupt && attempts.length === 2) return new Response(key + signed, { status: 503 });
        received.set(path, new Uint8Array(await request.arrayBuffer()));
        return new Response(null, { status: 204 });
      }
      if (url.pathname.endsWith("/finalize")) {
        counts.finalize++;
        expect(await request.json()).toEqual({ versionId: "version-1" });
        expect(received.size).toBe(4);
        live = true;
        if (retryFinalize && counts.finalize === 1) return new Response(key + signed, { status: 503 });
        return Response.json({
          success: true, currentVersionId: "version-1", siteUrl: origin + "/",
          publishStatus: { state: "live" }, replayed: counts.finalize > 1,
        });
      }
      const body = received.get(url.pathname === "/" ? "index.html" : url.pathname.slice(1));
      return live && body ? new Response(body as BodyInit) : new Response(null, { status: 404 });
    },
  });
  const makePort = () => {
    const publisher = hereNowPublisher({ vault, scope: "test", request: fetch, testOrigin: server.url.origin });
    return createArtifactPublishPort({
      vault, scope: "test", publisher, load: async () => bytes,
      check: async (_, item) => { if (item.version !== version) throw new ProtocolError("stale", key + signed); },
    });
  };
  return { makePort, artifact, counts, attempts, stored, server, change: () => version++ };
}

test("publishes the approved static files, resumes after restart, and replays finalize", async () => {
  const env = setup({ interrupt: true, retryFinalize: true });
  try {
    let port = env.makePort();
    await port.saveCredential(key);
    const preview = await port.preview("thread", env.artifact);
    expect(preview.access).toBe("public_link");
    expect(preview.files.map(file => file.path).sort()).toEqual(Object.keys(fixture).sort());
    const first = await port.publish("thread", env.artifact, preview.digest);
    expect(first).toEqual({ ok: false, code: "interrupted", message: publishFailureMessages.interrupted });
    expect(JSON.stringify(first)).not.toContain(signed);
    expect(JSON.stringify(first)).not.toContain(key);
    expect(JSON.stringify([...env.stored])).not.toContain(signed);
    port = env.makePort();
    const second = await port.publish("thread", env.artifact, preview.digest);
    expect(second).toEqual({ ok: false, code: "finalize_retry", message: publishFailureMessages.finalize_retry });
    port = env.makePort();
    const result = await port.publish("thread", env.artifact, preview.digest);
    expect(result).toEqual({ ok: true, url: env.server.url.href });
    expect(env.counts).toEqual({ create: 1, finalize: 2, refresh: 1 });
    expect(env.attempts.filter(path => path === env.attempts[0])).toHaveLength(1);
    for (const [name, bytes] of Object.entries(fixture)) {
      const response = await fetch(new URL(name === "index.html" ? "/" : name, env.server.url));
      expect(response.status).toBe(200);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    }
  } finally { env.server.stop(true); }
});

test("reports credentials and manifest failures without exposing transport details", async () => {
  const env = setup({ reject: true });
  const logs: unknown[][] = [];
  const spies = (["log", "info", "warn", "error", "debug"] as const).map(method =>
    spyOn(console, method).mockImplementation((...args: unknown[]) => { logs.push(args); }),
  );
  try {
    const port = env.makePort();
    expect(await port.targets()).toEqual([]);
    await expect(port.preview("thread", env.artifact)).rejects.toEqual(new PublishFailure("no_credentials"));
    await port.saveCredential(key);
    const preview = await port.preview("thread", env.artifact);
    expect(await port.publish("thread", env.artifact, "wrong")).toMatchObject({ code: "manifest_changed" });
    expect(await port.publish("thread", env.artifact, preview.digest)).toEqual({
      ok: false, code: "credentials_rejected", message: publishFailureMessages.credentials_rejected,
    });
    env.change();
    expect(await port.publish("thread", env.artifact, preview.digest)).toMatchObject({ code: "manifest_changed" });
    expect(env.counts.create).toBe(1);
    expect(logs).toEqual([]);
  } finally {
    for (const spy of spies) spy.mockRestore();
    env.server.stop(true);
  }
});

test("clears only the acknowledged create marker and can then publish once", async () => {
  const env = setup();
  try {
    const port = env.makePort();
    await port.saveCredential(key);
    const { digest } = await port.preview("thread", env.artifact);
    const other = await port.preview("other-thread", env.artifact);
    const slot = (value: string) => `website-publish:here.now:test:${value}`;
    env.stored.set(slot(digest), JSON.stringify("creating"));
    env.stored.set(slot(other.digest), JSON.stringify("creating"));

    expect(await port.publish("thread", env.artifact, digest)).toMatchObject({ code: "create_unknown" });
    await port.clearUnknownCreate(digest);
    expect(env.counts).toEqual({ create: 0, finalize: 0, refresh: 0 });
    expect(env.attempts).toEqual([]);
    expect(env.stored.get(slot(other.digest))).toBe(JSON.stringify("creating"));

    const published = { ok: true, url: env.server.url.href } as const;
    expect(await port.publish("thread", env.artifact, digest)).toEqual(published);
    await port.clearUnknownCreate(digest);
    expect(await port.publish("thread", env.artifact, digest)).toEqual(published);
    expect(env.counts).toEqual({ create: 1, finalize: 1, refresh: 0 });
  } finally { env.server.stop(true); }
});
