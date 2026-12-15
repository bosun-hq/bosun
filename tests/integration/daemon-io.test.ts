import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { addEntry, buildCommand, createDevice, deviceSigner, exportDevice, joinRequest } from "@bosun/identity";
import { b64u, commandDigest, fromB64u, openRecord, resultCommandId } from "@bosun/protocol";
import { bosunPaths, ensureHome } from "../../apps/bosund/src/config.ts";
import { BLOB_CHUNK_SIZE, BLOB_LIMIT, TEXT_LIMIT } from "../../apps/bosund/src/files/index.ts";
import { FRAME_TTL_MS, resultFrameId } from "../../apps/bosund/src/files/results.ts";
import { LocalRelayBroker } from "../../apps/bosund/src/local-relay.ts";
import { PR_ITEM } from "../../apps/bosund/src/prs/watchers.ts";
import { createReference } from "../../apps/bosund/src/refs/index.ts";
import { TestClient, fixture, relayUrl, until } from "../../apps/bosund/src/testing/e2e.ts";
import { envelopeHash } from "../../apps/bosund/src/writer.ts";

type Reply = NonNullable<ReturnType<TestClient["replies"]["get"]>>[number];
type Manifest = { format: string; bytes: number; count: number; sha256: string };

function verifyFile(replies: Reply[]) {
  const terminal = replies.at(-1)?.body;
  expect(terminal).toMatchObject({ op: "command_result", outcome: "accepted", disposition: "applied" });
  const manifest = terminal!.blob as Manifest;
  const frames = replies.slice(0, -1).map(({ body }, seq) => {
    expect(body).toMatchObject({ op: "result_frame", seq });
    const bytes = fromB64u(body.data as string);
    expect(bytes.length).toBe(seq < manifest.count - 1 ? BLOB_CHUNK_SIZE : manifest.bytes - seq * BLOB_CHUNK_SIZE);
    return bytes;
  });
  const bytes = Buffer.concat(frames);
  expect(frames).toHaveLength(manifest.count);
  expect(bytes).toHaveLength(manifest.bytes);
  expect(b64u(new Bun.CryptoHasher("sha256").update(bytes).digest())).toBe(manifest.sha256);
  return { manifest, bytes, file: terminal!.file };
}

