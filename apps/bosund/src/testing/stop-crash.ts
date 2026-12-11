// The limit owner of one paused subtask child over a real state.db, for the crash matrix of the stop proof (protocol
// §5.7). Run as a script it drives the owner to a named boundary and kills itself there with SIGKILL. Test-only.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createDevice } from "@bosun/identity";
import { LIMIT_ITEM, parseLimitRecord } from "@bosun/protocol";
import type { QuotaProbe, RuntimeAdapter, StartRunResult } from "../adapters/types.ts";
import { SqliteEventLog } from "../eventlog.ts";
import type { IdentityProvider } from "../identity.ts";
import { pidNamespace, processKey, type ProofSystem } from "../process-proof.ts";
import { DaemonStore } from "../store.ts";
import { SubtaskJournal, type TargetAttempt } from "../subtasks/journal.ts";
import { ThreadLimit, type LimitRuntimeState } from "../thread-limit.ts";
import { ThreadWriter } from "../writer.ts";

export const BOUNDARIES = ["cancelled", "reserved", "bound", "written", "settled", "completed"] as const;
export type Boundary = (typeof BOUNDARIES)[number];

export const CHILD = "thr_child_crash";
export const ID = { task: "tsk_crash", attempt: "tsk_crash.a1" };
export const COMMAND = { from: "dev_client", id: "cmd_continue" };
const ACCOUNT = "acct_fixture";
const route = { provider: "fixture", model: "test-model", mode: "read_only" } as const;

function die(): never {
  process.kill(process.pid, "SIGKILL");
  // The signal is delivered before anything else runs; this is never reached.
  throw new Error("unreachable");
}

const writtenFile = (dir: string) => join(dir, "written");

export interface Owner {
  store: DaemonStore;
  journal: SubtaskJournal;
  limit: ThreadLimit;
  boot: { id: string };
  /** Whether native history knows the written turn as finished. */
  history: { finished: boolean };
  starts: number;
  /** The cancel as the target records it: the obligation, then the held acknowledgement, in one transaction. */
  cancel(): void;
  resume(): Promise<unknown>;
  acks(): string[];
  close(): void;
}

