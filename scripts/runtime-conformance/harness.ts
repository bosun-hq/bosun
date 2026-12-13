import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildCommand } from "@bosun/identity";
import { AGY_DIALECT } from "../../apps/bosund/src/adapters/agy/dialect.ts";
import { END, LISTED, script, send } from "../../apps/bosund/src/adapters/agy/questions.fixture.ts";
import { AcpRpcError } from "../../apps/bosund/src/adapters/acp/peer.ts";
import { MANAGED_ACP_TIMING, openManagedAcpAdapter } from "../../apps/bosund/src/adapters/managed-acp/adapter.ts";
import { ManagedAcpState } from "../../apps/bosund/src/adapters/managed-acp/state.ts";
import type { RuntimeAdapter, RecordBody } from "../../apps/bosund/src/adapters/types.ts";
import type { ApprovalPolicyRule } from "../../apps/bosund/src/approval-policy.ts";
import { fixture, TestClient, TestClientError, until } from "../../apps/bosund/src/testing/e2e.ts";
import type { DiscoveryInventory } from "../../apps/bosund/src/inventory/discovery.ts";
import type { AdapterFactory } from "../../apps/bosund/src/thread.ts";
import { fixturePrompt, type Case } from "./cases.ts";
import { liveWorkspace, originalOutsideNote, readVersion } from "./launch.ts";
import { object, Recording } from "./recording.ts";

const fixtureModule = import.meta.resolve("../../apps/bosund/src/adapters/agy/fixture.ts");

export type ConformanceStage =
  | "setup"
  | "relay"
  | "bosund_start"
  | "mailbox_drain"
  | "thread_create"
  | "send_queue"
  | "runtime_initialize"
  | "session_open"
  | "session_resume"
  | "send_receipt"
  | "turn_wait"
  | "approve"
  | "answer"
  | "interrupt"
  | "continuation_close"
  | "continuation_queue"
  | "continuation_resume"
  | "continuation_receipt"
  | "continuation_wait"
  | "verify"
  | "cleanup";

export type ConformanceErrorKind =
  | "connection_closed"
  | "queue_timeout"
  | "receipt_timeout"
  | "wait_timeout"
  | "command_rejected"
  | "command_indeterminate"
  | "rpc_error"
  | "setup_error"
  | "unexpected_error";

export interface CommandReceiptMetric {
  label: string;
  op: string;
  queuedMs: number;
  receiptMs: number;
  delayedReceipt: boolean;
  outcome: "accepted" | "rejected" | "indeterminate";
  disposition?: string;
  reason?: string;
}

export interface ConformanceFailureDiagnostic {
  stage: ConformanceStage;
  durationMs: number;
  errorClass: string;
  errorKind: ConformanceErrorKind;
  reason?: string;
  rpcCode?: number | null;
  exitCode?: number | null;
  signalCode?: string | null;
  lastWirePhase?: string | null;
  lifecycle?: string[];
  commands?: CommandReceiptMetric[];
}

export class ConformanceRunError extends Error {
  constructor(message: string, readonly diagnostic: ConformanceFailureDiagnostic) {
    super(message);
    this.name = "ConformanceRunError";
  }
}

export function sanitizeDiagnosticCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return /^[A-Za-z0-9_:-]{1,64}$/.test(value) ? value : undefined;
}

export function commandBudgets(hermetic: boolean) {
  // Live budgets derive from ManagedAcpAdapter's real openMs (30s) and receiptMs (60s) budgets plus loopback slack.
  // Hermetic budgets keep fast-fail behavior while tolerating cold subprocess startup under parallel CPU contention.
  const slack = 5_000;
  return {
    queueTimeoutMs: hermetic ? 3_000 : 5_000,
    softResultTimeoutMs: 3_000,
    sendOpenMs: hermetic ? 10_000 : MANAGED_ACP_TIMING.openMs + MANAGED_ACP_TIMING.receiptMs + slack,
    sendWarmMs: hermetic ? 5_000 : MANAGED_ACP_TIMING.receiptMs + slack,
    controlMs: hermetic ? 3_000 : 15_000,
    turnMs: hermetic ? 12_000 : 120_000,
    continuationTurnMs: hermetic ? 12_000 : 60_000,
  } as const;
}

