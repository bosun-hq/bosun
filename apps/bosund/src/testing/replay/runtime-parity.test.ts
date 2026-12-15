// Parity recordings for the runtime registry: discovery rows and
// binary lookup, login probes against fixture homes, version and launch environments, the adapter factory's gates and
// the daemon's per-runtime gates in thread creation, runtime switch, local route change, settings, subtask targets,
// task policy and the published inventory. The historical discovery and probe recordings cover all known runtimes.
// Defaults are tested before the explicit compatibility lookups supply the hidden rows to the byte-for-byte replay.
import { afterAll, afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agyLaunchEnv } from "../../adapters/agy/launch.ts";
import { openAgyState, type AgyState } from "../../adapters/agy/state.ts";
import { claudeLaunchEnv } from "../../adapters/claude/launch.ts";
import { codexLaunch } from "../../adapters/codex/launch.ts";
import { codexPolicy, runtimeAdapterFactory } from "../../adapters/factory.ts";
import type { ApprovalPolicyRule } from "../../approval-policy.ts";
import type { DiscoveryInventory } from "../../inventory/discovery.ts";
import { currentAgyRow, probeRuntimes, type ProbeOptions } from "../../inventory/runtimes-probe.ts";
import type { RuntimeInventory } from "../../inventory/types.ts";
import { NATIVE_PROFILE_ENFORCEMENT, setProfileEnforcement } from "../../profiles.ts";
import { dshRuntimeLaunchEnv, scrubRuntimeLaunchEnv } from "../../runtime-launch-env.ts";
import { defaultExtraCandidates, defaultExtraDirs, discoverRuntimes, runtimeEnv, type DiscoveryOptions } from "../../runtimes.ts";
import { descriptors, type RuntimeId } from "../../runtimes/registry.ts";
import { fixture, type Fixture } from "../e2e.ts";
import { RUNTIME_ROWS, ScriptedNative } from "../profile-harness.ts";
import { matchRecording, scrub } from "./record.ts";

// A fresh root per run, so two checkouts sharing TMPDIR never touch each other's fixtures or evidence.
const ROOT = mkdtempSync(join(realpathSync(tmpdir()), "bosun-runtime-parity-"));
const RECORDINGS = join(import.meta.dir, "parity");
const IDS = ["claude", "codex", "dsh", "agy"] as const;
const V1_IDS: RuntimeId[] = ["claude", "codex", "agy"];
const COMPAT_IDS = ["dsh", "cursor", "opencode", "grok", "kiro", "pi", "muse", "fx"] as const;
const RECORDING_IDS: readonly string[] = [...IDS, ...COMPAT_IDS.slice(1)];
const PROFILE = { claude: undefined, codex: undefined, dsh: "dsh_native_default", agy: "agy_native_default" } as const;

afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
let fx: Fixture | undefined;
afterEach(async () => {
  await fx?.cleanup();
  fx = undefined;
  setProfileEnforcement(NATIVE_PROFILE_ENFORCEMENT);
});

const fresh = (name: string) => {
  const directory = join(ROOT, name);
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true });
  return directory;
};
const save = (name: string, value: unknown) =>
  matchRecording(join(RECORDINGS, `${name}.json`), scrub(value, { [ROOT]: "<root>", [process.execPath]: "<bun>" }));

function inRecordingOrder<Row extends { id: string }>(defaults: Row[], compatibility: Row[][]): Row[] {
  return [...defaults, ...compatibility.flat()]
    .sort((a, b) => RECORDING_IDS.indexOf(a.id) - RECORDING_IDS.indexOf(b.id));
}

async function discoverForReplay(options: DiscoveryOptions) {
  const defaults = await discoverRuntimes(options);
  expect(defaults.map(row => row.id)).toEqual(V1_IDS);
  const compatibility = await Promise.all(COMPAT_IDS.map(async only => {
    const rows = await discoverRuntimes({ ...options, only });
    expect(rows.map(row => row.id)).toEqual([only]);
    return rows;
  }));
  return inRecordingOrder(defaults, compatibility);
}

