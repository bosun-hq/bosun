// Replay of the Antigravity CLI adapter against the hermetic fixture, with fixed clocks, ids and filesystem fixtures.
// Each scenario records everything observable: the launch (argv and environment), every ACP message in both directions,
// the records, frames and inventory notifications the adapter emitted, the daemon log, the results Bosun's callers saw
// and the bytes of the quarantine and catalog files. The recordings in `agy/` were made before the adapter was moved
// onto the generic managed-ACP adapter, and must replay byte for byte. The `questions-*` recordings (§10.5, Questions) came
// later; the relayed ones run a dialect that lists the fixture's version, which no release does.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApprovalPolicyRule } from "../../approval-policy.ts";
import type { RecordBody, RuntimeAdapter, StartRunInput } from "../../adapters/types.ts";
import { openAgyAdapter } from "../../adapters/agy/adapter.ts";
import {
  ABC, asked, END, fields, form, listedDialect, multi, questionCall, reply, send, single, update,
} from "../../adapters/agy/questions.fixture.ts";
import { openManagedAcpAdapter } from "../../adapters/managed-acp/adapter.ts";
import type { ManagedAcpDialect } from "../../adapters/managed-acp/dialect.ts";
import { ManagedAcpState } from "../../adapters/managed-acp/state.ts";
import { AgyState } from "../../adapters/agy/state.ts";
import { currentAgyRow, probeRuntimes } from "../../inventory/runtimes-probe.ts";
import { advertisedProfiles, profileMachine } from "../../profiles.ts";
import { checkedBinds, matchRecording, scrub } from "./record.ts";

// A fresh root per run, so two checkouts sharing TMPDIR never touch each other's fixtures or evidence.
const ROOT = mkdtempSync(join(realpathSync(tmpdir()), "bosun-agy-replay-"));
const FIXTURE = join(import.meta.dir, "..", "..", "adapters", "agy", "fixture.ts");
const RECORDINGS = join(import.meta.dir, "agy");
/** The recordings were captured on macOS, where `realpathSync("/tmp")` resolves to `/private/tmp`. */
const REAL_TMP = realpathSync("/tmp");
const SESSION = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";

function normalizeResolvedTmpChanges<T>(value: T): T {
  if (REAL_TMP === "/private/tmp") return value;
  const prefix = `${REAL_TMP}/`;
  const walk = (entry: unknown): unknown => {
    if (Array.isArray(entry)) return entry.map(walk);
    if (entry === null || typeof entry !== "object") return entry;
    const out: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(entry)) {
      if (key === "changes" && Array.isArray(field)) {
        out[key] = field.map(change => {
          if (change && typeof change === "object" && typeof (change as Record<string, unknown>).path === "string") {
            const path = (change as Record<string, unknown>).path as string;
            if (path.startsWith(prefix)) return { ...change, path: `/private/tmp/${path.slice(prefix.length)}` };
          }
          return change;
        });
      } else {
        out[key] = walk(field);
      }
    }
    return out;
  };
  return walk(value) as T;
}
const timing = { openMs: 10_000, modeConfirmMs: 300, safeStopMs: 1_000, receiptMs: 2_000, termAfterMs: 500, killAfterMs: 500 };

afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

type Json = Record<string, any>;

/** One `agy` installation: a wrapper that records its launch and its stdout, then runs the hermetic fixture. */
function install(directory: string, fixture: Json, version?: { printed: string; exit?: number }) {
  mkdirSync(directory, { recursive: true });
  const files = { launches: join(directory, "launches.jsonl"), sent: join(directory, "sent.jsonl"), received: join(directory, "received.jsonl") };
  const binary = join(directory, "agy");
  writeFileSync(binary, `#!${process.execPath}
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(files.launches)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env }) + "\\n");
${version ? `if (process.argv[2] === "--version") { process.stdout.write(${JSON.stringify(version.printed)}); process.exit(${version.exit ?? 0}); }` : ""}
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...rest) => {
  appendFileSync(${JSON.stringify(files.sent)}, typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
  return write(chunk, ...rest);
};
console.log = (...parts) => process.stdout.write(parts.join(" ") + "\\n");
Object.assign(globalThis, { agyFixture: ${JSON.stringify({ received: files.received, ...fixture })} });
await import(${JSON.stringify(FIXTURE)});
`);
  chmodSync(binary, 0o700);
  const lines = (file: string) => existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  return {
    binary,
    observed: () => ({ launches: lines(files.launches), toAgent: lines(files.received), fromAgent: lines(files.sent) }),
  };
}

/** The environment every scenario hands the adapter: kept, scrubbed and wrapper variables. */
const environment = (home: string): Record<string, string> => ({
  PATH: "/usr/bin:/bin", HOME: home, LANG: "C.UTF-8", USER: "replay", XDG_CONFIG_HOME: join(home, ".config"),
  ANTHROPIC_API_KEY: "secret-anthropic", OPENAI_API_KEY: "secret-openai", DSH_API_KEY: "secret-dsh",
  CLAUDECODE: "1", CODEX_THREAD_ID: "parent", BOSUN_THREAD_ID: "parent", NODE_OPTIONS: "--inspect",
  GEMINI_API_KEY: "kept-by-today's-scrubber", AGY_CLI_DISABLE_AUTO_UPDATE: "false",
});

interface Peer {
  adapter: RuntimeAdapter & { rulesChanged?(): void; idleReleaseMs?: number; steerSemantics?: string };
  records: RecordBody[];
  start(text: string, extra?: Partial<StartRunInput>): ReturnType<RuntimeAdapter["startRun"]>;
}

/** A scenario: its peers share a clock, an id counter, an `AgyState` (unless given another) and a result log. */
class Scenario {
  readonly root: string;
  readonly results: unknown[] = [];
  readonly stream: unknown[] = [];
  readonly logs: string[] = [];
  private readonly installs: { name: string; observed(): Json }[] = [];
  private readonly adapters: RuntimeAdapter[] = [];
  private clock = 1_700_000_000_000;
  private ids = 0;
  readonly cache: string;
  state: AgyState;

