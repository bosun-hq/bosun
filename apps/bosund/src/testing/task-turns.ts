// Scripted runtime adapters whose turns stay open until a test finishes them, for task delegation flows.
import type { AdapterConfig, BosunMode, RunOutcome, RuntimeAdapter, StartRunInput } from "../adapters/types.ts";
import type { AdapterFactory } from "../thread.ts";

export interface Turn {
  thread: string;
  runtime: string;
  input: StartRunInput;
  taskMcp: AdapterConfig["taskMcp"];
  finish(outcome?: Partial<RunOutcome>): void;
}

export function scriptedTurns() {
  const turns = new Map<string, Turn[]>();
  let seq = 0;
  const openAdapter: AdapterFactory = async (info, config) => {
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
        active = input.run;
        config.sink.record({ kind: "user_message", item: input.message.item, run: input.run, ts: Date.now(), status: "completed",
          data: { text: input.message.text, origin: input.message.origin, from: input.message.from, delivery: input.delivery } });
        config.sink.record({ kind: "run", item: input.run, run: input.run, ts: Date.now(), status: "running", data: {} });
        const done = Promise.withResolvers<RunOutcome>();
        const turn: Turn = { thread: info.thread, runtime: info.runtime, input, taskMcp: config.taskMcp, finish(override) {
          const outcome: RunOutcome = { run: input.run, status: "completed", ...override };
          config.sink.record({ kind: "assistant_message", item: "asst_" + input.run, run: input.run, ts: Date.now(),
            status: "completed", data: { text: "finished " + input.message.text.split("\n", 1)[0] } });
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
  return { openAdapter, turns };
}

export const childFailure = { class: "provider_error", retryable: false, message: "synthetic child failure" } as const;

export function decodeTool(reply: { content: { text: string }[] }) {
  return JSON.parse(reply.content[0]!.text);
}
