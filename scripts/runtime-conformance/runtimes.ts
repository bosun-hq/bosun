// Hermetic (dry) and live conformance runner for the seven agent runtimes (cursor, opencode, grok, kiro, pi, muse, fx).
// Usage:
//   bun scripts/runtime-conformance/runtimes.ts --dry
//   bun scripts/runtime-conformance/runtimes.ts --runtime opencode --binary /opt/homebrew/bin/opencode [--model <id>]
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtimeAdapterFactory } from "../../apps/bosund/src/adapters/factory.ts";
import type { RecordBody, StartRunInput } from "../../apps/bosund/src/adapters/types.ts";
import { discoverRuntimes } from "../../apps/bosund/src/runtimes.ts";
import { closeManagedAcpStates, openManagedAcpStates } from "../../apps/bosund/src/runtimes/managed-acp-states.ts";
import { NEW_RUNTIME_IDS, writeFakeRuntimeClis, type NewRuntimeId } from "../../apps/bosund/src/testing/fake-runtimes.ts";

export interface ConformanceCaseResult {
  runtime: NewRuntimeId;
  dry: boolean;
  discovered: boolean;
  loginState: string;
  basicTurn: boolean;
  permissionCard: boolean;
  cancel: boolean;
  resume: boolean;
  pass: boolean;
  error?: string;
}

function input(run: string, text: string): StartRunInput {
  return {
    run,
    trigger: "user",
    delivery: "new",
    message: { item: `itm_${run}`, text, from: "dev_conformance", origin: "user" },
  };
}

async function waitRecord(records: readonly RecordBody[], from: number, pred: (r: RecordBody) => boolean, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const hit = records.slice(from).find(pred);
    if (hit) return hit;
    await Bun.sleep(20);
  }
  return undefined;
}

export async function runRuntimeConformance(options: {
  runtime: NewRuntimeId;
  dry: boolean;
  binary?: string;
  model?: string;
}): Promise<ConformanceCaseResult> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), `bosun-conf-${options.runtime}-`));
  const states = openManagedAcpStates({ cacheDirectory: null });
  const result: ConformanceCaseResult = {
    runtime: options.runtime, dry: options.dry, discovered: false, loginState: "unknown",
    basicTurn: false, permissionCard: false, cancel: false, resume: false, pass: false,
  };
  try {
    let env: Record<string, string | undefined>;
    let binary: string | undefined = options.binary;
    if (options.dry) {
      const binDir = join(root, "bin");
      const paths = writeFakeRuntimeClis(binDir, [options.runtime]);
      binary = paths[options.runtime];
      env = { PATH: binDir, HOME: join(root, "home"), TMPDIR: root, BOSUN_FAKE_STATE_DIR: join(root, "state") };
    } else {
      env = { ...process.env };
    }

    const discovered = await discoverRuntimes({
      only: options.runtime,
      env,
      ...(options.dry ? { extraDirs: [], extraCandidates: {} } : {}),
      timeoutMs: 10_000,
    });
    const row = discovered.find(entry => entry.id === options.runtime);
    result.discovered = !!row?.installed;
    result.loginState = row?.login.state ?? "unknown";
    if (!binary) binary = row?.path ?? undefined;
    if (!binary) throw new Error(`${options.runtime} binary not found`);

    const records: RecordBody[] = [];
    const factory = runtimeAdapterFactory({
      discover: async () => discovered,
      managedAcp: Object.fromEntries(Object.entries(states).map(([k, s]) => [k, { state: s, env, binary }])),
      opencode: { env, binary },
      pi: { env, binary, sessionDir: join(root, "pi-sessions") },
    });
    const open = (resume?: string) => factory(
      { thread: `thr_${options.runtime}`, runtime: options.runtime, mode: "approval_required", cwd: root, project: "prj_conf" } as never,
      {
        thread: `thr_${options.runtime}`,
        cwd: root,
        runtimeGen: "gen_conf",
        ...(options.model && { model: options.model }),
        ...(resume && { resume }),
        sink: { record: r => records.push(r), frame: () => {} },
      },
    );

    const adapter = await open();
    try {
      // 1. Basic turn
      const bStart = records.length;
      const b = await adapter.startRun(input("conf_basic", options.dry ? "Say hello" : "Reply with only the word PONG."));
      if (b.ok) {
        const outcome = await b.done;
        result.basicTurn = outcome.status === "completed" && records.slice(bStart).some(r => r.kind === "assistant_message");
      }

      // 2. Permission request approved once
      const pStart = records.length;
      const p = await adapter.startRun(input(
        "conf_perm",
        options.dry ? "TRIGGER_PERMISSION" : "Run the shell command `echo BOSUN_CONFORMANCE_OK` and tell me the output.",
      ));
      if (p.ok) {
        const card = await waitRecord(records, pStart, r => r.kind === "approval_request" && r.status === "waiting", options.dry ? 5_000 : 30_000);
        if (card) {
          const ack = await adapter.resolveApproval({
            request: String(card.data.request),
            decision: "approve_once",
            scope: "once",
            bind: String(card.data.bind),
            by: "dev_conformance",
          });
          const outcome = await p.done;
          result.permissionCard = ack.ok && outcome.status === "completed";
        } else {
          await p.done;
        }
      }

      // 3. Cancel
      const c = await adapter.startRun(input(
        "conf_cancel",
        options.dry ? "TRIGGER_CANCEL" : "Count slowly from 1 to 500, printing each number on its own line.",
      ));
      if (c.ok) {
        await adapter.interrupt({ run: "conf_cancel" });
        const outcome = await c.done;
        result.cancel = outcome.status === "interrupted" || outcome.status === "cancelled";
      }

      const sid = adapter.nativeThreadId;
      await adapter.close();

      // 4. Resume
      if (sid) {
        const resumed = await open(sid);
        try {
          const r = await resumed.startRun(input("conf_resume", options.dry ? "Follow up" : "Reply with only the word RESUMED."));
          if (r.ok) {
            const outcome = await r.done;
            result.resume = outcome.status === "completed" && resumed.nativeThreadId === sid;
          }
        } finally {
          await resumed.close();
        }
      }
    } finally {
      await adapter.close().catch(() => {});
    }

    result.pass = result.discovered && result.basicTurn && result.permissionCard && result.cancel && result.resume;
    return result;
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    return result;
  } finally {
    closeManagedAcpStates(states);
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const { parseArgs } = await import("node:util");
  const { values } = parseArgs({
    options: {
      dry: { type: "boolean", default: false },
      runtime: { type: "string" },
      binary: { type: "string" },
      model: { type: "string" },
    },
  });
  const targets = values.runtime ? [values.runtime as NewRuntimeId] : [...NEW_RUNTIME_IDS];
  const results = [];
  for (const runtime of targets) {
    const res = await runRuntimeConformance({
      runtime,
      dry: values.dry ?? false,
      ...(values.binary && { binary: values.binary }),
      ...(values.model && { model: values.model }),
    });
    results.push(res);
  }
  console.log(JSON.stringify(results, null, 2));
  if (results.some(r => !r.pass)) process.exitCode = 1;
}