test("reads project files through verified private frames and omits denied paths", async () => {
  const f = await fixture();
  try {
    await f.bosund();
    const thread = await f.createThread();
    const opened = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list);
    await opened.connect();
    try {
      const bytes = Buffer.alloc(BLOB_CHUNK_SIZE + 3, 0xff);
      bytes[BLOB_CHUNK_SIZE] = 72;
      await Bun.write(join(f.project.path, "fixture.bin"), bytes);
      await Bun.write(join(f.project.path, ".EnV.production"), "fixture credential");
      await Bun.write(join(f.project.path, ".netrc"), "fixture credential");
      mkdirSync(join(f.project.path, "folder.PEM"));
      symlinkSync(".EnV.production", join(f.project.path, "indirect"));
      symlinkSync("/etc", join(f.project.path, "external"));
      expect(await f.client.call({ op: "fs.listTree", thread, epoch: 0, path: "external" }))
        .toMatchObject({ outcome: "rejected", reason: "denied" });
      const request = { op: "fs.readBlob", thread, epoch: 0, path: "fixture.bin" };
      expect(await opened.call(request)).toMatchObject({ outcome: "rejected", reason: "not_client" });
      expect(await f.client.call({ ...request, epoch: 1 })).toMatchObject({ outcome: "rejected", reason: "not_found" });
      const { id } = await f.client.call(request);
      const read = verifyFile(f.client.replies.get(id)!);
      expect(read.manifest.format).toBe("blob");
      expect(read.file).toEqual({ truncated: false });
      expect(read.bytes).toEqual(bytes);
      expect(opened.replies.has(id)).toBeFalse();
      expect(f.client.bodies(thread).some(({ data }) => JSON.stringify(data).includes(read.manifest.sha256))).toBeFalse();

      const added = createDevice("client");
      const entry = addEntry(f.client.list, deviceSigner(f.client.keys), joinRequest(added, f.account), Date.now());
      f.client.list.append(entry);
      await f.client.publish(entry);
      const later = new TestClient(added, () => f.relay.port!, f.machine, f.client.list);
      await later.connect();
      try {
        expect(later.keyrings.has(thread)).toBeFalse();
        const laterRead = await later.call(request);
        expect(verifyFile(later.replies.get(laterRead.id)!).bytes).toEqual(bytes);
      } finally {
        later.disconnect();
      }

      for (const path of [".EnV.production", ".netrc", "folder.PEM", "indirect"]) {
        const denied = await f.client.call({ ...request, path });
        expect(denied).toMatchObject({ outcome: "rejected", reason: "denied" });
        expect(f.client.replies.get(denied.id)).toHaveLength(1);
        expect(f.client.replies.get(denied.id)![0]!.body.blob).toBeUndefined();
      }
      expect(await f.client.call({ ...request, path: "../other" })).toMatchObject({ outcome: "rejected", reason: "invalid_path" });
      const listing = await f.client.call({ op: "fs.listTree", thread, epoch: 0, path: "" });
      const tree = verifyFile(f.client.replies.get(listing.id)!);
      expect(tree.manifest.format).toBe("tree");
      expect(tree.file).toEqual({ truncated: false });
      const names = (JSON.parse(tree.bytes.toString()) as { name: string }[]).map(({ name }) => name);
      expect(names).toContain("fixture.bin");
      for (const name of [".EnV.production", ".netrc", "folder.PEM", "indirect"]) expect(names).not.toContain(name);

      truncateSync(join(f.project.path, "fixture.bin"), TEXT_LIMIT + 1);
      const binary = await f.client.call({ ...request, op: "fs.readFile" });
      const preview = verifyFile(f.client.replies.get(binary.id)!);
      expect(preview.manifest).toMatchObject({ format: "binary", count: 0, bytes: 0 });
      expect(preview.file).toEqual({ truncated: true });
      truncateSync(join(f.project.path, "fixture.bin"), BLOB_LIMIT + 1);
      expect(await f.client.call(request)).toMatchObject({ outcome: "rejected", reason: "too_large" });
    } finally {
      opened.disconnect();
    }
    expect(f.client.alerts).toEqual([]);
  } finally {
    await f.cleanup();
  }
});

const releaseTarget = process.platform === "darwin" && process.arch === "arm64" ? "darwin-arm64"
  : process.platform === "linux" && process.arch === "x64" ? "linux-x64"
  : null;

if (releaseTarget) describe("Rust release", () => {
  let dir: string | undefined;
  let binary: string;
  // Cold release builds can take minutes. Keep their budget separate from the live relay and file checks.
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "bosun-compiled-"));
    binary = join(dir, "bosun");
    const build = join(import.meta.dir, "../../scripts/build-bosund.ts");
    // Build with the host Rust toolchain, without leaking signing or runtime settings to the fixture.
    const cargoHome = process.env.CARGO_HOME ?? join(homedir(), ".cargo");
    const buildEnv = {
      HOME: dir,
      PATH: [process.env.PATH, join(cargoHome, "bin"), "/usr/bin:/bin"].filter(Boolean).join(":"),
      CARGO_HOME: cargoHome,
      RUSTUP_HOME: process.env.RUSTUP_HOME ?? join(homedir(), ".rustup"),
      RUSTUP_TOOLCHAIN: process.env.RUSTUP_TOOLCHAIN,
      CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR,
      CARGO_NET_OFFLINE: process.env.CARGO_NET_OFFLINE,
      TMPDIR: dir,
    };
    const compiled = Bun.spawn([process.execPath, build, releaseTarget, binary], {
      env: buildEnv, stdout: "ignore", stderr: "pipe",
    });
    const [code, stderr] = await Promise.all([compiled.exited, new Response(compiled.stderr).text()]);
    if (code !== 0) throw new Error(stderr);
    expect(await Bun.file(`${binary}.build.json`).json()).toMatchObject({ runtime: "rust", target: releaseTarget });
  }, 15 * 60_000);
  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  test("the compiled daemon lists and previews registered project files", () => verifyCompiledDaemon(binary), 20_000);
  test("an unsuccessful cold agy probe cannot block the only worker or prevent a clean exit",
    () => verifyCompiledDaemon(binary, true), 20_000);
});

