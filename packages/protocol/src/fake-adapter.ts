// A scripted runtime for integration tests: emits record bodies like a real adapter would.
import type { RecordBody } from "./types.ts";

export interface FakeStep { after?: number; body: Omit<RecordBody, "ts"> }

export class FakeAdapter {
  private clock: number;
  constructor(private readonly steps: FakeStep[], start = 1_795_574_000_000) { this.clock = start; }

  /** Yields record bodies in order; `after` advances the fake clock (ms). */
  *run(): Generator<RecordBody> {
    for (const step of this.steps) {
      this.clock += step.after ?? 10;
      yield { ...step.body, ts: this.clock };
    }
  }

  /** A typical run: user message, streaming reply, a command needing approval, completion. */
  static simpleRun(thread: string, run = "run_1"): FakeAdapter {
    return new FakeAdapter([
      { body: { item: "itm_u1", kind: "user_message", run, status: "completed", data: { text: "hello", origin: "user", from: "dev_client", delivery: "new" } } },
      { body: { item: run, kind: "run", run, status: "running", data: { trigger: "user", thread } } },
      { body: { item: "itm_a1", kind: "assistant_message", run, status: "completed", data: { text: "Let me check." } } },
      { body: { item: "itm_ap1", kind: "approval_request", run, status: "waiting", data: { request: "apr_1", type: "command", action: { command: ["ls"], cwd: "~" }, choices: ["approve_once", "decline"], scope: ["once"], runtimeGen: "gen_1" } } },
      { after: 500, body: { item: "itm_ap1", kind: "approval_request", run, status: "completed", data: { request: "apr_1", resolution: { decision: "approve_once", by: "dev_client" } } } },
      { body: { item: "itm_c1", kind: "command", run, status: "completed", data: { command: ["ls"], cwd: "~", exitCode: 0, output: "a\nb", outputBytes: 3, outputTruncated: false } } },
      { body: { item: run, kind: "run", run, status: "completed", data: { trigger: "user" } } },
    ]);
  }
}