async function probeForReplay(options: ProbeOptions) {
  const defaults = await probeRuntimes(options);
  expect(defaults.runtimes.map(row => row.id)).toEqual(V1_IDS);
  const compatibility = await Promise.all(COMPAT_IDS.map(async only => {
    const result = await probeRuntimes(options, undefined, only);
    expect(result.runtimes.map(row => row.id)).toEqual([only]);
    expect(result.rateLimits).toEqual([]);
    expect(result.runtimeQuota).toEqual({});
    return result.runtimes;
  }));
  return { ...defaults, runtimes: inRecordingOrder(defaults.runtimes, compatibility) };
}

/** The inherited environment: kept, scrubbed and wrapper variables of every runtime. */
const inherited = (home: string, path: string): Record<string, string> => ({
  PATH: path, HOME: home, USER: "parity", LANG: "C.UTF-8", TMPDIR: "/tmp/parity", XDG_CONFIG_HOME: join(home, ".config"),
  ANTHROPIC_API_KEY: "a", ANTHROPIC_BASE_URL: "b", CLAUDE_CODE_OAUTH_TOKEN: "c", OPENAI_API_KEY: "d", CODEX_API_KEY: "e",
  CODEX_ACCESS_TOKEN: "f", DEEPSEEK_API_KEY: "g", DSH_API_KEY: "h", DSH_AUTH_TOKEN: "i", BOSUN_RELAY_TOKEN: "j",
  CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "k", CLAUDE_CODE_SESSION_ID: "l", CODEX_THREAD_ID: "m", BOSUN_THREAD_ID: "n",
  NODE_OPTIONS: "o", DSH_HOME: join(home, "dsh-home"), DSH_PERMISSION_MODE: "read-only", CODEX_HOME: join(home, "codex-home"),
  GEMINI_API_KEY: "p", NO_PROXY: "example.com",
});

/** A directory holding a fake binary for each runtime that records its argv and environment and prints a version. */
function binaries(directory: string, versions: Partial<Record<(typeof IDS)[number], { printed: string; exit?: number }>>) {
  mkdirSync(directory, { recursive: true });
  const log = join(directory, "launches.jsonl");
  for (const id of IDS) {
    const version = versions[id];
    if (!version) continue;
    writeFileSync(join(directory, id), `#!${process.execPath}
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ runtime: ${JSON.stringify(id)}, argv: process.argv.slice(2), env: process.env }) + "\\n");
process.stdout.write(${JSON.stringify(version.printed)});
process.exit(${version.exit ?? 0});
`);
    chmodSync(join(directory, id), 0o700);
  }
  return () => existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line))
    .sort((a, b) => IDS.indexOf(a.runtime) - IDS.indexOf(b.runtime) || JSON.stringify(a).localeCompare(JSON.stringify(b))) : [];
}

/** Login fixtures: each home holds a runtime's own files in one state. */
function homes(root: string) {
  const make = (name: string, files: Record<string, string>) => {
    const home = join(root, name);
    mkdirSync(home, { recursive: true });
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(join(home, file, ".."), { recursive: true });
      writeFileSync(join(home, file), text);
    }
    return home;
  };
  return {
    empty: make("empty", {}),
    signedIn: make("signed-in", {
      ".claude.json": JSON.stringify({ oauthAccount: { accountUuid: "11111111-2222-3333-4444-555555555555", emailAddress: "user@example.invalid" } }),
      "codex-home/auth.json": "{}", "dsh-home/.credentials.yaml": "token: x\n", "dsh-home/settings.yaml": "x: 1\n",
    }),
    credentialsFiles: make("credentials-files", { ".claude/.credentials.json": "{}", ".codex/auth.json": "{}", ".dsh/settings.yaml": "x: 1\n" }),
    unreadableConfig: make("unreadable-config", { ".claude.json": "{not json", ".dsh/.credentials.yaml": "x\n" }),
  };
}

