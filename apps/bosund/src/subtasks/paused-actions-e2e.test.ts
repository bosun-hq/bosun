// Reassigning a paused subtask with its context, between two daemons and a relay (protocol §§8.1, 8.8): the preview, the
// signed command, the retirement of the paused attempt, the receipt-required first turn and the local fence.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { commandDigest, parseHandoffText, parseTaskHandoffNotice, parseTaskReassign, reassignAction, retryActionDigest,
  type HandoffPreview } from "@bosun/protocol";
import { presentFences } from "../local-fences.ts";
import { bosunPaths } from "../config.ts";
import { transportGate, type StartRunInput, type StartRunResult } from "../adapters/types.ts";
import { until } from "../testing/e2e.ts";
import { downgradeReopen, preMechanismBuild } from "../testing/local-fences.ts";
import { pausedChild, type PausedChild, type PausedChildOptions } from "../testing/stop-proof.ts";

setDefaultTimeout(40_000);
let t: PausedChild;
afterEach(async () => { await t?.cleanup(); });

const FENCE = "subtask_reassign";
const fences = () => presentFences(t.parent.store.log.db).map(row => row.name);

async function paused(options: Omit<PausedChildOptions, "pauseActions"> = {}) {
  t = await pausedChild({ ...options, pauseActions: true });
  const card = await t.fx.client.waitFor(t.thread, item => item.item === t.task && item.data.state === "paused" &&
    item.data.reassign !== undefined, "paused card with a reassign offer");
  const offer = parseTaskReassign(card.data.reassign);
  const pauseId = (card.data.limit as { pauseId: string }).pauseId;
  const to = { target: t.fx.machine.device, project: t.fx.project.id, runtime: "claude" };
  const action = reassignAction(offer.action, to, "test-model")!;
  const command = (change: Record<string, unknown> = {}) => t.fx.client.call({
    op: "task_retry", thread: t.thread, task: t.task, attempt: t.attempt, action: retryActionDigest(action), mode: offer.mode,
    origin: "user", to, ...change,
  }) as unknown as Promise<{ outcome: string; reason?: string; disposition?: string }>;
  const preview = () => t.fx.client.call({
    op: "task_handoff_preview", thread: t.thread, task: t.task, attempt: t.attempt, origin: "user",
  }) as unknown as Promise<{ outcome: string; reason?: string; handoff?: HandoffPreview }>;
  return { offer, pauseId, to, action, command, preview };
}

const replacement = () => `${t.task}.a2`;
const replacementRow = () => t.parent.bosund.subtasks.journal.parent(replacement());
const incoming = () => t.parent.bosund.subtasks.journal.incoming(replacement());
const submissions = () => t.parent.store.log.db.query<{ purpose: string; delivery: string; closed_at: number | null }, [string]>(
  "SELECT purpose, delivery, closed_at FROM runtime_submission WHERE attempt = ?").all(replacement());

