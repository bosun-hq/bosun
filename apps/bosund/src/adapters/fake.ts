// A scripted `RuntimeAdapter` for daemon and end-to-end tests (no model, no CLI). It follows the shared
// adapter contract in ./types.ts: it writes the delivered `user_message`, `run` start/end, streams text as
// frames, and binds approvals and questions to its `runtimeGen`. What a run does depends on the first
// word of the message:
// - `approve <argv…>`: asks for a command approval, then runs it (or not) and completes;
// - `ask`: asks a question and completes once answered;
// - `hold`: stays running until interrupted; a steer `finish` completes it, other steers are echoed;
// - `lost`: like Codex losing the connection mid-handoff (#90): `ok: true`, no delivered `user_message`, the
//   run fails, delivery is unknown;
// - `die`: the runtime establishes its session, then its process dies: the run fails and the adapter closes;
// - `stream N MS`: replies with N numbers, one every MS milliseconds;
// - `big N`: replies with N two-byte characters;
// - anything else: streams `echo: <text>` and completes.
// Messages batched into one start are all delivered to that run; the first one decides what it does.
// A forced interrupt kills the "process" too (the adapter closes).
import type { RecordBody } from "@bosun/protocol";
import { computeBind, computeQuestionBind, sameBind } from "./bind.ts";
import {
  type AdapterConfig, type CommandResult, type InterruptInput, type RunOutcome, type RuntimeAdapter,
  type StartRunInput, type StartRunResult, type SteerInput, type UserInput, type VerifiedAnswer,
  type VerifiedApproval, cancelPreviousPending, defaultNewId, deliveryRequired, transportGate,
} from "./types.ts";

interface Run {
  id: string;
  trigger: StartRunInput["trigger"];
  startedAt: number;
  hold: boolean;
  ending: boolean;
  finished: boolean;
  resolve: (o: RunOutcome) => void;
}

interface Pending {
  kind: "approval" | "question";
  item: string;
  run: Run;
  body: RecordBody;
  argv?: string[];
}

const QUESTIONS = [{ id: "q1", question: "Which environment?", options: ["staging", "prod"], multiSelect: false }];

export class FakeRuntimeAdapter implements RuntimeAdapter {
  readonly runtime = "claude" as const;
  readonly steerSemantics = "truncate_reply" as const;
  readonly batchInput = true;
  readonly runtimeGen: string;
  nativeThreadId: string | null;
  /** The native session this adapter was opened to resume, if any. */
  readonly resumedFrom: string | null;
  /** Every message the "runtime" received, in order (tests check what was dispatched). */
  readonly delivered: UserInput[] = [];
  /** Item ids of every `startRun` call, delivered or not. */
  readonly starts: string[] = [];
  /** When each part of a `stream` reply was written, by `performance.now()`. */
  readonly streamed: number[] = [];
  closed = false;

  private run: Run | null = null;
  private readonly pending = new Map<string, Pending>();
  private readonly now: () => number;
  private readonly newId: (prefix: string) => string;

  constructor(private readonly config: AdapterConfig) {
    this.runtimeGen = config.runtimeGen;
    this.nativeThreadId = config.resume ?? null;
    this.resumedFrom = config.resume ?? null;
    this.now = config.now ?? Date.now;
    this.newId = config.newId ?? defaultNewId;
  }

  static async open(config: AdapterConfig): Promise<FakeRuntimeAdapter> {
    cancelPreviousPending(config.previousPending, config.runtimeGen, config.sink, config.now ?? Date.now);
    return new FakeRuntimeAdapter(config);
  }

  get activeRunId(): string | null {
    return this.run && !this.run.finished ? this.run.id : null;
  }

