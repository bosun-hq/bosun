// Run from the repository root after bun install:
// bun scripts/acceptance/single-machine.ts --bosun /path/to/bosun-darwin-arm64 [--keep]
// Uses the real Claude Code CLI and model (synthetic prompts, Haiku). No GUI or Rust build.
import { Database } from "bun:sqlite";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { ClientIdentity } from "../../apps/client/src/identity";
import { LiveSession } from "../../apps/client/src/data/live-session";
import type { ProjectionStore } from "../../apps/client/src/data/record-projection";
import { comparePosition } from "../../apps/client/src/data/types";
import { desktopEnrollment } from "../../apps/client/src/enrollment/desktop";
import { provisioningRelay } from "../../apps/client/src/enrollment/provisioning-relay";
import { startRelay } from "../../apps/account/src/server";
import { testFrameReplayStore } from "../../packages/identity/src/frame-replay.fixture";

const MODEL = "claude-haiku-5-5";
const EMAIL = "acceptance@example.test";
const PROJECT = "prj_acceptance";
const TOOL = "touch bosun-acceptance.txt";
const TIMEOUT = 90_000;

class CheckFailure extends Error {}
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new CheckFailure(message);
}

type Batch = Parameters<ProjectionStore["applyProjection"]>[0];
function projectionStore(): ProjectionStore {
  const threads = new Map<string, NonNullable<Batch["threads"]>[number]>();
  const records = new Map<string, NonNullable<Batch["records"]>[number]>();
  const cursors = new Map<string, NonNullable<Batch["cursors"]>[number]>();
  const position = (row: NonNullable<Batch["records"]>[number]) =>
    ({ epoch: row.epoch, seq: row.seq, itemId: row.itemId });
  return {
    async applyProjection(batch) {
      for (const row of batch.threads ?? []) threads.set(row.id, row);
      for (const row of batch.records ?? []) records.set(JSON.stringify([row.threadId, row.itemId]), row);
      for (const row of batch.cursors ?? []) cursors.set(JSON.stringify([row.threadId, row.epoch]), row);
    },
    async listThreads() { return [...threads.values()]; },
    async threadState(id) { return { cursors: [...cursors.values()].filter(row => row.threadId === id) }; },
    async timeline(id, before, limit) {
      return [...records.values()]
        .filter(row => row.threadId === id && (!before || comparePosition(position(row), before) < 0))
        .sort((a, b) => comparePosition(position(b), position(a))).slice(0, limit);
    },
    async timelineAfter() { return []; },
    async timelineAround() { return null; },
    async search() { return []; },
    async searchThread() { return []; },
  };
}

async function stopProcess(child: ReturnType<typeof Bun.spawn> | undefined, force = false) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill(force ? "SIGKILL" : "SIGTERM");
  const timeout = AbortSignal.timeout(5_000);
  while (child.exitCode === null && child.signalCode === null && !timeout.aborted) await Bun.sleep(25);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await child.exited;
}

