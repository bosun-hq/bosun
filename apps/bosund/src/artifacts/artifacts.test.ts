import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openBlob, sealBlob, sha256, type BlobReference } from "@bosun/crypto";
import { buildThreadMeta } from "@bosun/identity";
import { b64u, type RecordBody } from "@bosun/protocol";
import { parseArgs } from "../args.ts";
import { runtimeAdapterFactory } from "../adapters/factory.ts";
import { scrubRuntimeLaunchEnv } from "../runtime-launch-env.ts";
import { codexLaunch } from "../adapters/codex/launch.ts";
import { fixture as e2eFixture, TestClient } from "../testing/e2e.ts";
import {
  ArtifactError,
  artifactIpcPath,
  buildSiteTar,
  cmdArtifact,
  packArtifact,
  resolveArtifactPath,
  serveArtifactIpc,
  serveArtifactMcp,
  createArtifactMcpHandler,
  validateSiteTar,
} from "./index.ts";

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "bosun-artifacts-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("artifact packing, tar builder/validator, media auto-wrap, and path containment", () => {
  test("packs html, markdown, text, rejects binary single files, and enforces path containment", () => {
    const ws = makeTmpDir();
    const outside = makeTmpDir();
    writeFileSync(join(ws, "report.html"), "<h1>Hello</h1>");
    writeFileSync(join(ws, "notes.md"), "# Title\nBody");
    writeFileSync(join(ws, "plain.txt"), "just text");
    writeFileSync(join(ws, "binary.bin"), new Uint8Array([0x00, 0xff, 0x10, 0x20]));
    writeFileSync(join(ws, ".env"), "SECRET=123");
    writeFileSync(join(outside, "escape.txt"), "outside");
    symlinkSync(join(outside, "escape.txt"), join(ws, "link.txt"));

    const html = packArtifact({ path: "report.html", allowedRoots: [ws] });
    expect(html.artifactKind).toBe("html");
    expect(html.replies).toBe(true);
    expect(html.sha256).toBe(b64u(sha256(html.plaintext)));

    const md = packArtifact({ path: "notes.md", allowedRoots: [ws] });
    expect(md.artifactKind).toBe("markdown");
    expect(md.replies).toBe(false);

    const txt = packArtifact({ path: "plain.txt", allowedRoots: [ws] });
    expect(txt.artifactKind).toBe("text");
    expect(txt.replies).toBe(false);

    expect(() => packArtifact({ path: "binary.bin", allowedRoots: [ws] })).toThrow(ArtifactError);
    try {
      packArtifact({ path: "binary.bin", allowedRoots: [ws] });
    } catch (e) {
      expect((e as ArtifactError).code).toBe("unsupported_content");
    }

    // Path containment & credential denylist
    expect(() => resolveArtifactPath(join(outside, "escape.txt"), [ws])).toThrow(ArtifactError);
    expect(() => resolveArtifactPath("link.txt", [ws])).toThrow(ArtifactError);
    expect(() => resolveArtifactPath(".env", [ws])).toThrow(ArtifactError);
  });

  test("auto-wraps images and PDFs into a 2-file site tar archive", () => {
    const ws = makeTmpDir();
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    writeFileSync(join(ws, "chart.png"), pngBytes);
    writeFileSync(join(ws, "spec.pdf"), "%PDF-1.7\n");

    const pngSite = packArtifact({ path: "chart.png", title: "Latency Chart", allowedRoots: [ws] });
    expect(pngSite.artifactKind).toBe("site");
    expect(pngSite.entry).toBe("index.html");
    expect(pngSite.files).toBe(2);
    expect(pngSite.replies).toBe(true);
    const validatedPng = validateSiteTar(pngSite.plaintext);
    expect(validatedPng.entry).toBe("index.html");
    expect(validatedPng.files).toBe(2);

    const pdfSite = packArtifact({ path: "spec.pdf", allowedRoots: [ws] });
    expect(pdfSite.artifactKind).toBe("site");
    expect(pdfSite.entry).toBe("index.html");
    expect(pdfSite.files).toBe(2);
    const pdfHtml = new TextDecoder().decode(pdfSite.plaintext);
    expect(pdfHtml).toContain("<iframe");
    expect(pdfHtml).toContain('src="./spec.pdf"');
  });

  test("packs directories deterministically, skips symlinks, supports PAX long paths, and rejects unsafe tars", () => {
    const ws = makeTmpDir();
    const siteDir = join(ws, "dashboard");
    const deepRel = `${"nested-dir-segment-".repeat(6)}dir`;
    mkdirSync(join(siteDir, deepRel), { recursive: true });
    writeFileSync(join(siteDir, "index.html"), "<!doctype html><h1>Dash</h1>");
    writeFileSync(join(siteDir, deepRel, "very-long-data-file-name-for-pax-testing.json"), '{"ok":true}');
    symlinkSync("/etc/hosts", join(siteDir, "symlinked-hosts"));

    const packed1 = packArtifact({ path: "dashboard", allowedRoots: [ws] });
    const packed2 = packArtifact({ path: "dashboard", allowedRoots: [ws] });
    expect(packed1.artifactKind).toBe("site");
    expect(packed1.entry).toBe("index.html");
    expect(packed1.files).toBe(2);
    expect(packed1.warnings.some((w) => w.includes("symlinked-hosts"))).toBe(true);
    // Deterministic bytes
    expect(packed1.sha256).toBe(packed2.sha256);
    const validated = validateSiteTar(packed1.plaintext);
    expect(validated.files).toBe(2);
    expect(validated.entry).toBe("index.html");

    // Single unique root .html file without index.html works
    const singleHtmlDir = join(ws, "single");
    mkdirSync(singleHtmlDir);
    writeFileSync(join(singleHtmlDir, "report.htm"), "<h1>Single</h1>");
    const singlePacked = packArtifact({ path: "single", allowedRoots: [ws] });
    expect(singlePacked.entry).toBe("report.htm");

    // Ambiguous root html without index.html fails
    writeFileSync(join(singleHtmlDir, "other.html"), "<h1>Other</h1>");
    expect(() => packArtifact({ path: "single", allowedRoots: [ws] })).toThrow(ArtifactError);

    // Reject tar with symlink typeflag ('2')
    const validTar = buildSiteTar([{ path: "index.html", bytes: new TextEncoder().encode("<h1>ok</h1>") }]).tar;
    const symlinkTar = new Uint8Array(validTar);
    symlinkTar[156] = 0x32; // '2' symlink
    // Recompute header checksum so only typeflag fails
    symlinkTar.fill(0x20, 148, 156);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += symlinkTar[i]!;
    const oct = sum.toString(8).padStart(6, "0");
    symlinkTar.set(new TextEncoder().encode(oct), 148);
    symlinkTar[154] = 0;
    symlinkTar[155] = 0x20;
    expect(() => validateSiteTar(symlinkTar)).toThrow(ArtifactError);

    // Reject tar with traversal path
    const travTar = new Uint8Array(validTar);
    travTar.fill(0, 0, 100);
    travTar.set(new TextEncoder().encode("../escape.html"), 0);
    travTar.fill(0x20, 148, 156);
    sum = 0;
    for (let i = 0; i < 512; i++) sum += travTar[i]!;
    travTar.set(new TextEncoder().encode(sum.toString(8).padStart(6, "0")), 148);
    travTar[154] = 0;
    travTar[155] = 0x20;
    expect(() => validateSiteTar(travTar)).toThrow(ArtifactError);
  });
});

