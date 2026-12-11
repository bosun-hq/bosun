// A parent thread whose subtasks run in their own worktrees of a real repository, with adapters the test drives turn by
// turn. The parent and its children run on one machine.
import { join } from "node:path";
import { parseAnyRetryAction, retryActionDigest, type RecordBody } from "@bosun/protocol";
import type { AdapterConfig, BosunMode, RunOutcome, RuntimeAdapter, StartRunInput } from "../adapters/types.ts";
import { runArgv } from "../exec.ts";
import { StaticProjectRegistry } from "../projects.ts";
import { makeRepo } from "../projects/testkit.ts";
import type { TaskTarget } from "../subtasks/tools.ts";
import type { AdapterFactory } from "../thread.ts";
import { until, type Fixture } from "./e2e.ts";

export interface Turn {
  thread: string;
  input: StartRunInput;
  taskMcp: AdapterConfig["taskMcp"];
  finish(outcome?: Partial<RunOutcome>): void;
}

/** Adapters whose turns stay open until the test finishes them. `refuse` answers a child's start with that failure. */
export function scriptedAdapters() {
  const turns = new Map<string, Turn[]>();
  const hooks = {
    /** Runs while a thread's runtime session is prepared, before its adapter is returned. */
    preparing: async (_thread: string, _cwd: string): Promise<void> => {},
    /** Runs when a run is submitted, after the start handoff. */
    starting: async (_thread: string): Promise<void> => {},
    refuse: undefined as ((thread: string) => "provider_error" | "transport_error" | "throw" | undefined) | undefined,
  };
  let seq = 0;
  const openAdapter: AdapterFactory = async (info, config) => {
    await hooks.preparing(info.thread, info.cwd);
    const native = `native_${++seq}_${info.thread}`;
    config.sink.nativeThread?.(native);
    let active: string | null = null;
    let closed = false;
    return {
      runtime: info.runtime as RuntimeAdapter["runtime"],
      runtimeGen: config.runtimeGen,
      nativeThreadId: native,
      steerSemantics: "same_turn",
      route: { provider: info.runtime, model: info.model ?? "test/model", mode: info.mode as BosunMode },
      get activeRunId() { return active; },
      get isClosed() { return closed; },
      async startRun(input: StartRunInput) {
        await hooks.starting(info.thread);
        const refusal = hooks.refuse?.(info.thread);
        if (refusal === "throw") throw new Error("synthetic submission failure");
        if (refusal) {
          return { ok: false, code: "runtime_unavailable", failure: { class: refusal, retryable: false, message: "synthetic refusal" } };
        }
        active = input.run;
        config.sink.record({ kind: "user_message", item: input.message.item, run: input.run, ts: Date.now(), status: "completed",
          data: { text: input.message.text, origin: input.message.origin, from: input.message.from, delivery: input.delivery } });
        config.sink.record({ kind: "run", item: input.run, run: input.run, ts: Date.now(), status: "running", data: {} });
        const done = Promise.withResolvers<RunOutcome>();
        const turn: Turn = { thread: info.thread, input, taskMcp: config.taskMcp, finish(override) {
          const outcome: RunOutcome = { run: input.run, status: "completed", ...override };
          config.sink.record({ kind: "assistant_message", item: "asst_" + input.run, run: input.run, ts: Date.now(),
            status: "completed", data: { text: "finished " + input.run } });
          config.sink.record({ kind: "run", item: input.run, run: input.run, ts: Date.now(), status: outcome.status, data: {} });
          config.taskMcp?.turnEnded?.(input.run);
          active = null;
          done.resolve(outcome);
        } };
        turns.set(info.thread, [...turns.get(info.thread) ?? [], turn]);
        return { ok: true, done: done.promise };
      },
      async close() { closed = true; active = null; },
      async steer() { return { ok: false, code: "stale_run" }; },
      async interrupt() { return { ok: false, code: "stale_run" }; },
      async resolveApproval() { return { ok: false, code: "unknown_request" }; },
      async answer() { return { ok: false, code: "stale_question" }; },
    };
  };
  openAdapter.creationModeCap = () => "full_access";
  openAdapter.permissionModeCap = () => "full_access";
  return { openAdapter, turns, hooks };
}

export type ScriptedAdapters = ReturnType<typeof scriptedAdapters>;