test("parity: discovery, binary lookup and login probes", async () => {
  const root = fresh("discovery");
  const fixtures = homes(join(root, "homes"));
  const bin = join(root, "bin");
  const launches = binaries(bin, {
    claude: { printed: "2.1.0 (Claude Code)\n" }, codex: { printed: "codex-cli 0.172.0\n" },
    dsh: { printed: "dsh version 1.4.2-beta+7\n" }, agy: { printed: "1.5.25\n" },
  });
  const results: Record<string, unknown> = {};
  for (const [name, home] of Object.entries(fixtures)) {
    const env = { ...inherited(home, bin), ...(name !== "signedIn" && { DSH_HOME: "", CODEX_HOME: "" }) };
    results[name] = await discoverForReplay({ env, extraDirs: [], extraCandidates: {}, timeoutMs: 5_000 });
  }
  // Discovery's native environment applies to every runtime but DSH.
  const native = { ...inherited(fixtures.empty, bin), MARKER: "native" };
  results.nativeEnv = await discoverForReplay({ env: inherited(fixtures.signedIn, bin), nativeEnv: native, extraDirs: [], extraCandidates: {}, timeoutMs: 5_000 });
  // Failed and missing binaries.
  const broken = join(root, "broken");
  const brokenLaunches = binaries(broken, { claude: { printed: "", exit: 3 }, codex: { printed: "\n\n" }, dsh: { printed: "x".repeat(100) + "\n" } });
  results.broken = await discoverForReplay({ env: inherited(fixtures.empty, broken), extraDirs: [], extraCandidates: {}, timeoutMs: 5_000 });
  // Lookup order: PATH, then extra directories, then each runtime's own candidates.
  const extra = join(root, "extra");
  binaries(extra, { claude: { printed: "9.9.9\n" }, codex: { printed: "9.9.9\n" }, dsh: { printed: "9.9.9\n" }, agy: { printed: "9.9.9\n" } });
  results.extraDirs = (await discoverForReplay({ env: inherited(fixtures.empty, "/nonexistent"), extraDirs: [extra], extraCandidates: {}, timeoutMs: 5_000 }))
    .map(status => [status.id, status.path]);
  results.candidates = (await discoverForReplay({
    env: inherited(fixtures.empty, "/nonexistent"), extraDirs: [],
    extraCandidates: { claude: [join(bin, "missing"), join(extra, "claude")], codex: [join(extra, "codex")], dsh: [join(extra, "dsh")], agy: [join(extra, "agy")] },
    timeoutMs: 5_000,
  })).map(status => [status.id, status.path]);
  results.defaultCandidates = defaultExtraCandidates({ HOME: "/home/parity" });
  results.defaultDirs = defaultExtraDirs({ HOME: "/home/parity", XDG_CONFIG_HOME: "/nonexistent" });
  results.specs = descriptors().map(spec => ({ id: spec.id, name: spec.name, command: spec.binary.command }));
  results.launches = launches();
  results.brokenLaunches = brokenLaunches();
  save("discovery", results);
}, 60_000);