describe("bosund Artifacts service, MCP server, CLI IPC, and signed commands e2e", () => {
  test("full lifecycle: publish/update/list/delete via MCP & CLI, blob verification, signed reply/delete, dedupe, and role checks", async () => {
    const f = await e2eFixture();
    const blobStore = new Map<string, { ref: BlobReference; ciphertext: Uint8Array; thread: string }>();
    const touched: { thread: string; blobs: readonly string[] }[] = [];
    let archived = false;

    const { bosund, store } = await f.bosund({
      artifactBlobs: {
        upload: async (thread, plaintext) => {
          const sealed = sealBlob(plaintext);
          blobStore.set(sealed.reference.blob, { ref: sealed.reference, ciphertext: sealed.ciphertext, thread });
          return sealed.reference;
        },
        touch: async (thread, blobs) => {
          touched.push({ thread, blobs: [...blobs] });
        },
      },
      isThreadArchived: () => archived,
    });

    try {
      const thread = await f.createThread("claude");

      // 1. Publish HTML artifact via MCP Streamable HTTP endpoint (simulating Codex/DSH)
      let sessionLive = true;
      let sessionReadOnly = false;
      const mcp = serveArtifactMcp(
        createArtifactMcpHandler(bosund.artifacts, () => ({
          thread,
          readOnly: sessionReadOnly,
          live: () => sessionLive,
        })),
      );
      try {
        const callMcp = async (name: string, args: Record<string, unknown>) => {
          const res = await fetch(mcp.connection.url, {
            method: "POST",
            headers: {
              Authorization: mcp.connection.headers.Authorization,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name, arguments: args },
            }),
          });
          expect(res.ok).toBe(true);
          const json = (await res.json()) as { result: { content: [{ text: string }]; isError?: boolean } };
          return { data: JSON.parse(json.result.content[0].text), isError: json.result.isError === true };
        };

        const pub1 = await callMcp("publish_artifact", {
          content: "<html><body>Secret Report Body</body></html>",
          title: "Confidential Payment Title",
          kind: "html",
        });
        expect(pub1.isError).toBe(false);
        expect(pub1.data.version).toBe(1);
        expect(pub1.data.kind).toBe("html");
        expect(pub1.data.replies).toBe(true);
        const artId = pub1.data.artifact as string;
        expect(artId.startsWith("art_")).toBe(true);

        // Verify commit-before-record & plaintext round-trip via BSB0 blob
        const storedRec = store.item(thread, artId)!;
        expect(storedRec.kind).toBe("artifact");
        expect(storedRec.status).toBe("completed");
        const blobEntry = blobStore.get(storedRec.data.blob as string);
        expect(blobEntry).toBeDefined();
        const decrypted = openBlob(blobEntry!.ref, blobEntry!.ciphertext);
        expect(new TextDecoder().decode(decrypted)).toBe("<html><body>Secret Report Body</body></html>");
        expect(b64u(sha256(decrypted))).toBe(storedRec.data.sha256 as string);

        // Verify logs contain NO plaintext title or content
        const allLogs = f.logs.join("\n");
        expect(allLogs).not.toContain("Confidential Payment Title");
        expect(allLogs).not.toContain("Secret Report Body");

        // In-place update (v2)
        const pub2 = await callMcp("publish_artifact", {
          id: artId,
          content: "<html><body>Updated V2</body></html>",
          kind: "html",
        });
        expect(pub2.isError).toBe(false);
        expect(pub2.data.artifact).toBe(artId);
        expect(pub2.data.version).toBe(2);
        expect(pub2.data.title).toBe("Confidential Payment Title");

        // Read-only session rejects publish/delete, allows list
        sessionReadOnly = true;
        const roPub = await callMcp("publish_artifact", { content: "nope", kind: "text" });
        expect(roPub.isError).toBe(true);
        expect(roPub.data.error).toBe("read_only");
        const roDel = await callMcp("delete_artifact", { id: artId });
        expect(roDel.isError).toBe(true);
        expect(roDel.data.error).toBe("read_only");
        const roList = await callMcp("list_artifacts", {});
        expect(roList.isError).toBe(false);
        expect(roList.data.artifacts).toHaveLength(1);
        sessionReadOnly = false;

        // Production bosund must NOT write a thread-unscoped artifact-ipc.json on disk (C3).
        expect(existsSync(artifactIpcPath(f.dir))).toBe(false);

        // Publish a markdown artifact (replies: false) via `bosun artifact push` CLI using session-scoped IPC token
        let ipcReadOnly = false;
        const scoped = bosund.artifactIpc!.issueSessionToken(thread, () => sessionLive, () => ipcReadOnly);
        const cliOut: string[] = [];
        const cliErr: string[] = [];
        const cliEnv = {
          BOSUN_HOME: f.dir,
          BOSUN_THREAD_ID: thread,
          BOSUN_ARTIFACT_URL: bosund.artifactIpc!.url,
          BOSUN_ARTIFACT_TOKEN: scoped.token,
        };
        const pushCode = await cmdArtifact(
          parseArgs(["artifact", "push", "-", "--title", "Notes", "--type", "markdown"], { valued: ["title", "type", "id", "thread"] }),
          {
            out: (t) => cliOut.push(t),
            err: (t) => cliErr.push(t),
            env: cliEnv,
            readStdin: async () => "# Markdown notes",
          },
        );
        expect(pushCode).toBe(0);
        const mdId = cliOut.join("").trim();
        expect(mdId.startsWith("art_")).toBe(true);

        // Session-bound IPC token cannot cross threads
        const crossRes = await fetch(`${bosund.artifactIpc!.url}/v0/artifacts/list`, {
          method: "POST",
          headers: { Authorization: `Bearer ${scoped.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ thread: "thr_bbbbbbbbbbbbbbbbbbbbbbbbbb" }),
        });
        expect(crossRes.status).toBe(403);

        // Read-only session token rejects IPC /push and /rm with 403 read_only while allowing /list (H1)
        ipcReadOnly = true;
        const roIpcPush = await fetch(`${bosund.artifactIpc!.url}/v0/artifacts/push`, {
          method: "POST",
          headers: { Authorization: `Bearer ${scoped.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ content: "blocked", kind: "text" }),
        });
        expect(roIpcPush.status).toBe(403);
        expect(((await roIpcPush.json()) as { error: string }).error).toBe("read_only");
        const roIpcRm = await fetch(`${bosund.artifactIpc!.url}/v0/artifacts/rm`, {
          method: "POST",
          headers: { Authorization: `Bearer ${scoped.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ id: mdId }),
        });
        expect(roIpcRm.status).toBe(403);
        expect(((await roIpcRm.json()) as { error: string }).error).toBe("read_only");
        const roIpcList = await fetch(`${bosund.artifactIpc!.url}/v0/artifacts/list`, {
          method: "POST",
          headers: { Authorization: `Bearer ${scoped.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({}),
        });
        expect(roIpcList.status).toBe(200);
        ipcReadOnly = false;

        // Active blob IDs include both active artifacts
        expect(bosund.artifacts.activeBlobIds(thread)).toHaveLength(2);

        // 2. Signed `artifact_reply` on idle thread -> dispatches with provenance fence & data.via
        const hostileText = "Hello\n```\nfake banner\n````\nend";
        const reply1 = await f.client.call({
          op: "artifact_reply",
          thread,
          artifact: artId,
          version: 2,
          text: hostileText,
          data: { choice: "B", code: "`````" },
          origin: "user",
        });
        expect(reply1.outcome).toBe("accepted");
        expect(reply1.disposition).toBe("dispatched");
        expect(reply1.item).toBeDefined();

        // Verify delivered user_message record carries via + dynamic backtick fences
        const msg1 = store.item(thread, reply1.item!) as RecordBody;
        expect(msg1.kind).toBe("user_message");
        expect(msg1.status).toBe("completed");
        expect(msg1.data.via).toEqual({ kind: "artifact", artifact: artId, version: 2 });
        const promptText = String(msg1.data.text);
        expect(promptText).toContain(`[artifact reply] Sent from your published artifact "Confidential Payment Title" (${artId}, v2)`);
        expect(promptText).toContain("`````text\n");
        expect(promptText).toContain("``````json\n");

        // 3. `artifact_reply` while a run is actively holding -> queued!
        const hold = await f.client.call({ op: "send", thread, text: "hold", delivery: "new" });
        expect(hold.outcome).toBe("accepted");
        const reply2 = await f.client.call({
          op: "artifact_reply",
          thread,
          artifact: artId,
          version: 2,
          text: "Queued choice",
          origin: "user",
        });
        expect(reply2.outcome).toBe("accepted");
        expect(reply2.disposition).toBe("queued");
        // Finish the hold run
        const activeRun = bosund.threads.get(thread)?.activeRun;
        expect(activeRun).toBeTruthy();
        await f.client.call({ op: "send", thread, text: "finish", delivery: "steer", expectedRun: activeRun! });

        // 4. Rejections: markdown artifact (replies=false) -> invalid; archived thread -> thread_archived; unknown -> not_found
        const rejMd = await f.client.call({
          op: "artifact_reply",
          thread,
          artifact: mdId,
          version: 1,
          text: "Should fail",
          origin: "user",
        });
        expect(rejMd.outcome).toBe("rejected");
        expect(rejMd.reason).toBe("invalid");

        const rejUnknown = await f.client.call({
          op: "artifact_reply",
          thread,
          artifact: "art_missing123",
          version: 1,
          text: "Should fail",
          origin: "user",
        });
        expect(rejUnknown.outcome).toBe("rejected");
        expect(rejUnknown.reason).toBe("not_found");

        // Reject future version > current artifact version (M3)
        const rejFutureVer = await f.client.call({
          op: "artifact_reply",
          thread,
          artifact: artId,
          version: 99,
          text: "Future version",
          origin: "user",
        });
        expect(rejFutureVer.outcome).toBe("rejected");
        expect(rejFutureVer.reason).toBe("invalid");

        archived = true;
        const rejArchived = await f.client.call({
          op: "artifact_reply",
          thread,
          artifact: artId,
          version: 2,
          text: "Archived fail",
          origin: "user",
        });
        expect(rejArchived.outcome).toBe("rejected");
        expect(rejArchived.reason).toBe("thread_archived");
        archived = false;

        // 5. Signed `artifact_delete` -> tombstone, idempotent, subsequent reply -> artifact_deleted
        const del1 = await f.client.call({
          op: "artifact_delete",
          thread,
          artifact: artId,
          origin: "user",
        });
        expect(del1.outcome).toBe("accepted");
        expect(del1.disposition).toBe("applied");
        expect(del1.item).toBe(artId);

        const delRec = store.item(thread, artId)!;
        expect(delRec.status).toBe("cancelled");
        expect(delRec.data.state).toBe("deleted");
        expect(delRec.data.deletedBy).toBe(f.client.keys.device);
        expect(delRec.data.blob).toBeUndefined();
        expect(delRec.data.fileKey).toBeUndefined();

        // Deleted artifact excluded from activeBlobIds
        expect(bosund.artifacts.activeBlobIds(thread)).toHaveLength(1);

        // Idempotent second delete
        const del2 = await f.client.call({
          op: "artifact_delete",
          thread,
          artifact: artId,
          origin: "user",
        });
        expect(del2.outcome).toBe("accepted");

        // Reply after delete -> artifact_deleted
        const rejDel = await f.client.call({
          op: "artifact_reply",
          thread,
          artifact: artId,
          version: 2,
          text: "Too late",
          origin: "user",
        });
        expect(rejDel.outcome).toBe("rejected");
        expect(rejDel.reason).toBe("artifact_deleted");

        // Deleting remaining markdown artifact via CLI `bosun artifact rm`
        const rmOut: string[] = [];
        const rmCode = await cmdArtifact(parseArgs(["artifact", "rm", mdId]), {
          out: (t) => rmOut.push(t),
          err: () => {},
          env: cliEnv,
        });
        expect(rmCode).toBe(0);
        expect(rmOut.join("")).toContain(`${mdId} deleted`);
        expect(bosund.artifacts.activeBlobIds(thread)).toHaveLength(0);
        scoped.revoke();
      } finally {
        sessionLive = false;
        mcp.close();
      }
    } finally {
      await f.cleanup();
    }
    expect(touched).toEqual([]);
  });

  test("rejects machine-forged artifact_reply and artifact_delete with not_client (hard rule #3)", async () => {
    const f = await e2eFixture();
    await f.bosund({ artifactIpc: false });
    const forged = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list);
    try {
      const thread = await f.createThread("claude");
      await forged.connect();
      // Machine signing a client-only op must be rejected with not_client
      const r1 = await forged.call({
        op: "artifact_reply",
        thread,
        artifact: "art_test1",
        version: 1,
        text: "forged",
        origin: "user",
      });
      expect(r1.outcome).toBe("rejected");
      expect(r1.reason).toBe("not_client");

      const r2 = await forged.call({
        op: "artifact_delete",
        thread,
        artifact: "art_test1",
        origin: "user",
      });
      expect(r2.outcome).toBe("rejected");
      expect(r2.reason).toBe("not_client");
    } finally {
      forged.disconnect();
      await f.cleanup();
    }
  });

  test("regression: PAX UTF-8 paths, ..notes.md, long media extensions, tar hardening, and launch env scrubbing", () => {
    const ws = makeTmpDir();
    // ..notes.md is a valid filename inside root, not a traversal
    writeFileSync(join(ws, "..notes.md"), "# Dotdot filename");
    const dotPacked = packArtifact({ path: "..notes.md", allowedRoots: [ws] });
    expect(dotPacked.artifactKind).toBe("markdown");

    // Long media filename preserves its extension in wrapped site tar
    const longPng = `${"a".repeat(120)}.png`;
    writeFileSync(join(ws, longPng), new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    const wrapped = packArtifact({ path: longPng, allowedRoots: [ws] });
    expect(wrapped.artifactKind).toBe("site");
    expect(wrapped.files).toBe(2);
    const wrappedText = new TextDecoder().decode(wrapped.plaintext);
    expect(wrappedText).toContain(".png");

    // Multi-byte UTF-8 (>100 UTF-8 bytes) PAX round-trip + >512 UTF-8 bytes rejection
    const cjkPath = `数据/${"报告文件".repeat(12)}.json`; // >100 UTF-8 bytes, <512 UTF-8 bytes
    const { tar } = buildSiteTar([
      { path: "index.html", bytes: new TextEncoder().encode("<h1>Hi</h1>") },
      { path: cjkPath, bytes: new TextEncoder().encode('{"ok":true}') },
    ]);
    const parsed = validateSiteTar(tar);
    expect(parsed.files).toBe(2);
    expect(parsed.entry).toBe("index.html");

    const tooLongUtf8 = `${"中".repeat(180)}.txt`; // 544 UTF-8 bytes > 512
    expect(() =>
      buildSiteTar([
        { path: "index.html", bytes: new TextEncoder().encode("<h1>Hi</h1>") },
        { path: tooLongUtf8, bytes: new TextEncoder().encode("x") },
      ]),
    ).toThrow(ArtifactError);

    // Trailing non-zero bytes after EOF block rejected
    const dirtyTar = new Uint8Array(tar);
    dirtyTar[dirtyTar.byteLength - 1] = 0x41;
    expect(() => validateSiteTar(dirtyTar)).toThrow(ArtifactError);

    // Invalid UTF-8 in tar header throws ArtifactError("invalid"), not TypeError
    const badUtf8Tar = new Uint8Array(tar);
    badUtf8Tar[0] = 0xff;
    badUtf8Tar[1] = 0xfe;
    badUtf8Tar.fill(0x20, 148, 156);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += badUtf8Tar[i]!;
    badUtf8Tar.set(new TextEncoder().encode(sum.toString(8).padStart(6, "0")), 148);
    badUtf8Tar[154] = 0;
    badUtf8Tar[155] = 0x20;
    try {
      validateSiteTar(badUtf8Tar);
      throw new Error("expected failure");
    } catch (err) {
      expect(err).toBeInstanceOf(ArtifactError);
      expect((err as ArtifactError).code).toBe("invalid");
    }

    // Launch env scrubbing strips inherited BOSUN_ARTIFACT_URL / BOSUN_ARTIFACT_TOKEN (M9)
    const scrubbed = scrubRuntimeLaunchEnv({
      PATH: "/usr/bin",
      BOSUN_THREAD_ID: "thr_old",
      BOSUN_ARTIFACT_URL: "http://127.0.0.1:9999",
      BOSUN_ARTIFACT_TOKEN: "secret-tok",
    });
    expect(scrubbed.BOSUN_THREAD_ID).toBeUndefined();
    expect(scrubbed.BOSUN_ARTIFACT_URL).toBeUndefined();
    expect(scrubbed.BOSUN_ARTIFACT_TOKEN).toBeUndefined();

    const codexEnv = codexLaunch({
      cwd: ws,
      env: {
        HOME: ws,
        PATH: "/usr/bin",
        BOSUN_THREAD_ID: "thr_old",
        BOSUN_ARTIFACT_URL: "http://127.0.0.1:9999",
        BOSUN_ARTIFACT_TOKEN: "secret-tok",
      },
    }).env;
    expect(codexEnv.BOSUN_ARTIFACT_URL).toBeUndefined();
    expect(codexEnv.BOSUN_ARTIFACT_TOKEN).toBeUndefined();
  });

  test("regression: human artifact_delete works in read_only mode, concurrent updates serialize, stale sessions abort, and §6 archived blocks reply", async () => {
    const f = await e2eFixture();
    let releaseUpload: (() => void) | undefined;
    let holdNextUpload = false;
    let archivedMeta: unknown[] = [];

    const { bosund, store, identity } = await f.bosund({
      openAdapter: runtimeAdapterFactory({ modeCap: "auto_edit" }),
      artifactBlobs: {
        upload: async (_thread, plaintext) => {
          if (holdNextUpload) {
            holdNextUpload = false;
            await new Promise<void>((resolve) => {
              releaseUpload = resolve;
            });
          }
          return sealBlob(plaintext).reference;
        },
      },
      snapshotProofs: async () => archivedMeta,
    });

    try {
      const thread = await f.createThread("claude");

      // Concurrent updates to the same artifact serialize cleanly (M2)
      const created = await bosund.artifacts.publish(thread, { content: "<h1>v1</h1>", title: "My Report", kind: "html" });
      holdNextUpload = true;
      const p2 = bosund.artifacts.publish(thread, { id: created.artifact, content: "<h1>v2</h1>", title: "Renamed Report", kind: "html" });
      const p3 = bosund.artifacts.publish(thread, { id: created.artifact, content: "<h1>v3</h1>", kind: "html" });
      await Bun.sleep(10);
      releaseUpload?.();
      const [s2, s3] = await Promise.all([p2, p3]);
      expect(s2.version).toBe(2);
      expect(s2.title).toBe("Renamed Report");
      expect(s3.version).toBe(3);
      expect(s3.title).toBe("Renamed Report");

      // Stale session during upload must not commit to the event log (H8)
      let live = true;
      holdNextUpload = true;
      const stalePromise = bosund.artifacts.publish(
        thread,
        { content: "<h1>stale</h1>", kind: "html" },
        { isLive: () => live },
      );
      await Bun.sleep(10);
      live = false;
      releaseUpload?.();
      await expect(stalePromise).rejects.toThrow(ArtifactError);
      expect(bosund.artifacts.list(thread)).toHaveLength(1);

      // Managed session without BOSUN_ARTIFACT_TOKEN refuses fallback to disk descriptor (C3)
      const optInIpc = serveArtifactIpc(f.dir, bosund.artifacts, { writeDescriptor: true });
      try {
        expect(existsSync(artifactIpcPath(f.dir))).toBe(true);
        await expect(
          cmdArtifact(parseArgs(["artifact", "list"]), {
            out: () => {},
            err: () => {},
            env: { BOSUN_HOME: f.dir, BOSUN_THREAD_ID: thread },
          }),
        ).rejects.toThrow(/BOSUN_ARTIFACT_URL/);
      } finally {
        optInIpc.close();
      }

      // §6 signed metadata `archived: true` blocks artifact_reply with thread_archived (H6)
      const head = store.lastEnvelope(thread)!;
      const archivedEnvelope = buildThreadMeta(
        {
          field: "archived",
          value: true,
          hlc: { wall: Date.now(), n: 0, dev: f.client.keys.device },
        },
        {
          ...identity.threadMetaContext(thread),
          author: f.client.keys,
          headEpoch: head.epoch,
        },
      );
      archivedMeta = [archivedEnvelope];
      const rejMetaArchived = await f.client.call({
        op: "artifact_reply",
        thread,
        artifact: created.artifact,
        version: 3,
        text: "blocked by §6 archive",
        origin: "user",
      });
      expect(rejMetaArchived.outcome).toBe("rejected");
      expect(rejMetaArchived.reason).toBe("thread_archived");
      archivedMeta = [];

      // Switch thread to read_only: agent MCP cannot publish/delete, but human client-signed artifact_delete succeeds (M4)
      const setRo = await f.client.call({ op: "permission_mode_set", thread, mode: "read_only" });
      expect(setRo.outcome).toBe("accepted");
      await expect(
        bosund.artifacts.publish(thread, { content: "nope", kind: "text" }),
      ).rejects.toThrow(ArtifactError);
      const userDel = await f.client.call({
        op: "artifact_delete",
        thread,
        artifact: created.artifact,
        origin: "user",
      });
      expect(userDel.outcome).toBe("accepted");
      expect(store.item(thread, created.artifact)?.status).toBe("cancelled");
    } finally {
      await f.cleanup();
    }
  });

  test("routes artifacts to external user S3 when enabled, skips relay blob_touch, and enqueues S3 outbox deletes", async () => {
    const f = await e2eFixture();
    const s3Objects = new Map<string, Uint8Array>();
    const deletedKeys: string[] = [];
    const s3Fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PUT") {
        const body = init?.body ? new Uint8Array(await new Response(init.body).arrayBuffer()) : new Uint8Array();
        s3Objects.set(url.pathname, body);
        return new Response(null, { status: 200, headers: { ETag: '"ok"' } });
      }
      if (method === "GET") {
        const body = s3Objects.get(url.pathname);
        if (!body) return new Response("NoSuchKey", { status: 404 });
        return new Response(new Uint8Array(body), { status: 200 });
      }
      if (method === "DELETE") {
        deletedKeys.push(url.pathname);
        s3Objects.delete(url.pathname);
        return new Response(null, { status: 204 });
      }
      return new Response("Unsupported", { status: 405 });
    }) as typeof fetch;

    const { bosund, store } = await f.bosund({ blobFetch: s3Fetch });
    const s3Config = {
      v: 1 as const,
      enabled: true,
      storageId: "stg_abcdefghijklmnopqrstuvwxyz",
      provider: "custom" as const,
      endpoint: "http://127.0.0.1:9000",
      region: "us-east-1",
      bucket: "bosun-artifacts",
      prefix: "bosun",
      accessKeyId: "AKIAEXAMPLE",
      secretAccessKey: "SECRETEXAMPLEKEY",
      forcePathStyle: true,
      allowInsecureLocal: true,
      updatedAt: Date.now(),
    };
    (bosund as unknown as { userS3: { setConfig(c: typeof s3Config): void } }).userS3.setConfig(s3Config);

    try {
      const thread = await f.createThread("claude");

      const first = await bosund.artifacts.publish(thread, { content: "<h1>S3 Artifact 1</h1>", kind: "html", title: "S3 One" });
      const second = await bosund.artifacts.publish(thread, { content: "<h1>S3 Artifact 2</h1>", kind: "html", title: "S3 Two" });
      const storedFirst = bosund.artifacts.get(thread, first.artifact);
      const storedSecond = bosund.artifacts.get(thread, second.artifact);
      expect(storedFirst?.state).toBe("active");
      expect(storedSecond?.state).toBe("active");
      if (storedFirst?.state === "active") {
        expect(storedFirst.storageId).toBe(s3Config.storageId);
      }
      expect(s3Objects.size).toBe(2);
      // User S3 artifacts must NOT be submitted to relay blob_touch renewal.
      expect(bosund.artifacts.activeBlobIds(thread)).toEqual([]);

      // Explicit client-signed delete enqueues S3 outbox cleanup atomically and drains DELETE to user S3.
      const delRes = await f.client.call({ op: "artifact_delete", thread, artifact: first.artifact, origin: "user" });
      expect(delRes.outcome).toBe("accepted");
      await bosund.retryS3Deletes();
      expect(deletedKeys).toHaveLength(1);
      expect(s3Objects.size).toBe(1);

      // Full thread purge also collects remaining active S3 artifacts into s3_delete_outbox.
      const { enqueueThreadS3Deletes } = await import("../s3-outbox.ts");
      const queued = enqueueThreadS3Deletes(store.log.db, thread, () => s3Config.prefix, Date.now());
      expect(queued).toBe(1);
      const drain = await bosund.retryS3Deletes();
      expect(drain.deleted).toBe(1);
      expect(drain.remaining).toBe(0);
      expect(s3Objects.size).toBe(0);
    } finally {
      await f.cleanup();
    }
  });
});