  async startRun(input: StartRunInput): Promise<StartRunResult> {
    if (this.closed) return { ok: false, code: "closed" };
    if (this.activeRunId) return { ok: false, code: "busy" };
    // The "runtime" is this process.
    const gate = transportGate(input, process.pid);
    if (gate) return { ok: false, code: gate, ...(deliveryRequired(input) && { delivery: "refused" as const }) };
    this.starts.push(input.message.item);
    let resolve!: (o: RunOutcome) => void;
    const done = new Promise<RunOutcome>((r) => (resolve = r));
    const text = input.message.text.trim();
    if (text.startsWith("lost")) {
      const at = this.now();
      const lost: Run = { id: input.run, trigger: input.trigger, startedAt: at, hold: false, ending: true, finished: false, resolve };
      this.finish(lost, "failed");
      return { ok: true, done, ...(deliveryRequired(input) && { delivery: "unknown" as const }) };
    }
    const run: Run = { id: input.run, trigger: input.trigger, startedAt: this.now(), hold: text.startsWith("hold"), ending: false, finished: false, resolve };
    this.run = run;
    if (!this.nativeThreadId) {
      this.nativeThreadId = `fake_session_${this.config.thread}`;
      this.config.sink.nativeThread?.(this.nativeThreadId);
    }
    for (const message of [input.message, ...input.batch ?? []]) {
      this.deliver(run, message, input.delivery);
      if (input.batch?.length) this.config.sink.nativeMessageAccepted?.(run.id, message.item);
    }
    this.put(run, run.id, "run", "running", { trigger: run.trigger, startedAt: run.startedAt, steerSemantics: this.steerSemantics });
    setTimeout(() => this.act(run, text), 1);
    return { ok: true, done, ...(deliveryRequired(input) && { delivery: "accepted" as const }) };
  }

  private act(run: Run, text: string): void {
    if (run.finished) return;
    if (text.startsWith("die")) {
      this.closed = true; // the runtime process is gone for good
      this.finish(run, "failed");
      return;
    }
    if (text.startsWith("approve")) {
      const argv = text.split(/\s+/).slice(1);
      const request = this.newId("apr");
      const item = this.newId("itm");
      const action = { command: argv, cwd: this.config.cwd, env: {}, network: false, policyAmendment: null };
      const native = { provider: "fake", requestId: request };
      const data = {
        request, type: "command", command: argv, cwd: this.config.cwd, reason: "Run the command",
        choices: ["approve_once", "decline"], action, scope: ["once"], runtimeGen: this.runtimeGen,
        bind: computeBind({ request, type: "command", action, choices: ["approve_once", "decline"], scope: ["once"], native, runtimeGen: this.runtimeGen }),
        native,
      };
      const body = this.put(run, item, "approval_request", "waiting", data);
      this.pending.set(request, { kind: "approval", item, run, body, argv });
      return;
    }
    if (text.startsWith("ask")) {
      const request = this.newId("qst");
      const item = this.newId("itm");
      const data = { request, questions: QUESTIONS, answer: null, runtimeGen: this.runtimeGen, bind: computeQuestionBind({ request, questions: QUESTIONS, runtimeGen: this.runtimeGen }) };
      const body = this.put(run, item, "question", "waiting", data);
      this.pending.set(request, { kind: "question", item, run, body });
      return;
    }
    if (run.hold) return;
    if (text.startsWith("big ")) {
      // A multibyte reply of N characters (2 UTF-8 bytes each), for the envelope budget.
      this.reply(run, "é".repeat(Number.parseInt(text.slice(4), 10)));
      this.finish(run, "completed");
      return;
    }
    if (text.startsWith("stream ")) {
      void this.stream(run, ...text.split(" ").slice(1).map(Number) as [number, number]);
      return;
    }
    this.reply(run, `echo: ${text}`);
    this.finish(run, "completed");
  }

  private async stream(run: Run, count: number, everyMs: number): Promise<void> {
    const item = this.newId("itm");
    let text = "";
    for (let idx = 0; idx < count && !run.finished; idx++) {
      const word = `${idx} `;
      text += word;
      this.config.sink.frame({ kind: "delta", item, part: "text", idx, text: word });
      this.streamed.push(performance.now());
      await Bun.sleep(everyMs);
    }
    if (run.finished) return;
    this.put(run, item, "assistant_message", "completed", { text, phase: "final" });
    this.finish(run, "completed");
  }

  async steer(input: SteerInput): Promise<CommandResult> {
    const run = this.run;
    if (!run || run.finished || run.ending || run.id !== input.expectedRun) return { ok: false, code: "stale_run" };
    this.deliver(run, input.message, "steer");
    const text = input.message.text.trim();
    setTimeout(() => {
      if (run.finished) return;
      if (text === "finish") {
        this.reply(run, "finished");
        this.finish(run, "completed");
      } else {
        this.reply(run, `steered: ${text}`);
      }
    }, 1);
    return { ok: true };
  }

  async interrupt(input: InterruptInput): Promise<CommandResult> {
    const run = this.run;
    if (!run || run.finished || run.id !== input.run) return { ok: false, code: "stale_run" };
    if (!run.ending) {
      run.ending = true;
      this.put(run, this.newId("ntc"), "notice", "completed", { level: "info", code: "interrupt_requested", text: "Interrupt requested" });
    }
    if (input.force) {
      this.closed = true; // force-stop kills the runtime process
      this.finish(run, "interrupted");
      return { ok: true };
    }
    setTimeout(() => this.finish(run, "interrupted"), 1);
    return { ok: true };
  }