test("parity: inventory probe rows", async () => {
  const root = fresh("probe");
  const fixtures = homes(join(root, "homes"));
  const bin = join(root, "bin");
  const launches = binaries(bin, {
    claude: { printed: "2.1.0 (Claude Code)\n" }, codex: { printed: "codex-cli 0.172.0\n" },
    dsh: { printed: "dsh 1.4.2\n" }, agy: { printed: "1.5.25\n" },
  });
  const reads: Record<string, Record<string, unknown>> = {};
  const results: Record<string, unknown> = {};
  for (const [name, home] of Object.entries(fixtures)) {
    const agy = openAgyState({ cacheDirectory: null, now: () => 1 });
    const seen: Record<string, unknown> = reads[name] = {};
    const env = { ...inherited(home, bin), ...(name !== "signedIn" && { DSH_HOME: "", CODEX_HOME: "" }) };
    const result = await probeForReplay({
      env, extraDirs: [], extraCandidates: {}, skipQuota: true, timeoutMs: 5_000, now: () => 42, agy,
      readCodexAccount: async (binary, readEnv, _timeout, mode) => {
        seen.codex = { binary, mode, env: readEnv };
        return name === "signedIn" ? {
          account: { account: { type: "chatgpt", email: "user@example.invalid", planType: "plus" }, requiresOpenaiAuth: true },
          rateLimits: null, models: { data: [{ model: "gpt-x", displayName: "X", isDefault: true, hidden: false, supportedReasoningEfforts: [], defaultReasoningEffort: "medium" }] },
        } : { account: { account: null, requiresOpenaiAuth: true }, rateLimits: null };
      },
      readClaudeModels: async (binary, readEnv) => {
        seen.claude = { binary, env: readEnv };
        return [{ value: "default", displayName: "Default", description: "d" }, { value: "opus", displayName: "Opus", description: "o" }];
      },
      checkAgyLogin: async options => {
        seen.agy = { binary: options.binary, cwd: options.cwd, env: options.env };
        return { login: name === "signedIn" ? "logged_in" : "logged_out", version: "1.5.25" };
      },
    });
    results[name] = result;
  }
  // The readers run concurrently: their order is not part of the behaviour.
  results.reads = Object.fromEntries(Object.entries(reads).map(([name, seen]) => [name, Object.fromEntries(Object.entries(seen).sort(([a], [b]) => a.localeCompare(b)))]));
  results.launches = launches().map(launch => {
    if (launch.runtime === "dsh" && launch.argv[0] === "acp") {
      expect(launch.argv[2]).toMatch(/bosun-dsh-[^/]+\/privacy\.yml$/);
      launch.argv[2] = "<privacy patch>";
    }
    return launch;
  }).sort((a, b) => IDS.indexOf(a.runtime) - IDS.indexOf(b.runtime) || JSON.stringify(a).localeCompare(JSON.stringify(b)));
  save("probe", results);
}, 60_000);

test("parity: launch environments", () => {
  const env = inherited("/home/parity", "/usr/bin:/bin");
  save("launch-env", {
    runtimeEnv: runtimeEnv(env),
    scrubbed: scrubRuntimeLaunchEnv(env),
    scrubbedAnthropic: scrubRuntimeLaunchEnv(env, "ANTHROPIC_API_KEY"),
    runtimeEnvOfScrubbed: runtimeEnv(scrubRuntimeLaunchEnv(env)),
    scrubbedOfRuntimeEnv: scrubRuntimeLaunchEnv(runtimeEnv(env)),
    dsh: dshRuntimeLaunchEnv(env),
    agy: agyLaunchEnv(env),
    claude: claudeLaunchEnv(env),
    claudeApiKey: claudeLaunchEnv(env, { allowApiKey: true }),
    codex: codexLaunch({ env: runtimeEnv(env), cwd: "/work", executable: "/bin/codex" }),
    codexApiKey: codexLaunch({ env: runtimeEnv(env), cwd: "/work", executable: "/bin/codex", allowApiKey: true }).env,
    codexPolicy: ["read_only", "approval_required", "auto", "auto_edit", "full_access"].map(mode => [mode, codexPolicy(mode as never)]),
  });
});

test("parity: adapter factory gates", async () => {
  const statuses = (installed: boolean) => IDS.map(id => ({
    id, name: id, installed, path: installed ? `/bin/${id}` : null, version: installed ? "1.5.25" : null,
    login: { state: "logged_in" as const, method: null, detail: "" }, error: null,
  }));
  const results: unknown[] = [];
  for (const installed of [false, true]) {
    for (const agyState of [false, true]) {
      const factory = runtimeAdapterFactory({
        discover: async () => statuses(installed),
        ...(agyState && { agy: { state: openAgyState({ cacheDirectory: null }) } }),
      });
      for (const runtime of [...IDS, "other"]) {
        for (const mode of ["read_only", "approval_required", "full_access"] as const) {
          if (installed && ((runtime !== "agy" && runtime !== "dsh") || (runtime === "dsh" && mode !== "read_only") ||
              (runtime === "agy" && agyState && mode !== "read_only"))) continue;
          const outcome = await factory({ thread: "thr", runtime, mode, cwd: "/nonexistent", project: "p" } as never,
            { thread: "thr", cwd: "/nonexistent", runtimeGen: "g", sink: { record() {}, frame() {} } } as never)
            .then(() => "opened", (error: Error) => `${error.name}: ${error.message}`);
          results.push({ installed, agyState, runtime, mode, outcome });
        }
      }
      results.push({
        installed, agyState,
        permissionModeCap: [...IDS, "other"].map(runtime => [runtime, factory.permissionModeCap?.(runtime) ?? null]),
        creationModeCap: factory.creationModeCap?.(),
        agy: factory.agy !== undefined, billing: factory.runtimeBillingState !== undefined,
      });
    }
  }
  save("factory", results);
});

