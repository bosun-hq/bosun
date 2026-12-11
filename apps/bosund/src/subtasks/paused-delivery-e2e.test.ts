// The first turn of a carried replacement between two daemons and a relay (protocol §8.1): nothing is claimed delivered
// before the runtime's receipt, a late receipt publishes once, and a restart finishes from what was stored.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { parseTaskHandoffNotice, parseTaskReassign, reassignAction, retryActionDigest, type HandoffPreview,
  type RecordBody } from "@bosun/protocol";
import { transportGate, type AdapterConfig, type StartRunInput, type StartRunResult } from "../adapters/types.ts";
import { presentFences } from "../local-fences.ts";
import { until } from "../testing/e2e.ts";
import { pausedChild, type PausedChild, type PausedChildOptions } from "../testing/stop-proof.ts";
import { carriedContext } from "./carry.ts";

setDefaultTimeout(40_000);
let t: PausedChild;
afterEach(async () => { await t?.cleanup(); });

const replacement = () => `${t.task}.a2`;
const row = () => t.parent.bosund.subtasks.journal.parent(replacement());
const target = () => t.parent.bosund.subtasks.journal.target(replacement());
const incoming = () => t.parent.bosund.subtasks.journal.incoming(replacement());
const child = () => row()!.childThread;
const notice = () => t.parent.store.item(child(), `ntc_task_handoff_${replacement()}`);
const notices = () => t.parent.store.items(child(), "notice").filter(item => item.data.code === "task_handoff");
const submissions = () => t.parent.store.log.db.query<{ run: string; delivery: string; closed_at: number | null }, [string]>(
  "SELECT run, delivery, closed_at FROM runtime_submission WHERE attempt = ?").all(replacement());
const carriedStarts = () => t.parentStarts.filter(input => input.submission && input.message.text === "hit limit");

const lost = { ok: false, code: "runtime_error", delivery: "unknown",
  failure: { class: "transport_error", retryable: false, message: "lost" } } satisfies StartRunResult;

/** The receiving process is bound, and the runtime never says what became of the turn. */
const lostReply = (input: StartRunInput): StartRunResult | undefined => {
  if (!input.submission || input.message.text !== "hit limit") return;
  const gate = transportGate(input, process.pid);
  return gate ? { ok: false, code: gate, delivery: "refused" } : lost;
};

/** A start call that does not return until the test settles it. */
function held(bound: boolean) {
  const result = Promise.withResolvers<StartRunResult>();
  const start = (input: StartRunInput) => {
    if (!input.submission || input.message.text !== "hit limit") return;
    if (bound && transportGate(input, process.pid)) return { ok: false as const, code: "closed" as const, delivery: "refused" as const };
    return result.promise;
  };
  return { start, resolve: result.resolve };
}

/** A reassign of the paused child with reviewed context, admitted. */
async function carried(options: Omit<PausedChildOptions, "pauseActions"> = {}) {
  t = await pausedChild({ ...options, pauseActions: true });
  const card = await t.fx.client.waitFor(t.thread, item => item.item === t.task && item.data.state === "paused" &&
    item.data.reassign !== undefined, "paused card with a reassign offer");
  const offer = parseTaskReassign(card.data.reassign);
  const to = { target: t.fx.machine.device, project: t.fx.project.id, runtime: "claude" };
  const shown = await t.fx.client.call({ op: "task_handoff_preview", thread: t.thread, task: t.task, attempt: t.attempt,
    origin: "user" }) as unknown as { handoff: HandoffPreview };
  const { boundary, excerpt } = shown.handoff;
  expect(await t.fx.client.call({
    op: "task_retry", thread: t.thread, task: t.task, attempt: t.attempt,
    action: retryActionDigest(reassignAction(offer.action, to, "test-model")!), mode: offer.mode, origin: "user", to,
    carry: { pauseId: (card.data.limit as { pauseId: string }).pauseId, boundary, excerpt },
  })).toMatchObject({ outcome: "accepted" });
  return shown.handoff;
}

const submitted = () => until(() => carriedStarts().length > 0, 10_000, "carried start");
const unconfirmed = () => until(() => { t.clock.period(); return row()?.state === "failed"; }, 10_000, "unconfirmed");
const receipt = (input: StartRunInput, change: Partial<RecordBody> = {}): RecordBody => ({
  item: input.message.item, kind: "user_message", run: input.run, status: "completed", ts: 1,
  data: { text: input.message.text, from: input.message.from, origin: "agent", delivery: "new" }, ...change,
});