export function openOwner(dir: string, at?: Boundary): Owner {
  const store = new DaemonStore(new SqliteEventLog(join(dir, "state.db")));
  const journal = new SubtaskJournal(store.log.db);
  const key = { id: "k1", key: new Uint8Array(32).fill(7) };
  const identity = { machine: createDevice("machine"), threadKey: () => key } as unknown as IdentityProvider;
  const fresh = !store.thread(CHILD);
  if (fresh) store.createThread({ thread: CHILD, runtime: "codex", project: null, cwd: dir, model: null, mode: "read_only" }, 1);
  const writer = new ThreadWriter(CHILD, store, identity, () => {});
  if (fresh) {
    writer.write({
      item: LIMIT_ITEM, kind: "limit", run: "run_paused", status: "waiting", ts: 1,
      data: { attempt: ID.attempt, pauseId: "pause_1", account: ACCOUNT, window: { kind: "five_hour" }, resetAt: null,
        autoResume: false, resumeAt: null, postponed: 0 },
    });
    store.setLimitRuntime(CHILD, { session: "native-session", route });
    journal.putTarget({ ...ID, parent: "dev_parent", childThread: CHILD, state: "paused", run: "run_paused" } as unknown as TargetAttempt);
  }
  const boot = { id: "boot-1" };
  const history = { finished: false };
  const proof: ProofSystem = {
    platform: process.platform, bootId: () => boot.id, pidNamespace: () => pidNamespace(), processKey: pid => processKey(pid),
  };
  const owner = { store, journal, boot, history, starts: 0 } as Owner;

  const adapter = {
    runtime: "codex", route, nativeThreadId: "native-session", activeRunId: null, runtimeGen: "gen", steerSemantics: "same_turn",
    activeAccount: async () => ACCOUNT,
    checkLimit: async (): Promise<QuotaProbe> => ({ account: ACCOUNT, quota: { state: "available" } }),
    startRun: async (input: Parameters<RuntimeAdapter["startRun"]>[0]): Promise<StartRunResult> => {
      owner.starts++;
      if (at === "reserved") die();
      if (!input.submission!.receiving({ pid: process.pid })) throw new Error("not bound");
      if (at === "bound") die();
      writeFileSync(writtenFile(dir), input.message.item);
      if (at === "written") die();
      return { ok: false, code: "runtime_error", delivery: "unknown",
        failure: { class: "transport_error", retryable: false, message: "handoff lost" } };
    },
    adoptContinue: async (input: Parameters<RuntimeAdapter["startRun"]>[0]) => {
      if (!history.finished || !existsSync(writtenFile(dir))) return null;
      const record = (status: "running" | "completed") => owner.limit.recordRun({
        kind: "run", item: input.run, run: input.run, status, ts: Date.now(),
        data: { trigger: input.trigger, resumes: input.resumes },
      }, route, status === "completed" ? true : undefined);
      record("running");
      record("completed");
      return { ok: true as const, done: Promise.resolve({ run: input.run, status: "completed" as const }) };
    },
    close: async () => {},
  } as unknown as RuntimeAdapter;

  owner.limit = new ThreadLimit({
    info: { thread: CHILD, runtime: "codex", project: null, cwd: dir, model: null, mode: "read_only", nativeThread: null, createdAt: 1 },
    store, writer, proof,
    clock: { now: Date.now, random: () => 0.5, setTimer: () => () => {} },
    canDispatch: () => true, attempt: () => ID.attempt,
    canResumeTask: () => journal.target(ID.attempt)?.state === "paused",
    open: async (_saved: LimitRuntimeState) => adapter,
    track: () => {}, log: () => {},
    stop: {
      dispatchOpen: attempt => !journal.stopRequested(attempt) && journal.target(attempt)?.state === "paused",
      requested: attempt => journal.stopRequested(attempt),
      complete: attempt => journal.finishStop(attempt),
      recovered: () => true, released: () => {},
      activeRun: () => null, interrupt: () => {}, halt: async () => {},
      finalize: () => {
        // Inside the completing transaction, after the rows settled in their own.
        if (at === "settled") die();
        return true;
      },
    },
  });

  owner.cancel = () => journal.atomic(() => {
    const row = journal.target(ID.attempt)!;
    if (row.state === "paused") {
      journal.emit({ kind: "cancel_limit", id: ID, childThread: CHILD, run: "run_paused", pauseId: "pause_1" });
      journal.putTarget({ ...row, state: "cancelled" });
    }
    journal.emit({ kind: "ack", to: "dev_parent", ack: { ...ID, state: "cancelled" } });
  });
  owner.resume = () => owner.limit.apply(
    { op: "limit_resume", thread: CHILD, run: "run_paused", pauseId: parseLimitRecord(store.item(CHILD, LIMIT_ITEM)).data.pauseId,
      enabled: true, origin: "user", now: true },
    {
      id: COMMAND.id, from: COMMAND.from, to: "dev_machine",
      persist: progress => store.recordProgress(COMMAND.from, COMMAND.id, "digest", CHILD, progress, Date.now()),
    });
  owner.acks = () => journal.acks().map(({ effect }) => effect.ack.state);
  owner.close = () => { owner.limit.close(); store.close(); };
  return owner;
}

if (import.meta.main) {
  const [dir, at] = process.argv.slice(2) as [string, Boundary];
  const owner = openOwner(dir, at);
  if (at === "cancelled") {
    owner.cancel();
    die();
  }
  await owner.resume().catch(() => {});
  if (at === "settled" || at === "completed") {
    owner.cancel();
    owner.boot.id = "boot-2";
    owner.limit.requestStop(ID.attempt);
    for (let i = 0; i < 200 && owner.journal.stopRequested(ID.attempt); i++) await Bun.sleep(5);
    if (at === "completed") die();
  }
  process.exit(3);
}