// ── the daemon's per-runtime gates ──────────────────────────────────────────

const agyRow = (state: AgyState): RuntimeInventory => currentAgyRow({
  id: "agy", name: "Antigravity", installed: true, path: "/usr/local/bin/agy", version: "1.5.25", login: "logged_in", accounts: [],
  health: { ok: true, checkedAt: 0, failure: null },
  models: [{ id: "gemini-4-neon", label: "Neon", default: true, efforts: ["low", "high"], defaultEffort: "high" },
    { id: "gemini-pro-orchestrator", label: "Orchestrator" }],
}, state, 0);

async function daemon(enforced: boolean) {
  setProfileEnforcement(enforced);
  fx = await fixture();
  const state = openAgyState({ cacheDirectory: null });
  const native = new ScriptedNative();
  // Inject a legacy DSH row here to replay signed compatibility gates independently of default discovery.
  const rows = () => [...RUNTIME_ROWS, agyRow(state)];
  const inventory: DiscoveryInventory = {
    refreshRuntimes: async () => rows(), inventory: rows, rateLimits: () => [], quotaSink: () => () => {}, accountFor: () => "test-account",
  };
  const openAdapter = Object.assign(native.open, { agy: state, permissionModeCap: (runtime: string) => runtime === "claude" ? "full_access" as const : undefined });
  const started = await fx.bosund({ openAdapter, discovery: { name: "Fixture", inventory } });
  return { native, state, ...started, fx: fx! };
}

const outcome = (reply: Record<string, unknown>) => reply.outcome === "accepted" ? "accepted" : `${String(reply.outcome)}:${String(reply.reason)}`;