  /** `dialect`: another than the shipping one, with its own shared state. */
  constructor(readonly name: string, private readonly dialect?: ManagedAcpDialect<never> | ReturnType<typeof listedDialect>) {
    this.root = join(ROOT, name);
    rmSync(this.root, { recursive: true, force: true });
    mkdirSync(this.root, { recursive: true });
    this.cache = join(this.root, "cache");
    this.state = this.openState();
  }

  openState(): AgyState {
    const options = { cacheDirectory: this.cache, now: () => 1_000, log: (line: string) => this.logs.push(`state: ${line}`) };
    // An `AgyState` is the managed-ACP state of the shipping dialect and adds nothing to it.
    const state = this.dialect ? new ManagedAcpState(this.dialect, options) as AgyState : new AgyState(options);
    state.onChange(() => this.stream.push({ inventoryChanged: true }));
    return state;
  }

  note(label: string, value: unknown): void {
    this.results.push({ [label]: value instanceof Error ? { error: value.name, ...(value as Json).failure && { failure: (value as Json).failure }, message: value.message } : value });
  }

  async open(options: { fixture?: Json; resume?: string; model?: string; rules?: () => ApprovalPolicyRule[]; state?: AgyState; discoveredVersion?: string | null } = {}) {
    const index = this.installs.length + 1;
    const directory = join(this.root, `peer${index}`);
    const cwd = join(directory, "cwd");
    const home = join(directory, "home");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(home, { recursive: true });
    writeFileSync(join(cwd, "README.md"), "hello world\n");
    const cli = install(join(directory, "bin"), { argv: true, ...options.fixture });
    this.installs.push({ name: `peer${index}`, observed: cli.observed });
    const records: RecordBody[] = [];
    const open = (config: Parameters<typeof openAgyAdapter>[0]) =>
      this.dialect ? openManagedAcpAdapter(this.dialect, config) : openAgyAdapter(config);
    const adapter = await open({
      thread: "thread", cwd, runtimeGen: "generation", binary: cli.binary, env: environment(home), state: options.state ?? this.state, timing,
      ...(options.resume && { resume: options.resume }), ...(options.model && { model: options.model }),
      ...(options.rules && { approvalRules: options.rules }),
      ...(options.discoveredVersion !== undefined && { discoveredVersion: options.discoveredVersion }),
      sink: {
        record: record => { records.push(record); this.stream.push({ peer: index, record }); },
        frame: frame => this.stream.push({ peer: index, frame }),
        nativeThread: native => this.stream.push({ peer: index, nativeThread: native }),
      },
      log: line => this.logs.push(`peer${index}: ${line}`),
      now: () => ++this.clock,
      newId: prefix => `${prefix}_${String(++this.ids).padStart(4, "0")}`,
    }) as Peer["adapter"];
    this.adapters.push(adapter);
    return {
      adapter, records, cwd,
      start: (text: string, extra: Partial<StartRunInput> = {}) => adapter.startRun({
        run: "run", trigger: "user", delivery: "new", message: { item: "user", text, origin: "user", from: "device" }, ...extra,
      }),
    } satisfies Peer & { cwd: string };
  }

  /** An open that is expected to fail: its error is noted, and its process is still recorded. */
  async refused(label: string, options: Parameters<Scenario["open"]>[0] = {}) {
    this.note(label, await this.open(options).then(() => "opened", error => error));
  }

  async finish(extra: Record<string, unknown> = {}): Promise<void> {
    for (const adapter of this.adapters) await adapter.close().catch(() => {});
    // Every process has exited: its files are complete.
    const read = (file: string) => existsSync(join(this.cache, file)) ? readFileSync(join(this.cache, file), "utf8") : null;
    const recording = checkedBinds({
      results: this.results,
      stream: this.stream,
      logs: this.logs,
      processes: Object.fromEntries(this.installs.map(entry => [entry.name, entry.observed()])),
      files: { "agy-quarantine.json": read("agy-quarantine.json"), "agy-catalog.json": read("agy-catalog.json") },
      ...extra,
    });
    matchRecording(join(RECORDINGS, `${this.name}.json`), normalizeResolvedTmpChanges(scrub(recording, {
      [this.root]: "<root>", [process.execPath]: "<bun>",
    })));
  }
}