async function verifyCompiledDaemon(binary: string, singleWorker = false) {
  const f = await fixture({ signedRelay: true });
  try {
    const paths = bosunPaths(join(f.dir, "state"));
    ensureHome(paths);
    // Seed the signed roster in the local broker before the paired Rust daemon starts processing commands.
    writeFileSync(join(paths.home, "identity"), JSON.stringify(exportDevice(f.machine)), { mode: 0o600 });
    writeFileSync(paths.config, JSON.stringify({
      version: 1, machineName: "QA fixture", accountId: f.account,
      device: { id: f.machine.device, placeholder: false }, relay: relayUrl(f.relay.port!),
      runtimeUpdateChecks: false,
    }), { mode: 0o600 });

    const broker = new LocalRelayBroker({ home: paths.home, daemon: f.machine });
    try {
      broker.syncAccountDeviceList(f.account, f.client.list.entriesAfter(0));
    } finally {
      await broker.stop();
    }

    const project = join(f.dir, "project");
    mkdirSync(project);
    const text = "# Disposable project\n";
    await Bun.write(join(project, "README.md"), text);
    const bin = join(f.dir, "bin");
    mkdirSync(bin);
    for (const runtime of ["claude", "codex", "dsh", "agy"]) symlinkSync("/usr/bin/false", join(bin, runtime));
    const env = {
      HOME: f.dir, BOSUN_HOME: paths.home, BOSUN_LOCAL_SOCKET_DIR: join(f.dir, "run"),
      ...(singleWorker && { TOKIO_WORKER_THREADS: "1" }),
      PATH: `${bin}:/usr/bin:/bin`,
    };
    const register = Bun.spawnSync([binary, "project", "add", project, "--json"], { cwd: f.dir, env });
    if (register.exitCode !== 0) throw new Error(register.stderr.toString());

    const registered = JSON.parse(register.stdout.toString());
    expect(registered).toMatchObject({ duplicate: false, project: { path: project } });
    expect(registered.project.id).toMatch(/^prj_/);

    const daemon = Bun.spawn([binary, "daemon"], { cwd: f.dir, env, stdout: "ignore", stderr: "pipe" });
    try {
      await until(() => daemon.exitCode !== null || f.client.inbox.some(message =>
        message.t === "presence" && message.device === f.machine.device && message.online === true),
      5000, "compiled daemon connection");
      if (daemon.exitCode !== null) throw new Error(await new Response(daemon.stderr).text());
      const thread = await f.createThread("codex", { project: registered.project.id });
      const listing = await f.client.call({ op: "fs.listTree", thread, epoch: 0, path: "" });
      const preview = await f.client.call({ op: "fs.readFile", thread, epoch: 0, path: "README.md" });
      const tree = verifyFile(f.client.replies.get(listing.id)!);
      expect(tree.manifest.format).toBe("tree");
      expect(JSON.parse(tree.bytes.toString())).toEqual([{ kind: "file", name: "README.md" }]);
      const file = verifyFile(f.client.replies.get(preview.id)!);
      expect(file.manifest.format).toBe("utf8");
      expect(file.file).toEqual({ truncated: false });
      expect(file.bytes.toString()).toBe(text);
      expect(f.client.alerts).toEqual([]);

      // An unavailable CLI must not strand a probe on its own mutex. Checking only
      // the file reply can miss a wedged worker if another worker handles the relay.
      daemon.kill("SIGTERM");
      await until(() => daemon.exitCode !== null || daemon.signalCode !== null, 5000, "compiled daemon shutdown");
      expect(await daemon.exited).toBe(0);
    } finally {
      if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill("SIGKILL");
      await daemon.exited;
    }
  } finally {
    await f.cleanup();
  }
}