export async function fixtureGit(cwd: string, ...args: string[]): Promise<string> {
  const result = await runArgv([
    "git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", ...args,
  ], { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
  if (result.exitCode !== 0) throw new Error(`fixture git ${args[0]}: ${result.stderr}`);
  return result.stdout.trim();
}

/** A repository with one tracked file, `build/` ignored. Returns its commit. */
export async function fixtureRepo(dir: string, format: "sha1" | "sha256" = "sha1"): Promise<string> {
  if (format === "sha1") await makeRepo(dir, null);
  else await fixtureGit(join(dir, ".."), "init", "-q", "-b", "main", "--object-format=sha256", dir);
  await Bun.write(join(dir, "tracked.txt"), "base");
  await Bun.write(join(dir, "docs/guide.txt"), "guide");
  await Bun.write(join(dir, ".gitignore"), "build/\n");
  await fixtureGit(dir, "add", "--", "tracked.txt", "docs/guide.txt", ".gitignore");
  await fixtureGit(dir, "commit", "-qm", "Base");
  return fixtureGit(dir, "rev-parse", "HEAD");
}

export const decodeReply = (reply: { content: { text: string }[] }) => JSON.parse(reply.content[0]!.text);

export async function worktreeTasks(f: Fixture, adapters: ScriptedAdapters, opts: {
  mode?: string; format?: "sha1" | "sha256"; target?: Partial<TaskTarget>; maxActiveChildren?: number;
  /** The daemon's clock, for tests that let a deadline pass. */
  clock?: { skew: number };
} = {}) {
  const repo = join(f.dir, "repo");
  const commit = await fixtureRepo(repo, opts.format);
  const projects = new StaticProjectRegistry([{ id: f.project.id, path: repo }]);
  const target: TaskTarget = {
    device: f.machine.device, name: "local", online: true, lastSeen: null, policy: "accept", taskOrchestrationV1: true,
    worktreeWorkspace: true, worktreeBaseExact: true,
    runtimes: [{ id: "claude", models: ["test/model", "other/model"], loggedIn: true, limited: false }],
    projects: [{ id: f.project.id, name: f.project.id }], defaultModels: { claude: "test/model" }, ...opts.target,
  };
  const start = () => f.bosund({
    openAdapter: adapters.openAdapter, projects,
    taskMcp: { cap: () => "full_access", admit: () => ({ state: "accepted", cap: "full_access" }), targets: () => [target] },
    ...(opts.maxActiveChildren !== undefined && { taskOrchestration: { maxActiveChildren: opts.maxActiveChildren } }),
    ...(opts.clock && { now: () => Date.now() + opts.clock!.skew }),
  });
  const daemon = await start();
  const thread = await f.createThread("claude", { mode: opts.mode ?? "full_access" });
  const sent = await f.client.call({ op: "send", thread, text: "Coordinate the child", delivery: "new" });
  if (sent.outcome !== "accepted") throw new Error(`send ${sent.outcome}`);
  await until(() => (adapters.turns.get(thread)?.length ?? 0) === 1, 3_000, "parent turn");
  const parentTurn = adapters.turns.get(thread)![0]!;
  return { ...daemon, start, thread, parentTurn, target, repo, commit };
}

export async function spawnWorktreeChild(f: Fixture, turn: Turn, input: Record<string, unknown> = { isolation: "worktree" },
  call = 1): Promise<{ task: string; attempt: string }> {
  const spawned = decodeReply(await turn.taskMcp!.call("spawn_task", { target: f.machine.device, project: f.project.id,
    runtime: "claude", text: "Run the synthetic child task", ...input }, call, new AbortController().signal));
  if (spawned.error !== undefined) throw new Error(`spawn_task: ${JSON.stringify(spawned.error)}`);
  return spawned;
}

export const taskCard = (f: Fixture, thread: string, task: string, pred: (card: RecordBody) => boolean, what: string) =>
  f.client.waitFor(thread, record => record.kind === "task" && record.item === task && pred(record), what, 5_000);

/** The command a client signs for the card's published offer, of either action version. */
export function retryBody(card: RecordBody) {
  const retry = card.data.retry as { mode: string; action: unknown };
  const action = parseAnyRetryAction(retry.action);
  return { op: "task_retry", thread: action.thread, task: action.task, attempt: action.from,
    action: retryActionDigest(action), mode: retry.mode, origin: "user" };
}

/** The single turn of the child that `card` names, once it started. */
export async function childTurn(adapters: ScriptedAdapters, card: RecordBody): Promise<Turn> {
  const child = card.data.childThread as string;
  await until(() => (adapters.turns.get(child)?.length ?? 0) === 1, 5_000, "child turn");
  return adapters.turns.get(child)![0]!;
}

export const providerFailure = { class: "provider_error", retryable: false, message: "synthetic child failure" } as const;
