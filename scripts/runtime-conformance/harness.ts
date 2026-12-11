import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildCommand } from "@bosun/identity";
import { AGY_DIALECT } from "../../apps/bosund/src/adapters/agy/dialect.ts";
import { END, LISTED, script, send } from "../../apps/bosund/src/adapters/agy/questions.fixture.ts";
import { openManagedAcpAdapter } from "../../apps/bosund/src/adapters/managed-acp/adapter.ts";
import { ManagedAcpState } from "../../apps/bosund/src/adapters/managed-acp/state.ts";
import type { RuntimeAdapter, RecordBody } from "../../apps/bosund/src/adapters/types.ts";
import type { ApprovalPolicyRule } from "../../apps/bosund/src/approval-policy.ts";
import { fixture, TestClient, until } from "../../apps/bosund/src/testing/e2e.ts";
import type { DiscoveryInventory } from "../../apps/bosund/src/inventory/discovery.ts";
import type { AdapterFactory } from "../../apps/bosund/src/thread.ts";
import { fixturePrompt, type Case } from "./cases.ts";
import { liveWorkspace, originalOutsideNote, readVersion } from "./launch.ts";
import { object, Recording } from "./recording.ts";

const fixtureModule = import.meta.resolve("../../apps/bosund/src/adapters/agy/fixture.ts");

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