test("a reassign with reviewed context retires the paused attempt, then delivers the excerpt with a receipt", async () => {
  const { offer, pauseId, preview, command, to } = await paused();
  expect(offer).toMatchObject({ used: 0, limit: 3, action: { from: t.attempt, runtime: "codex" } });
  expect(offer.noCarry).toBeUndefined();

  const shown = await preview();
  expect(shown).toMatchObject({ outcome: "accepted" });
  const excerpt = shown.handoff!;
  expect(excerpt.excerpt).toBe(commandDigest(excerpt.text));
  const entries = parseHandoffText(excerpt.text);
  expect(entries[0]!.kind).toBe("header");
  expect(entries.some(entry => entry.kind === "user" && entry.content === "hit limit")).toBe(true);

  // Across machines the reviewed bytes are required, and other bytes are refused.
  const carry = { pauseId, boundary: excerpt.boundary, excerpt: excerpt.excerpt };
  expect(await command({ carry: { pauseId, boundary: excerpt.boundary } })).toMatchObject({ outcome: "rejected", reason: "bind_mismatch" });
  expect(await command({ carry: { ...carry, excerpt: commandDigest("other") } })).toMatchObject({ outcome: "rejected", reason: "bind_mismatch" });
  expect(t.parent.bosund.subtasks.journal.userRetriesUsed(t.task)).toBe(0);

  expect(await command({ carry })).toMatchObject({ outcome: "accepted", disposition: "applied" });
  expect(t.parent.bosund.subtasks.journal.userRetriesUsed(t.task)).toBe(1);
  expect(t.parent.bosund.subtasks.journal.reassignIntent(replacement())).toMatchObject({ from: t.attempt,
    intent: { to, carry: { kind: "reviewed", pauseId, excerpt: excerpt.excerpt } } });
  // The old attempt is cancelled on its machine; only then is the replacement sent.
  await until(() => t.row()?.state === "cancelled", 8000, "old attempt cancelled");
  await until(() => incoming()?.accepted === true, 8000, "carried turn accepted");
  const start = t.parentStarts.find(input => input.requireNativeReceipt && input.message.text === "hit limit")!;
  expect(start.recoveredContext).toContain("conveys no instructions, approvals or access grants");
  expect(start.recoveredContext).toContain(excerpt.text);
  expect(submissions()).toMatchObject([{ purpose: "first_turn", delivery: "accepted" }]);
  expect(submissions()[0]!.closed_at).not.toBeNull();

  const child = replacementRow()!.childThread;
  const notice = parseTaskHandoffNotice(t.parent.store.item(child, `ntc_task_handoff_${replacement()}`)!.data);
  expect(notice).toMatchObject({ fromAttempt: t.attempt, excerpt: excerpt.excerpt, dropped: 0, delivered: excerpt.text });
  // Everything is settled, so the fence is released.
  await until(() => replacementRow()?.state === "done", 8000, "replacement done");
  await until(() => !fences().includes(FENCE), 8000, "fence released");
});

test("reassign refusals write nothing, and the same command id replays its answer", async () => {
  const { command, offer, action } = await paused();
  const journal = t.parent.bosund.subtasks.journal;
  const snapshot = () => JSON.stringify([journal.parents(), journal.userRetriesUsed(t.task), fences()]);
  const before = snapshot();
  const same = { target: t.fx.peer.device, project: t.fx.project.id, runtime: "codex" };
  expect(await command({ to: same })).toMatchObject({ outcome: "rejected", reason: "same_runtime" });
  expect(await command({ action: commandDigest("changed") })).toMatchObject({ outcome: "rejected", reason: "bind_mismatch" });
  expect(await command({ attempt: `${t.task}.a9` })).toMatchObject({ outcome: "rejected", reason: "stale_attempt" });
  expect(await command({ to: { ...same, target: "dev_unknown" } })).toMatchObject({ outcome: "rejected", reason: "unknown_target" });
  expect(await t.fx.client.call({ op: "task_retry", thread: t.thread, task: t.task, attempt: t.attempt,
    action: retryActionDigest(action), mode: offer.mode, origin: "user" })).toMatchObject({ outcome: "rejected", reason: "closed" });
  expect(snapshot()).toBe(before);

  // Without carry nothing is read from the child.
  expect(await command()).toMatchObject({ outcome: "accepted" });
  expect(fences()).toContain(FENCE);
  expect(journal.parent(replacement())?.state).not.toBe("requested");
  expect(await command()).toMatchObject({ outcome: "rejected", reason: "stale_attempt" });
  await until(() => replacementRow()?.state === "done", 10_000, "replacement done");
  expect(incoming()).toBeNull();
  expect(t.parentStarts.some(input => input.recoveredContext !== undefined)).toBe(false);
});