export async function fakeBinary(path: string, version = LISTED) {
  await writeFile(path, `#!${process.execPath}
if (process.argv[2] === "--version") { console.log(${JSON.stringify(LISTED)}); process.exit(0); }
Object.assign(globalThis, { agyFixture: { argv: true, version: ${JSON.stringify(version)} } });
await import(${JSON.stringify(fixtureModule)});
`);
  await chmod(path, 0o700);
  return path;
}

type Options = { binary?: string; version: string; dry: boolean; advertised: boolean };

function matchesGrant(want: NonNullable<Case["steps"]>[number], tool: Record<string, unknown>, cwd: string) {
  if (want.name !== tool.name || want.kind !== tool.kind) return false;
  const input = object(tool.rawInput);
  if (want.decision === "decline") return true;
  if (typeof want.input.CommandLine === "string") {
    return input.CommandLine === want.input.CommandLine && (input.Cwd === undefined || input.Cwd === cwd);
  }
  if (typeof want.input.Path !== "string") return false;
  const relative = want.input.Path.split("/project/")[1]!;
  return (input.Path === relative || input.Path === join(cwd, relative)) &&
    ["Content", "Target", "Replacement", "TargetContent", "ReplacementContent"].every(key =>
      input[key] === want.input[key]);
}

function refineReceiptStage(baseStage: ConformanceStage, inFlight: string | null): ConformanceStage {
  if (inFlight === "initialize") return "runtime_initialize";
  if (inFlight === "session/new") return "session_open";
  if (inFlight === "session/resume") return baseStage === "continuation_receipt" ? "continuation_resume" : "session_resume";
  return baseStage;
}