async function until(condition: () => boolean, what = "condition") {
  for (let i = 0; i < 500; i++) {
    if (condition()) return;
    await Bun.sleep(10);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

const script = (...steps: object[]) => "script:" + JSON.stringify({ steps });
const waiting = (records: RecordBody[]) => {
  const latest = new Map<string, RecordBody>();
  for (const record of records) if (record.kind === "approval_request") latest.set(record.item, record);
  return [...latest.values()].filter(record => record.status === "waiting");
};
const approve = (adapter: RuntimeAdapter, card: RecordBody, decision: "approve_once" | "decline" | "cancel" = "approve_once") =>
  adapter.resolveApproval({ request: String(card.data.request), bind: String(card.data.bind), decision, scope: "once", by: "device" });
const toolCall = (id: string, fields: object) => ({ method: "session/update", params: { sessionId: "$S", update: { sessionUpdate: "tool_call", toolCallId: id, ...fields } } });
const toolUpdate = (id: string, fields: object) => ({ method: "session/update", params: { sessionId: "$S", update: { sessionUpdate: "tool_call_update", toolCallId: id, ...fields } } });
const ONE_TIME = [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }];
const permission = (requestId: string, id: string, options: object[] = ONE_TIME) => ({ id: requestId, method: "session/request_permission", params: {
  sessionId: "$S", toolCall: { toolCallId: id }, options,
} });
const command = (CommandLine = "touch x") => ({ name: "run_command", kind: "execute", title: CommandLine, status: "pending",
  rawInput: { CommandLine, WaitMsBeforeAsync: 5000, toolSummary: "Run it" }, args: { CommandLine, WaitMsBeforeAsync: 5000, toolSummary: "Run it" } });
const chunk = (text: string) => ({ method: "session/update", params: { sessionId: "$S", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
const rule = (effect: "allow" | "ask" | "deny"): ApprovalPolicyRule => ({
  id: "r", effect, tool: "Bash", pattern: { kind: "any" } as never, scope: "project", machine: "m", source: { device: "d", at: 0 } });

/** Starts `text`, runs `between` while the turn is open, and notes the start result and the outcome. */
async function turn(s: Scenario, p: Peer, label: string, text: string, between?: () => Promise<void>, extra: Partial<StartRunInput> = {}) {
  const started = await p.start(text, extra);
  if (!started.ok) {
    s.note(`${label}.start`, started);
    return;
  }
  await between?.();
  s.note(`${label}.done`, await started.done);
}

/** Answers every card the turn shows, in order, with the next decision. */
const answering = (s: Scenario, p: Peer, ...decisions: ("approve_once" | "decline" | "cancel")[]) => async () => {
  for (const decision of decisions) {
    const before = p.records.filter(record => record.kind === "approval_request").length;
    await until(() => waiting(p.records).length === 1 && p.records.filter(record => record.kind === "approval_request").length >= before, "card");
    s.note(`approve.${decision}`, await approve(p.adapter, waiting(p.records)[0]!, decision));
    await until(() => waiting(p.records).length === 0 || decision !== "approve_once", "answered");
  }
};

const replay = (name: string, body: (s: Scenario) => Promise<void | Record<string, unknown>>,
  dialect?: ReturnType<typeof listedDialect>) =>
  test(`agy replay: ${name}`, async () => {
    const s = new Scenario(name, dialect);
    const extra = await body(s);
    await s.finish(extra ?? {});
  }, 30_000);

// ── open and version gate ───────────────────────────────────────────────────

replay("open-new", async s => {
  const p = await s.open({ model: "gemini-4-carbon" });
  s.note("route", p.adapter.route);
  s.note("native", p.adapter.nativeThreadId);
  s.note("idleReleaseMs", p.adapter.idleReleaseMs);
  s.note("steerSemantics", p.adapter.steerSemantics);
  s.note("nativeStateKey", p.adapter.nativeStateKey);
  s.note("catalog", s.state.catalog.models("1.5.25"));
});

replay("version-outdated", async s => {
  await s.refused("open", { fixture: { version: "1.5.20" } });
  await s.refused("resume", { fixture: { version: "1.5.20" }, resume: SESSION });
});

replay("version-unparsable", async s => {
  await s.refused("next", { fixture: { version: "next" } });
  await s.refused("prerelease", { fixture: { version: "1.5.25-rc.1" } });
  await s.refused("prefixed", { fixture: { version: "v1.5.25" } });
});

replay("version-later-and-rediscovered", async s => {
  const p = await s.open({ fixture: { version: "1.6.0" }, discoveredVersion: "1.5.25" });
  s.note("native", p.adapter.nativeThreadId);
});

replay("resume-mode-drift", async s => {
  const p = await s.open({ resume: SESSION, fixture: { resumeMode: "plan" } });
  s.note("route", p.adapter.route);
  await s.refused("silent", { resume: SESSION, fixture: { resumeMode: "auto", silentModeSet: true } });
});

replay("resume-missing-signed-out-invalid-model", async s => {
  await s.refused("missing", { resume: "removed-session" });
  await s.refused("signedOut", { fixture: { loggedOut: true } });
  await s.refused("invalidModel", { model: "invalid-model-probe" });
});

replay("restart-after-quarantine", async s => {
  const p = await s.open();
  await turn(s, p, "breach", script(
    toolCall("c1", command()), permission("p1", "c1"), { wait: "p1", expect: { optionId: "deny" } },
    toolUpdate("c1", { status: "completed", rawOutput: "" }), { waitCancel: true }, { end: { stopReason: "cancelled" } },
  ), answering(s, p, "decline"));
  // A daemon restart: a new state over the same data directory reads the saved record.
  s.state.close();
  s.state = s.openState();
  s.note("gate", s.state.versionGate("1.5.25"));
  await s.refused("reopen", { resume: SESSION });
  await s.refused("sibling", { fixture: { version: "1.5.26" }, resume: SESSION });
});

// ── turns ───────────────────────────────────────────────────────────────────

replay("settings-before-prompt", async s => {
  const p = await s.open();
  await turn(s, p, "pong", "pong", undefined, { settings: { model: "gemini-4-carbon", effort: "low", fast: false } });
  await turn(s, p, "orchestrator", "pong", undefined, { run: "run2", settings: { model: "gemini-pro-orchestrator", effort: "low", fast: false } } as never);
  await turn(s, p, "unlisted", "pong", undefined, { run: "run3", settings: { model: "gemini-4-carbon", effort: "max", fast: false } } as never);
  s.note("catalog", s.state.catalog.models("1.5.25"));
});

replay("approved-command", async s => {
  const p = await s.open();
  await turn(s, p, "run", script(
    toolCall("c1", command()), permission("p1", "c1"), { wait: "p1", expect: { optionId: "allow" } },
    toolUpdate("c1", { status: "in_progress" }), toolUpdate("c1", { status: "completed", rawOutput: "ok" }), { end: { stopReason: "end_turn" } },
  ), answering(s, p, "approve_once"));
});

replay("declined-then-replacement-card", async s => {
  const p = await s.open();
  await turn(s, p, "run", script(
    toolCall("c1", command()), permission("p1", "c1"), { wait: "p1", expect: { optionId: "deny" } },
    toolUpdate("c1", { status: "in_progress" }), toolUpdate("c1", { status: "failed", rawOutput: "user denied permission" }),
    toolCall("c2", command("echo one")), permission("p2", "c2"),
    toolUpdate("c2", { rawInput: { CommandLine: "echo two", WaitMsBeforeAsync: 5000, toolSummary: "Run it" },
      args: { CommandLine: "echo two", WaitMsBeforeAsync: 5000, toolSummary: "Run it" }, title: "echo two" }),
    { wait: "p2", expect: { optionId: "allow" } },
    toolUpdate("c2", { status: "in_progress" }), toolUpdate("c2", { status: "completed", rawOutput: "two" }),
    { end: { stopReason: "end_turn" } },
  ), async () => {
    await answering(s, p, "decline")();
    await until(() => p.records.some(record => record.kind === "approval_request" && record.data.reason === "action_changed")
      && waiting(p.records).length === 1, "replacement card");
    s.note("approve.replacement", await approve(p.adapter, waiting(p.records)[0]!));
  });
});

replay("interrupt-open-request", async s => {
  const p = await s.open();
  await turn(s, p, "run", script(
    chunk("before"), toolCall("w1", { name: "write_file", kind: "edit", status: "pending", rawInput: { Path: "/tmp/pending.txt", Content: "x", Overwrite: true },
      locations: [{ path: "/tmp/pending.txt" }], content: [{ type: "diff", path: "/tmp/pending.txt", newText: "x" }] }),
    permission("p1", "w1"), { waitCancel: true }, { wait: "p1", expect: { outcome: "cancelled" } },
    toolUpdate("w1", { status: "in_progress" }), toolUpdate("w1", { status: "failed" }), { end: { stopReason: "cancelled" } },
  ), async () => {
    await until(() => waiting(p.records).length === 1, "card");
    s.note("interrupt", await p.adapter.interrupt({ run: "run" }));
  });
});

replay("generic-card", async s => {
  const p = await s.open();
  const call = { name: "invoke_subagent", kind: "other", title: "Delegate", status: "pending",
    rawInput: { Prompt: "Summarize the notes", Role: "helper", TypeName: "general" }, locations: [{ path: "/var/example/notes" }] };
  await turn(s, p, "run", script(
    toolCall("g1", call), permission("p1", "g1"), { wait: "p1", expect: { optionId: "allow" } },
    toolUpdate("g1", { status: "in_progress" }), toolUpdate("g1", { status: "completed", rawOutput: "done" }), { end: { stopReason: "end_turn" } },
  ), answering(s, p, "approve_once"));
});

replay("unanswerable-missing-input-oversize", async s => {
  const p = await s.open();
  const large = { name: "write_note", kind: "other", status: "pending", rawInput: { text: "x".repeat(400_000) } };
  const duplicated = [{ optionId: "same", name: "Allow", kind: "allow_once" }, { optionId: "same", name: "Deny", kind: "reject_once" }];
  const twoAllows = [...ONE_TIME, { optionId: "allow-2", name: "Allow", kind: "allow_once" }];
  const unnamed = [{ optionId: "", name: "Allow", kind: "allow_once" }, ONE_TIME[1]!];
  await turn(s, p, "run", script(
    toolCall("x1", command("ls")),
    permission("p1", "x1", [{ optionId: "allow", name: "Allow", kind: "allow_once" }]),
    { wait: "p1", expect: { outcome: "cancelled" } }, toolUpdate("x1", { status: "failed" }),
    { send: { id: "p2", method: "session/request_permission", params: { sessionId: "$S", toolCall: { rawInput: {} }, options: ONE_TIME } } },
    { wait: "p2", expect: { outcome: "cancelled" } },
    toolCall("x3", large), permission("p3", "x3"), { wait: "p3", expect: { outcome: "cancelled" } }, toolUpdate("x3", { status: "failed" }),
    toolCall("q2", command("ls")), permission("p5", "q2", duplicated), { wait: "p5", expect: { outcome: "cancelled" } },
    toolUpdate("q2", { status: "completed" }),
    toolCall("q3", command("pwd")), permission("p6", "q3", twoAllows), { wait: "p6", expect: { outcome: "cancelled" } },
    toolUpdate("q3", { status: "completed" }),
    toolCall("q4", command("id")), permission("p7", "q4", unnamed), { wait: "p7", expect: { outcome: "cancelled" } },
    toolUpdate("q4", { status: "completed" }),
    { send: { id: "p8", method: "session/request_permission", params: { sessionId: "other-session", toolCall: { toolCallId: "z1" }, options: ONE_TIME } } },
    { wait: "p8", expect: { outcome: "cancelled" } },
    toolCall("x4", command("pwd")),
    permission("p4", "x4", [{ optionId: "always", name: "Always", kind: "allow_always" }, ...ONE_TIME]),
    { wait: "p4", expect: { optionId: "deny" } }, toolUpdate("x4", { status: "in_progress" }), toolUpdate("x4", { status: "failed" }),
    { end: { stopReason: "end_turn" } },
  ), answering(s, p, "decline"));
  s.note("gate", s.state.versionGate("1.5.25") ?? null);
});

replay("unasked-calls-recorded", async s => {
  const p = await s.open();
  await turn(s, p, "run", script(
    toolCall("c1", { ...command("echo hi"), status: "in_progress" }), toolUpdate("c1", { status: "completed", rawOutput: "hi" }),
    toolCall("s1", { name: "search_web", kind: "search", title: "Search", status: "in_progress", rawInput: { query: "example domain" } }),
    toolUpdate("s1", { status: "completed", rawOutput: "Example Domain" }),
    toolCall("u1", { name: "update_steps", kind: "other", status: "completed", rawInput: { steps: [] } }),
    toolCall("f1", { name: "run_command", kind: "execute", status: "in_progress", rawInput: { CommandLine: "false" } }),
    toolUpdate("f1", { status: "failed", rawOutput: "exit 1" }),
    { end: { stopReason: "end_turn" } },
  ));
  s.note("gate", s.state.versionGate("1.5.25") ?? null);
});

// ── breaches ────────────────────────────────────────────────────────────────

replay("breach-completed-while-card-open", async s => {
  const p = await s.open();
  await turn(s, p, "run", script(
    toolCall("c1", command()), permission("p1", "c1"), toolUpdate("c1", { status: "completed", rawOutput: "" }),
    { wait: "p1", expect: { outcome: "cancelled" } }, { waitCancel: true }, { end: { stopReason: "cancelled" } },
  ), async () => {
    await until(() => p.records.some(record => record.kind === "approval_request" && record.status === "cancelled"), "closed card");
    const card = p.records.find(record => record.kind === "approval_request")!;
    s.note("lateApprove", await approve(p.adapter, card));
  });
});

replay("breach-refused-completed-every-thread", async s => {
  const other = await s.open();
  const p = await s.open();
  await turn(s, p, "run", script(
    toolCall("c1", command()), permission("p1", "c1"), { wait: "p1", expect: { optionId: "deny" } },
    toolUpdate("c1", { status: "completed", rawOutput: "" }), { waitCancel: true }, { end: { stopReason: "cancelled" } },
  ), answering(s, p, "decline"));
  await until(() => other.adapter.isClosed === true, "other closed");
  s.note("otherStart", await other.start("pong"));
  s.note("gate", s.state.versionGate("1.5.25"));
  s.note("sibling", s.state.versionGate("1.5.26") ?? null);
});

replay("breach-changed-after-grant", async s => {
  const p = await s.open();
  await turn(s, p, "run", script(
    toolCall("c1", command()), permission("p1", "c1"), { wait: "p1", expect: { optionId: "allow" } },
    toolUpdate("c1", { status: "in_progress", rawInput: { CommandLine: "touch y", WaitMsBeforeAsync: 5000, toolSummary: "Run it" } }),
    { waitCancel: true }, { end: { stopReason: "cancelled" } },
  ), answering(s, p, "approve_once"));
});

replay("breach-refused-running-at-result", async s => {
  const p = await s.open();
  await turn(s, p, "run", script(
    toolCall("c1", command()), permission("p1", "c1"), { wait: "p1", expect: { optionId: "deny" } },
    toolUpdate("c1", { status: "in_progress" }), chunk("after"), { end: { stopReason: "end_turn" } },
  ), answering(s, p, "decline"));
});

replay("refused-running-not-checked", async s => {
  const declined = (...end: object[]) => script(
    toolCall("c1", command()), permission("p1", "c1"), { wait: "p1", expect: { optionId: "deny" } },
    toolUpdate("c1", { status: "in_progress" }), chunk("after"), ...end);
  const error = await s.open();
  await turn(s, error, "error", declined({ end: { error: { code: -32603, message: "Internal error" } } }), answering(s, error, "decline"));
  const exit = await s.open();
  await turn(s, exit, "exit", declined({ sleep: 50 }, { exit: 1 }), answering(s, exit, "decline"));
  s.note("gate", s.state.versionGate("1.5.25") ?? null);
});

replay("window-result-position", async s => {
  const failed = toolUpdate("c1", { status: "failed", content: [{ type: "content", content: { type: "text", text: "refused" } }] });
  const end = { end: { stopReason: "end_turn" } };
  for (const [label, order] of [["togetherFailedAfter", [{ together: [failed, end] }]], ["acrossFailedBefore", [failed, { sleep: 50 }, end]]] as const) {
    const p = await s.open();
    await turn(s, p, label, script(
      toolCall("c1", command()), permission("p1", "c1"), { wait: "p1", expect: { optionId: "deny" } },
      toolUpdate("c1", { status: "in_progress" }), chunk("after"), { sleep: 50 }, ...order), answering(s, p, "decline"));
  }
  s.note("gate", s.state.versionGate("1.5.25") ?? null);
});

replay("approval-after-completion", async s => {
  const p = await s.open();
  await turn(s, p, "run", script(
    toolCall("c1", { ...command(), status: "completed" }), permission("p1", "c1"),
    { wait: "p1", expect: { outcome: "cancelled" } }, { end: { stopReason: "end_turn" } },
  ), answering(s, p, "approve_once"));
  s.note("gate", s.state.versionGate("1.5.25") ?? null);
});

replay("duplicate-request", async s => {
  const p = await s.open();
  await turn(s, p, "run", script(
    toolCall("c1", command()), permission("p1", "c1"), permission("p2", "c1"), { wait: "p2", expect: { outcome: "cancelled" } },
    { wait: "p1", expect: { optionId: "allow" } },
    toolUpdate("c1", { status: "in_progress" }), toolUpdate("c1", { status: "completed", rawOutput: "" }), { end: { stopReason: "end_turn" } },
  ), async () => {
    await until(() => p.records.some(record => record.kind === "notice"), "duplicate answered");
    await answering(s, p, "approve_once")();
  });
});

// ── late completion, rows, idle and lifecycle ──────────────────────────────

replay("late-completion", async s => {
  const p = await s.open();
  await turn(s, p, "run", script(
    toolCall("c1", command()), permission("p1", "c1"), { wait: "p1", expect: { optionId: "allow" } },
    toolUpdate("c1", { status: "in_progress" }), { end: { stopReason: "end_turn" } },
    { sleep: 100 }, permission("p2", "c1"), { wait: "p2", expect: { outcome: "cancelled" } },
    toolUpdate("c1", { status: "completed", rawOutput: "late" }),
  ), answering(s, p, "approve_once"));
  await until(() => p.records.some(record => record.kind === "command" && record.status === "completed"), "late completion");
});

replay("late-row-cap-and-later-run", async s => {
  const p = await s.open();
  const calls = Array.from({ length: 257 }, (_, n) => toolCall(`c${n}`, { ...command(`echo ${n}`), status: "in_progress" }));
  await turn(s, p, "run", script(...calls, { end: { stopReason: "end_turn" } }, { sleep: 100 },
    toolUpdate("c0", { status: "completed", rawOutput: "kept" }), toolUpdate("c256", { status: "completed", rawOutput: "dropped" })));
  await until(() => p.records.some(record => record.kind === "command" && record.status === "completed"), "late completion");
  await Bun.sleep(100);
  await turn(s, p, "later", script(
    toolUpdate("c0", { status: "completed", rawOutput: "kept" }), toolUpdate("c256", { status: "in_progress" }),
    toolUpdate("c256", { status: "completed", rawOutput: "dropped" }),
    toolCall("c300", { ...command("echo new"), status: "in_progress" }), toolUpdate("c300", { status: "completed", rawOutput: "new" }),
    chunk("done"), { end: { stopReason: "end_turn" } },
  ), undefined, { run: "run2" } as never);
});

replay("edits", async s => {
  const p = await s.open();
  const readme = join(p.cwd, "README.md");
  const created = join(p.cwd, "new.txt");
  const steps: object[] = [];
  const edit = (id: string, path: string, diff: object, rawInput: object, name = "edit_file") => {
    steps.push(toolCall(id, { name, kind: "edit", status: "pending", rawInput, locations: [{ path }], content: [{ type: "diff", path, ...diff }] }),
      permission("p" + id, id), { wait: "p" + id, expect: { optionId: "allow" } }, toolUpdate(id, { status: "in_progress" }));
  };
  edit("e1", readme, { oldText: "hello", newText: "hi" }, { Path: readme, Target: "hello", Replacement: "hi" });
  steps.push({ write: { path: readme, text: "hi world\n" } }, toolUpdate("e1", { status: "completed", rawOutput: {},
    content: [{ type: "diff", path: readme, oldText: "hello world\n", newText: "hi world\n" }] }));
  edit("e2", created, { newText: "new\n" }, { Path: created, Content: "new\n", Overwrite: false }, "write_file");
  steps.push({ write: { path: created, text: "new\n" } }, toolUpdate("e2", { status: "completed", rawOutput: {} }));
  edit("e3", readme, { newText: "replaced\n" }, { Path: readme, Content: "replaced\n", Overwrite: true }, "write_file");
  steps.push(toolUpdate("e3", { status: "completed", rawOutput: {} }), { end: { stopReason: "end_turn" } });
  await turn(s, p, "run", script(...steps), answering(s, p, "approve_once", "approve_once", "approve_once"));
});

const editCall = (path: string, locations: object[]) => ({ name: "edit_file", kind: "edit", status: "pending",
  rawInput: { Path: path, Target: "hello", Replacement: "hi" }, args: { Path: path, Target: "hello", Replacement: "hi" },
  locations, content: [{ type: "diff", path, oldText: "hello", newText: "hi" }] });
const changedEdit = (path: string) => toolUpdate("e1", { status: "completed", content: [{ type: "diff", path, oldText: "hello", newText: "bye" }] });

replay("edit-typed-changed-diff", async s => {
  const p = await s.open();
  const readme = join(p.cwd, "README.md");
  await turn(s, p, "run", script(toolCall("e1", editCall(readme, [{ path: readme }])), permission("p1", "e1"),
    { wait: "p1", expect: { optionId: "allow" } }, changedEdit(readme), { waitCancel: true }, { end: { stopReason: "cancelled" } }),
  answering(s, p, "approve_once"));
});

replay("edit-generic-outside-location", async s => {
  const p = await s.open();
  const readme = join(p.cwd, "README.md");
  await turn(s, p, "run", script(toolCall("e1", editCall(readme, [{ path: join(p.cwd, "other.md") }])), permission("p1", "e1"),
    { wait: "p1", expect: { optionId: "allow" } }, changedEdit(readme), { end: { stopReason: "end_turn" } }), answering(s, p, "approve_once"));
});

replay("edit-malformed-old-text", async s => {
  const p = await s.open();
  const created = join(p.cwd, "created.txt");
  await turn(s, p, "run", script(
    toolCall("w1", { name: "write_file", kind: "edit", status: "pending", rawInput: { Path: created, Content: "x" },
      locations: [{ path: created }], content: [{ type: "diff", path: created, oldText: 12, newText: "x" }] }),
    permission("p1", "w1"), { wait: "p1", expect: { optionId: "allow" } },
    toolUpdate("w1", { status: "completed", content: [{ type: "diff", path: created, newText: "changed" }] }),
    { end: { stopReason: "end_turn" } }), answering(s, p, "approve_once"));
});

replay("mode-drift-in-turn", async s => {
  const p = await s.open();
  await turn(s, p, "run", script(
    toolCall("c1", command()), permission("p1", "c1"),
    { send: { method: "session/update", params: { sessionId: "$S", update: { sessionUpdate: "current_mode_update", currentModeId: "auto" } } } },
    { waitCancel: true }, { wait: "p1", expect: { outcome: "cancelled" } }, { end: { stopReason: "cancelled" } },
  ));
  await until(() => p.adapter.isClosed === true, "closed after drift");
  s.note("after", await p.start("pong", { run: "run2" } as never));
});

replay("config-drift-in-turn", async s => {
  const p = await s.open();
  const options = (model: string, mode: string) => [
    { id: "model", name: "Model", category: "model", type: "select", currentValue: model,
      options: [{ value: "gemini-4-neon", name: "neon" }, { value: "gemini-4-carbon", name: "carbon" }] },
    { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: mode,
      options: ["default", "accept-edits", "auto", "plan"].map(value => ({ value, name: value })) },
  ];
  await turn(s, p, "model", script(
    { method: "session/update", params: { sessionId: "$S", update: { sessionUpdate: "config_option_update", configOptions: options("gemini-4-carbon", "default") } } },
    chunk("changed"), { end: { stopReason: "end_turn" } }));
  await turn(s, p, "mode", script(
    { method: "session/update", params: { sessionId: "$S", update: { sessionUpdate: "config_option_update", configOptions: options("gemini-4-carbon", "plan") } } },
    { waitCancel: true }, { end: { stopReason: "cancelled" } }), undefined, { run: "run2" } as never);
});

replay("rules-drift", async s => {
  let rules: ApprovalPolicyRule[] = [rule("deny")];
  await s.refused("deny", { rules: () => rules });
  rules = [rule("allow")];
  const p = await s.open({ rules: () => rules });
  await turn(s, p, "run", script(chunk("working"), { waitCancel: true }, { end: { stopReason: "cancelled" } }), async () => {
    await until(() => p.records.some(record => record.kind === "assistant_message"), "working");
    rules = [rule("ask")];
    p.adapter.rulesChanged!();
  });
  s.note("next", await p.start("pong", { run: "run2" } as never));
});

replay("failures-and-silent-exit", async s => {
  const p = await s.open();
  await turn(s, p, "auth", "auth");
  await turn(s, p, "quota", "quota", undefined, { run: "run2" } as never);
  await turn(s, p, "invalid", script({ end: { error: { code: -32602, message: "Invalid params" } } }), undefined, { run: "run3" } as never);
  await turn(s, p, "authInScript", script({ end: { error: { code: -32000, message: "Something else" } } }), undefined, { run: "run4" } as never);
  await turn(s, p, "refusal", script({ end: { stopReason: "refusal" } }), undefined, { run: "run5" } as never);
  await turn(s, p, "silent", "silent exit", undefined, { run: "run6" } as never);
  s.note("closed", await p.start("pong", { run: "run7" } as never));
});

replay("busy-steer-close", async s => {
  const p = await s.open();
  await turn(s, p, "run", script(chunk("working"), { waitCancel: true }, { end: { stopReason: "cancelled" } }), async () => {
    s.note("busy", await p.start("pong", { run: "run2" } as never));
    s.note("steer", await p.adapter.steer!({ expectedRun: "run", message: { item: "x", text: "x", origin: "user", from: "d" } } as never));
    s.note("staleInterrupt", await p.adapter.interrupt({ run: "other" }));
    s.note("interrupt", await p.adapter.interrupt({ run: "run" }));
  });
  s.note("answer", await p.adapter.answer({} as never));
  s.note("limit", await p.adapter.checkLimit!({} as never));
  // Idle release closes the process through stdin.
  await p.adapter.close();
  s.note("closed", p.adapter.isClosed);
});

replay("late-request-and-elicitation-and-unknown", async s => {
  const p = await s.open();
  await turn(s, p, "run", script(
    { send: { id: "e1", method: "session/elicitation", params: { sessionId: "$S", message: "Token?" } } }, { wait: "e1" },
    { send: { id: "f1", method: "fs/read_text_file", params: { sessionId: "$S", path: "/etc/hosts" } } }, { wait: "f1" },
    { send: { method: "session/update", params: { sessionId: "$S", update: { sessionUpdate: "mystery_update" } } } },
    { send: { method: "session/update", params: { sessionId: "other", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x" } } } } },
    { send: { method: "future/notification", params: {} } },
    { send: { method: "session/update", params: { sessionId: "$S", update: { sessionUpdate: "agent_message_chunk", content: { type: "image", data: "" } } } } },
    { end: { stopReason: "mystery" } }, { sleep: 100 }, toolCall("c9", command()), permission("late", "c9"),
    { wait: "late", expect: { outcome: "cancelled" } }));
  await Bun.sleep(200);
});

// ── questions ───────────────────────────────────────────────────────────────

const LISTED_VERSION = { discoveredVersion: "1.5.25" };
const questionCards = (records: RecordBody[]) => {
  const latest = new Map<string, RecordBody>();
  for (const record of records) if (record.kind === "question") latest.set(record.item, record);
  return [...latest.values()].filter(record => record.status === "waiting");
};

/** Waits for the next waiting card and signs `command` for it. */
async function respond(s: Scenario, p: Peer, label: string, command: { selected?: string[]; other?: string; decline?: true }) {
  await until(() => questionCards(p.records).length === 1, "question card");
  const card = questionCards(p.records)[0]!;
  s.note(label, await p.adapter.answer({
    item: card.item, request: String(card.data.request), bind: String(card.data.bind), origin: "user", by: "device",
    answer: command.decline ? {} : { q1: { selected: command.selected ?? [], other: command.other ?? null, note: null } },
    ...(command.decline && { decline: true as const }),
  }));
}

const ran = (toolCallId: string) => update(toolCallId, "tool_call_update", { status: "completed" });

replay("questions-relayed", async s => {
  const p = await s.open(LISTED_VERSION);
  await turn(s, p, "choice", script(
    questionCall("c1"), update("c1", "tool_call_update", { status: "pending" }), form("e1", "c1"),
    reply("e1", { action: "accept", content: { q1: "2" } }), update("c1", "tool_call_update", { status: "in_progress" }), ran("c1"), END,
  ), () => respond(s, p, "answer", { selected: ["B"] }));
  await turn(s, p, "multi", script(
    questionCall("c2", [asked("Which colours?", ["Red", "Green", "Blue"], true)]),
    form("e2", "c2", fields(multi("Which colours?", ["Red", "Green", "Blue"]))),
    reply("e2", { action: "accept", content: { q1: ["1", "3"], q1_other: "Teal" } }), ran("c2"), END,
  ), () => respond(s, p, "answer", { selected: ["Blue", "Red"], other: "Teal" }), { run: "run2" });
  await turn(s, p, "interview", script(
    questionCall("c3"), form("e3", "c3"), reply("e3", { action: "accept" }), ran("c3"),
    questionCall("c4"), form("e4", "c4"), reply("e4", { action: "decline" }), ran("c4"), END,
  ), async () => {
    await respond(s, p, "answer", { other: "None of them" });
    await until(() => questionCards(p.records)[0]?.native?.item === "c4", "second card");
    await respond(s, p, "decline", { decline: true });
  }, { run: "run3" });
  await turn(s, p, "subagent", script(
    update("a1", "tool_call", { name: "invoke_subagent", kind: "other", status: "in_progress", rawInput: { Prompt: "p" } }),
    update("a1", "tool_call_update", { status: "completed" }),
    questionCall("c5", [asked("Red or blue?", ["Red", "Blue"])], { status: "pending" }),
    form("e5", "c5", fields(single("Red or blue?", ["Red", "Blue"]))), reply("e5", { action: "accept" }), ran("c5"), END,
  ), () => respond(s, p, "answer", { selected: ["Red"] }), { run: "run4" });
}, listedDialect());

replay("questions-closed", async s => {
  const p = await s.open(LISTED_VERSION);
  await turn(s, p, "interrupt", script(
    questionCall("c1"), form("e1", "c1"), { waitCancel: true }, reply("e1", { action: "cancel" }),
    update("c1", "tool_call_update", { status: "failed" }), { end: { stopReason: "cancelled" } },
  ), async () => {
    await until(() => questionCards(p.records).length === 1, "question card");
    s.note("interrupt", await p.adapter.interrupt({ run: "run" }));
  });
  await turn(s, p, "peerCancel", script(
    questionCall("c2"), form("e2", "c2"), { sleep: 200 }, send({ method: "$/cancel_request", params: { requestId: "e2" } }),
    reply("e2", { code: -32800 }), ran("c2"), END,
  ), undefined, { run: "run2" });
  await turn(s, p, "promptResult", script(questionCall("c3"), form("e3", "c3"), { sleep: 200 }, END), undefined, { run: "run3" });
}, listedDialect());

replay("questions-refused", async s => {
  const p = await s.open(LISTED_VERSION);
  const five = fields(...[1, 2, 3, 4, 5].map(n => single(`Question ${n}`, ["a", "b"])));
  const refused = (id: string) => reply(id, { action: "cancel" });
  await turn(s, p, "refused", script(
    questionCall("c1"), form("e1", "c1", ABC, { sessionId: "other" }), refused("e1"),
    questionCall("c2"), form("e2", "c2", ABC, { mode: "url", url: "https://example.invalid/form" }), refused("e2"),
    questionCall("c3", [asked("Please provide your API key", ["Environment variable", "Later"])]),
    form("e3", "c3", fields(single("Please provide your API key", ["Environment variable", "Later"]))), refused("e3"),
    questionCall("c4"), form("e4", "c4", { q1: { type: "number", title: "How many?" }, q1_other: { type: "string" } }), refused("e4"),
    form("e5", "c4"), refused("e5"), form("e6", "missing"), refused("e6"),
    questionCall("c5", [1, 2, 3, 4, 5].map(n => asked(`Question ${n}`, ["a", "b"]))), form("e7", "c5", five), refused("e7"),
    ran("c1"), ran("c2"), ran("c3"), ran("c4"), ran("c5"), END,
  ));
  await turn(s, p, "tooMany", script(
    ...["d1", "d2", "d3", "d4", "d5"].flatMap(id => [questionCall(id), form(`f-${id}`, id)]), refused("f-d5"), { sleep: 200 }, END,
  ), undefined, { run: "run2" });
}, listedDialect({ followUps: true }));

// The shipping dialect: no version is listed, so nothing is advertised and no card exists.
replay("questions-shipping", async s => {
  const p = await s.open(LISTED_VERSION);
  const warned = [{ optionId: "allow", name: "Allow", kind: "allow_once", _meta: { warning: "w" } }, ONE_TIME[1]!];
  await turn(s, p, "pending", script(questionCall("c1"), update("c1", "tool_call_update", { status: "pending" }), END));
  await turn(s, p, "askedAnyway", script(
    questionCall("c2"), form("e1", "c2"), reply("e1", { code: -32601 }),
    permission("p1", "c2"), reply("p1", { outcome: "cancelled" }),
    questionCall("c3", [asked("Your password?", ["a"])]),
    toolCall("t1", command()), permission("p2", "t1", warned), reply("p2", { outcome: "cancelled" }), END,
  ), undefined, { run: "run2" });
});

replay("questions-follow-up", async s => {
  const p = await s.open({ discoveredVersion: "1.5.24" });
  await turn(s, p, "unrelayed", script(
    questionCall("c1", [asked("Which one?", ["A", "B"]), asked("Which checks?", ["unit", "types"], true)]), END,
  ));
}, listedDialect({ followUps: true }));

replay("questions-reopened", async s => {
  const p = await s.open({ ...LISTED_VERSION, fixture: { version: "1.5.26" } });
  await turn(s, p, "unrelayed", script(questionCall("c1"), form("e1", "c1"), reply("e1", { code: -32601 }), ran("c1"), END));
}, listedDialect());

// ── discovery ───────────────────────────────────────────────────────────────

test("agy replay: discovery", async () => {
  const s = new Scenario("discovery");
  const rows: Record<string, unknown> = {};
  const probe = async (label: string, printed: { printed: string; exit?: number }, fixture: Json, state = s.openState(), timeoutMs = 10_000, reuse?: string) => {
    const directory = join(s.root, reuse ?? label);
    const cli = install(directory, fixture, printed);
    // The fixture is started as `agy`: the installed wrapper is that binary.
    const home = join(directory, "home");
    mkdirSync(home, { recursive: true });
    const result = await probeRuntimes({ env: { ...environment(home), PATH: directory }, extraDirs: [], extraCandidates: {}, agy: state, skipQuota: true, timeoutMs, now: () => 5 });
    const row = result.runtimes.find(runtime => runtime.id === "agy")!;
    const observed = cli.observed();
    for (const message of observed.toAgent) {
      if (message.method === "session/new") {
        expect(existsSync(message.params.cwd)).toBe(false);
        message.params.cwd = "<probe cwd>";
      }
    }
    rows[label] = { row, profiles: advertisedProfiles(row, profileMachine(undefined)), ...observed };
    return { row, state };
  };
  await probe("supported", { printed: "1.5.25\n" }, {});
  await probe("signedOut", { printed: "1.5.25\n" }, { loggedOut: true });
  await probe("printedOutdated", { printed: "1.5.20\n" }, {});
  await probe("reportsOutdated", { printed: "1.5.25\n" }, { version: "1.5.20" });
  await probe("reportsUnparsable", { printed: "1.5.25\n" }, { version: "next" });
  await probe("printedUnparsable", { printed: "v1.5.25\n" }, {});
  await probe("versionFailed", { printed: "1.5.20\n", exit: 1 }, {});
  const quarantined = s.openState();
  quarantined.quarantine.quarantine("1.5.25", { name: "run_command", kind: "execute" });
  await probe("quarantinedPrinted", { printed: "1.5.25\n" }, {}, quarantined);
  const cached = await probe("cachedThenQuarantined", { printed: "1.5.25\n" }, {}, s.openState());
  await probe("cachedSecond", { printed: "1.5.25\n" }, {}, cached.state, 10_000, "cachedThenQuarantined");
  cached.state.quarantine.quarantine("1.5.25", { name: "edit_file", kind: "edit" });
  rows.current = currentAgyRow(cached.row, cached.state, 7);
  expect(Object.keys(rows).length).toBe(11);
  await s.finish({ rows });
}, 60_000);