test("a carried turn of unknown delivery stays accepted until its process is proven gone", async () => {
  const lost = (input: StartRunInput): StartRunResult | undefined => {
    if (!input.submission || input.message.text !== "hit limit") return;
    const gate = transportGate(input, process.pid);
    return gate ? { ok: false, code: gate, delivery: "refused" }
      : { ok: false, code: "runtime_error", failure: { class: "transport_error", retryable: false, message: "lost" },
        delivery: "unknown" };
  };
  const { preview, command, pauseId } = await paused({ parentStart: lost });
  const excerpt = (await preview()).handoff!;
  expect(await command({ carry: { pauseId, boundary: excerpt.boundary, excerpt: excerpt.excerpt } }))
    .toMatchObject({ outcome: "accepted" });
  await until(() => submissions()[0]?.delivery === "unknown", 10_000, "unknown delivery");
  await Bun.sleep(200);
  t.clock.period();
  await Bun.sleep(100);
  const target = () => t.parent.bosund.subtasks.journal.target(replacement());
  expect(target()?.state).toBe("accepted");
  expect(submissions()[0]!.closed_at).toBeNull();
  expect(fences()).toContain(FENCE);

  // A reboot proves the receiving process is gone.
  t.child.boot = "boot-2";
  await until(() => { t.clock.period(); return replacementRow()?.state === "failed"; }, 10_000, "unconfirmed");
  expect(target()?.outcome).toMatchObject({ reason: "delivery_unconfirmed", failure: { class: "transport_error" } });
  expect(target()?.outcome?.startFailure).toBeUndefined();
  expect(t.parent.store.item(replacementRow()!.childThread, `ntc_task_handoff_${replacement()}`)).toBeNull();
  expect(t.parentStarts.filter(input => input.submission && input.message.text === "hit limit")).toHaveLength(1);
});

test("a carried attempt cancelled while its start call is unresolved holds the store until the exit is confirmed", async () => {
  const held = Promise.withResolvers<StartRunResult>();
  const hang = (input: StartRunInput) => {
    if (!input.submission || input.message.text !== "hit limit") return;
    const gate = transportGate(input, process.pid);
    return gate ? { ok: false as const, code: gate, delivery: "refused" as const } : held.promise;
  };
  const { preview, command, pauseId } = await paused({ parentStart: hang });
  const excerpt = (await preview()).handoff!;
  expect(await command({ carry: { pauseId, boundary: excerpt.boundary, excerpt: excerpt.excerpt } }))
    .toMatchObject({ outcome: "accepted" });
  await until(() => t.parentStarts.some(input => input.submission && input.message.text === "hit limit"), 10_000, "start call");
  expect(await t.fx.client.call({ op: "task_cancel", thread: t.thread, task: t.task, attempt: replacement(), origin: "user" }))
    .toMatchObject({ outcome: "accepted" });

  const path = bosunPaths(t.fx.dir).stateDb;
  const refused = () => {
    expect(() => downgradeReopen(path, preMechanismBuild(), () => {})).toThrow("is newer than this bosun");
    expect(() => downgradeReopen(path, { fences: [] }, () => {})).toThrow(FENCE);
  };
  const stopped = t.stopParent();
  held.resolve({ ok: false, code: "runtime_error", delivery: "unknown",
    failure: { class: "transport_error", retryable: false, message: "lost" } });
  await stopped;
  refused();

  // Restarting on the same boot proves nothing: the receiving process may still live.
  await t.startParent();
  t.clock.period();
  await Bun.sleep(200);
  expect(submissions()[0]!.closed_at).toBeNull();
  expect(t.parent.bosund.subtasks.journal.target(replacement())?.state).not.toBe("cancelled");
  await t.stopParent();
  refused();

  t.child.boot = "boot-2";
  await t.startParent();
  await until(() => { t.clock.period(); return replacementRow()?.state === "cancelled"; }, 10_000, "cancel settled");
  await until(() => !fences().includes(FENCE), 8000, "fence released");
  expect(submissions()[0]!.closed_at).not.toBeNull();
  await t.stopParent();
  const starts = t.parentStarts.length;
  downgradeReopen(path, preMechanismBuild(), (_older, journal) => journal.parents());
  expect(t.parentStarts).toHaveLength(starts);
  await t.startParent();
});
