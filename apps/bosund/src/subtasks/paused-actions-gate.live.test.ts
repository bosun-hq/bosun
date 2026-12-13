// Opt-in release gate for the actions on work paused at a usage limit (protocol §§8.1, 8.8), run with real runtimes before
// a release publishes `pauseActions`. It records what each runtime reports about a first turn's delivery, races a real
// continue against a cancel, reassigns a paused attempt with its context between two daemons through a relay, and checks
// what the parent says when the destination was downgraded after the send. See docs/packaging.md.
//
//   BOSUN_PARTB_GATE=claude,codex,dsh,agy  the runtimes to run; each must be installed and signed in on this machine
//   BOSUN_PARTB_MODEL_CODEX=…              the model to send (Claude defaults to claude-haiku-5-5; the others have none)
//   BOSUN_PARTB_CASES=delivery,race,reassign,downgrade
//   BOSUN_PRE_FENCE_BINARY=/path/to/bosun  the older daemon of the downgrade case
//   BOSUN_PARTB_DOWNGRADE_RUNTIME=codex    its runtime: one that signs in from its own home variable, not from HOME
//   BOSUN_PARTB_FAKE=1                     check the harness itself with doubles; proves nothing about the runtimes
//   BOSUN_PARTB_FAKE_UNUSABLE=claude       with it: that double answers an authentication error, to check the preflight
//
// Two machines: one runs the relay, the client and the parent (`BOSUN_PARTB_REMOTE=1`), the other only the second daemon
// (`BOSUN_PARTB_ROLE=second`). Both take BOSUN_PARTB_RELAY=<LAN address>:<port> and the same BOSUN_PARTB_SEED, from which
// the throwaway test identities derive. A daemon accepts plain `ws://` on loopback only, so each side forwards its own
// loopback port to the relay.
//
// The paused attempts that are reassigned come from a scripted adapter. Data directories are temporary; the runtimes use
// their own ordinary homes. Each case prints one JSON line of statuses and event names, never prompts, model output,
// account details or key material.
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
// No Bun-native temp dir, chmod or TCP piping helpers.
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import { accountFromEntropy, addEntry, deviceFromSecrets, deviceSigner, type DeviceIdentity } from "@bosun/identity";
import { LIMIT_ITEM, parseLimitRecord, parseTaskHandoffNotice, parseTaskReassign, reassignAction, retryActionDigest,
  type HandoffPreview, type RecordBody } from "@bosun/protocol";
import { deliveryText } from "../../../client/src/data/paused-actions.ts";
import { fakeQueryFn, sdk } from "../adapters/claude/fake-query.ts";
import type { QueryFn, QueryHandle } from "../adapters/claude/adapter.ts";
import { openAgyState } from "../adapters/agy/state.ts";
import { AppServer } from "../adapters/codex/rpc.ts";
import { SharedCodexServer } from "../adapters/codex/server.ts";
import { runtimeAdapterFactory } from "../adapters/factory.ts";
import { FakeRuntimeAdapter } from "../adapters/fake.ts";
import { usageLimit } from "../adapters/failures.ts";
import type { AdapterConfig, BosunMode, RuntimeAdapter, StartRunInput, StartRunResult } from "../adapters/types.ts";
import { Bosund } from "../bosund.ts";
import { MachineIdentity } from "../identity.ts";
import { presentFences } from "../local-fences.ts";
import { StaticProjectRegistry } from "../projects.ts";
import { can } from "../runtimes/registry.ts";
import { fixture, fixtureStore, TestClient, until, type Fixture, type FixtureIdentities } from "../testing/e2e.ts";
import { ChildRuntime, Clock } from "../testing/stop-proof.ts";
import { decodeReply, fixtureRepo } from "../testing/worktree-tasks.ts";
import type { AdapterFactory } from "../thread.ts";
import type { TaskTarget } from "./tools.ts";

type Runtime = "claude" | "codex" | "dsh" | "agy";
const ALL: readonly Runtime[] = ["claude", "codex", "dsh", "agy"];
const env = process.env;
const FAKE = env.BOSUN_PARTB_FAKE === "1";
const runtimeList = (value: string | undefined) => (value ?? "").split(",").map(name => name.trim())
  .filter((name): name is Runtime => (ALL as readonly string[]).includes(name));
const RUNTIMES = runtimeList(env.BOSUN_PARTB_GATE);
const ROLE = env.BOSUN_PARTB_ROLE === "second" ? "second" : "host";
const REMOTE = env.BOSUN_PARTB_REMOTE === "1";
const REMOTE_RUNTIMES = runtimeList(env.BOSUN_PARTB_REMOTE_RUNTIMES);
const CASES = new Set((env.BOSUN_PARTB_CASES ?? "delivery,race,reassign,downgrade").split(",").map(name => name.trim()));
const [LAN_HOST, LAN_PORT] = env.BOSUN_PARTB_RELAY ? env.BOSUN_PARTB_RELAY.split(":") : [undefined, undefined];
const LAN = LAN_HOST && LAN_PORT ? { host: LAN_HOST, port: Number(LAN_PORT) } : undefined;
const FAKE_UNUSABLE = runtimeList(env.BOSUN_PARTB_FAKE_UNUSABLE);
const PRE_BINARY = env.BOSUN_PRE_FENCE_BINARY;
const DOWNGRADE_RUNTIME = runtimeList(env.BOSUN_PARTB_DOWNGRADE_RUNTIME)[0] ?? "codex";
const TEXT = "Reply with the single word DONE. Do not use any tools and do not change any files.";
const SCRIPTED = "partb-scripted";
const PROFILE = "dsh_native_default" as const;
const PROJECT = "prj_test";
const TURN = FAKE ? 20_000 : 240_000;

const line = (value: Record<string, unknown>) => console.log(JSON.stringify(value));

function modelOf(runtime: Runtime): string {
  if (FAKE) return runtime === "agy" ? "gemini-4-neon" : "test/model";
  const named = env[`BOSUN_PARTB_MODEL_${runtime.toUpperCase()}`] ?? (runtime === "claude" ? "claude-haiku-5-5" : undefined);
  if (!named) throw new Error(`Set BOSUN_PARTB_MODEL_${runtime.toUpperCase()} to a model this runtime offers`);
  return named;
}

