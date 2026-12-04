// The row state of a device removal (ui/settings/removal-model.ts): 正在移除… from the press, what it came to, the wait for the verified
// roster after a finished revoke, and the clearing by the roster. Pure; the pages draw these states (apps/client/Settings.test.tsx).
import { describe, expect, test } from "bun:test";
import { refusalText, stillListedText, type RemovalOutcome } from "../../apps/client/src/enrollment/removal-outcome";
import { ROSTER_WAIT_MS, runRemoval, STILL_LISTED, visibleRemoval, type RemovalState } from "../../apps/client/src/ui/settings/removal-model";

function book(outcome: () => Promise<RemovalOutcome>) {
  let state: RemovalState | undefined;
  const timers: { fn: () => void; ms: number }[] = [];
  const seen: (RemovalState | undefined)[] = [];
  const set = (next: RemovalState) => { state = next; seen.push(next); };
  const start = () => runRemoval({ remove: outcome, set, current: () => state, schedule: (fn, ms) => { timers.push({ fn, ms }); } });
  return { start, get: () => state, timers, seen, set };
}

describe("a removal's row state", () => {
  test("pending from the press, and a finished revoke keeps it pending until the roster lists the device removed", async () => {
    const b = book(async () => ({ kind: "done", rotation: "complete" }));
    await b.start();
    expect(b.seen).toEqual([{ state: "pending" }, { state: "pending" }]);
    expect(b.timers.map(t => t.ms)).toEqual([ROSTER_WAIT_MS]);
    // The roster catches up: the row is 已移除 and the state is no longer read.
    expect(visibleRemoval({ removed: "今天" }, b.get())).toBeUndefined();
    expect(visibleRemoval({}, b.get())).toEqual({ state: "pending" });
  });

  test("a roster that never catches up turns pending into 未确认 with a retry, never a stuck 正在移除…", async () => {
    const b = book(async () => ({ kind: "done", rotation: "pending" }));
    await b.start();
    b.timers[0]!.fn();
    expect(b.get()).toBe(STILL_LISTED);
    expect(STILL_LISTED).toEqual({ state: "failed", text: `移除未确认：${stillListedText}`, retry: true });
  });

  test("the wait does not overwrite a newer state or a removal the roster already settled", async () => {
    const b = book(async () => ({ kind: "done", rotation: "complete" }));
    await b.start();
    const newer: RemovalState = { state: "pending" };
    b.set(newer);
    b.timers[0]!.fn();
    expect(b.get()).toBe(newer);
    // And when the roster already lists it, the stale state is not shown whatever it says.
    expect(visibleRemoval({ removed: "今天" }, STILL_LISTED)).toBeUndefined();
  });

  test("a refusal says why and whether asking again can help: a fork cannot", async () => {
    const fork = book(async () => ({ kind: "refused", reason: "fork", text: refusalText.fork, retry: false }));
    await fork.start();
    expect(fork.get()).toEqual({ state: "failed", text: `移除未完成：${refusalText.fork}`, retry: false });
    expect(fork.timers).toEqual([]);
    const busy = book(async () => ({ kind: "refused", reason: "removal_pending", text: refusalText.removal_pending, retry: true }));
    await busy.start();
    expect(busy.get()).toMatchObject({ state: "failed", retry: true });
  });

  test("an uncertain result is retryable and says it may already be removed; a removal that throws is the same", async () => {
    const lost = book(async () => ({ kind: "uncertain", text: "没有收到确认，它可能已经被移除。以设备列表为准，也可以重试" }));
    await lost.start();
    expect(lost.get()).toMatchObject({ state: "failed", retry: true });
    expect((lost.get() as { text: string }).text).toContain("移除未确认");
    const thrown = book(async () => { throw new Error("boom"); });
    await thrown.start();
    expect(thrown.get()).toMatchObject({ state: "failed", retry: true });
  });

  test("asking again starts over from pending", async () => {
    let calls = 0;
    const b = book(async () => ++calls === 1 ? { kind: "uncertain", text: "x" } : { kind: "done", rotation: "complete" });
    await b.start();
    expect(b.get()?.state).toBe("failed");
    await b.start();
    expect(b.seen.map(s => s?.state)).toEqual(["pending", "failed", "pending", "pending"]);
  });
});
