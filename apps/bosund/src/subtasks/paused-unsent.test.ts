// A replacement that ended before it was sent (protocol §8.8): once the attempt it waited for has retired, the person's
// retry and reassign are offered again and follow the usual admission rules.
import { afterEach, expect, test } from "bun:test";
import { commandDigest, retryActionDigest } from "@bosun/protocol";
import type { ParentAttempt } from "./journal.ts";
import { PARENT_THREAD, pausedParent, type PausedParent } from "../testing/paused-parent.ts";

let f: PausedParent;
afterEach(() => f.cleanup());

const current = () => f.p.journal.current("tsk_1")!;
const ackOld = (old: ParentAttempt) =>
  f.p.observeAck(f.from(old.target), { task: old.task, attempt: old.attempt, state: "cancelled" });
const cards = (attempt: string) => f.effects().filter(effect => effect.kind === "card" && effect.card.attempt === attempt);

/** A paused A reassigned to B, which ends before it was sent; A has not stopped yet. */
function unsent(end: "cancelled" | "expired") {
  f = pausedParent();
  const old = f.paused("tsk_1", { model: "gpt-b" });
  expect(f.reassign(old)).toMatchObject({ outcome: "accepted" });
  if (end === "cancelled") f.p.cancel("tsk_1", "cancelled");
  else {
    f.clock.at += 8 * 24 * 60 * 60 * 1000;
    f.p.tick();
  }
  const ended = current();
  expect(ended).toMatchObject({ attempt: "tsk_1.a2", proof: "unsent", state: end === "cancelled" ? "cancelled" : "not_started" });
  return { old, ended };
}
const retry = (row: ParentAttempt, change: Record<string, unknown> = {}) => {
  const card = f.p.retryCard(row);
  return f.command({ op: "task_retry", thread: PARENT_THREAD, task: row.task, attempt: row.attempt,
    action: card ? retryActionDigest(card.action) : "A".repeat(43), mode: "full_access", origin: "user", ...change });
};

for (const end of ["cancelled", "expired"] as const) {
  test(`a replacement ${end} before it was sent is offered a retry and a reassign once the old attempt has retired`, () => {
    const { old, ended } = unsent(end);
    // While the old attempt may still run, nothing succeeds it.
    expect(f.p.retryCard(ended)).toBeUndefined();
    expect(f.p.reassignCard(ended)).toBeUndefined();
    expect(retry(ended)).toMatchObject({ reason: "busy" });
    f.drain();

    expect(ackOld(old)).toBe(true);
    // The proof republishes the card, which is where the offers are.
    expect(cards(ended.attempt).length).toBeGreaterThan(0);
    const offer = f.p.retryCard(ended)!;
    expect(offer).toMatchObject({ used: 1, limit: 3, action: { from: ended.attempt, target: f.third.device, runtime: "codex",
      text: commandDigest(old.sentText!), model: "gpt-b", modelSource: "sent" } });
    expect(f.p.reassignCard(ended)).toMatchObject({ used: 1, limit: 3, action: { from: ended.attempt } });
    expect(f.p.reassignCard(ended)!.noCarry).toBeUndefined();
  });
}

test("the person's retry sends the replacement's own destination and text again, without carried context", () => {
  const { old, ended } = unsent("cancelled");
  expect(ackOld(old)).toBe(true);
  f.drain();
  expect(retry(ended)).toMatchObject({ outcome: "accepted", disposition: "applied" });
  expect(f.p.journal.userRetriesUsed("tsk_1")).toBe(2);
  expect(current()).toMatchObject({ attempt: "tsk_1.a3", state: "requested", target: f.third.device,
    userRetry: { from: ended.attempt }, sentText: old.sentText });
  expect(f.p.journal.userRetry("tsk_1.a3")!.spawn).toMatchObject({ target: f.third.device, text: old.sentText, model: "gpt-b" });
  expect(f.p.journal.userRetry("tsk_1.a3")!.spawn).not.toHaveProperty("handoff");
  // Nothing is stopped: the replacement never left.
  expect(f.effects().filter(effect => effect.kind === "cancel")).toEqual([]);
});

test("the person's reassign moves it elsewhere, waits for nothing and cannot carry context", () => {
  const { old, ended } = unsent("expired");
  expect(ackOld(old)).toBe(true);
  f.drain();
  const before = f.state();
  // Nothing was paused, so there is nothing to carry; and the same destination is a plain retry.
  expect(f.reassign(ended, { carry: { pauseId: "pause_1", boundary: { epoch: 0, seq: 1, hash: commandDigest("x") } } },
    { to: f.to({ target: f.machine.device }) })).toMatchObject({ reason: "closed" });
  expect(f.reassign(ended, {}, { to: f.to() })).toMatchObject({ reason: "same_runtime" });
  expect(f.state()).toBe(before);

  expect(f.reassign(ended, {}, { to: f.to({ target: f.machine.device }) })).toMatchObject({ outcome: "accepted", disposition: "applied" });
  expect(f.p.journal.userRetriesUsed("tsk_1")).toBe(2);
  expect(current()).toMatchObject({ attempt: "tsk_1.a3", state: "blocked", target: f.machine.device, retiring: ended.attempt });
  expect(f.effects().filter(effect => effect.kind === "cancel")).toEqual([]);
  // The ended replacement retired when it ended, so the new one is sent at the next pass.
  expect(f.p.taskRetirementPending("tsk_1")).toBe(false);
  f.p.advanceQueue();
  expect(current().state).toBe("requested");
  expect(f.p.journal.userRetry("tsk_1.a3")!.spawn).toMatchObject({ target: f.machine.device, text: old.sentText });
});

test("the usual admission rules still apply to it", () => {
  const { old, ended } = unsent("cancelled");
  expect(ackOld(old)).toBe(true);
  // Retries spent: no offer, and a forced command is refused.
  f.store.atomic(() => { for (let i = 0; i < 2; i++) f.p.journal.spendUserRetry("tsk_1", 3); });
  expect(f.p.retryCard(ended)).toBeUndefined();
  expect(f.p.reassignCard(ended)).toBeUndefined();
  expect(retry(ended, { action: "A".repeat(43) })).toMatchObject({ reason: "retry_limit" });
});

test("a replacement the person never reassigned from does not gain the offers, and neither does a sent one", () => {
  f = pausedParent();
  // A cancelled attempt that was sent keeps today's retry, and has no reassign: only unsent replacements gain it.
  const sent = f.running("tsk_1");
  expect(f.p.observeAck(f.from(sent.target), { task: sent.task, attempt: sent.attempt, state: "failed",
    failure: { class: "provider_error", retryable: false, message: "x" } })).toBe(true);
  expect(f.p.retryCard(current())).toBeDefined();
  expect(f.p.reassignCard(current())).toBeUndefined();
  expect(f.reassign(current())).toMatchObject({ reason: "closed" });
});