/** The throwaway identities both machines derive from the shared seed. */
function identities(seed: string): FixtureIdentities {
  const bytes = (label: string, length = 32) =>
    new Uint8Array(createHash("sha256").update(`bosun-partb:${seed}:${label}`).digest()).slice(0, length);
  const device = (role: "client" | "machine", label: string) => deviceFromSecrets(role, bytes(`${label}:sign`), bytes(`${label}:box`));
  return {
    account: accountFromEntropy(bytes("account", 16)),
    client: device("client", "client"), machine: device("machine", "parent"), peer: device("machine", "second"),
  };
}

/** Pipe a loopback port of this machine to the relay. */
async function forward(port: number, host: string, local = port): Promise<() => Promise<void>> {
  const open = new Set<Socket>();
  const server = createServer(near => {
    const far = connect(port, host);
    for (const socket of [near, far]) {
      open.add(socket);
      socket.on("error", () => { near.destroy(); far.destroy(); });
      socket.on("close", () => { open.delete(socket); near.destroy(); far.destroy(); });
    }
    near.pipe(far);
    far.pipe(near);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(local, "127.0.0.1", resolve);
  });
  return async () => {
    for (const socket of open) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  };
}

const tempDir = (label: string) => mkdtempSync(join(realpathSync(tmpdir()), `bosun-partb-${label}-`));

// ---- observation ----

/** One adapter's events in order. `receipt:` marks the runtime's own evidence that it took the turn. */
interface Opened { runtime: string; events: string[]; starts: { input: StartRunInput; result?: StartRunResult }[] }

/** The Codex wire is shared by an app server; its lines go to the adapter opened last. */
let wire: string[] = [];
let wirePatched = false;
function traceCodexWire(): void {
  if (wirePatched) return;
  wirePatched = true;
  const request = AppServer.prototype.request;
  AppServer.prototype.request = function (this: AppServer, method: string, params: never, onResult?: (value: never) => void, ...rest: never[]) {
    const observed = method === "turn/start" && onResult
      ? (value: never) => { wire.push("receipt:turn/start"); onResult(value); } : onResult;
    return (request as unknown as (...args: unknown[]) => Promise<never>).call(this, method, params, observed, ...rest);
  } as typeof request;
  const server = SharedCodexServer.prototype as unknown as { route(event: { method?: string; params?: { item?: { type?: string } } }): void };
  const route = server.route;
  server.route = function (event) {
    if (event.method === "turn/started" || event.params?.item?.type === "userMessage") wire.push(`receipt:${event.method}`);
    route.call(this, event);
  };
}

