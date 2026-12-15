import { expect, test } from "bun:test";
import { sha256 } from "@bosun/crypto";
import { addEntry, buildCommand, createDevice, deviceSigner, joinRequest } from "@bosun/identity";
import { b64u, resultCommandId, type CommandEnvelope } from "@bosun/protocol";
import { chmodSync, existsSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { fixture, relayUrl, until } from "../../apps/bosund/src/testing/e2e";
import { CommandClient } from "../../apps/client/src/commands/client";
import { resultFrameId } from "../../apps/client/src/commands/file-results";
import { localUrl } from "../../apps/client/src/data/attachments";
import { previewLines, releasePreview } from "../../apps/client/src/data/files";
import { LiveSession } from "../../apps/client/src/data/live-session";
import { pullRequestFromRecord } from "../../apps/client/src/data/pull-requests";
import type { PdfRasterizer } from "../../apps/client/src/data/pdf-preview";
import { twoPagePdf } from "../../apps/client/testing/pdf-fixture";
import type { ProjectionStore } from "../../apps/client/src/data/record-projection";
import { ClientIdentity } from "../../apps/client/src/identity";
import { testFrameReplayStore } from "../../packages/identity/src/frame-replay.fixture";

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Batch = Parameters<ProjectionStore["applyProjection"]>[0];

function projectStore() {
  const batches: Batch[] = [];
  const store: ProjectionStore = {
    async applyProjection(batch) { batches.push(batch); },
    async listThreads() { return batches.flatMap(batch => batch.threads ?? []); },
    async threadState(id) {
      return { cursors: batches.flatMap(batch => batch.cursors ?? []).filter(cursor => cursor.threadId === id) };
    },
    async timeline() { return []; },
    async timelineAfter() { return []; },
    async timelineAround() { return null; },
    async search() { return []; },
    async searchThread() { return []; },
  };
  return { store, batches };
}

async function clientIdentity(f: Fixture) {
  const reader = f.client.keys;
  const keys = new Map([
    ["device-signing-key", b64u(reader.sign.seed)], ["device-encryption-key", b64u(reader.box.secretKey)],
  ]);
  let settings: string | null = null;
  const acceptFrame = testFrameReplayStore();
  return ClientIdentity.load({
    devJoin: { enabled: true, account: f.account },
    secureStore: {
      async get(slot) { return keys.get(slot) ?? null; },
      async set(slot, value) { keys.set(slot, value); },
    },
    localStore: {
      async getSetting() { return settings; },
      async acceptFrame(thread, author, boot, n, at, now) { return acceptFrame({ thread, author, boot, n, at, now }); },
      async setSetting(_account, _key, value) { settings = value; },
    },
  });
}

test("the live preview opens private daemon files through a signed loopback relay", async () => {
  const f = await fixture({ signedRelay: true });
  const { store, batches } = projectStore();
  const wire: string[] = [];
  const marker = "client-file-private-marker-b8dd57";
  let live: LiveSession | undefined;
  let preview: Awaited<ReturnType<LiveSession["source"]["readFile"]>>;
  try {
    await f.bosund();
    const thread = await f.createThread();
    f.client.disconnect();
    const imagePath = "private-raster-b8dd57.png";
    const bytes = await Bun.file(new URL("../../apps/client/assets/brand/app-icon-macos.png", import.meta.url)).bytes();
    await Bun.write(join(f.project.path, imagePath), bytes);
    await Bun.write(join(f.project.path, "private.md"), marker);
    const code = `const x = "${marker}";\r\n/* two\r\nlines */\r\n`;
    await Bun.write(join(f.project.path, "src-code.ts"), code);
    await Bun.write(join(f.project.path, "src-code.unknown"), code);
    await Bun.write(join(f.project.path, "long-code.ts"), "const x = 1;\n".repeat(3_000));
    symlinkSync("/etc/hosts", join(f.project.path, "outside.txt"));

    const identity = await clientIdentity(f);
    live = new LiveSession({
      identity, store, url: relayUrl(f.relay.port!), allowInsecureLoopback: true,
      openSocket(url) {
        const socket = new WebSocket(url);
        socket.addEventListener("message", ({ data }) => wire.push(String(data)));
        const send = socket.send.bind(socket);
        socket.send = (data) => {
          if (typeof data === "string") wire.push(data);
          send(data);
        };
        return socket;
      },
    });
    live.start();
    await until(() => live!.source.connection() === "connected" &&
      batches.some(batch => batch.threads?.some(row => row.id === thread)), 3000, "connected client with verified thread");
    const tree = await live.source.listFiles(thread);
    expect(tree.filter(({ name }) => name.startsWith("private"))).toEqual([
      { name: imagePath, path: imagePath, kind: "file" },
      { name: "private.md", path: "private.md", kind: "file" },
    ]);
    expect(tree.some(({ name }) => name === "outside.txt")).toBe(false);
    expect(await live.source.readFile(thread, "private.md")).toMatchObject({ kind: "text", text: marker, format: "markdown" });
    const highlighted = await live.source.readFile(thread, "src-code.ts");
    if (highlighted?.kind !== "text" || !highlighted.lines) throw new Error("Expected verified syntax spans");
    expect(highlighted.text).toBe(code);
    expect(highlighted.lines[0]).toContainEqual({ text: "const", color: "#9a3b8f", darkColor: "#d48ccc" });
    expect(previewLines(highlighted.text, highlighted.lines).map(line => line.map(span => span.text).join(""))).toEqual(code.split("\r\n"));
    for (const path of ["src-code.unknown", "long-code.ts"]) {
      const plain = await live.source.readFile(thread, path);
      expect(plain).toMatchObject({ kind: "text", format: "code" });
      expect(plain).not.toHaveProperty("lines");
    }
    expect(await live.source.readFile(thread, "outside.txt").catch(error => error.code)).toBe("denied");

    const controller = new AbortController();
    const cancelled = live.source.readFile(thread, imagePath, controller.signal);
    controller.abort();
    expect(await cancelled.catch(error => error.code)).toBe("cancelled");
    preview = await live.source.readFile(thread, imagePath);
    expect(preview?.kind).toBe("raster");
    if (preview?.kind !== "raster") throw new Error("Expected verified raster");
    const url = localUrl(preview.image)!;
    expect(new Uint8Array(await (await fetch(url)).arrayBuffer())).toEqual(bytes);

    const frames = wire.map(line => JSON.parse(line)).filter(message => message.t === "cmd" && message.id.startsWith("frm_"));
    expect(frames.length).toBeGreaterThanOrEqual(Math.ceil(bytes.length / 65_536));
    for (const frame of frames) expect(Object.keys(frame).sort()).toEqual(["ct", "from", "id", "nonce", "sig", "t", "to", "v"]);
    expect(wire.join("\n")).not.toContain(marker);
    expect(wire.join("\n")).not.toContain(imagePath);
    expect(wire.join("\n")).not.toContain(b64u(sha256(bytes)));
    expect(JSON.stringify(batches)).not.toContain(marker);
    expect(JSON.stringify(batches)).not.toContain(imagePath);
    const sent = wire.length;
    live.stop();
    expect(await live.source.readFile(thread, imagePath).catch(error => error.code)).toBe("offline");
    expect(wire.length).toBe(sent);
    expect((await fetch(url)).ok).toBe(true);
    releasePreview(preview);
    expect(await fetch(url).catch(() => null)).toBeNull();
  } finally {
    releasePreview(preview);
    live?.stop();
    await f.cleanup();
  }
});

test("live client reads private PR diffs and squashes only the displayed head through the signed relay", async () => {
  const f = await fixture({ signedRelay: true });
  const { store, batches } = projectStore();
  const repo = "fixture/sample";
  const number = 42;
  const original = "a".repeat(40);
  const updated = "b".repeat(40);
  const commit = "c".repeat(40);
  const base = "d".repeat(40);
  const patch = "diff --git a/change.ts b/change.ts\n--- a/change.ts\n+++ b/change.ts\n@@ -0,0 +1 @@\n+sealed fixture patch\n";
  const headFile = join(f.dir, "gh-head");
  const mergeLog = join(f.dir, "gh-merge");
  const discoveryFailure = join(f.dir, "gh-discovery-failure");
  const readEntered = join(f.dir, "gh-read-entered");
  const releaseRead = join(f.dir, "gh-release-read");
  const holdRead = join(f.dir, "gh-hold-read");
  let now = Date.now();
  const executable = join(f.dir, "gh");
  let live: LiveSession | undefined;
  try {
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(["git", ...args], { cwd: f.project.path });
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    };
    git("init", "--initial-branch=feature");
    git("remote", "add", "origin", `https://github.com/${repo}.git`);
    await Bun.write(headFile, original);
    await Bun.write(executable, `#!${process.execPath}
import { appendFileSync, existsSync } from "node:fs";
const argv = process.argv.slice(2);
const log = ${JSON.stringify(mergeLog)};
const head = await Bun.file(${JSON.stringify(headFile)}).text();
const merged = existsSync(log);
if (argv.at(-1) === "graphql") {
  const held = existsSync(${JSON.stringify(holdRead)});
  if (held) {
    appendFileSync(${JSON.stringify(readEntered)}, "read\\n");
    while (!existsSync(${JSON.stringify(releaseRead)})) await Bun.sleep(5);
  }
  console.log(JSON.stringify({ data: { repository: { pullRequest: {
    number: ${number}, title: held ? "Update during shutdown" : "Fixture PR", url: "https://github.com/${repo}/pull/${number}",
    state: merged ? "MERGED" : "OPEN", closedAt: merged ? new Date().toISOString() : null,
    isDraft: false, headRefName: "feature", headRefOid: head, baseRefName: "main", baseRefOid: "${base}",
    changedFiles: 1, additions: 1, deletions: 0,
    isCrossRepository: false, mergeStateStatus: "CLEAN", reviewDecision: "APPROVED",
  } } } }));
} else if (argv.at(-1) === "repos/${repo}/compare/${base}..." + head && argv.includes("GET")) {
  await Bun.write(Bun.stdout, "HTTP/2.0 200 OK\\r\\nContent-Type: application/vnd.github.v3.diff; charset=utf-8\\r\\n\\r\\n" + ${JSON.stringify(patch)});
} else if (argv.at(-1) === "repos/${repo}/pulls/${number}/merge" && argv.includes("PUT")) {
  if (!argv.includes("merge_method=squash") || !argv.includes("sha=" + head) || merged) process.exit(2);
  appendFileSync(log, JSON.stringify(argv) + "\\n");
  console.log(JSON.stringify({ merged: true, sha: "${commit}" }));
} else if (argv.at(-1) === "repos/${repo}/pulls" && argv.includes("head=fixture:feature")) {
  if (!merged && existsSync(${JSON.stringify(discoveryFailure)})) process.exit(1);
  console.log(JSON.stringify((argv.includes("state=closed") === merged) ? [{ repo: "${repo}", number: ${number} }] : []));
} else process.exit(2);
`);
    chmodSync(executable, 0o700);
    const daemon = await f.bosund({ now: () => now, github: { executable, env: { HOME: f.dir, GH_CONFIG_DIR: f.dir } } });
    // The injected clock moves the next PR poll past due, but not the watcher's real
    // 30 s git-scan timer. Wake the normal scan on each clock jump; it still enforces backoff.
    const advancePoll = () => {
      now += 60_000;
      daemon.bosund["prs"].wake();
    };
    const thread = await f.createThread();
    await f.client.waitFor(thread, ({ item }) => item === "itm_pr_snapshot", "initial PR snapshot");
    f.client.disconnect();
    const identity = await clientIdentity(f);
    live = new LiveSession({ identity, store, url: relayUrl(f.relay.port!), allowInsecureLoopback: true });
    live.start();
    const snapshot = () => pullRequestFromRecord(batches.flatMap(batch => batch.records ?? [])
      .findLast(row => row.threadId === thread && row.itemId === "itm_pr_snapshot")?.item);
    await until(() => live?.source.connection() === "connected" && snapshot()?.headSha === original, 3000, "verified PR snapshot");
    const confirm = (expectedHeadSha: string, stillCurrent?: () => boolean) =>
      live!.source.mergePullRequest(thread, { repo, number, method: "squash", expectedHeadSha }, stillCurrent);
    const diff = (expectedHeadSha: string) => live!.source.readPullRequestDiff(thread, { repo, number, expectedHeadSha });

    expect(await diff(original)).toEqual({ repo, number, headSha: original, baseSha: base, diff: patch });
    expect(JSON.stringify(batches)).not.toContain("sealed fixture patch");
    expect(await confirm(original, () => false)).toBeFalse();
    await Bun.write(headFile, updated);
    await expect(diff(original)).rejects.toMatchObject({ code: "stale" });
    await expect(confirm(original)).rejects.toMatchObject({ code: "stale" });
    expect(await Bun.file(mergeLog).exists()).toBeFalse();
    await until(() => snapshot()?.headSha === updated, 3000, "verified updated head");
    await Bun.write(discoveryFailure, "");
    advancePoll();
    await until(() => snapshot()?.snapshot?.syncFailed === true, 6500, "discovery backoff");
    live.stop();
    live = undefined;
    await f.client.connect();
    const target = await f.client.call({ op: "pr.mergeTarget", thread });
    const approval = f.client.replies.get(target.id)?.[0]?.body.pr;
    expect({ pr: approval }).toMatchObject({ pr: { op: "pr.merge", expectedHeadSha: updated } });
    const result = await f.client.call(approval as Record<string, unknown>);
    expect(f.client.replies.get(result.id)?.[0]?.body).toMatchObject({
      outcome: "accepted", pr: { status: "merged", commit },
    });
    await f.client.waitFor(thread, ({ item, data }) =>
      item === "itm_pr_snapshot" && (data.snapshot as { state?: string } | null)?.state === "MERGED",
    "verified merged snapshot");
    const calls = (await Bun.file(mergeLog).text()).trim().split("\n").map(line => JSON.parse(line));
    expect(calls).toEqual([expect.arrayContaining(["PUT", "merge_method=squash", `sha=${updated}`, `repos/${repo}/pulls/${number}/merge`])]);

    await Bun.write(holdRead, "");
    advancePoll();
    await until(() => existsSync(readEntered), 6500, "GitHub read in flight");
    const beforeStop = daemon.store.item(thread, "itm_pr_snapshot");
    let stopped = false;
    const stopping = daemon.bosund.stop().then(() => { stopped = true; });
    try {
      await Bun.sleep(20);
      expect(stopped).toBeFalse();
    } finally {
      await Bun.write(releaseRead, "");
      await stopping;
    }
    expect(daemon.store.item(thread, "itm_pr_snapshot")).toEqual(beforeStop);
    expect(await Bun.file(readEntered).text()).toBe("read\n");
  } finally {
    live?.stop();
    await f.cleanup();
  }
}, 20000);

