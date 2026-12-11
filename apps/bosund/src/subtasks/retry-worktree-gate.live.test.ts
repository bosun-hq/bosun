// Opt-in release gate for exact starts (protocol §8.4.1), run before a release publishes `worktreeBaseExact`. For each
// named runtime, its real adapter takes a retried attempt in a real worktree, and the gate asserts the whole final check,
// where the native session opens relative to it, and what it does not cover. See docs/packaging.md.
//
//   BOSUN_RETRY_GATE=codex,dsh,claude   the runtimes to run; each must be installed and signed in on this machine
//   BOSUN_RETRY_GATE_MODEL_CODEX=…      the model to send (Claude defaults to claude-haiku-5-5; the others have none)
//   BOSUN_RETRY_GATE_MODEL_DSH=…
//   BOSUN_RETRY_GATE_FAKE=1             check the harness itself with doubles in place of the runtimes; proves nothing
//                                       about them
//
// Only the passing case and the documented-limit case of each runtime submit a provider turn. The ended first attempt uses
// a scripted adapter. Data directories are temporary; the runtimes use their own ordinary homes. Output holds statuses and
// paths inside the fixture repository only, never prompts, model output or account details.
import { describe, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import { fakeQueryFn, sdk } from "../adapters/claude/fake-query.ts";
import type { QueryFn, QueryHandle } from "../adapters/claude/adapter.ts";
import { runtimeAdapterFactory } from "../adapters/factory.ts";
import type { Bosund } from "../bosund.ts";
import type { Workspaces } from "../projects/workspaces.ts";
import { StaticProjectRegistry } from "../projects.ts";
import { fixture, until, type Fixture } from "../testing/e2e.ts";
import { decodeReply, fixtureGit, fixtureRepo, providerFailure, retryBody, scriptedAdapters, taskCard }
  from "../testing/worktree-tasks.ts";
import type { AdapterFactory } from "../thread.ts";
import type { TaskTarget } from "./tools.ts";

type Runtime = "codex" | "dsh" | "claude";
const FAKE = process.env.BOSUN_RETRY_GATE_FAKE === "1";
const RUNTIMES = (process.env.BOSUN_RETRY_GATE ?? "").split(",").map(name => name.trim())
  .filter((name): name is Runtime => name === "codex" || name === "dsh" || name === "claude");
const TEXT = "Reply with the single word DONE. Do not use any tools and do not change any files.";
const PROFILE = "dsh_native_default" as const;
const TURN_TIMEOUT = FAKE ? 10_000 : 240_000;

function model(runtime: Runtime): string {
  if (FAKE) return "test/model";
  const named = process.env[`BOSUN_RETRY_GATE_MODEL_${runtime.toUpperCase()}`] ??
    (runtime === "claude" ? "claude-haiku-5-5" : undefined);
  if (!named) throw new Error(`Set BOSUN_RETRY_GATE_MODEL_${runtime.toUpperCase()} to a model this runtime offers`);
  return named;
}

/** Every difference from the base in the worktree, ignored files included. */
const written = async (cwd: string) => (await fixtureGit(cwd, "status", "--porcelain=v2", "--untracked-files=all", "--ignored",
  "--ignore-submodules=none")).split("\n").filter(Boolean);

interface Trace {
  events: string[];
  cwd: string;
  /** What the worktree held when the Claude SDK delivered its first message, before any turn. */
  atFirstMessage?: string[];
}

/** The production adapter factory, noting when each native session and process is opened. */
function realAdapters(f: Fixture, trace: Trace): AdapterFactory {
  let base: QueryFn = params => sdkQuery(params) as unknown as QueryHandle;
  if (FAKE) {
    base = fakeQueryFn(async q => {
      await q.nextInput();
      q.emit(sdk.init("sess_gate"), sdk.textDelta(0, "DONE", "sess_gate"),
        sdk.assistant("msg_gate", [sdk.text("DONE")], { session: "sess_gate" }), sdk.result({ text: "DONE", session: "sess_gate" }));
    }).fn;
  }
  const traced: QueryFn = params => {
    trace.events.push("sdk process started");
    const handle = base(params);
    return new Proxy(handle, {
      get(target, key) {
        if (key === Symbol.asyncIterator) {
          return async function* () {
            for await (const message of target) {
              trace.atFirstMessage ??= await written(trace.cwd);
              yield message;
            }
          };
        }
        const value = Reflect.get(target, key, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  let doubles = {};
  if (FAKE) {
    const dsh = join(f.dir, "fake-dsh.ts");
    writeFileSync(dsh, `#!${process.execPath}\nawait import(${JSON.stringify(join(import.meta.dir, "../adapters/dsh/fixture.ts"))});\n`);
    chmodSync(dsh, 0o700);
    doubles = {
      discover: async () => [],
      codex: { argv: [process.execPath, join(import.meta.dir, "../adapters/codex/fake-app-server.ts"), "live-stream",
        join(f.dir, "first-token")] },
      dsh: { binary: dsh, env: { HOME: f.dir } },
    };
  }
  return runtimeAdapterFactory({ ...doubles, claude: { query: traced } });
}

type Case = "pass" | "another commit" | "registration rewritten" | "skip-worktree entry" | "concurrent switch";

/** One retried attempt of `runtime`, with one fixture change, and what happened. */
async function gate(runtime: Runtime, name: Case) {
  const f = await fixture({ signedRelay: true });
  const scripted = scriptedAdapters();
  const trace: Trace = { events: [], cwd: "" };
  let real = false;
  try {
    const repo = join(f.dir, "repo");
    const base = await fixtureRepo(repo);
    await fixtureGit(repo, "commit", "--allow-empty", "-qm", "Another");
    const other = await fixtureGit(repo, "rev-parse", "HEAD");
    await fixtureGit(repo, "reset", "-q", "--hard", base);
    const factory = realAdapters(f, trace);

    /** A change made through the real preparation path: after the native session opened, before the final check. */
    const prepare: Partial<Record<Case, (cwd: string) => Promise<void>>> = {
      "another commit": async cwd => { await fixtureGit(cwd, "commit", "--allow-empty", "-qm", "Outside"); },
      "registration rewritten": async cwd => { writeFileSync(join(cwd, ".git"), `gitdir: ${join(cwd, "elsewhere")}\n`); },
      "skip-worktree entry": async cwd => { await fixtureGit(cwd, "update-index", "--skip-worktree", "--", "tracked.txt"); },
    };
    const openAdapter: AdapterFactory = async (info, config) => {
      if (!real || !config.childThread) return scripted.openAdapter(info, config);
      trace.cwd = info.cwd;
      trace.events.push("adapter open");
      // The fake DSH peer offers no model option, so the self-check opens it without one.
      const { model: _unoffered, ...withoutModel } = config;
      const adapter = await factory(info, FAKE && runtime === "dsh" ? withoutModel : config);
      // For Codex and DSH an id here means `thread/start` or `session/new` has returned. Claude only reserves one.
      trace.events.push(adapter.nativeThreadId ? "adapter ready with a session id" : "adapter ready without a session id");
      await prepare[name]?.(info.cwd);
      const startRun = adapter.startRun.bind(adapter);
      adapter.startRun = input => { trace.events.push("run submitted"); return startRun(input); };
      return adapter;
    };
    openAdapter.creationModeCap = () => "full_access";
    openAdapter.permissionModeCap = () => "full_access";

    const named = model(runtime);
    const target: TaskTarget = {
      device: f.machine.device, name: "local", online: true, lastSeen: null, policy: "accept", taskOrchestrationV1: true,
      worktreeWorkspace: true, worktreeBaseExact: true, ...(runtime === "dsh" && { taskProfileChildren: true as const }),
      runtimes: [{ id: runtime, models: [named], loggedIn: true, limited: false,
        ...(runtime === "dsh" && { profiles: [PROFILE] }) }],
      projects: [{ id: f.project.id, name: f.project.id }], defaultModels: { [runtime]: named },
    };
    const { bosund, store } = await f.bosund({
      openAdapter, projects: new StaticProjectRegistry([{ id: f.project.id, path: repo }]),
      taskMcp: { cap: () => "full_access", targets: () => [target], admit: () => ({ state: "accepted", cap: "full_access" }) },
    });
    if (runtime === "dsh") {
      expect(await f.client.call({ op: "policy_set", source: "default", decision: "accept", maxMode: "approval_required",
        projects: "all", runtimes: "all", profiles: [PROFILE], ifRevision: 0 })).toMatchObject({ outcome: "accepted" });
    }

    const workspaces = (bosund as unknown as { workspaces: Workspaces }).workspaces;
    const verify = workspaces.verifyInitial.bind(workspaces);
    workspaces.verifyInitial = async (id, options) => {
      trace.events.push("final check");
      try {
        await verify(id, { ...options, ...(name === "concurrent switch" && { between: async after => {
          if (after !== "head") return;
          await fixtureGit(trace.cwd, "switch", "-q", "--detach", other);
          trace.events.push("switched during the check");
        } }) });
      } catch (error) {
        trace.events.push(`final check: ${(error as { code?: string }).code ?? "error"}`);
        throw error;
      }
      trace.events.push("final check passed");
    };

    const thread = await f.createThread("claude", { mode: "approval_required" });
    expect(await f.client.call({ op: "send", thread, text: "Coordinate the child", delivery: "new" }))
      .toMatchObject({ outcome: "accepted" });
    await until(() => (scripted.turns.get(thread)?.length ?? 0) === 1, 5_000, "parent turn");
    const call = scripted.turns.get(thread)![0]!.taskMcp!.call("spawn_task", { target: f.machine.device, project: f.project.id,
      runtime, text: TEXT, isolation: "worktree" }, 1, new AbortController().signal);
    const card = await f.client.waitFor(thread, record => record.kind === "approval_request" && record.status === "waiting",
      "spawn approval", 10_000);
    expect(await f.client.call({ op: "approve", thread, request: card.data.request, bind: card.data.bind,
      decision: "approve_once", scope: "once", ...(runtime === "dsh" && { profile: PROFILE }) }))
      .toMatchObject({ outcome: "accepted" });
    const { task } = decodeReply(await call) as { task: string };
    const running = await taskCard(f, thread, task, record => record.data.state === "running", "first attempt");
    const first = running.data.childThread as string;
    await until(() => (scripted.turns.get(first)?.length ?? 0) === 1, 5_000, "first child turn");
    scripted.turns.get(first)![0]!.finish({ status: "failed", failure: providerFailure });
    const failed = await taskCard(f, thread, task, record => record.data.state === "failed" && !!record.data.retry, "retry card");

    real = true;
    expect(await f.client.call(retryBody(failed))).toMatchObject({ outcome: "accepted" });
    const attempt = () => bosund.subtasks.journal.target(`${task}.a2`);
    const refused = prepare[name] !== undefined;
    await until(() => refused ? attempt()?.state === "not_started"
      : attempt()?.state === "done" || attempt()?.state === "failed" || attempt()?.state === "not_started" ||
        FAKE && attempt()?.state === "running", TURN_TIMEOUT, "retried attempt");

    const row = attempt()!;
    const worktree = JSON.parse(store.log.db.query<{ data: string }, [string]>("SELECT data FROM isolated_workspaces WHERE id = ?")
      .get(row.childThread!)!.data) as { path: string; baseCommit: string };
    const report = {
      runtime, case: name, events: trace.events, state: row.state, ...(row.outcome?.reason && { reason: row.outcome.reason }),
      handedOff: row.startHandoff === true, base: worktree.baseCommit,
      ...(!refused && { head: await fixtureGit(worktree.path, "rev-parse", "HEAD"), afterTurn: await written(worktree.path),
        ...(trace.atFirstMessage && { atFirstMessage: trace.atFirstMessage }) }),
    };
    console.log(JSON.stringify(report));
    return { ...report, base, other };
  } finally {
    await f.cleanup();
  }
}

/** What holds before the final check for each runtime: where its native session opens. */
function expectSessionPosition(runtime: Runtime, events: string[]): void {
  const check = events.indexOf("final check");
  expect(check).toBeGreaterThan(-1);
  const before = events.slice(0, check);
  if (runtime === "claude") {
    // The SDK query, and with it the process and the session, starts only with the run, after the handoff.
    expect(before).not.toContain("sdk process started");
  } else {
    // `thread/start` and `session/new` return while the adapter is prepared, so the check sees what they wrote.
    expect(before).toContain("adapter ready with a session id");
  }
}

describe("release gate for exact starts", () => {
  test.skipIf(RUNTIMES.length === 0)("the gate names at least one runtime", () => { expect(RUNTIMES.length).toBeGreaterThan(0); });

  for (const runtime of ["codex", "dsh", "claude"] as const) {
    describe.skipIf(!RUNTIMES.includes(runtime))(runtime, () => {
      test("the whole final check passes on its real preparation path, and the attempt starts at the base", async () => {
        const run = await gate(runtime, "pass");
        expectSessionPosition(runtime, run.events);
        expect(run.events).toContain("final check passed");
        expect(run.handedOff).toBe(true);
        expect(run.state).toBe(FAKE ? run.state : "done");
        expect(run.events.indexOf("run submitted")).toBeGreaterThan(run.events.indexOf("final check passed"));
        if (runtime === "claude") {
          expect(run.events.indexOf("sdk process started")).toBeGreaterThan(run.events.indexOf("final check passed"));
        }
      }, TURN_TIMEOUT + 60_000);

      for (const [name, reason] of [["another commit", "conflict"], ["registration rewritten", "conflict"],
        ["skip-worktree entry", "unavailable"]] as const) {
        test(`${name} ends the attempt not_started with ${reason}, with nothing submitted`, async () => {
          const run = await gate(runtime, name);
          expectSessionPosition(runtime, run.events);
          expect(run.events).toContain(`final check: ${reason}`);
          expect(run).toMatchObject({ state: "not_started", reason, handedOff: false });
          expect(run.events).not.toContain("run submitted");
          expect(run.events).not.toContain("sdk process started");
        }, 120_000);
      }

      // This records what the contract does not promise. If it changes, the contract text changes with it.
      test("the documented limit: a switch between two observations passes the check and starts from another commit",
        async () => {
          const run = await gate(runtime, "concurrent switch");
          expect(run.events).toContain("switched during the check");
          expect(run.events).toContain("final check passed");
          expect(run.handedOff).toBe(true);
          expect(run.head).toBe(run.other);
          expect(run.head).not.toBe(run.base);
        }, TURN_TIMEOUT + 60_000);
    });
  }
});