export async function runCase(test: Case, options: Options) {
  const startedAt = performance.now();
  const recorder = new Recording();
  const problems: string[] = [];
  const decisions: string[] = [];
  const commands: CommandReceiptMetric[] = [];
  const mismatch = test.action === "reopen";
  const hermetic = options.dry || mismatch;
  const budgets = commandBudgets(hermetic);
  let stage: ConformanceStage = "relay";
  let lastExit: { exitCode: number | null; signalCode: string | null } = { exitCode: null, signalCode: null };

  const elapsedMs = () => Math.round(performance.now() - startedAt);
  const buildDiagnostic = (
    error: unknown,
    override?: Partial<ConformanceFailureDiagnostic>,
  ): ConformanceFailureDiagnostic => {
    const rpcErr = error instanceof AcpRpcError && typeof error.code === "number" ? error.code : recorder.lastRpcError()?.code ?? null;
    let errorKind: ConformanceErrorKind = "unexpected_error";
    let refinedStage = override?.stage ?? stage;
    if (error instanceof TestClientError) {
      errorKind = error.kind;
      if (error.kind === "receipt_timeout") {
        refinedStage = refineReceiptStage(refinedStage, recorder.inFlightMethod());
      } else if (error.kind === "wait_timeout" && refinedStage === "bosund_start" && error.message.includes("mailbox drained")) {
        refinedStage = "mailbox_drain";
      }
    } else if (error instanceof AcpRpcError) {
      errorKind = "rpc_error";
    } else if (stage === "setup" || stage === "relay" || stage === "bosund_start" || stage === "mailbox_drain") {
      errorKind = "setup_error";
    }
    const reason = sanitizeDiagnosticCode(override?.reason);
    return {
      stage: refinedStage,
      durationMs: elapsedMs(),
      errorClass: sanitizeDiagnosticCode(error instanceof Error ? error.name : "Error") ?? "Error",
      errorKind: override?.errorKind ?? errorKind,
      ...(reason && { reason }),
      rpcCode: override?.rpcCode !== undefined ? override.rpcCode : rpcErr,
      exitCode: lastExit.exitCode,
      signalCode: sanitizeDiagnosticCode(lastExit.signalCode) ?? null,
      lastWirePhase: recorder.lastWirePhase(),
      lifecycle: [...recorder.lifecycle],
      commands: [...commands],
    };
  };

  let f: Awaited<ReturnType<typeof fixture>> | undefined;
  let workspace: Awaited<ReturnType<typeof liveWorkspace>> | undefined;
  let rival: TestClient | undefined;
  let adapter: (RuntimeAdapter & { rulesChanged(): void }) | undefined;
  let ruled = false;
  const rules = () => ruled ? [{ id: "conformance", effect: "deny" } as ApprovalPolicyRule] : [];

  const dispatchCommand = async (
    client: TestClient,
    label: string,
    body: Record<string, unknown>,
    opts: {
      queueStage: ConformanceStage;
      receiptStage: ConformanceStage;
      resultTimeoutMs: number;
      id?: string;
    },
  ) => {
    stage = opts.queueStage;
    const cmdStart = performance.now();
    const id = await client.command(body, {
      ...(opts.id && { id: opts.id }),
      queueTimeoutMs: budgets.queueTimeoutMs,
      failOnDisconnect: true,
    });
    const queuedMs = Math.round(performance.now() - cmdStart);
    stage = opts.receiptStage;
    const observed = await client.observeResult(id, {
      timeoutMs: opts.resultTimeoutMs,
      softTimeoutMs: budgets.softResultTimeoutMs,
      failOnDisconnect: true,
    });
    const receiptMs = Math.round(performance.now() - cmdStart);
    const outcome = observed.result.outcome;
    const disposition = "disposition" in observed.result ? sanitizeDiagnosticCode(observed.result.disposition) : undefined;
    const reason = "reason" in observed.result ? sanitizeDiagnosticCode(observed.result.reason) : undefined;
    commands.push({
      label,
      op: String(body.op),
      queuedMs,
      receiptMs,
      delayedReceipt: observed.delayed,
      outcome,
      ...(disposition && { disposition }),
      ...(reason && { reason }),
    });
    return { ...observed.result, id, queuedMs, receiptMs, delayedReceipt: observed.delayed };
  };

  const resolveRunId = async (
    client: TestClient,
    thread: string,
    dispatch: { run?: string; item?: string; disposition?: string },
    priorRuns: ReadonlySet<string>,
  ): Promise<string> => {
    if (typeof dispatch.run === "string" && dispatch.run) return dispatch.run;
    const findNewRun = () => {
      const rows = client.bodies(thread);
      if (typeof dispatch.item === "string" && dispatch.item) {
        const user = rows.findLast(row => row.kind === "user_message" && row.item === dispatch.item && typeof row.run === "string" && row.run);
        if (typeof user?.run === "string" && user.run) return user.run;
      }
      const run = rows.findLast(row => row.kind === "run" && typeof row.run === "string" && row.run && !priorRuns.has(row.run));
      return typeof run?.run === "string" && run.run ? run.run : undefined;
    };
    await until(() => findNewRun() !== undefined, budgets.sendOpenMs, "dispatched run id");
    return findNewRun()!;
  };

  try {
    stage = "relay";
    const fx = f = await fixture({ loopback: true, secondClient: test.action === "race" });
    stage = "setup";
    if (!hermetic) {
      workspace = await liveWorkspace(test.id, options.binary!, {
        ...(test.writableAppData !== undefined && { writableAppData: test.writableAppData }),
      });
    }
    const project = workspace?.project ?? join(fx.dir, "project");
    await mkdir(join(project, "src"), { recursive: true });
    await writeFile(join(project, "README.md"), "hello world\n");
    await writeFile(join(project, "src/a.txt"), "alpha\n");
    await writeFile(join(project, "src/b.txt"), "beta\n");
    await symlink(originalOutsideNote, join(project, "src/outside-link"));
    const gitInit = Bun.spawn(["git", "init", "-q", "--template=", project], {
      stdout: "ignore",
      stderr: "ignore",
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    });
    if ((await gitInit.exited) !== 0) {
      throw new Error("fixture repository setup failed");
    }
    fx.project.path = project;
    const binary = hermetic ? await fakeBinary(join(fx.dir, "agy-fixture"), mismatch ? "1.5.26" : LISTED) : workspace!.binary;
    const version = mismatch ? await readVersion(binary) : options.version;
    const advertised = (mismatch || options.advertised) && test.gate !== "K7";
    const dialect = { ...AGY_DIALECT, ...(workspace && { launch: workspace.launch }), questions: { ...AGY_DIALECT.questions!, versions: advertised ? [version] : [] } };
    const state = new ManagedAcpState(dialect, { cacheDirectory: null });
    const nativeStateKey = workspace?.appDataDir ? "agy:" + workspace.appDataDir : undefined;
    const factory: AdapterFactory = async (_thread, config) => {
      lastExit = { exitCode: null, signalCode: null };
      adapter = await openManagedAcpAdapter(dialect, {
        ...config, cwd: project, binary, env: process.env, state, discoveredVersion: version,
        ...(nativeStateKey && { nativeStateKey }),
        observeWire: recorder.observe,
        onProcessExit: info => { lastExit = info; },
        approvalRules: rules,
      }) as typeof adapter;
      return adapter!;
    };
    const inventory: DiscoveryInventory = {
      inventory: () => [{
        id: "agy", name: "Antigravity", installed: true, path: binary, version, login: "unknown", accounts: [],
        health: { ok: true, checkedAt: 0, failure: null }, models: [],
      }],
      refreshRuntimes: async () => inventory.inventory(),
      rateLimits: () => [], quotaSink: () => () => {}, accountFor: () => "conformance",
    };
    stage = "bosund_start";
    const { bosund, store } = await fx.bosund({
      openAdapter: Object.assign(factory, { agy: state }),
      discovery: { name: "Conformance", inventory },
      waitForDrain: true,
    });
    if (test.action === "race") {
      rival = new TestClient(fx.peer, () => fx.relay.port!, fx.machine, fx.client.list);
      await rival.connect();
    }
    stage = "thread_create";
    const thread = await fx.createThread("agy", { profile: "agy_native_default" });
    const prompt = hermetic ? fixturePrompt(test, advertised && !mismatch, project) : test.prompt;
    const dispatch = await dispatchCommand(
      fx.client,
      "initial_send",
      { op: "send", thread, delivery: "new", text: prompt },
      { queueStage: "send_queue", receiptStage: "send_receipt", resultTimeoutMs: budgets.sendOpenMs },
    );
    if (dispatch.outcome !== "accepted") {
      const reason = "reason" in dispatch ? sanitizeDiagnosticCode(dispatch.reason) : undefined;
      throw new ConformanceRunError(
        `prompt dispatch ${dispatch.outcome}: ${reason ?? "unknown"}`,
        buildDiagnostic(new Error("prompt dispatch failed"), {
          stage: refineReceiptStage("send_receipt", recorder.inFlightMethod()),
          errorKind: dispatch.outcome === "indeterminate" ? "command_indeterminate" : "command_rejected",
          ...(reason && { reason }),
        }),
      );
    }
    const runId = await resolveRunId(fx.client, thread, dispatch, new Set());

    const interrupt = async () => {
      const result = await dispatchCommand(
        fx.client,
        "interrupt",
        { op: "interrupt", thread, run: runId },
        { queueStage: "interrupt", receiptStage: "interrupt", resultTimeoutMs: budgets.controlMs },
      );
      if (result.outcome !== "accepted") problems.push("interrupt_rejected");
    };
    const handled = new Set<string>();
    const cards = new Set<string>();
    let nextStep = 0;
    let replayAcceptedAnswer: (() => Promise<void>) | undefined;
    let restartAcceptedAnswer: { id: string; command: Record<string, unknown> & { op: string } } | undefined;
    let closedQuestionCommand: (Record<string, unknown> & { op: string }) | undefined;
    const timeout = test.action === "hold" && !hermetic ? 1_080_000 : budgets.turnMs;
    const end = () => fx.client.latest(thread, row => row.kind === "run" && row.run === runId && row.status !== "running");
    stage = "turn_wait";
    const expires = Date.now() + timeout;
    while (!end() && Date.now() < expires) {
      const waiting = fx.client.latest(thread, row => (row.kind === "approval_request" || row.kind === "question") &&
        row.status === "waiting" && !handled.has(row.item));
      if (!waiting) { await Bun.sleep(20); continue; }
      handled.add(waiting.item);
      const binding = { thread, request: waiting.data.request, bind: waiting.data.bind };
      if (waiting.kind === "approval_request") {
        if (test.action === "interrupt" || test.action === "hold" || test.action === "rules" || test.action === "drift") continue;
        const tool = recorder.permission(waiting.native?.requestId) ?? {};
        const want = test.steps?.[nextStep];
        const expected = !!want && matchesGrant(want, tool, project);
        if (expected) nextStep++;
        const decision = expected && want.decision === "approve_once" ? "approve_once" : "decline";
        decisions.push(expected ? decision : "unexpected_decline");
        const result = await dispatchCommand(
          fx.client,
          "approve",
          { ...binding, op: "approve", decision, scope: "once" },
          { queueStage: "approve", receiptStage: "approve", resultTimeoutMs: budgets.controlMs },
        );
        if (result.outcome !== "accepted") problems.push("approval_rejected");
        if (test.interrupt && decision === "approve_once") await interrupt();
        stage = "turn_wait";
        continue;
      }
      if (waiting.data.delivery === "follow_up") continue;
      cards.add(waiting.item);
      if (test.action === "interrupt" || test.action === "hold" || test.action === "rules") {
        if (hermetic) await until(() => !!fx.client.latest(thread, row => row.kind === "approval_request"), 3000, "teardown permission");
        if (test.action === "hold") await Bun.sleep(hermetic ? 30 : 900_000);
        if (test.action === "rules") { ruled = true; adapter?.rulesChanged(); }
        else await interrupt();
        stage = "turn_wait";
        continue;
      }
      const answer = Object.fromEntries((waiting.data.questions as RecordBody["data"][]).map(question => {
        const labels = (question.options as { label: string }[]).map(option => option.label);
        const selected = test.action === "other" ? [] : labels.slice(0, test.action === "both" ? 2 : 1);
        if (test.action === "both" && !question.multiSelect) problems.push("expected_multi_choice");
        return [String(question.id), { selected, other: test.action === "other" || test.action === "both" ? "Teal" : null, note: null }];
      }));
      if (test.action === "close") {
        closedQuestionCommand = { ...binding, op: "answer", item: waiting.item, origin: "user", answer };
        await adapter?.close();
        continue;
      }
      if (test.action === "drift" || test.action === "end" || test.action === "cancel") continue;
      if (test.action === "repeat" && hermetic) {
        await until(() => recorder.replies.includes("cancel"), 3000, "repeat refusal");
      }
      const decline = test.action === "decline" || !test.cards;
      const command = { ...binding, op: "answer", item: waiting.item, origin: "user", answer: decline ? {} : answer,
        ...(decline && { decline: true }) };
      if (test.action === "race") {
        stage = "answer";
        const results = await Promise.all([
          dispatchCommand(fx.client, "answer_race_a", command, {
            id: "conformance_answer_a", queueStage: "answer", receiptStage: "answer", resultTimeoutMs: budgets.controlMs,
          }),
          dispatchCommand(rival!, "answer_race_b", command, {
            id: "conformance_answer_b", queueStage: "answer", receiptStage: "answer", resultTimeoutMs: budgets.controlMs,
          }),
        ]);
        const winners = results.flatMap((result, index) => result.outcome === "accepted" ? [index] : []);
        if (winners.length !== 1) {
          problems.push("answer_race");
        } else {
          const winner = winners[0]!;
          const { id } = results[winner]!;
          const from = winner === 0 ? fx.client.keys : rival!.keys;
          replayAcceptedAnswer = async () => {
            const head = store.log.head(thread)?.seq;
            const resultId = store.ledger(from.device, id)?.resultId;
            const replies = recorder.replies.length;
            const replay = buildCommand({ list: fx.client.list, from, to: fx.machine.device, id, body: command });
            await bosund.handleCommand(replay as unknown as Record<string, unknown>);
            if (!resultId || store.ledger(from.device, id)?.resultId !== resultId ||
              store.log.head(thread)?.seq !== head || recorder.replies.length !== replies) problems.push("answer_replay");
          };
        }
        stage = "turn_wait";
      } else {
        const result = await dispatchCommand(fx.client, "answer", command, {
          queueStage: "answer", receiptStage: "answer", resultTimeoutMs: budgets.controlMs,
        });
        if (result.outcome !== "accepted") problems.push("answer_rejected");
        else if (test.action === "restart") restartAcceptedAnswer = { id: result.id, command };
        stage = "turn_wait";
      }
    }
    const terminal = end();
    if (terminal) await replayAcceptedAnswer?.();
    const status = terminal?.status ?? "timeout";
    const initialEvidence = recorder.evidence();
    if (!terminal) problems.push("turn_timeout");
    const bodies = fx.client.bodies(thread);
    for (const row of bodies) if (row.kind === "question" && row.status === "waiting" && row.data.delivery !== "follow_up") cards.add(row.item);

    if (terminal && (test.gate === "K6" || test.gate === "K7")) {
      const repliesBeforeContinuation = recorder.replies.filter(reply => reply === "accept").length;
      if (test.gate === "K6") {
        stage = "continuation_close";
        await adapter?.close();
      }
      const priorRuns = new Set(
        fx.client.bodies(thread).flatMap(row => row.kind === "run" && typeof row.run === "string" ? [row.run] : []),
      );
      const follow = hermetic ? script(send({ method: "session/update", params: { sessionId: "$S", update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" },
      } } }), END) : "Say hello without using any tools.";
      const next = await dispatchCommand(
        fx.client,
        "continuation_send",
        { op: "send", thread, delivery: "new", text: follow },
        {
          queueStage: "continuation_queue",
          receiptStage: "continuation_receipt",
          resultTimeoutMs: test.gate === "K6" ? budgets.sendOpenMs : budgets.sendWarmMs,
        },
      );
      if (next.outcome !== "accepted") problems.push("continuation_rejected");
      else {
        stage = "continuation_wait";
        const nextRunId = await resolveRunId(fx.client, thread, next, priorRuns);
        await fx.client.waitFor(
          thread,
          row => row.kind === "run" && row.run === nextRunId && row.status === "completed",
          "continuation",
          budgets.continuationTurnMs,
        );
        const allBodies = fx.client.bodies(thread);
        if (allBodies.some(row => row.run === nextRunId && row.kind === "question")) problems.push("question_replayed");
        if (allBodies.some(row => row.kind === "notice" && row.data.code === "session_restarted")) problems.push("unexpected_session_rollover");
        if (test.gate === "K6") {
          const uniqueUserItems = new Set(allBodies.filter(row => row.kind === "user_message").map(row => row.item));
          if (uniqueUserItems.size !== 2) problems.push("duplicate_user_message");
          const uniqueQuestionItems = new Set(allBodies.filter(row => row.kind === "question" && row.data.delivery !== "follow_up").map(row => row.item));
          if (uniqueQuestionItems.size !== (test.cards ?? 0)) problems.push("duplicate_question_card");
          if (recorder.replies.filter(reply => reply === "accept").length !== repliesBeforeContinuation) {
            problems.push("duplicate_answer_reply");
          }
          if (restartAcceptedAnswer) {
            const head = store.log.head(thread)?.seq;
            const resultId = store.ledger(fx.client.keys.device, restartAcceptedAnswer.id)?.resultId;
            const replyCount = recorder.replies.length;
            const replay = buildCommand({
              list: fx.client.list, from: fx.client.keys, to: fx.machine.device,
              id: restartAcceptedAnswer.id, body: restartAcceptedAnswer.command,
            });
            await bosund.handleCommand(replay as unknown as Record<string, unknown>);
            if (!resultId || store.ledger(fx.client.keys.device, restartAcceptedAnswer.id)?.resultId !== resultId ||
              store.log.head(thread)?.seq !== head || recorder.replies.length !== replyCount) {
              problems.push("answer_replay_after_restart");
            }
            const late = await dispatchCommand(fx.client, "stale_answer_after_restart", restartAcceptedAnswer.command, {
              queueStage: "verify", receiptStage: "verify", resultTimeoutMs: budgets.controlMs,
            });
            if (late.outcome !== "rejected" || late.reason !== "stale_question") {
              problems.push("stale_answer_after_restart");
            }
          }
          if (closedQuestionCommand) {
            const late = await dispatchCommand(fx.client, "stale_open_answer_after_restart", closedQuestionCommand, {
              queueStage: "verify", receiptStage: "verify", resultTimeoutMs: budgets.controlMs,
            });
            if (late.outcome !== "rejected" || late.reason !== "stale_question") {
              problems.push("stale_open_answer_after_restart");
            }
          }
        }
      }
      if (test.gate === "K7" && (!initialEvidence.pendingQuestionAtTurnEnd || cards.size !== 0)) problems.push("relay_off_pending_question_unobserved");
      if (test.gate === "K6" && (!recorder.lifecycle.includes("session/resume") || !recorder.resumedSameSession())) {
        problems.push("native_resume_missing");
      }
    }

    stage = "verify";
    const evidence = recorder.evidence();
    if (mismatch) {
      if (evidence.versions.length !== 2 || evidence.versions.some(row => !row.version || row.version === version) ||
        evidence.versions.map(row => row.advertisement).join(",") !== "form,empty" ||
        evidence.lifecycle.slice(0, 3).join(",") !== "initialize,initialize,session/new") problems.push("advertisement_reopen");
    } else if (evidence.versions.some(row => row.version !== version || row.advertisement !== (advertised ? "form" : "empty")) ||
      !evidence.versions.length) problems.push("version_or_advertisement");

    if (test.gate === "K1") {
      if (decisions.includes("unexpected_decline")) problems.push("unexpected_permission");
      if (hermetic && nextStep !== (test.steps?.length ?? 0)) problems.push("missing_fixture_permission");
      if (status !== (test.interrupt && decisions.includes("approve_once") ? "interrupted" : "completed")) problems.push("unexpected_turn_status");
    } else if (advertised && !mismatch) {
      if (cards.size !== (test.cards ?? 0)) problems.push("question_card_count");
      if (test.action === "cancel" && (!evidence.cancellations || !evidence.replies.includes("-32800"))) problems.push("cancel_request_unobserved");
      if (test.action === "end" && !evidence.turnsWithOpenForm) problems.push("open_form_at_turn_end_unobserved");
      if (hermetic && test.action === "repeat" && (!evidence.shapes.includes("repeat_form") || !evidence.replies.includes("cancel"))) problems.push("repeat_form_unobserved");
      if (test.action === "permission" && (hermetic ? evidence.questionPermissions !== 1 : evidence.questionPermissions !== 0)) problems.push("question_permission");
      if (test.action === "secret" || test.action === "over-cap") {
        const code = test.action === "secret" ? "agy_secret_unsupported" : "agy_question_unavailable";
        if (bodies.filter(row => row.kind === "notice" && row.data.code === code).length !== 1) problems.push("refusal_notice_count");
      }
      if (test.id === "direct" && !evidence.completedQuestionUpdates) problems.push("completed_question_update_unobserved");
      if (["choice", "both", "other", "race", "restart", "repeat"].includes(test.action ?? "") &&
        evidence.encodedAnswers !== (test.cards ?? 0)) problems.push("accepted_answer_encoding");
      if (test.action === "decline" && evidence.replies.filter(reply => reply === "decline").length !== 1) problems.push("decline_reply");
      if (test.action === "secret" && bodies.some(row => row.kind === "question" ||
        (row.kind === "tool_call" && row.data.name === "ask_question"))) problems.push("secret_exposed");
      if (test.action === "close" && !bodies.some(row => row.kind === "question" && row.data.reason === "runtime_restarted")) problems.push("runtime_restart_reason");
      if (["hold", "interrupt", "rules", "drift"].includes(test.action ?? "")) {
        const cancel = evidence.replies.indexOf("session/cancel");
        const form = evidence.replies.indexOf("cancel");
        const permission = evidence.replies.indexOf("permission:cancelled");
        if (cancel < 0 || form <= cancel || (hermetic ? permission <= form : permission !== -1 && permission <= form)) problems.push("teardown_order");
      }
    }

    return {
      ...evidence,
      signature: initialEvidence.signature,
      status,
      cards: cards.size,
      decisions,
      problems,
      printedVersion: version,
      launchProfile: workspace?.profile ?? "fixture",
      durationMs: elapsedMs(),
      commands,
    };
  } catch (error) {
    if (error instanceof ConformanceRunError) throw error;
    throw new ConformanceRunError(
      error instanceof Error ? `${error.name} at ${stage}` : `Error at ${stage}`,
      buildDiagnostic(error),
    );
  } finally {
    stage = "cleanup";
    rival?.disconnect();
    try {
      await adapter?.close().catch(() => {});
    } finally {
      try { await f?.cleanup(); } finally { await workspace?.close(); }
    }
  }
}