for (const enforced of [true, false]) {
  test(`parity: daemon gates with profiles ${enforced ? "enforced" : "dormant"}`, async () => {
    const d = await daemon(enforced);
    const call = async (body: Record<string, unknown>) => {
      // Each case exchanges several frames with the relay. Pace the matrix under the shared development message budget.
      await Bun.sleep(30);
      return outcome(await d.fx.client.call(body, { failOnDisconnect: true }) as unknown as Record<string, unknown>);
    };
    const results: Record<string, unknown> = {};

    const create: unknown[] = [];
    for (const runtime of [...IDS, "other"]) {
      const own = PROFILE[runtime as keyof typeof PROFILE];
      const variants: [string, Record<string, unknown>][] = [
        ["plain", {}], ["ownProfile", own ? { profile: own } : {}], ["dshProfile", { profile: "dsh_native_default" }],
        ["fast", { ...(own && { profile: own }), fast: true }], ["effort", { ...(own && { profile: own }), effort: "low" }],
        ["readOnly", { ...(own && { profile: own }), mode: "read_only" }], ["fullAccess", { ...(own && { profile: own }), mode: "full_access" }],
      ];
      for (const [label, extra] of variants) {
        const { thread, nonce } = d.fx.newThread();
        create.push([runtime, label, await call({ op: "thread_create", thread, nonce, project: d.fx.project.id, runtime, mode: "approval_required", ...extra })]);
      }
    }
    results.create = create;

    const threads: Record<string, string> = {};
    for (const runtime of IDS) {
      const own = PROFILE[runtime];
      threads[runtime] = await d.fx.createThread(runtime, own ? { profile: own } : {});
    }

    const switches: unknown[] = [];
    for (const from of ["codex", "claude"] as const) {
      for (const runtime of [...IDS, "other"]) {
        const own = PROFILE[runtime as keyof typeof PROFILE];
        for (const [label, extra] of [["plain", {}], ["ownProfile", own ? { profile: own } : {}],
          ["fast", { ...(own && { profile: own }), fast: true }], ["effort", { ...(own && { profile: own }), effort: "low" }],
          ["model", { ...(own && { profile: own }), model: "dsh-other" }]] as const) {
          const thread = await d.fx.createThread(from);
          switches.push([from, runtime, label, await call({ op: "thread_runtime_switch", thread, runtime, expectedRuntimeEpoch: 0, ...extra })]);
        }
      }
    }
    results.switch = switches;

    const settings: unknown[] = [];
    for (const runtime of IDS) {
      const own = PROFILE[runtime];
      const signed = own ? { expectedRuntime: runtime, profile: own } : {};
      for (const [label, extra] of [["effort", { effort: "low" }], ["fast", { fast: true }], ["model", { model: "model-two" }],
        ["agyModel", { model: "gemini-pro-orchestrator" }], ["agyEffort", { effort: "high" }]] as const) {
        settings.push([runtime, label, await call({ op: "thread_settings", thread: threads[runtime], ...extra, ...signed })]);
      }
      settings.push([runtime, "permissionMode", await call({ op: "permission_mode_set", thread: threads[runtime], mode: "auto_edit" })]);
    }
    results.settings = settings;

    const routes: unknown[] = [];
    for (const runtime of [...IDS, "other"]) {
      const thread = await d.fx.createThread("codex");
      routes.push([runtime, await d.bosund.threads.get(thread)!.configureRuntime(runtime, null).then(() => "applied", (error: { code?: string }) => error.code ?? String(error))]);
    }
    results.route = routes;

    const internals = d.bosund as unknown as {
      inventory: { body(at: number): Record<string, unknown>; taskTargets(): unknown[] };
      subtasks: { policyContext: { supportedRuntime(runtime: string): boolean }; orchestration: { acceptsStructured?(runtime: string): boolean } };
    };
    const body = internals.inventory.body(1);
    results.published = { runtimes: body.runtimes, permissionCaps: body.permissionCaps ?? null };
    results.taskTargets = (internals.inventory.taskTargets() as { runtimes: unknown[] }[]).map(target => target.runtimes);
    results.policyRuntime = [...IDS, "other"].map(runtime => [runtime, internals.subtasks.policyContext.supportedRuntime(runtime)]);
    results.structuredResults = [...IDS, "other"].map(runtime => [runtime, internals.subtasks.orchestration.acceptsStructured?.(runtime) ?? null]);
    results.opens = d.native.opens.map(open => open.runtime);

    // An applicable restrictive rule.
    const store = (d.bosund as unknown as { approvalRules: { list(...args: unknown[]): readonly ApprovalPolicyRule[] } }).approvalRules;
    const original = store.list.bind(store);
    store.list = () => [{ id: "rule", effect: "deny", tool: "Read", pattern: { kind: "any" } as never, scope: "project", machine: "m", source: { device: "d", at: 0 } }];
    const ruled: unknown[] = [];
    for (const runtime of IDS) {
      const own = PROFILE[runtime];
      const { thread, nonce } = d.fx.newThread();
      ruled.push([runtime, "create", await call({ op: "thread_create", thread, nonce, project: d.fx.project.id, runtime, mode: "approval_required", ...(own && { profile: own }) })]);
      const codex = await d.fx.createThread("codex");
      ruled.push([runtime, "switch", await call({ op: "thread_runtime_switch", thread: codex, runtime, expectedRuntimeEpoch: 0, ...(own && { profile: own }) })]);
    }
    store.list = original;
    results.rules = ruled;

    // A quarantined agy version.
    d.state.quarantine.quarantine("1.5.25", { name: "run_command", kind: "execute" });
    const { thread, nonce } = d.fx.newThread();
    results.quarantined = {
      create: await call({ op: "thread_create", thread, nonce, project: d.fx.project.id, runtime: "agy", mode: "approval_required", profile: "agy_native_default" }),
      send: await call({ op: "send", thread: threads.agy, text: "after", delivery: "new" }),
      row: (internals.inventory.body(2).runtimes as { id: string }[]).find(row => row.id === "agy"),
    };
    save(`daemon-${enforced ? "enforced" : "dormant"}`, results);
  }, 120_000);
}