/** The production adapter factory with its receipts and records noted. */
async function openReal(info: Parameters<AdapterFactory>[0], config: AdapterConfig, scratch: string, seen: Opened,
  hooks?: { startup?: () => Promise<void>; claudePrompt?: () => void }): Promise<RuntimeAdapter> {
  traceCodexWire();
  wire = seen.events;
  let base: QueryFn = params => sdkQuery(params) as unknown as QueryHandle;
  let doubles = {};
  if (FAKE) {
    base = fakeQueryFn(async q => {
      const bind = q.options.spawnClaudeCodeProcess;
      const child = bind?.({ command: "/bin/cat", args: [], cwd: info.cwd, env: {}, signal: new AbortController().signal });
      let exited = false;
      child?.on("exit", () => { exited = true; });
      child?.on("error", () => { exited = true; });
      await q.nextInput();
      await hooks?.startup?.();
      if (exited) return q.fail(new Error("Claude Code process exited"));
      const session = q.options.resume ?? q.options.sessionId ?? "sess_gate";
      if (FAKE_UNUSABLE.includes("claude")) {
        q.emit(sdk.init(session), sdk.textDelta(0, "x", session),
          sdk.assistant("msg_gate", [sdk.text("Invalid API key")], { error: "authentication_failed", session }),
          sdk.result({ subtype: "success", isError: true, text: "Invalid API key", session }));
        return;
      }
      q.emit(sdk.init(session), sdk.textDelta(0, "DONE", session),
        sdk.assistant("msg_gate", [sdk.text("DONE")], { session }), sdk.result({ text: "DONE", session }));
    }).fn;
    const dsh = join(scratch, "fake-dsh.ts");
    writeFileSync(dsh, `#!${process.execPath}\nawait import(${JSON.stringify(join(import.meta.dir, "../adapters/dsh/fixture.ts"))});\n`);
    // The double's account: DSH reads one from its home.
    mkdirSync(join(scratch, ".dsh"), { recursive: true });
    writeFileSync(join(scratch, ".dsh", ".credentials.yaml"), "double: true\n");
    chmodSync(dsh, 0o700);
    doubles = {
      discover: async () => [],
      codex: { argv: [process.execPath, join(import.meta.dir, "../adapters/codex/fake-app-server.ts"), "live-stream",
        join(scratch, "first-token")] },
      dsh: { binary: dsh, env: { HOME: scratch } },
    };
  }
  const traced: QueryFn = params => {
    // The SDK writes what it pulls from the prompt stream to the CLI at once.
    const prompt = typeof params.prompt === "string" || !hooks?.claudePrompt ? params.prompt : (async function* (stream) {
      for await (const message of stream) {
        hooks.claudePrompt!();
        yield message;
      }
    })(params.prompt);
    const handle = base({ ...params, prompt });
    return new Proxy(handle, {
      get(target, key) {
        if (key === Symbol.asyncIterator) {
          return async function* () {
            for await (const message of target) {
              const m = message as { type: string; subtype?: string; error?: unknown; is_error?: boolean };
              // Which kind of error the CLI reported: a name from a closed list, never its text.
              if (m.type === "assistant" && typeof m.error === "string" && /^[a-z_]{1,40}$/.test(m.error)) seen.events.push(`error:assistant:${m.error}`);
              else if (m.type === "result" && m.is_error && m.subtype) seen.events.push(`error:result:${m.subtype}`);
              const receipt = m.type === "user" || m.type === "stream_event" || m.type === "assistant" && !m.error ||
                m.type === "result" && m.subtype === "success" && !m.is_error;
              seen.events.push(`${receipt ? "receipt" : "sdk"}:${m.type}${m.subtype ? `/${m.subtype}` : ""}`);
              yield message;
            }
          };
        }
        const value = Reflect.get(target, key, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  const agyBinary = join(scratch, "fake-agy.ts");
  if (FAKE && info.runtime === "agy") {
    writeFileSync(agyBinary, `#!${process.execPath}\nawait import(${JSON.stringify(join(import.meta.dir, "../adapters/agy/fixture.ts"))});\n`);
    chmodSync(agyBinary, 0o700);
  }
  const agy = info.runtime === "agy" ? { agy: {
    state: openAgyState({ cacheDirectory: join(scratch, "runtime-cache") }),
    ...(FAKE && { binary: agyBinary, env: { HOME: scratch } }),
  } } : {};
  const sink = config.sink;
  const factory = runtimeAdapterFactory({ ...doubles, ...agy, claude: { query: traced } });
  // The fake DSH peer offers no model option, so the self-check opens it without one.
  const { model: _unoffered, ...withoutModel } = config;
  const adapter = await factory(info, {
    ...(FAKE && info.runtime === "dsh" ? withoutModel : config),
    sink: {
      ...sink,
      record: (body: RecordBody, nativeEnd?: true) => {
        if (body.kind === "user_message" && body.status === "completed") seen.events.push("record:user_message");
        if (body.kind === "run" && body.status !== "running") seen.events.push(`record:run:${body.status}${nativeEnd ? ":native" : ""}`);
        sink.record(body, ...(nativeEnd ? [nativeEnd] as const : []));
      },
    },
  });
  // The managed ACP runtimes take their receipt from the session's own updates.
  const acp = adapter as unknown as { receive?: (message: { method?: string }) => void };
  const receive = acp.receive;
  if (receive) acp.receive = message => {
    if (message.method === "session/update") seen.events.push("receipt:session/update");
    receive.call(adapter, message);
  };
  const start = adapter.startRun.bind(adapter);
  adapter.startRun = async input => {
    const noted: Opened["starts"][number] = { input };
    seen.starts.push(noted);
    seen.events.push(input.resumes ? "start:continue" : "start");
    noted.result = await start(input);
    seen.events.push(`result:${noted.result.ok ? "ok" : noted.result.code}:${noted.result.delivery ?? "-"}`);
    return noted.result;
  };
  return adapter;
}

/** Whether the first completed message of the turn came after the runtime's own receipt. */
const receiptFirst = (events: readonly string[]) => {
  const record = events.indexOf("record:user_message");
  const receipt = events.findIndex(event => event.startsWith("receipt:"));
  return record >= 0 && receipt >= 0 && receipt < record;
};

/** Events with repeats collapsed, for the report. */
const compact = (events: readonly string[]) => events.filter((event, index) => event !== events[index - 1])
  .filter((event, index, list) => !event.startsWith("receipt:") || list.findIndex(other => other.startsWith("receipt:")) === index)
  .filter(event => !event.startsWith("sdk:"));

// ---- case 1: delivery of a first turn ----

type Variant = "accepted" | "invalid model" | "interrupted";

async function deliveryCase(runtime: Runtime, variant: Variant) {
  const scratch = tempDir("delivery");
  const repo = join(scratch, "repo");
  const seen: Opened = { runtime, events: [], starts: [] };
  const records: RecordBody[] = [];
  let adapter: RuntimeAdapter | undefined;
  let stopped: number | undefined;
  let receiver: number | undefined;
  // Stop the runtime just as the turn is written to it, then end it: the write happens, the receipt cannot.
  const interrupt = () => {
    const pid = receiver;
    if (variant !== "interrupted" || pid === undefined || stopped || pid <= 1 || pid === process.pid || pid === process.ppid) return;
    stopped = pid;
    process.kill(pid, "SIGSTOP");
    setTimeout(() => { try { process.kill(pid, "SIGKILL"); } catch {} }, 300);
  };
  try {
    await fixtureRepo(repo);
    const model = variant === "invalid model" ? "bosun-no-such-model" : modelOf(runtime);
    const report: Record<string, unknown> = { case: "delivery", runtime, variant };
    const run = "run_partb_delivery";
    const item = "itm_partb_delivery";
    try {
      adapter = await openReal({ thread: "thr_partb_delivery", runtime, project: null, cwd: repo, model, mode: "approval_required",
        nativeThread: null, createdAt: Date.now() }, {
        thread: "thr_partb_delivery", cwd: repo, model, runtimeGen: `gen_${Date.now()}`, childThread: true,
        // A child thread opens with its inherited ceiling (§8.2).
        ...{ ceiling: "approval_required" as const },
        sink: { record: body => records.push(structuredClone(body)), frame: () => {} },
      }, scratch, seen, { startup: () => Bun.sleep(variant === "interrupted" ? 800 : 0), claudePrompt: interrupt });
    } catch (error) {
      line({ ...report, openRefused: (error as { failure?: { class?: string } }).failure?.class ?? (error as Error).name });
      return { openRefused: true as const };
    }
    const result = await adapter.startRun({
      run, trigger: "user", delivery: "new", message: { item, text: TEXT, origin: "user", from: "dev_partb_gate" },
      requireNativeReceipt: true,
      submission: {
        receiving: ({ pid }) => {
          receiver = pid;
          // Claude binds its process at launch and writes later; the others call this in the step that writes.
          if (runtime !== "claude") interrupt();
          return true;
        },
      },
    });
    const outcome = result.ok ? await Promise.race([result.done, Bun.sleep(TURN).then(() => null)]) : null;
    const recorded = records.some(body => body.item === item && body.status === "completed");
    const summary = {
      ...report, ok: result.ok, delivery: result.delivery ?? null,
      failure: (!result.ok ? result.failure?.class ?? result.code : outcome?.failure?.class) ?? null,
      outcome: outcome?.status ?? null, recorded, receiptBeforeRecord: recorded ? receiptFirst(seen.events) : null,
      events: compact(seen.events),
    };
    line(summary);
    return summary;
  } finally {
    if (stopped) try { process.kill(stopped, "SIGKILL"); } catch {}
    await adapter?.close().catch(() => {});
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * One plain turn per runtime and process, before anything is judged on it: the first delivery case, or one of its own when
 * a later case is run alone. A runtime that cannot finish it here (not signed in, an account the model is closed to) says
 * nothing about Bosun, so the case stops at once with that reason instead of waiting for a pause that never comes.
 */
const plainTurns = new Map<Runtime, ReturnType<typeof deliveryCase>>();
const plainTurn = (runtime: Runtime) => {
  let turn = plainTurns.get(runtime);
  if (!turn) plainTurns.set(runtime, turn = deliveryCase(runtime, "accepted"));
  return turn;
};
async function usable(runtime: Runtime): Promise<void> {
  const turn = await plainTurn(runtime);
  const why = "openRefused" in turn ? "the runtime refused to open" : turn.outcome === "completed" ? undefined : `${turn.failure ?? turn.outcome ?? "no outcome"}`;
  if (why === undefined) return;
  line({ case: "unusable", runtime, why });
  throw new Error(`${runtime} cannot complete a plain turn on this machine (${why}): sign it in or name a model it offers; ` +
    "this says nothing about the paused-attempt actions");
}

// ---- two daemons ----

interface Daemon { bosund: Bosund; store: ReturnType<typeof fixtureStore> }

/** How a real child's adapter is changed before its daemon holds it. */
type Shape = (adapter: RuntimeAdapter, config: AdapterConfig) => RuntimeAdapter;

interface Side {
  opened: Opened[];
  factory: AdapterFactory;
  /** The parent agent's own tool calls, once its adapter is open. */
  binding?: NonNullable<AdapterConfig["taskMcp"]>;
  /** Change the next real child's config before it opens, and its adapter after. */
  shape?: { config(config: AdapterConfig): AdapterConfig; adapter: Shape };
}

/** A reassign within one runtime keeps the model, so the paused attempt's runtime is one the destination is not. */
const sourceRuntime = (destination: Runtime) => destination === "codex" ? "claude" : "codex";

/**
 * One daemon's runtimes: the parent thread's agent is a double, a child spawned with the scripted model hits its usage
 * limit without a provider, and every other child runs the real runtime.
 */
function side(scratch: string): Side {
  const scripted = new ChildRuntime(new Clock());
  scripted.limitText = TEXT;
  const state: Side = { opened: [], factory: undefined as unknown as AdapterFactory };
  const factory: AdapterFactory = async (info, config) => {
    if (!config.childThread) {
      if (config.taskMcp) state.binding ??= config.taskMcp;
      // The task tools answer only a caller whose adapter reports the thread's own mode.
      return Object.assign(await FakeRuntimeAdapter.open(config), {
        route: { provider: info.runtime, model: null, mode: info.mode as BosunMode },
      });
    }
    if (config.model === SCRIPTED) {
      scripted.runtime = info.runtime as RuntimeAdapter["runtime"];
      return scripted.open(info, config);
    }
    const seen: Opened = { runtime: info.runtime, events: [], starts: [] };
    state.opened.push(seen);
    const shape = state.shape;
    const shaped = shape ? shape.config(config) : config;
    const adapter = await openReal(info, shaped, scratch, seen);
    return shape ? shape.adapter(adapter, shaped) : adapter;
  };
  factory.creationModeCap = () => "full_access";
  factory.permissionModeCap = () => "full_access";
  state.factory = factory;
  return state;
}

const runtimeRow = (runtime: Runtime) => ({
  id: runtime, loggedIn: true, limited: false,
  models: [...(FAKE || env[`BOSUN_PARTB_MODEL_${runtime.toUpperCase()}`] || runtime === "claude" ? [modelOf(runtime)] : []), SCRIPTED],
  ...(runtime === "dsh" && { profiles: [PROFILE] }),
});

function targetRow(device: string, name: string, runtimes: readonly Runtime[]): TaskTarget {
  // Codex and Claude also stand for the scripted paused attempt.
  const rows = [...new Set<Runtime>(["codex", "claude", ...runtimes])].map(runtimeRow);
  return {
    device, name, online: true, lastSeen: 1, taskOrchestrationV1: true, pauseActions: true, taskProfileChildren: true,
    policy: "accept", projects: [{ id: PROJECT, name: PROJECT }], runtimes: rows,
    defaultModels: Object.fromEntries(rows.map(row => [row.id, row.models[0]!])),
  } as TaskTarget;
}

// The caps leave the mode to the parent thread, which is `approval_required`: its children are too.
const admitAll = {
  cap: () => "full_access" as const, admit: () => ({ state: "accepted" as const, cap: "full_access" as const }),
};

interface World {
  fx: Fixture;
  parent: Daemon;
  parentSide: Side;
  /** The second daemon when it runs in this process. */
  second: Daemon | null;
  secondSide: Side;
  secondDevice: string;
  /** A client connection that commands the second machine. */
  toSecond: TestClient;
  thread: string;
  older?: { stop(): Promise<void> };
  cleanup(): Promise<void>;
}

/** An older daemon binary as the second machine, in throwaway directories. */
async function olderDaemon(fx: Fixture, binary: string, repo: string) {
  const root = tempDir("older");
  const home = join(root, "h");
  const bosunHome = join(home, ".bosun");
  mkdirSync(join(root, "s"), { recursive: true, mode: 0o700 });
  mkdirSync(bosunHome, { recursive: true, mode: 0o700 });
  // A temporary HOME keeps its sockets away from an installed Bosun. Codex still signs in from its own home.
  const kept = Object.fromEntries(Object.entries(env).filter(([key]) => !/^(BOSUN_|CLAUDE)/.test(key)));
  const olderEnv = { ...kept, HOME: home, BOSUN_HOME: bosunHome, BOSUN_LOCAL_SOCKET_DIR: join(root, "s"),
    CODEX_HOME: env.CODEX_HOME ?? join(env.HOME!, ".codex"), NODE_ENV: "" };
  const run = async (...args: string[]) => {
    const child = Bun.spawn([binary, ...args], { env: olderEnv, cwd: root, stdout: "pipe", stderr: "pipe" });
    const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    if (code !== 0) throw new Error(`older bosun ${args[0]} ${args[1] ?? ""} exited ${code}`);
    return out;
  };
  const request = JSON.parse(await run("identity", "join-request", "--account", fx.account)) as Parameters<typeof addEntry>[2];
  const entry = JSON.parse(JSON.stringify(addEntry(fx.client.list, deviceSigner(fx.client.keys), request, 6))) as Parameters<TestClient["publish"]>[0];
  fx.client.list.append(entry as never);
  await fx.client.publish(entry);
  const db = new Database(join(bosunHome, "state.db"));
  db.query("INSERT OR REPLACE INTO identity_state (k, v) VALUES ('pair_relay', ?)").run(`ws://127.0.0.1:${fx.relay.port}/ws`);
  db.close();
  await run("project", "add", repo, "--id", PROJECT);
  let child: ReturnType<typeof Bun.spawn> | undefined;
  const log = Bun.file(join(root, "daemon.log"));
  return {
    device: (request as unknown as { device: string }).device,
    async start() {
      child = Bun.spawn([binary, "daemon"], { env: olderEnv, cwd: root, stdout: log, stderr: log });
    },
    async stop() {
      if (child && child.exitCode === null) {
        child.kill("SIGTERM");
        await Promise.race([child.exited, Bun.sleep(10_000)]);
        if (child.exitCode === null) child.kill("SIGKILL");
        await child.exited;
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}

async function world({ older = false } = {}): Promise<World> {
  const keys = identities(env.BOSUN_PARTB_SEED ?? randomBytes(16).toString("hex"));
  const fx = await fixture({
    signedRelay: true, identities: keys,
    ...(LAN && { hostname: LAN.host, port: LAN.port, onListen: (port: number) => forward(port, LAN.host) }),
  });
  const scratch = tempDir("world");
  const repo = join(scratch, "repo");
  const cleanups: (() => Promise<void>)[] = [];
  const cleanup = async () => {
    for (const step of cleanups.splice(0).reverse()) await step().catch(() => {});
    await fx.cleanup();
    rmSync(scratch, { recursive: true, force: true });
  };
  try {
    await fixtureRepo(repo);
    const projects = new StaticProjectRegistry([{ id: PROJECT, path: repo }]);
    const parentSide = side(scratch);
    const secondSide = side(scratch);
    const runtimes = [...new Set([...RUNTIMES, ...REMOTE_RUNTIMES, ...(older ? [DOWNGRADE_RUNTIME] : [])])];

    let secondDevice = fx.peer.device;
    let olderHandle: Awaited<ReturnType<typeof olderDaemon>> | undefined;
    if (older) {
      olderHandle = await olderDaemon(fx, PRE_BINARY!, repo);
      secondDevice = olderHandle.device;
      cleanups.push(() => olderHandle!.stop());
    }
    const parent = await fx.bosund({
      openAdapter: parentSide.factory, projects,
      taskMcp: { targets: () => [targetRow(fx.machine.device, "parent", runtimes), targetRow(secondDevice, "second", runtimes)], ...admitAll },
    });
    let second: Daemon | null = null;
    if (olderHandle) await olderHandle.start();
    else if (!REMOTE) {
      second = await fx.bosund({ machine: fx.peer, openAdapter: secondSide.factory, projects, taskMcp: { targets: () => [], ...admitAll } });
    }
    const toSecond = new TestClient(fx.client.keys, () => fx.relay.port!, { ...fx.peer, device: secondDevice }, fx.client.list, true);
    await toSecond.connect();
    cleanups.push(async () => toSecond.disconnect());
    if (REMOTE) line({ case: "second", waiting: true, relay: `${LAN!.host}:${LAN!.port}` });
    // A profile runtime also needs each destination's own policy to name the profile.
    const accept = { op: "policy_set", source: "default", decision: "accept", maxMode: "approval_required", projects: "all",
      runtimes: "all", ...(runtimes.includes("dsh") && { profiles: [PROFILE] }), ifRevision: 0 };
    expect(await fx.client.call(accept)).toMatchObject({ outcome: "accepted" });
    // The second machine's result also shows that it is there. The relay holds the command until it connects.
    const policy = await toSecond.command(accept);
    const answered = await toSecond.result(policy, REMOTE ? 15 * 60_000 : 60_000);
    if (answered.outcome !== "accepted") throw new Error(`policy_set ${answered.outcome}:${answered.reason}`);

    const thread = await fx.createThread("claude", { mode: "approval_required" });
    expect(await fx.client.call({ op: "send", thread, text: "hold parent", delivery: "new" }))
      .toMatchObject({ outcome: "accepted" });
    await until(() => parentSide.binding !== undefined, 10_000, "parent agent");
    return { fx, parent, parentSide, second, secondSide, secondDevice, toSecond, thread,
      ...(olderHandle && { older: olderHandle }), cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

let calls = 0;
/** Spawn one subtask and approve its card, as the user does. */
async function spawn(w: World, target: string, runtime: Runtime, model: string): Promise<{ task: string; attempt: string }> {
  const reply = w.parentSide.binding!.call("spawn_task", { target, project: PROJECT, runtime, model, text: TEXT }, ++calls,
    new AbortController().signal);
  const card = await w.fx.client.waitFor(w.thread, record => record.kind === "approval_request" && record.status === "waiting",
    "spawn approval", 20_000);
  expect(await w.fx.client.call({ op: "approve", thread: w.thread, request: card.data.request, bind: card.data.bind,
    decision: "approve_once", scope: "once", ...(runtime === "dsh" && { profile: PROFILE }) }))
    .toMatchObject({ outcome: "accepted" });
  return decodeReply(await reply) as { task: string; attempt: string };
}

const ask = async <T = { outcome: string; reason?: string }>(client: TestClient, body: Record<string, unknown>, ms = 60_000) =>
  await client.result(await client.command(body), ms) as unknown as T;

// ---- case 3 and 4: reassign with carried context ----

/** Reassign one paused attempt to `to` with the reviewed excerpt, as the client does. */
async function reassign(w: World, task: string, attempt: string, to: { target: string; runtime: Runtime }) {
  const card = await w.fx.client.waitFor(w.thread, item => item.item === task && item.data.state === "paused" &&
    item.data.reassign !== undefined, "paused card with a reassign offer", 60_000);
  const offer = parseTaskReassign(card.data.reassign);
  const pauseId = (card.data.limit as { pauseId: string }).pauseId;
  const destination = { target: to.target, project: PROJECT, runtime: to.runtime };
  const action = reassignAction(offer.action, destination, modelOf(to.runtime));
  if (!action) throw new Error(`a subtask cannot be reassigned to ${to.runtime}: this build admits no subtask on it`);
  // The paused machine's acknowledgement can overtake its records on the way to the relay (they upload one at a time).
  // Until the relay holds the pause the writer answers `unavailable`, and the client asks the user to try again.
  const asked = Date.now();
  let previews = 0;
  let shown: { outcome: string; reason?: string; handoff?: HandoffPreview };
  do {
    if (previews++) await Bun.sleep(250);
    shown = await ask(w.fx.client, { op: "task_handoff_preview", thread: w.thread, task, attempt, origin: "user" });
  } while (shown.reason === "unavailable" && Date.now() - asked < 60_000);
  const previewMs = Date.now() - asked;
  expect(shown).toMatchObject({ outcome: "accepted" });
  const excerpt = shown.handoff!;
  expect(await ask(w.fx.client, {
    op: "task_retry", thread: w.thread, task, attempt, action: retryActionDigest(action), mode: offer.mode, origin: "user",
    to: destination, carry: { pauseId, boundary: excerpt.boundary, excerpt: excerpt.excerpt },
  })).toMatchObject({ outcome: "accepted" });
  return { excerpt, replacement: `${task}.a2`, previews, previewMs };
}

/** Wait until the parent's row of the replacement is terminal, then read what the client can see. */
async function settled(w: World, task: string, attempt: string, replacement: string) {
  const journal = w.parent.bosund.subtasks.journal;
  const terminal = () => ["done", "failed", "cancelled", "not_started"].includes(journal.parent(replacement)?.state ?? "");
  await until(terminal, TURN, "replacement end");
  const state = journal.parent(replacement)!.state;
  await until(() => journal.parent(attempt)?.state === "cancelled", 30_000, "old attempt retired").catch(() => {});
  await until(() => !presentFences(w.parent.store.log.db).some(row => row.name === "subtask_reassign"), 15_000, "fence released")
    .catch(() => {});
  await w.fx.client.waitFor(w.thread, item => item.item === task && item.data.state === state, "final card", 30_000);
  const card = w.fx.client.latest(w.thread, item => item.item === task)!;
  const child = journal.parent(replacement)!.childThread;
  await w.fx.follow(child);
  const noticeItem = `ntc_task_handoff_${replacement}`;
  await w.fx.client.waitFor(child, item => item.kind === "run" && item.status !== "running", "replacement's run", 30_000);
  // The notice commits with the acceptance record, so it has arrived by the time the run ended, if there is one.
  await w.fx.client.waitFor(child, item => item.item === noticeItem, "handoff notice", 3_000).catch(() => {});
  const record = w.fx.client.latest(child, item => item.item === noticeItem);
  const notice = record ? parseTaskHandoffNotice(record.data) : undefined;
  return {
    card: String(card.data.state), retirement: card.data.retirement !== undefined, oldAttempt: journal.parent(attempt)?.state,
    attempt: state, reason: journal.parent(replacement)!.outcome?.reason ?? null,
    fenceReleased: !presentFences(w.parent.store.log.db).some(row => row.name === "subtask_reassign"),
    notice, says: deliveryText({ notice, carried: true, state: state as never }),
  };
}

/** A second machine keeps one device list, so every case against it runs on one relay. */
let remote: Promise<World> | undefined;
afterAll(async () => { await remote?.then(w => w.cleanup(), () => {}); });

async function reassignCase(runtime: Runtime, direction: "to second" | "from second") {
  const w = await (REMOTE ? remote ??= world() : world());
  try {
    const here = w.fx.machine.device;
    const [source, destination] = direction === "to second" ? [here, w.secondDevice] : [w.secondDevice, here];
    const destinationSide = direction === "from second" ? w.parentSide : REMOTE ? null : w.secondSide;
    const earlier = destinationSide?.opened.length;
    const { task, attempt } = await spawn(w, source, sourceRuntime(runtime), SCRIPTED);
    const { excerpt, replacement, previews, previewMs } = await reassign(w, task, attempt, { target: destination, runtime });
    const end = await settled(w, task, attempt, replacement);
    const start = destinationSide?.opened.slice(earlier)
      .flatMap(opened => opened.starts.map(start => ({ ...start, events: opened.events })))
      .find(start => start.input.requireNativeReceipt);
    const { notice, ...rest } = end;
    const report = {
      case: "reassign", runtime, direction, remoteSecond: REMOTE, previews, previewMs, ...rest,
      delivered: notice ? { matchesExcerpt: notice.delivered === excerpt.text, entries: notice.entries, dropped: notice.dropped } : null,
      ...(start && { destination: {
        delivery: start.result?.delivery ?? null, carriedExcerpt: !!start.input.recoveredContext?.includes(excerpt.text),
        receiptBeforeRecord: receiptFirst(start.events), events: compact(start.events),
      } }),
    };
    line(report);
    return report;
  } finally {
    if (!REMOTE) await w.cleanup();
  }
}

async function downgradeCase(runtime: Runtime) {
  const w = await world({ older: true });
  try {
    const { task, attempt } = await spawn(w, w.fx.machine.device, sourceRuntime(runtime), SCRIPTED);
    const { replacement } = await reassign(w, task, attempt, { target: w.secondDevice, runtime });
    const { notice, ...end } = await settled(w, task, attempt, replacement);
    const report = { case: "downgrade", runtime, ...end, notice: notice ? "present" : "absent" };
    line(report);
    return report;
  } finally {
    await w.cleanup();
  }
}

// ---- case 2: a continue against a cancel ----

/** A real child whose first turn is reported as ending at the usage limit, so that its pause continues a real session. */
async function raceCase(runtime: Runtime, cancelAt: "as the continue starts" | "after the continue's receipt") {
  const w = await world();
  try {
    const events: string[] = [];
    let attempt = "";
    let task = "";
    let firstRun: string | undefined;
    let cancel: Promise<unknown> | undefined;
    let endedNative = false;
    let cancelledBeforeEnd = false;
    let account: string | null = null;
    const journal = () => w.second!.bosund.subtasks.journal;
    const cancelNow = () => {
      events.push("cancel sent");
      cancel = ask(w.fx.client, { op: "task_cancel", thread: w.thread, task, attempt, origin: "user" })
        .then(result => events.push(`cancel ${(result as { outcome: string }).outcome}`));
    };
    const failure = () => usageLimit(account, { kind: "five_hour", bucket: runtime }, Date.now() + 3_600_000);
    w.secondSide.shape = {
      config: config => ({
        ...config,
        ...(FAKE && { activeAccount: async () => "partb-fake-account" }),
        sink: {
          ...config.sink,
          record: (body: RecordBody, nativeEnd?: true) => {
            let record = body;
            if (body.kind === "run" && body.item === firstRun && body.status === "completed") {
              record = { ...body, status: "failed", data: { ...body.data, failure: failure() } } as RecordBody;
            } else if (body.kind === "run" && body.item !== firstRun && body.status !== "running") {
              // The runtime's own end of the continued turn. The cancel must not have settled before it.
              events.push(`continue ended ${body.status}${nativeEnd ? " (native)" : ""}`);
              if (nativeEnd) {
                endedNative = true;
                cancelledBeforeEnd ||= journal().target(attempt)?.state === "cancelled";
              }
            }
            config.sink.record(record, ...(nativeEnd ? [nativeEnd] as const : []));
          },
        },
      }),
      adapter: (adapter, config) => {
        const start = adapter.startRun.bind(adapter);
        const interrupt = adapter.interrupt.bind(adapter);
        adapter.startRun = async input => {
          account = (await adapter.activeAccount?.()) ?? (await config.activeAccount?.()) ?? config.account ?? null;
          if (!input.resumes) {
            firstRun = input.run;
            const result = await start(input);
            return result.ok ? { ...result, done: result.done.then(outcome => outcome.status === "completed"
              ? { ...outcome, status: "failed" as const, failure: failure() } : outcome) } : result;
          }
          events.push("continue submitted");
          const pending = start(input);
          if (cancelAt === "as the continue starts") cancelNow();
          const result = await pending;
          events.push(`continue ${result.ok ? "started" : `refused ${result.code}`}${result.delivery ? ` ${result.delivery}` : ""}`);
          if (cancelAt === "after the continue's receipt") cancelNow();
          return result;
        };
        adapter.interrupt = async input => {
          events.push("interrupt requested");
          return interrupt(input);
        };
        adapter.checkLimit = async () => ({ account: account ?? "unknown", quota: { state: "available" } });
        return adapter;
      },
    };
    ({ task, attempt } = await spawn(w, w.secondDevice, runtime, modelOf(runtime)));
    await w.fx.client.waitFor(w.thread, item => item.item === task && item.data.state === "paused", "paused card", TURN);
    const child = journal().target(attempt)!.childThread!;
    const limit = parseLimitRecord(w.second!.store.item(child, LIMIT_ITEM)!);
    expect(await ask(w.toSecond, { op: "limit_resume", thread: child, run: limit.run, pauseId: limit.data.pauseId, enabled: true,
      origin: "user", now: true })).toMatchObject({ outcome: "accepted" });
    await until(() => cancel !== undefined, TURN, "cancel sent");
    await cancel;
    const over = () => ["cancelled", "done"].includes(journal().target(attempt)?.state ?? "") &&
      ["cancelled", "done"].includes(w.parent.bosund.subtasks.parent(task)?.state ?? "");
    await until(over, FAKE ? 10_000 : 90_000, "cancel settled").catch(() => {});
    const rows = w.second!.store.log.db.query<{ purpose: string; delivery: string; closed_at: number | null; settled: string | null }, [string]>(
      "SELECT purpose, delivery, closed_at, settled FROM runtime_submission WHERE attempt = ?").all(attempt);
    const report = {
      case: "race", runtime, cancelAt, target: journal().target(attempt)?.state, parent: w.parent.bosund.subtasks.parent(task)?.state,
      nativeEnd: endedNative, cancelledBeforeNativeEnd: cancelledBeforeEnd,
      submissions: rows.map(row => ({ purpose: row.purpose, delivery: row.delivery, closed: row.closed_at !== null, settled: row.settled })),
      events,
    };
    line(report);
    return report;
  } finally {
    await w.cleanup();
  }
}

// ---- the second machine ----

async function secondMachine(): Promise<void> {
  const keys = identities(env.BOSUN_PARTB_SEED!);
  const scratch = tempDir("second");
  const repo = join(scratch, "repo");
  // A second process on the relay's own machine needs another loopback port.
  const port = Number(env.BOSUN_PARTB_LOCAL_PORT ?? LAN!.port);
  const unlisten = await forward(LAN!.port, LAN!.host, port);
  let daemon: { bosund: Bosund; store: ReturnType<typeof fixtureStore> } | undefined;
  try {
    await fixtureRepo(repo);
    const store = fixtureStore(join(scratch, "home"));
    const own = side(scratch);
    const bosund = new Bosund({
      home: join(scratch, "home"), store, identity: new MachineIdentity(keys.peer as DeviceIdentity, keys.account.account, store.log.db),
      openAdapter: own.factory, projects: new StaticProjectRegistry([{ id: PROJECT, path: repo }]),
      taskMcp: { targets: () => [], ...admitAll }, relay: { url: `ws://127.0.0.1:${port}/ws` },
      relayBackoff: { minDelayMs: 200, maxDelayMs: 2_000 }, log: () => {},
    });
    daemon = { bosund, store };
    await bosund.start();
    line({ case: "second", ready: true, runtimes: RUNTIMES });
    const deadline = Date.now() + Number(env.BOSUN_PARTB_SECOND_MINUTES ?? "30") * 60_000;
    const reported = new Set<unknown>();
    let seenAt: number | undefined;
    let starts = 0;
    // The host stops the relay when it is done.
    while (Date.now() < deadline && (seenAt === undefined || Date.now() - seenAt < 20_000)) {
      await Bun.sleep(500);
      const up = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2_000) })
        .then(response => response.ok, () => false);
      if (up) seenAt = Date.now();
      for (const opened of own.opened) for (const start of opened.starts) {
        if (reported.has(start) || !start.result || !opened.events.some(event => event.startsWith("record:run:"))) continue;
        reported.add(start);
        starts++;
        line({ case: "second", runtime: opened.runtime, delivery: start.result.delivery ?? null,
          carried: !!start.input.recoveredContext, receiptBeforeRecord: receiptFirst(opened.events), events: compact(opened.events) });
      }
    }
    line({ case: "second", done: true, starts });
  } finally {
    await daemon?.bosund.stop().catch(() => {});
    try { daemon?.store.close(); } catch {}
    await unlisten();
    rmSync(scratch, { recursive: true, force: true });
  }
}

// ---- the gate ----

describe("release gate for the actions at a usage-limit pause", () => {
  test.skipIf(RUNTIMES.length === 0)("the gate names at least one runtime", () => { expect(RUNTIMES.length).toBeGreaterThan(0); });

  test.skipIf(ROLE !== "second" || RUNTIMES.length === 0)("the second machine serves the host's cases", async () => {
    expect(LAN && env.BOSUN_PARTB_SEED).toBeTruthy();
    await secondMachine();
  }, 3_600_000);

  const host = ROLE === "host";
  const local = host && !REMOTE;

  for (const runtime of ALL) {
    describe.skipIf(!host || !RUNTIMES.includes(runtime))(runtime, () => {
      test.skipIf(!local || !CASES.has("delivery"))("a first turn is accepted with a receipt, and no message is recorded before it",
        async () => {
          const run = await plainTurn(runtime);
          expect(run).toMatchObject({ delivery: "accepted", recorded: true, receiptBeforeRecord: true });
          await usable(runtime);
        }, TURN + 60_000);

      test.skipIf(!local || !CASES.has("delivery"))("a model the runtime does not have is refused only on the runtime's proof",
        async () => {
          await usable(runtime);
          const run = await deliveryCase(runtime, "invalid model");
          if ("openRefused" in run) return; // Refused before anything could be written.
          if (run.delivery === "accepted") expect(run).toMatchObject({ recorded: true, receiptBeforeRecord: true });
          else expect(run.recorded).toBe(false);
        }, TURN + 60_000);

      test.skipIf(!local || !CASES.has("delivery"))("a runtime that ends after the write and before its receipt is unknown",
        async () => {
          const run = await deliveryCase(runtime, "interrupted");
          expect(run).toMatchObject({ delivery: "unknown", recorded: false });
        }, TURN + 60_000);

      for (const cancelAt of ["as the continue starts", "after the continue's receipt"] as const) {
        // Antigravity names no account, so Bosun never continues its pause: there is no continue to race.
        test.skipIf(!local || !CASES.has("race") || runtime === "agy")(`a cancel ${cancelAt} never settles before the native end`, async () => {
          await usable(runtime);
          const run = await raceCase(runtime, cancelAt);
          expect(run.cancelledBeforeNativeEnd).toBe(false);
          if (run.target === "cancelled") {
            expect(run.submissions.every(row => row.closed)).toBe(true);
            // Without a native end, only a continue that was never written lets the cancel settle.
            if (!run.nativeEnd) expect(run.submissions.some(row => row.delivery === "refused" || row.settled === "never_written") ||
              !run.events.some(event => event.startsWith("continue started"))).toBe(true);
          } else if (run.target !== "done") {
            expect(run.parent).toBe("cancelling");
          }
        }, 2 * TURN + 120_000);
      }

      for (const direction of ["to second", "from second"] as const) {
        const covered = !REMOTE || direction === "from second";
        // A subtask runs only on a runtime the daemon admits as one (not Antigravity).
        test.skipIf(!host || !CASES.has("reassign") || !covered || !can(runtime, "subtaskTarget"))(`a reassign ${direction} delivers the carried excerpt and retires the old attempt`,
          async () => {
            await usable(runtime);
            const run = await reassignCase(runtime, direction);
            expect(run).toMatchObject({ card: "done", attempt: "done", oldAttempt: "cancelled", retirement: false, fenceReleased: true,
              delivered: { matchesExcerpt: true, dropped: 0 } });
            if (run.destination) expect(run.destination).toMatchObject({ delivery: "accepted", carriedExcerpt: true, receiptBeforeRecord: true });
          }, TURN + (REMOTE ? 20 * 60_000 : 180_000));
      }
    });
  }

  for (const runtime of ALL) {
    test.skipIf(!host || !REMOTE || !REMOTE_RUNTIMES.includes(runtime) || !CASES.has("reassign") || !can(runtime, "subtaskTarget"))(
      `a reassign to the second machine's ${runtime} delivers the carried excerpt`, async () => {
        const run = await reassignCase(runtime, "to second");
        expect(run).toMatchObject({ card: "done", attempt: "done", oldAttempt: "cancelled", retirement: false, fenceReleased: true,
          delivered: { matchesExcerpt: true, dropped: 0 } });
      }, TURN + 20 * 60_000);
  }

  test.skipIf(!local || FAKE || !PRE_BINARY || !CASES.has("downgrade") || RUNTIMES.length === 0)(
    "a destination downgraded after the send leaves the parent saying the context is unconfirmed", async () => {
      const run = await downgradeCase(DOWNGRADE_RUNTIME);
      expect(run).toMatchObject({ notice: "absent", says: "上下文：待确认" });
    }, TURN + 180_000);
});