async function pairingWords(stream: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      check(!done && value !== undefined, "Pairing CLI exited before offering words");
      text += decoder.decode(value, { stream: true });
      check(text.length < 8_192, "Unexpected pairing CLI output");
      const words = /^Pairing words: ([^\r\n]+)\r?\n/m.exec(text)?.[1];
      if (words) return words;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

async function main() {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: { bosun: { type: "string" }, keep: { type: "boolean" }, help: { type: "boolean" } },
  });
  if (values.help) {
    console.log("bun scripts/acceptance/single-machine.ts --bosun <path> [--keep]");
    return;
  }
  check(process.platform === "darwin", "This acceptance run requires macOS");
  check(values.bosun, "Specify the prebuilt daemon with --bosun");
  const bosun = resolve(values.bosun);
  check(await Bun.file(bosun).exists(), "The requested bosun binary does not exist");
  check(Bun.which("claude"), "Claude Code must be installed and on PATH");

  const dir = await mkdtemp("/private/tmp/bosun-accept-");
  const dbPath = join(dir, "relay.db");
  const otpPath = join(dir, "otp");
  const project = join(dir, "project");
  const home = join(dir, "daemon");
  // A random ASCII canary is included in the prompts. Search decoded transport frames and raw
  // relay files for it, without retaining or printing the frames (which also carry auth traffic).
  const canary = `BOSUN-${crypto.randomUUID()}`;
  const remember = `${canary}-resume`;
  const returned = `${canary}-catchup`;
  const queued = `${canary}-queue`;
  const steering = `${canary}-steer. Keep counting one number per line. Do not stop early.`;
  const toolPrompt = `Use the Bash tool to run exactly: ${TOOL}\nThen reply APPROVED. Remember the value ${remember} for a later question. Do not write that value to a file.`;
  const longPrompt = `${canary}. Count from 1 to 2000, one number per line. Use no tools.`;
  const dropPrompt = `Count from 1 to 100, one number per line, then end with ${returned}. Use no tools.`;
  const resumePrompt = "Without using tools, reply with the exact value I asked you to remember in the first message.";
  const needles = [canary, toolPrompt, longPrompt, steering, queued, dropPrompt, resumePrompt];
  const leaksPrompt = (value: string | Buffer) => needles.some(text => value.includes(text));
  let wireLeak = false;
  let wireCommands = 0;
  let wireRecords = 0;
  const enrollmentOrigin = "http://127.0.0.1";
  const relay = startRelay({
    dbPath, hostname: "127.0.0.1",
    accountAuth: {
      origin: enrollmentOrigin, registration: "open",
      secret: crypto.randomUUID() + crypto.randomUUID(),
      async sendEmail({ email, otp }) {
        check(email === EMAIL, "Unexpected OTP recipient");
        await writeFile(otpPath, otp, { flag: "wx", mode: 0o600 });
      },
    },
    observeFrame(direction, text) {
      wireLeak ||= leaksPrompt(text);
      if (direction === "received" && text.includes('"t":"cmd"')) wireCommands += 1;
      if (direction === "sent" && text.includes('"t":"rec"')) wireRecords += 1;
    },
  });
  const endpoint = `ws://127.0.0.1:${relay.port}/ws`;
  const env: Record<string, string | undefined> = { ...process.env, BOSUN_HOME: home, BOSUN_RELAY_URL: endpoint };
  delete env.BOSUN_RELAY_TOKEN;
  delete env.BOSUN_SHARED_TOKEN_RELAY;
  const abort = new AbortController();
  const cancel = () => abort.abort();
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  const deadline = (ms = TIMEOUT) => AbortSignal.any([abort.signal, AbortSignal.timeout(ms)]);
  const rows: { Check: string; Result: "PASS" | "FAIL"; Detail?: string }[] = [];
  let stage = "Relay and HTTP enrollment";
  let live: LiveSession | undefined;
  let identity: ClientIdentity | undefined;
  let daemon: ReturnType<typeof Bun.spawn> | undefined;
  let joiner: ReturnType<typeof Bun.spawn> | undefined;
  let socket: WebSocket | undefined;
  let dropped = false;

  async function until<T>(read: () => T | undefined | Promise<T | undefined>, failure: string, ms = TIMEOUT): Promise<T> {
    const signal = deadline(ms);
    while (!signal.aborted) {
      const value = await read();
      if (value !== undefined) return value;
      await Bun.sleep(30);
    }
    throw new CheckFailure(failure);
  }
  const pass = (next: string) => { rows.push({ Check: stage, Result: "PASS" }); stage = next; };

  async function command(argv: string[], failure: string) {
    const child = Bun.spawn(argv, { env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    try {
      const status = await until(() => child.exitCode ?? (child.signalCode ? -1 : undefined), failure, 15_000);
      check(status === 0, failure);
    } finally { await stopProcess(child); }
  }
  const startDaemon = () => Bun.spawn([bosun, "daemon"], { env, cwd: project, stdin: "ignore", stdout: "ignore", stderr: "ignore" });

  try {
    await relay.ready;
    const acceptedRequests = new Set<string>();
    const network = provisioningRelay(endpoint, async (url, options) => {
      // The relay is bound to an ephemeral port. Its local Better Auth base origin omits
      // that port, as in the desktop enrollment integration fixture.
      const headers = new Headers(options?.headers);
      if (headers.has("Origin")) headers.set("Origin", enrollmentOrigin);
      const result = await fetch(url, { ...options, headers });
      if (result.ok && options?.method === "POST") acceptedRequests.add(new URL(url).pathname);
      return result;
    });
    const keys = new Map<string, string>();
    const settings = new Map<string, unknown>();
    const replay = testFrameReplayStore();
    const enrollment = desktopEnrollment({
      relay: network,
      stores: {
        secureStore: {
          async get(key) { return keys.get(key) ?? null; },
          async set(key, value) { keys.set(key, value); },
          async delete(key) { keys.delete(key); },
        },
        localStore: {
          async bindAccount(account) {
            const owner = settings.get("projection-account-v0");
            if (owner !== undefined && owner !== account) return false;
            settings.set("projection-account-v0", account);
            return true;
          },
          async purgeAccount(_account, _discardDrafts, replacement) {
            settings.delete("projection-account-v0");
            if (replacement) {
              settings.delete("device-identity-v0");
              settings.set("projection-account-v0", replacement);
            }
          },
          async getSetting(_account, key) { return settings.get(key) ?? null; },
          async setSetting(_account, key, value) { settings.set(key, value); },
          async acceptFrame(thread, author, boot, n, at, now) { return replay({ thread, author, boot, n, at, now }); },
        },
      },
      async mount(client, onJoinAnnouncement) {
        identity = client;
        live = new LiveSession({
          identity: client, store: projectionStore(), url: endpoint, allowInsecureLoopback: true, onJoinAnnouncement,
          minRetryMs: 75, maxRetryMs: 250,
          openSocket(url) {
            if (dropped) throw new Error("Acceptance disconnected the client");
            socket = new WebSocket(url);
            return socket;
          },
        });
        live.start();
        return { source: live.source, close: () => live?.stop() };
      },
    });

    await enrollment.sendSignInCode!(EMAIL, deadline());
    const otp = await Bun.file(otpPath).text();
    await rm(otpPath);
    const attempt = await enrollment.signIn(deadline(), { email: EMAIL, otp });
    check(attempt.kind === "first", "Expected a first enrollment on the empty relay");
    const draft = await attempt.prepare(deadline());
    const group = draft.revealRecoveryCode()[draft.challengeGroup - 1];
    check(group, "Missing recovery challenge group");
    const enrolled = await draft.confirm(group, deadline());
    attempt.close();
    check(acceptedRequests.has("/api/auth/sign-in/email-otp") && acceptedRequests.has("/v0/accounts"),
      "Real HTTP signup or account binding did not complete");
    check(identity && live, "Desktop enrollment did not mount the live session");
    const client = identity;
    const source = live.source;
    await until(() => client.status === "ready" && client.pairingState().keys().length > 0 ? true : undefined,
      "The signed client identity and grants did not become ready");

    pass("Machine pairing and project registration");
    // Pair before launching the daemon, so it cannot register another same-user pairing socket
    // beside an installed Bosun service. All Bosun state is under the disposable BOSUN_HOME.
    const pairing = Bun.spawn([bosun, "join", "--words"], { env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    joiner = pairing;
    const words = await pairingWords(pairing.stdout, deadline(20_000));
    const candidate = await enrolled.pairing.prepareMachine({ transport: "remote", code: words }, deadline());
    await candidate.confirm(deadline());
    const machine = candidate.device;
    candidate.close();
    check(await until(() => pairing.exitCode ?? (pairing.signalCode ? -1 : undefined), "Pairing CLI timed out") === 0,
      "The machine did not save the pairing");
    await command(["git", "init", "--quiet", "--", project], "Git could not initialize the scratch project");
    await command([bosun, "project", "add", "--id", PROJECT, "--", project], "Bosun could not register the scratch project");
    daemon = startDaemon();
    // Presence can precede the first signed model catalog. Explicit models
    // are rejected until the daemon has advertised them.
    const model = await until(async () => {
      check(daemon?.exitCode === null, "The daemon exited before discovery");
      const writer = (await source.machines()).find(row => row.id === machine && row.online);
      const models = writer?.runtimes?.find(row => row.id === "claude")?.models;
      return models?.find(entry => entry.id === MODEL) ?? models?.find(entry => entry.id === "haiku");
    }, "The paired daemon did not advertise a Claude Haiku model");

    pass("Claude tool approval and signed records");
    const thread = await source.createThread({
      machineId: machine, projectId: PROJECT, runtime: "claude", mode: "approval_required", model: model.id,
    });
    await until(async () => (await source.threads()).find(row => row.id === thread), "LiveSession did not see the verified thread");
    const timeline = () => source.timeline(thread, 100);
    const running = async () => (await source.thread(thread)).run ?? undefined;
    const idle = () => until(async () => (await source.thread(thread)).run === null ? true : undefined, "Claude did not become idle");
    const replied = (text: string) => until(async () => (await timeline()).find(({ item }) =>
      item.kind === "assistant" && !item.streaming && item.md.includes(text)), "A completed Claude reply did not arrive");

    await source.sendMessage(thread, toolPrompt);
    const approval = await until(async () => {
      const row = (await timeline()).find(({ item }) => item.kind === "approval" && item.state === "pending");
      return row?.item.kind === "approval" ? row.item : undefined;
    }, "No pending Claude approval arrived. Check the CLI login and approval settings.");
    check(approval.recordType === "command" && approval.approvalBind && approval.command === TOOL,
      "Claude requested a tool outside the exact allowed command");
    const markerFile = Bun.file(join(project, "bosun-acceptance.txt"));
    check(!await markerFile.exists(), "Tool ran before signed approval");
    await source.approve(thread, approval.id, "approve_once");
    await until(async () => (await timeline()).find(({ item }) =>
      item.kind === "approval" && item.id === approval.id && item.state === "approved"), "The signed approval was not projected");
    await replied("APPROVED");
    await idle();
    check(await markerFile.exists(), "The approved tool did not create the marker");
    function verifiedRecords() {
      const account = client.account;
      const head = relay.store.head(thread, account);
      check(head, "The relay has no committed thread head");
      return Array.from(relay.store.page(thread, head.epoch, 0, 2_000, account), row => {
        const verified = client.openRecord(thread, JSON.parse(row.envelope));
        return verified.supported ? verified.body : undefined;
      });
    }
    check(verifiedRecords().some(body => body?.kind === "approval_request" && body.item === approval.id &&
      typeof body.data.resolution === "object" && body.data.resolution !== null &&
      "by" in body.data.resolution && body.data.resolution.by === client.deviceId), "Approval record did not bind the client device");

    pass("Mid-turn steer, queue, and interrupt");
    let delta = false;
    const stop = source.subscribe(event => { if (event.type === "delta" && event.threadId === thread) delta = true; });
    try {
      await source.sendMessage(thread, longPrompt);
      await until(() => delta ? true : undefined, "No live streaming delta was received");
      check(await running(), "Claude ended before the mid-turn steer");
      await source.steer(thread, steering);
      await source.queue(thread, queued);
      const pending = await until(async () => (await source.thread(thread)).queued.find(row => row.text === queued),
        "The second message did not enter the durable queue");
      check(await running(), "Claude ended before the interrupt");
      await source.interrupt(thread);
      await idle();
      check((await source.thread(thread)).queued.some(row => row.id === pending.id), "The queued message was sent after interrupt");
      const records = verifiedRecords();
      check(records.some(body => body?.kind === "user_message" && body.data.text === steering), "No signed steer record was committed");
      check(records.some(body => body?.kind === "run" && body.status === "interrupted"), "No signed interrupted run was committed");
      await source.removeQueued(thread, pending.id);
    } finally { stop(); }

    pass("Socket drop and signed catch-up");
    const lastSeq = relay.store.head(thread, client.account)!.seq;
    await source.sendMessage(thread, dropPrompt);
    await until(running, "Claude did not start the catch-up turn");
    check(socket && socket.readyState === WebSocket.OPEN, "No live client socket to drop");
    const previousSocket = socket;
    check(!(await timeline()).some(({ item }) => item.kind === "assistant" && item.md.includes(returned)),
      "The reply completed before the simulated network drop");
    dropped = true;
    previousSocket.close(4001);
    await until(() => source.connection() !== "connected" ? true : undefined, "LiveSession did not register the network drop");
    await until(() => {
      const head = relay.store.head(thread, client.account);
      if (head && head.seq > lastSeq && verifiedRecords().some(body =>
        body?.kind === "assistant_message" && body.status === "completed" && String(body.data.text).includes(returned))) return true;
    }, "The relay did not commit the Claude reply during the drop");
    dropped = false;
    await until(() => socket !== previousSocket && source.connection() === "connected" ? true : undefined,
      "LiveSession did not reconnect on a new socket");
    await replied(returned);
    await idle();

    pass("SIGKILL, daemon restart, and native session resume");
    function nativeSession() {
      using db = new Database(join(home, "state.db"), { readonly: true });
      return db.query<{ native_thread: string | null }, [string]>(
        "SELECT native_thread FROM thread_state WHERE thread = ?").get(thread)?.native_thread;
    }
    const before = nativeSession();
    check(before, "The initial Claude session ID was not persisted");
    await stopProcess(daemon, true);
    check(daemon?.signalCode === "SIGKILL", "The daemon was not killed by SIGKILL");
    await until(async () => (await source.machines()).find(row => row.id === machine)?.online === false ? true : undefined,
      "The killed daemon did not go offline");
    daemon = startDaemon();
    await until(async () => {
      check(daemon?.exitCode === null, "The daemon exited on restart");
      return (await source.machines()).find(row => row.id === machine && row.online);
    }, "The same machine did not reconnect after restart");
    await source.sendMessage(thread, resumePrompt);
    await replied(remember);
    await idle();
    check(nativeSession() === before, "Claude resumed using a different native session");

    pass("Relay SQLite and WebSocket plaintext scan");
    const scanRelay = async () => {
      for (const suffix of ["", "-wal", "-shm"]) {
        const file = Bun.file(dbPath + suffix);
        if (await file.exists()) {
          check(!leaksPrompt(Buffer.from(await file.arrayBuffer())), "Plaintext prompt data was present in relay storage");
        }
      }
    };
    check(wireCommands > 0 && wireRecords > 0, "Wire observation did not cover commands and records");
    check(!wireLeak, "Plaintext prompt data was present in the relay WebSocket capture");
    await scanRelay();
    live.stop();
    await stopProcess(daemon);
    await relay.stop();
    await scanRelay();
    rows.push({ Check: stage, Result: "PASS" });
  } catch (error) {
    rows.push({ Check: stage, Result: "FAIL", Detail: error instanceof CheckFailure
      ? error.message : "Operation failed. Check the local CLI login, binary compatibility, and permissions." });
    process.exitCode = 1;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
    await rm(otpPath, { force: true });
    live?.stop();
    await stopProcess(joiner);
    await stopProcess(daemon);
    await relay.stop();
    if (!values.keep) await rm(dir, { recursive: true, force: true });
    console.table(rows);
    if (values.keep) console.log(`Private scratch directory retained: ${dir}`);
  }
}

await main().catch(error => {
  // Never print an arbitrary error from a subprocess, provider, or authenticated request.
  console.table([{ Check: "Preflight or cleanup", Result: "FAIL", Detail: error instanceof CheckFailure
    ? error.message : "Invalid arguments or local setup failed." }]);
  process.exitCode = 1;
});