const nativePdf = process.env.BOSUN_TEST_PDF_RENDERER;

async function rasterizeFixture(program: string, bytes: Uint8Array): ReturnType<PdfRasterizer> {
  const run = Bun.spawn([program], { stdin: new Blob([new Uint8Array(bytes)]), stdout: "pipe", stderr: "pipe" });
  const output = new Uint8Array(await new Response(run.stdout).arrayBuffer());
  if (await run.exited !== 0) throw new Error(await new Response(run.stderr).text());
  const header = new DataView(output.buffer);
  let offset = 2;
  const pages = Array.from({ length: output[1]! }, () => {
    const width = header.getUint32(offset, true);
    const height = header.getUint32(offset + 4, true);
    const length = header.getUint32(offset + 8, true);
    offset += 12;
    const png = output.slice(offset, offset += length);
    return { png, width, height };
  });
  expect(offset).toBe(output.length);
  return { pages, truncated: output[0] !== 0 };
}

test(`signed multi-frame PDF reaches the ${nativePdf ? "native rasterizer" : "local rasterizer adapter"} privately`, async () => {
  const f = await fixture({ signedRelay: true });
  let requests = 0;
  const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    requests++;
    return new Response("fixture");
  } });
  const { store, batches } = projectStore();
  let live: LiveSession | undefined;
  let preview: Awaited<ReturnType<LiveSession["source"]["readFile"]>>;
  try {
    await f.bosund();
    const thread = await f.createThread();
    f.client.disconnect();
    const endpoint = `http://127.0.0.1:${listener.port}/pdf-external`;
    const bytes = twoPagePdf(endpoint);
    await Bun.write(join(f.project.path, "private.PDF"), bytes);
    const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${"0".repeat(64)}\nsize 126508\n`;
    await Bun.write(join(f.project.path, "pointer.pdf"), pointer);
    const fixturePng = await Bun.file(new URL("../../apps/client/assets/brand/app-icon-macos.png", import.meta.url)).bytes();
    let staged: Uint8Array | undefined;
    let calls = 0;
    live = new LiveSession({
      identity: await clientIdentity(f), store, url: relayUrl(f.relay.port!), allowInsecureLoopback: true,
      rasterizePdf: async verified => {
        calls++;
        expect(verified).toEqual(bytes);
        staged = verified;
        if (nativePdf) return rasterizeFixture(nativePdf, verified);
        return {
          pages: [{ png: fixturePng.slice(), width: 360, height: 480 }, { png: fixturePng.slice(), width: 480, height: 360 }],
          truncated: false,
        };
      },
    });
    live.start();
    await until(() => live!.source.connection() === "connected" &&
      batches.some(batch => batch.threads?.some(row => row.id === thread)), 3000, "connected client with verified thread");
    expect(await live.source.readFile(thread, "pointer.pdf")).toMatchObject({ kind: "text", format: "code", text: pointer });
    expect(calls).toBe(0);
    const aborted = new AbortController();
    aborted.abort();
    expect(await live.source.readFile(thread, "private.PDF", aborted.signal).catch(error => error.code)).toBe("cancelled");
    expect(calls).toBe(0);
    preview = await live.source.readFile(thread, "private.PDF");
    expect(calls).toBe(1);
    expect(staged?.every(byte => byte === 0)).toBe(true);
    if (preview?.kind !== "pdf-raster") throw new Error("Expected verified PDF pages");
    expect(preview.truncated).toBe(false);
    expect(preview.pages.map(({ width, height }) => [width, height])).toEqual([[360, 480], [480, 360]]);
    const urls = preview.pages.map(page => localUrl(page.image)!);
    const rasterBytes = await Promise.all(urls.map(async url => new Uint8Array(await (await fetch(url)).arrayBuffer())));
    for (const png of rasterBytes) expect([...png.slice(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    if (nativePdf) {
      expect(rasterBytes[0]).not.toEqual(rasterBytes[1]);
      for (const [index, png] of rasterBytes.entries()) {
        const data = new DataView(png.buffer, png.byteOffset, png.byteLength);
        expect([data.getUint32(16), data.getUint32(20)]).toEqual([preview.pages[index]!.width, preview.pages[index]!.height]);
      }
    }
    expect(JSON.stringify(batches)).not.toContain(endpoint);
    expect(requests).toBe(0);
    expect(await (await fetch(endpoint)).text()).toBe("fixture");
    expect(requests).toBe(1);
    releasePreview(preview);
    for (const url of urls) expect(await fetch(url).catch(() => null)).toBeNull();
  } finally {
    releasePreview(preview);
    live?.stop();
    listener.stop(true);
    await f.cleanup();
  }
});

test("the signed collector binds fragments, deduplicates and discards cancelled or conflicting replies", async () => {
  const f = await fixture();
  const identity = await clientIdentity(f);
  const list = f.client.list;
  await identity.syncDeviceList(async () => ({ entries: list.entries, head: list.checkpoint() }));
  let request: CommandEnvelope;
  const client = new CommandClient(identity, { send(envelope) { request = envelope; return true; } });
  const thread = "thr_fixture";
  const data = new Uint8Array(65_537).fill(37);
  const capture = (signal?: AbortSignal) => {
    const pending = client.readFile(f.machine.device, { op: "fs.readBlob", thread, path: "file.bin", epoch: 0 }, signal);
    return { id: request.id, envelope: request, pending };
  };
  const reply = (id: string, body: { op: string; [key: string]: unknown }, from = f.machine, fromList = list) =>
    buildCommand({ list: fromList, from, to: identity.deviceId, id, body });
  const frame = (ref: CommandEnvelope, seq: number, payload: Uint8Array) =>
    reply(resultFrameId(ref, "fs.readBlob", seq), { op: "result_frame", replyTo: ref.id, seq, data: b64u(payload) });
  const terminal = (ref: CommandEnvelope, bytes: Uint8Array, digest = b64u(sha256(bytes))) =>
    reply(resultCommandId(ref), {
      op: "command_result", replyTo: ref.id, outcome: "accepted", disposition: "applied", thread, at: 1,
      blob: { format: "blob", count: Math.ceil(bytes.length / 65_536), bytes: bytes.length, sha256: digest },
      file: { truncated: false },
    });
  try {
    const first = capture();
    const part = frame(first.envelope, 0, data.subarray(0, 65_536));
    const end = frame(first.envelope, 1, data.subarray(65_536));
    let completed = false;
    void first.pending.then(() => { completed = true; }, () => {});
    expect(await client.receiveResult(terminal(first.envelope, data))).toBe("handled");
    expect(await client.receiveResult({ ...part, sig: end.sig })).toBe("drop");
    expect(await client.receiveResult(reply(end.id, {
      op: "result_frame", replyTo: first.id, seq: 1, data: b64u(data.subarray(65_536)),
    }, f.peer))).toBe("drop");
    expect(await client.receiveResult(reply(resultFrameId(first.envelope, "fs.readFile", 1), {
      op: "result_frame", replyTo: first.id, seq: 1, data: b64u(data.subarray(65_536)),
    }))).toBe("drop");
    expect(await client.receiveResult(end)).toBe("handled");
    expect(await client.receiveResult(end)).toBe("handled");
    expect(completed).toBe(false);
    expect(await client.receiveResult(part)).toBe("handled");
    expect((await first.pending).bytes).toEqual(data);

    const conflict = capture();
    const conflictOutcome = conflict.pending.catch(error => error.code);
    const original = frame(conflict.envelope, 0, data.subarray(0, 65_536));
    expect(await client.receiveResult(original)).toBe("handled");
    expect(await client.receiveResult(frame(conflict.envelope, 0, data.subarray(0, 65_536)))).toBe("handled");
    expect(await conflictOutcome).toBe("conflict");
    expect(await client.receiveResult(terminal(conflict.envelope, data))).toBe("drop");

    const controller = new AbortController();
    const cancelled = capture(controller.signal);
    const cancelledOutcome = cancelled.pending.catch(error => error.code);
    expect(await client.receiveResult(frame(cancelled.envelope, 0, data.subarray(0, 65_536)))).toBe("handled");
    controller.abort();
    expect(await cancelledOutcome).toBe("cancelled");
    const reopened = capture();
    expect(reopened.id).not.toBe(cancelled.id);
    expect(await client.receiveResult(terminal(cancelled.envelope, data))).toBe("drop");
    expect(await client.receiveResult(terminal(reopened.envelope, new Uint8Array()))).toBe("handled");
    expect((await reopened.pending).bytes.length).toBe(0);

    const badDigest = capture();
    const badDigestOutcome = badDigest.pending.catch(error => error.code);
    expect(await client.receiveResult(terminal(badDigest.envelope, new Uint8Array(), b64u(new Uint8Array(32))))).toBe("handled");
    expect(await badDigestOutcome).toBe("invalid");

    const missing = capture();
    const missingOutcome = missing.pending.catch(error => error.code);
    expect(await client.receiveResult(frame(missing.envelope, 0, data.subarray(0, 65_536)))).toBe("handled");
    const noCheckpoint = new Proxy(list, {
      get(target, field, receiver) {
        return field === "checkpoint" ? () => null : Reflect.get(target, field, receiver);
      },
    });
    expect(await client.receiveResult(reply(resultFrameId(missing.envelope, "fs.readBlob", 1), {
      op: "result_frame", replyTo: missing.id, seq: 1, data: b64u(data.subarray(65_536)),
    }, f.machine, noCheckpoint))).toBe("drop");
    expect(await missingOutcome).toBe("missing_checkpoint");
    expect(await client.receiveResult(terminal(missing.envelope, data))).toBe("drop");

    const ahead = capture();
    expect(await client.receiveResult(frame(ahead.envelope, 0, data.subarray(0, 65_536)))).toBe("handled");
    const entry = addEntry(list, deviceSigner(f.client.keys), joinRequest(createDevice("client"), f.account), Date.now());
    list.append(entry);
    expect(await client.receiveResult(terminal(cancelled.envelope, data))).toBe("drop");
    const tail = { op: "result_frame", replyTo: ahead.id, seq: 1, data: b64u(data.subarray(65_536)) };
    const tailId = resultFrameId(ahead.envelope, "fs.readBlob", 1);
    expect(await client.receiveResult(reply(tailId, tail, f.peer))).toBe("drop");
    expect(identity.status).toBe("ready");
    const retry = reply(tailId, tail);
    await expect(client.receiveResult(retry)).rejects.toMatchObject({ code: "list_behind" });
    expect(identity.status).toBe("list_behind");
    await identity.syncDeviceList(async (_account, after) => ({ entries: list.entries.slice(after), head: list.checkpoint() }));
    expect(await client.receiveResult(retry)).toBe("handled");
    expect(await client.receiveResult(terminal(ahead.envelope, data))).toBe("handled");
    expect((await ahead.pending).bytes).toEqual(data);
  } finally {
    client.close();
    await f.cleanup();
  }
});