test("while the runtime withholds its receipt nothing says the context arrived, and the stored bytes are what was sent", async () => {
  const call = held(true);
  const excerpt = await carried({ parentStart: call.start });
  await submitted();
  await Bun.sleep(150);
  const selection = incoming()!.selection!;
  expect(selection).toMatchObject({ fromAttempt: t.attempt, excerpt: excerpt.excerpt, delivered: excerpt.text, dropped: 0 });
  expect(carriedStarts()[0]!.recoveredContext).toBe(carriedContext(selection.delivered));
  expect(carriedStarts()[0]!.requireNativeReceipt).toBe(true);
  expect(incoming()!.accepted).toBe(false);
  expect(notice()).toBeNull();
  expect(t.parent.store.item(child(), carriedStarts()[0]!.message.item)).toBeNull();
  // The record of a notice is bounded: a block that cannot be recorded is not selected either.
  const runtime = t.parent.bosund.threads.get(child())!;
  const adapter = runtime.currentAdapter!;
  const claim = (runtime as unknown as { firstTurnClaim(adapter: unknown, run: string): {
    fits(delivered: string, dropped: number, entries: number): boolean } }).firstTurnClaim(adapter, "run_x");
  expect(claim.fits("small", 0, 1)).toBe(true);
  expect(claim.fits("x".repeat(runtime.writer.maxBytes), 0, 1)).toBe(false);

  call.resolve(lost);
  await until(() => submissions()[0]?.delivery === "unknown", 5000, "unknown");
  expect(target()?.state).toBe("accepted");
  expect(notice()).toBeNull();
});

test("the acceptance record, the notice and the accepted mark commit together or not at all", async () => {
  const call = held(true);
  let record: ((body: RecordBody) => void) | undefined;
  await carried({ parentStart: call.start, parentOpened: config => { record = config.sink.record; } });
  await submitted();
  const input = carriedStarts()[0]!;
  const journal = t.parent.bosund.subtasks.journal;
  const accept = journal.acceptIncoming.bind(journal);
  journal.acceptIncoming = () => { throw new Error("commit fault"); };
  expect(() => record!(receipt(input))).toThrow("commit fault");
  journal.acceptIncoming = accept;
  expect(t.parent.store.item(child(), input.message.item)).toBeNull();
  expect(notice()).toBeNull();
  expect(incoming()!.accepted).toBe(false);
  expect(submissions()[0]).toMatchObject({ delivery: "pending", closed_at: null });

  record!(receipt(input));
  expect(t.parent.store.item(child(), input.message.item)).not.toBeNull();
  expect(parseTaskHandoffNotice(notice()!.data)).toMatchObject({ fromAttempt: t.attempt });
  expect(incoming()!.accepted).toBe(true);
  expect(submissions()[0]!.delivery).toBe("accepted");
  expect(submissions()[0]!.closed_at).not.toBeNull();
  call.resolve({ ok: true, done: new Promise(() => {}), delivery: "accepted" });
});

test("a receipt recorded after the attempt ended unconfirmed publishes once and leaves it failed", async () => {
  let record: ((body: RecordBody) => void) | undefined;
  const excerpt = await carried({ parentStart: lostReply, parentOpened: config => { record = config.sink.record; } });
  await submitted();
  await until(() => submissions()[0]?.delivery === "unknown", 5000, "unknown");
  const input = carriedStarts()[0]!;
  t.child.boot = "boot-2";
  await unconfirmed();
  expect(notice()).toBeNull();
  // Neither another claim nor another run is this turn's receipt.
  record!(receipt(input, { item: "itm_other" }));
  record!(receipt(input, { run: "run_other" }));
  expect(notice()).toBeNull();
  record!(receipt(input));
  record!(receipt(input));
  expect(notices()).toHaveLength(1);
  expect(parseTaskHandoffNotice(notice()!.data).delivered).toBe(excerpt.text);
  expect(target()).toMatchObject({ state: "failed", outcome: { reason: "delivery_unconfirmed" } });
  expect(row()).toMatchObject({ state: "failed" });
  expect(carriedStarts()).toHaveLength(1);
});

test("a receipt recorded while the process may still live publishes, and the attempt still ends unconfirmed", async () => {
  let record: ((body: RecordBody) => void) | undefined;
  await carried({ parentStart: lostReply, parentOpened: config => { record = config.sink.record; } });
  await submitted();
  await until(() => submissions()[0]?.delivery === "unknown", 5000, "unknown");
  record!(receipt(carriedStarts()[0]!));
  expect(notices()).toHaveLength(1);
  // Nothing proves the process gone yet.
  t.clock.period();
  await Bun.sleep(100);
  expect(target()?.state).toBe("accepted");
  t.child.boot = "boot-2";
  await unconfirmed();
  expect(target()).toMatchObject({ state: "failed", outcome: { reason: "delivery_unconfirmed" } });
  expect(notices()).toHaveLength(1);
});

test("native history that names the lost turn publishes at once, and the attempt still ends", async () => {
  const known = new Set<string>();
  await carried({
    parentStart: input => {
      const result = lostReply(input);
      if (result) known.add(input.message.item);
      return result;
    },
    parentConfirms: item => known.has(item),
  });
  await submitted();
  await until(() => notice() !== null, 5000, "notice from history");
  expect(t.parent.store.item(child(), carriedStarts()[0]!.message.item)).toMatchObject({ status: "completed" });
  t.child.boot = "boot-2";
  await unconfirmed();
  expect(target()).toMatchObject({ state: "failed", outcome: { reason: "delivery_unconfirmed" } });
  expect(notices()).toHaveLength(1);
  expect(submissions()[0]!.closed_at).not.toBeNull();
  await until(() => !presentFences(t.parent.store.log.db).some(fence => fence.name === "subtask_reassign"), 8000, "released");
});