test("retains the exact framed result across restart and expires frames without changing the terminal", async () => {
  const f = await fixture();
  let now = Date.now();
  try {
    const first = await f.bosund({ now: () => now });
    const thread = await f.createThread();
    await Bun.write(join(f.project.path, "reply.txt"), "original");
    const body = { op: "fs.readBlob", thread, path: "reply.txt", epoch: 0 };
    const { id } = await f.client.call(body);
    const env = buildCommand({ list: f.client.list, from: f.client.keys, to: f.machine.device, id, body });
    const result = first.store.ledger(f.client.keys.device, id);
    expect(verifyFile(f.client.replies.get(id)!).bytes.toString()).toBe("original");
    expect(first.store.frameBytes(f.client.keys.device)).toBeGreaterThan(0);
    const retained = first.store.log.db.query<{ text: string }, [string]>(
      "SELECT text FROM command_frames WHERE request = ? ORDER BY seq",
    ).all(id);
    await first.bosund.stop();
    first.store.close();
    await Bun.write(join(f.project.path, "reply.txt"), "changed");
    const restarted = await f.bosund({ now: () => now });
    await restarted.bosund.handleCommand({ ...env });
    expect(restarted.store.ledger(f.client.keys.device, id)?.result).toBe(result?.result);
    expect(restarted.store.frameBytes(f.client.keys.device)).toBeGreaterThan(0);
    expect(restarted.store.log.db.query<{ text: string }, [string]>(
      "SELECT text FROM command_frames WHERE request = ? ORDER BY seq",
    ).all(id)).toEqual(retained);

    now += FRAME_TTL_MS;
    await restarted.bosund.handleCommand({ ...env });
    await until(() => restarted.store.frameBytes(f.client.keys.device) === 0);
    expect(restarted.store.ledger(f.client.keys.device, id)?.result).toBe(result?.result);

    const interrupted = "cmd_interrupted";
    restarted.store.recordProgress(f.client.keys.device, interrupted, commandDigest(body), thread, { kind: "file_read" }, now);
    const recovered = await f.client.call(body, { id: interrupted });
    expect(recovered).toMatchObject({ outcome: "rejected", reason: "unavailable" });
  } finally {
    await f.cleanup();
  }
});

test("reads a verified ref privately, and a machine needs the exact accepted task grant", async () => {
  const f = await fixture();
  try {
    const { bosund, store, identity } = await f.bosund();
    const thread = await f.createThread();
    const text = "alpha\nbeta\ngamma\n";
    await Bun.write(join(f.project.path, "lines.txt"), text);
    const last = store.lastEnvelope(thread)!;
    const key = identity.threadKey(thread);
    const writer = { deviceId: f.machine.device, signingSeed: f.machine.sign.seed };
    const capture = await createReference({
      thread, writer, threadKey: key, epoch: last.epoch, seq: last.seq + 1, prev: envelopeHash(last),
    }, { type: "file_range", root: f.project.path, path: "lines.txt", lines: [2, 2] });
    const record = openRecord(capture.envelope, { thread, writer: identity.list.writer(f.machine.device), threadKeys: () => key.key });
    if (!record.supported) throw new Error("expected verified ref record");
    bosund.threads.get(thread)!.writer.write(record.body);

    const request = { op: "read_ref", ref: capture.ref, range: [2, 2] };
    const { id } = await f.client.call(request);
    expect(f.client.replies.get(id)).toEqual([{
      id: resultCommandId({ from: f.client.keys.device, to: f.machine.device, id }),
      body: expect.objectContaining({
        outcome: "accepted",
        reference: { ref: capture.ref, type: "file_range", source: "file", text: "beta", lines: [2, 2], capturedAt: record.body.ts },
      }),
    }]);
    const peer = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list);
    await peer.connect();
    try {
      expect(await peer.call(request)).toMatchObject({ outcome: "rejected", reason: "not_found" });
      const task = "tsk_share";
      const attempt = task + ".a1";
      bosund.sendTaskCommand(thread, f.peer.device, { op: "task_spawn", task, attempt, notAfter: Date.now() + 60_000, refs: [capture.ref] });
      expect(await peer.call(request)).toMatchObject({ outcome: "rejected", reason: "not_found" });
      await peer.call({ op: "task_ack", task, attempt, state: "accepted" });
      expect(await peer.call(request)).toMatchObject({ outcome: "accepted" });
      expect(await peer.call({ ...request, ref: "ref_other" })).toMatchObject({ outcome: "rejected", reason: "not_found" });
      bosund.sendTaskCommand(thread, f.peer.device, { op: "task_cancel", task, attempt });
      expect(await peer.call(request)).toMatchObject({ outcome: "rejected", reason: "not_found" });
    } finally {
      peer.disconnect();
    }
    expect(f.client.alerts).toEqual([]);
  } finally {
    await f.cleanup();
  }
});