export async function runCase(test: Case, options: Options) {
  const recorder = new Recording();
  const problems: string[] = [];
  const decisions: string[] = [];
  const mismatch = test.action === "reopen";
  const hermetic = options.dry || mismatch;
  const f = await fixture({ loopback: true, secondClient: test.action === "race" });
  let workspace: Awaited<ReturnType<typeof liveWorkspace>> | undefined;
  let rival: TestClient | undefined;
  let adapter: (RuntimeAdapter & { rulesChanged(): void }) | undefined;
  let ruled = false;
  const rules = () => ruled ? [{ id: "conformance", effect: "deny" } as ApprovalPolicyRule] : [];

  try {
    if (!hermetic) workspace = await liveWorkspace(test.id, options.binary!);
    const project = workspace?.project ?? join(f.dir, "project");
    await mkdir(join(project, "src"), { recursive: true });
    await writeFile(join(project, "README.md"), "hello world\n");
    await writeFile(join(project, "src/a.txt"), "alpha\n");
    await writeFile(join(project, "src/b.txt"), "beta\n");
    await symlink(originalOutsideNote, join(project, "src/outside-link"));
    if ((await Bun.spawn(["git", "init", "-q", project], { stdout: "ignore", stderr: "ignore" }).exited) !== 0) {
      throw new Error("fixture repository setup failed");
    }
    f.project.path = project;
    const binary = hermetic ? await fakeBinary(join(f.dir, "agy-fixture"), mismatch ? "1.5.26" : LISTED) : workspace!.binary;
    const version = mismatch ? await readVersion(binary) : options.version;
    const advertised = (mismatch || options.advertised) && test.gate !== "K7";
    const dialect = { ...AGY_DIALECT, ...(workspace && { launch: workspace.launch }), questions: { ...AGY_DIALECT.questions!, versions: advertised ? [version] : [] } };
    const state = new ManagedAcpState(dialect, { cacheDirectory: null });
    const factory: AdapterFactory = async (_thread, config) => {
      adapter = await openManagedAcpAdapter(dialect, {
        ...config, cwd: project, binary, env: process.env, state, discoveredVersion: version,
        observeWire: recorder.observe, approvalRules: rules,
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
    const { bosund, store } = await f.bosund({ openAdapter: Object.assign(factory, { agy: state }), discovery: { name: "Conformance", inventory } });
    if (test.action === "race") {
      rival = new TestClient(f.peer, () => f.relay.port!, f.machine, f.client.list);
      await rival.connect();
    }
    const thread = await f.createThread("agy", { profile: "agy_native_default" });
    const prompt = hermetic ? fixturePrompt(test, advertised && !mismatch, project) : test.prompt;
    const dispatch = await f.client.call({ op: "send", thread, delivery: "new", text: prompt });
    if (dispatch.outcome !== "accepted") throw new Error("prompt dispatch rejected: " + dispatch.reason);

    const interrupt = async () => {
      const result = await f.client.call({ op: "interrupt", thread, run: dispatch.run });
      if (result.outcome !== "accepted") problems.push("interrupt_rejected");
    };
    const handled = new Set<string>();
    const cards = new Set<string>();
    let nextStep = 0;
    let replayAcceptedAnswer: (() => Promise<void>) | undefined;
    const timeout = test.action === "hold" && !hermetic ? 1_080_000 : hermetic ? 12_000 : 120_000;
    const end = () => f.client.latest(thread, row => row.kind === "run" && row.run === dispatch.run && row.status !== "running");
    const expires = Date.now() + timeout;
    while (!end() && Date.now() < expires) {
      const waiting = f.client.latest(thread, row => (row.kind === "approval_request" || row.kind === "question") &&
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
        const result = await f.client.call({ ...binding, op: "approve", decision, scope: "once" });
        if (result.outcome !== "accepted") problems.push("approval_rejected");
        if (test.interrupt && decision === "approve_once") await interrupt();
        continue;
      }
      if (waiting.data.delivery === "follow_up") continue;
      cards.add(waiting.item);
      if (test.action === "interrupt" || test.action === "hold" || test.action === "rules") {
        if (hermetic) await until(() => !!f.client.latest(thread, row => row.kind === "approval_request"), 3000, "teardown permission");
        if (test.action === "hold") await Bun.sleep(hermetic ? 30 : 900_000);
        if (test.action === "rules") { ruled = true; adapter?.rulesChanged(); }
        else await interrupt();
        continue;
      }
      if (test.action === "close") { await adapter?.close(); continue; }
      if (test.action === "drift" || test.action === "end" || test.action === "cancel") continue;
      if (test.action === "repeat" && hermetic) {
        await until(() => recorder.replies.includes("cancel"), 3000, "repeat refusal");
      }
      const answer = Object.fromEntries((waiting.data.questions as RecordBody["data"][]).map(question => {
        const labels = (question.options as { label: string }[]).map(option => option.label);
        const selected = test.action === "other" ? [] : labels.slice(0, test.action === "both" ? 2 : 1);
        if (test.action === "both" && !question.multiSelect) problems.push("expected_multi_choice");
        return [String(question.id), { selected, other: test.action === "other" || test.action === "both" ? "Teal" : null, note: null }];
      }));
      const decline = test.action === "decline" || !test.cards;
      const command = { ...binding, op: "answer", item: waiting.item, origin: "user", answer: decline ? {} : answer,
        ...(decline && { decline: true }) };
      if (test.action === "race") {
        const results = await Promise.all([
          f.client.call(command, { id: "conformance_answer_a" }),
          rival!.call(command, { id: "conformance_answer_b" }),
        ]);
        const winners = results.flatMap((result, index) => result.outcome === "accepted" ? [index] : []);
        if (winners.length !== 1) {
          problems.push("answer_race");
        } else {
          const winner = winners[0]!;
          const { id } = results[winner]!;
          const from = winner === 0 ? f.client.keys : rival!.keys;
          replayAcceptedAnswer = async () => {
            const head = store.log.head(thread)?.seq;
            const resultId = store.ledger(from.device, id)?.resultId;
            const replies = recorder.replies.length;
            const replay = buildCommand({ list: f.client.list, from, to: f.machine.device, id, body: command });
            await bosund.handleCommand(replay as unknown as Record<string, unknown>);
            if (!resultId || store.ledger(from.device, id)?.resultId !== resultId ||
              store.log.head(thread)?.seq !== head || recorder.replies.length !== replies) problems.push("answer_replay");
          };
        }
      } else {
        const result = await f.client.call(command);
        if (result.outcome !== "accepted") problems.push("answer_rejected");
      }
    }
    const terminal = end();
    if (terminal) await replayAcceptedAnswer?.();
    const status = terminal?.status ?? "timeout";
    const initialEvidence = recorder.evidence();
    if (!terminal) problems.push("turn_timeout");
    const bodies = f.client.bodies(thread);
    for (const row of bodies) if (row.kind === "question" && row.status === "waiting" && row.data.delivery !== "follow_up") cards.add(row.item);

    if (terminal && (test.gate === "K6" || test.gate === "K7")) {
      if (test.gate === "K6") await adapter?.close();
      const follow = hermetic ? script(send({ method: "session/update", params: { sessionId: "$S", update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" },
      } } }), END) : "Say hello without using any tools.";
      const next = await f.client.call({ op: "send", thread, delivery: "new", text: follow });
      if (next.outcome !== "accepted") problems.push("continuation_rejected");
      else {
        await f.client.waitFor(thread, row => row.kind === "run" && row.run === next.run && row.status === "completed", "continuation", 30_000);
        if (f.client.bodies(thread).some(row => row.run === next.run && row.kind === "question")) problems.push("question_replayed");
      }
      if (test.gate === "K7" && (!initialEvidence.pendingQuestionAtTurnEnd || cards.size !== 0)) problems.push("relay_off_pending_question_unobserved");
      if (test.gate === "K6" && !recorder.lifecycle.includes("session/resume")) problems.push("native_resume_missing");
    }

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

    return { ...evidence, signature: initialEvidence.signature, status, cards: cards.size, decisions, problems, printedVersion: version, launchProfile: workspace?.profile ?? "fixture" };
  } finally {
    rival?.disconnect();
    try { await f.cleanup(); } finally { await workspace?.close(); }
  }
}