test("a cancel of an attempt whose lost turn history confirms still completes", async () => {
  const known = new Set<string>();
  await carried({
    parentStart: input => {
      const result = lostReply(input);
      if (result) known.add(input.message.item);
      return result;
    },
    parentConfirms: item => known.has(item),
  });
  await until(() => notice() !== null, 8000, "notice from history");
  expect(await t.fx.client.call({ op: "task_cancel", thread: t.thread, task: t.task, attempt: replacement(), origin: "user" }))
    .toMatchObject({ outcome: "accepted" });
  // The reboot is proof only after the cancel is recorded on the child's machine: before that the attempt just ends.
  await until(() => target()?.cancellingAt !== undefined, 5000, "cancel recorded");
  t.child.boot = "boot-2";
  await until(() => { t.clock.period(); return row()?.state === "cancelled"; }, 10_000, "cancel settled");
});

test("after a restart, a receipt that native history holds is published and nothing is sent again", async () => {
  const known = new Set<string>();
  const call = held(true);
  await carried({ parentStart: call.start, parentConfirms: item => known.has(item) });
  await submitted();
  const input = carriedStarts()[0]!;
  const stopped = t.stopParent();
  call.resolve(lost);
  await stopped;
  // The runtime's history gained the turn while the daemon was down.
  known.add(input.message.item);
  t.child.boot = "boot-2";
  await t.startParent();
  await until(() => { t.clock.period(); return notice() !== null; }, 10_000, "notice after restart");
  await unconfirmed();
  expect(notices()).toHaveLength(1);
  expect(target()).toMatchObject({ state: "failed", outcome: { reason: "delivery_unconfirmed" } });
  expect(carriedStarts()).toHaveLength(1);
});

test("after a restart, an acceptance record without its notice is completed from the stored claim", async () => {
  const call = held(true);
  const excerpt = await carried({ parentStart: call.start });
  await submitted();
  const input = carriedStarts()[0]!;
  // As a crash between the record and its notice would leave it.
  t.parent.bosund.threads.get(child())!.writer.write(receipt(input));
  expect(notice()).toBeNull();
  const stopped = t.stopParent();
  call.resolve(lost);
  await stopped;
  await t.startParent();
  await until(() => notice() !== null, 5000, "notice from the stored claim");
  expect(parseTaskHandoffNotice(notice()!.data)).toMatchObject({ delivered: excerpt.text, excerpt: excerpt.excerpt });
  expect(incoming()!.accepted).toBe(true);
  await Bun.sleep(100);
  expect(notices()).toHaveLength(1);
  expect(carriedStarts()).toHaveLength(1);
});

test("after a restart, a claim that never reached a process ends not started and is never sent again", async () => {
  const call = held(false);
  await carried({ parentStart: call.start });
  await submitted();
  const stopped = t.stopParent();
  call.resolve({ ok: false, code: "closed" });
  await stopped;
  await t.startParent();
  await until(() => { t.clock.period(); return row()?.state === "not_started"; }, 10_000, "refused");
  expect(notice()).toBeNull();
  expect(submissions()[0]).toMatchObject({ delivery: "refused" });
  expect(submissions()[0]!.closed_at).not.toBeNull();
  expect(carriedStarts()).toHaveLength(1);
});

test("a carried turn the runtime refuses for sign-in ends not started, and nothing says the context arrived", async () => {
  await carried({ parentStart: input => {
    if (!input.submission || input.message.text !== "hit limit") return;
    // What an adapter answers when the prompt was written and the runtime rejected it before running it.
    const gate = transportGate(input, process.pid);
    return { ok: false, code: gate ?? "runtime_error", delivery: "refused",
      failure: { class: "runtime_unavailable", retryable: false, message: "Antigravity requires sign-in" } };
  } });
  await until(() => row()?.state === "not_started", 10_000, "refused");
  expect(row()!.outcome).toMatchObject({ state: "not_started", reason: "runtime_unavailable" });
  expect(notice()).toBeNull();
  expect(incoming()!.accepted).toBe(false);
  expect(submissions()).toMatchObject([{ delivery: "refused" }]);
  expect(submissions()[0]!.closed_at).not.toBeNull();
  // The ordinary failed-start successor carries nothing.
  await until(() => t.parent.bosund.subtasks.parent(t.task)!.attempt !== replacement(), 10_000, "successor");
  expect(t.parent.bosund.subtasks.parent(t.task)!.carriedFirstTurn).toBeUndefined();
  expect(carriedStarts()).toHaveLength(1);
});