const sha = "a".repeat(40);
const mergedSha = "b".repeat(40);

test("polls the registered branch into an encrypted record and merges only the signed head via fake gh", async () => {
  const f = await fixture();
  try {
    function git(...args: string[]) {
      const result = Bun.spawnSync(["git", ...args], { cwd: f.project.path });
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    }
    git("init", "--initial-branch=feature");
    git("remote", "add", "origin", "https://github.com/fixture/sample.git");
    const gh = join(f.dir, "gh");
    const callsPath = join(f.dir, "fake-gh-calls");
    await Bun.write(gh, `#!${process.execPath}
import { appendFileSync, existsSync } from "node:fs";
const argv = process.argv.slice(2);
const calls = ${JSON.stringify(callsPath)};
const merged = () => existsSync(calls);
if (argv.at(-1) === "graphql") {
  console.log(JSON.stringify({ data: { repository: { pullRequest: {
    number: 42, title: "Fixture PR", url: "https://github.com/fixture/sample/pull/42",
    state: merged() ? "MERGED" : "OPEN", closedAt: merged() ? new Date().toISOString() : null,
    isDraft: false, headRefName: "feature", headRefOid: "${sha}", baseRefName: "main",
    isCrossRepository: false, mergeStateStatus: "CLEAN", reviewDecision: "APPROVED",
  } } } }));
} else if (argv.at(-1) === "repos/fixture/sample/pulls/42/merge" && argv.includes("PUT")) {
  if (!argv.includes("merge_method=squash") || !argv.includes("sha=${sha}")) process.exit(2);
  appendFileSync(calls, JSON.stringify(argv) + "\\n");
  console.log(JSON.stringify({ merged: true, sha: "${mergedSha}" }));
} else if (argv.at(-1) === "repos/fixture/sample/pulls" && argv.includes("head=fixture:feature")) {
  console.log(JSON.stringify((argv.includes("state=closed") === merged()) ? [{ repo: "fixture/sample", number: 42 }] : []));
} else process.exit(2);
`);
    chmodSync(gh, 0o700);
    await f.bosund({ github: { executable: gh } });
    const thread = await f.createThread();
    const snapshot = await f.client.waitFor(thread, ({ item }) => item === PR_ITEM, "PR snapshot");
    expect(snapshot.data).toMatchObject({ code: "pr_snapshot", snapshot: { headSha: sha, state: "OPEN", number: 42 } });
    const confirmation = await f.client.call({ op: "pr.mergeTarget", thread });
    const target = f.client.replies.get(confirmation.id)![0]!.body.pr as Record<string, unknown>;
    expect(target).toMatchObject({ op: "pr.merge", thread, expectedHeadSha: sha, method: "squash" });
    expect(await f.client.call({ ...target, expectedHeadSha: mergedSha })).toMatchObject({ outcome: "rejected", reason: "stale" });
    expect(await Bun.file(callsPath).exists()).toBeFalse();
    const merge = await f.client.call(target);
    expect(f.client.replies.get(merge.id)![0]!.body).toMatchObject({ outcome: "accepted", pr: { status: "merged", commit: mergedSha } });
    await f.client.waitFor(thread, ({ item, data }) =>
      item === PR_ITEM && (data.snapshot as { state: string } | null)?.state === "MERGED", "merged PR snapshot");
    expect((await Bun.file(callsPath).text()).trim().split("\n")).toHaveLength(1);
    expect(f.client.alerts).toEqual([]);
  } finally {
    await f.cleanup();
  }
});

test("binds a file frame id to the operation and sequence", () => {
  const request = { from: "dev_client", to: "dev_machine", id: "cmd_1" };
  expect(resultFrameId(request, "fs.readBlob", 0)).toBe("frm_x77oxtkjyqsc7u2p5cnx3xu7hd");
  expect(resultFrameId(request, "fs.readBlob", 1)).not.toBe(resultFrameId(request, "fs.readFile", 1));
});