  async resolveApproval(input: VerifiedApproval): Promise<CommandResult> {
    const p = this.pending.get(input.request);
    if (!p || p.kind !== "approval") return { ok: false, code: "unknown_request" };
    const d = p.body.data;
    const expected = computeBind({
      request: input.request, type: "command", action: d.action, choices: d.choices as string[], scope: d.scope as string[], native: d.native, runtimeGen: this.runtimeGen,
    });
    if (!sameBind(expected, input.bind)) return { ok: false, code: "bind_mismatch" };
    if (input.decision !== "approve_once" && input.decision !== "decline") return { ok: false, code: "choice_not_offered" };
    if (input.scope !== "once") return { ok: false, code: "scope_not_offered" };
    this.pending.delete(input.request);
    const approved = input.decision === "approve_once";
    this.put(p.run, p.item, "approval_request", approved ? "completed" : "declined", { ...d, resolution: { decision: input.decision, by: input.by, at: this.now() } });
    const run = p.run;
    setTimeout(() => {
      if (run.finished) return;
      if (approved) {
        this.put(run, this.newId("itm"), "command", "completed", { command: p.argv ?? [], cwd: this.config.cwd, source: "agent", exitCode: 0, output: "ok", outputBytes: 2, outputTruncated: false });
        this.reply(run, "done");
      } else {
        this.reply(run, "skipped");
      }
      this.finish(run, "completed");
    }, 1);
    return { ok: true };
  }

  async answer(input: VerifiedAnswer): Promise<CommandResult> {
    const p = this.pending.get(input.request);
    if (!p || p.kind !== "question" || p.item !== input.item) return { ok: false, code: "stale_question" };
    const expected = computeQuestionBind({ request: input.request, questions: QUESTIONS, runtimeGen: this.runtimeGen });
    if (!sameBind(expected, input.bind)) return { ok: false, code: "stale_question" };
    this.pending.delete(input.request);
    this.put(p.run, p.item, "question", "completed", { ...p.body.data, answer: input.answer, resolution: { by: input.by, at: this.now() } });
    const run = p.run;
    setTimeout(() => {
      this.reply(run, "thanks");
      this.finish(run, "completed");
    }, 1);
    return { ok: true };
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const [request, p] of this.pending) {
      this.pending.delete(request);
      this.put(p.run, p.item, p.body.kind, "cancelled", { ...p.body.data, reason: "runtime_restarted" });
    }
    if (this.run && !this.run.finished) this.finish(this.run, "cancelled");
  }

  // ── helpers ────────────────────────────────────────────────────────────────

  private deliver(run: Run, m: UserInput, delivery: "new" | "queue" | "steer"): void {
    this.delivered.push(m);
    this.put(run, m.item, "user_message", "completed", {
      text: m.text, origin: m.origin, from: m.from, delivery,
      ...(m.attachments?.length ? { attachments: m.attachments } : {}),
      ...(m.refs?.length ? { refs: m.refs } : {}),
      ...(m.via ? { via: m.via } : {}),
    });
  }

  private reply(run: Run, text: string): void {
    const item = this.newId("itm");
    const half = Math.ceil(text.length / 2);
    this.config.sink.frame({ kind: "delta", item, part: "text", idx: 0, text: text.slice(0, half) });
    this.config.sink.frame({ kind: "delta", item, part: "text", idx: 1, text: text.slice(half) });
    this.put(run, item, "assistant_message", "completed", { text, phase: "final" });
  }

  private finish(run: Run, status: RunOutcome["status"]): void {
    if (run.finished) return;
    for (const [request, p] of this.pending) {
      if (p.run !== run) continue;
      this.pending.delete(request);
      this.put(run, p.item, p.body.kind, "cancelled", { ...p.body.data, reason: "run_ended" });
    }
    run.finished = true;
    this.put(run, run.id, "run", status, { trigger: run.trigger, startedAt: run.startedAt, endedAt: this.now(), steerSemantics: this.steerSemantics });
    run.resolve({ run: run.id, status });
  }

  private put(run: Run, item: string, kind: RecordBody["kind"], status: RecordBody["status"], data: Record<string, unknown>): RecordBody {
    const body: RecordBody = { item, kind, run: run.id, ts: this.now(), status, data };
    this.config.sink.record(body);
    return body;
  }
}
