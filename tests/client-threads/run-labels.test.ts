// Which runtime, model and effort a message ran with: read from the ordered records, never from the thread's current setting (#302).
// The pure half: the module's own rules. The signed-record half is tests/integration/client-record-projection.test.ts; the hosts are
// apps/client/RunLabels.test.tsx.
import { describe, expect, test } from "bun:test";
import {
  deriveRunLabels, firstPoint, foldHeaderEvents, labelAt, legacyEvents, runLabelsOf, storedEvents, type HeaderEvent, type LogPoint, type RunLabels,
} from "../../apps/client/src/data/run-labels";

const claude = { runtime: "Claude Code", model: "opus", effort: "medium" } as const;
const codex = { runtime: "Codex", model: "gpt-6.2-sol", effort: "high" } as const;
const at = (seq: number, epoch = 0): LogPoint => ({ epoch, seq });
const header = (runtime: string, runtimeEpoch: number, extra: Record<string, unknown> = {}) =>
  ({ item: "itm_thread", kind: "thread", status: "completed", data: { runtime, runtimeEpoch, ...extra } });
const event = (point: LogPoint, label: typeof claude | typeof codex, runtimeEpoch: number): HeaderEvent => ({ at: point, runtimeEpoch, ...label });

describe("labelAt", () => {
  test("a thread that never switched: the header's runtime covers every message", () => {
    const labels = deriveRunLabels([event(at(1), claude, 0)], [], []);
    expect(labelAt(labels, at(2))).toEqual(claude);
    expect(labelAt(labels, at(900))).toEqual(claude);
  });

  test("one switch: before it the old runtime, from it the new one", () => {
    const labels = deriveRunLabels([event(at(1), claude, 0), event(at(10), codex, 1)], [], []);
    expect(labelAt(labels, at(9))).toEqual(claude);
    expect(labelAt(labels, at(11))).toEqual(codex);
  });

  test("a switch back: three segments, each message in the one in force where it began", () => {
    const labels = deriveRunLabels([event(at(1), claude, 0), event(at(10), codex, 1), event(at(20), claude, 2)], [], []);
    expect(labels.map(({ runtime }) => runtime)).toEqual(["Claude Code", "Codex", "Claude Code"]);
    expect([3, 15, 25].map(seq => labelAt(labels, at(seq)).runtime)).toEqual(["Claude Code", "Codex", "Claude Code"]);
  });

  test("a message before every recorded event, or one with no position or no labels, has no label", () => {
    const labels = deriveRunLabels([event(at(10), codex, 1)], [], []);
    expect(labelAt(labels, at(3))).toEqual({});
    expect(labelAt(labels, undefined)).toEqual({});
    expect(labelAt(undefined, at(3))).toEqual({});
    expect(labelAt([], at(3))).toEqual({});
  });

  test("a header that names no runtime records none (never a default one)", () => {
    expect(storedEvents({ item: "itm_thread", kind: "thread", data: { runtime: "mystery" } })[0]).not.toHaveProperty("runtime");
    const labels = deriveRunLabels(legacyEvents({ item: "itm_thread", kind: "thread", data: { runtime: 7 } }), [], []);
    expect(labelAt(labels, at(5))).toEqual({});
  });

  test("segments given out of order still read in log order, across epochs", () => {
    const labels = deriveRunLabels([event(at(1, 1), claude, 2), event(at(1), claude, 0), event(at(5), codex, 1)], [], []);
    expect(labels.map(({ at: point }) => [point.epoch, point.seq])).toEqual([[0, 1], [0, 5], [1, 1]]);
    expect(labelAt(labels, at(300)).runtime).toBe("Codex");
    expect(labelAt(labels, at(2, 1)).runtime).toBe("Claude Code");
  });

  test("an item is placed by where it first appeared: an edit moves its seq, not its runtime", () => {
    const labels = deriveRunLabels([event(at(1), claude, 0), event(at(10), codex, 1)], [], []);
    const edited = { epoch: 0, seq: 14, firstEpoch: 0, firstSeq: 4 };
    expect(labelAt(labels, firstPoint(edited))).toEqual(claude);
    expect(labelAt(labels, { epoch: edited.epoch, seq: edited.seq })).toEqual(codex);
  });

  test("an item the snapshot carried is ordered by its slot, before the first real record after it", () => {
    const labels = deriveRunLabels([event({ epoch: 3, seq: 2 }, codex, 2)], [], []);
    expect(labelAt(labels, firstPoint({ epoch: 3, seq: 1, seedOrder: 40 }))).toEqual({});
    expect(labelAt(labels, firstPoint({ epoch: 3, seq: 2 }))).toEqual(codex);
  });

  test("a subagent's items and its card sit in the run's runtime like any item", () => {
    const labels = deriveRunLabels([event(at(1), claude, 0), event(at(10), codex, 1)], [], []);
    // The card began in the Claude run and its transcript went on after the switch was written: still the card's own start.
    expect(labelAt(labels, firstPoint({ epoch: 0, seq: 30, firstEpoch: 0, firstSeq: 6 })).runtime).toBe("Claude Code");
    expect(labelAt(labels, firstPoint({ epoch: 0, seq: 12 })).runtime).toBe("Codex");
  });
});

describe("settings changes inside a runtime", () => {
  const events = [event(at(1), claude, 0)];

  test("a change applies from the next run: the running one keeps its values", () => {
    const labels = deriveRunLabels(events, [{ at: at(6), model: "haiku", effort: "low" }], [at(2), at(5), at(8)]);
    expect(labelAt(labels, at(5))).toEqual(claude);
    expect(labelAt(labels, at(7))).toEqual(claude);
    expect(labelAt(labels, at(8))).toEqual({ runtime: "Claude Code", model: "haiku", effort: "low" });
  });

  test("a change before any later run is not in force yet", () => {
    const labels = deriveRunLabels(events, [{ at: at(6), model: "haiku" }], [at(2)]);
    expect(labelAt(labels, at(100))).toEqual(claude);
  });

  test("a switch resets model and effort to the target's: an older runtime's change does not carry over", () => {
    const labels = deriveRunLabels([...events, event(at(10), codex, 1)], [{ at: at(3), model: "haiku", effort: "low" }], [at(4), at(12)]);
    expect(labelAt(labels, at(5))).toEqual({ runtime: "Claude Code", model: "haiku", effort: "low" });
    expect(labelAt(labels, at(13))).toEqual(codex);
  });

  test("a change made before a switch never reaches the run after it: the target has its own resolved settings", () => {
    // notice @5 (Claude), switch to Codex @10 with no turn in between, first Codex run @12.
    const labels = deriveRunLabels([...events, event(at(10), codex, 1)], [{ at: at(5), model: "haiku", effort: "low" }], [at(2), at(12)]);
    expect(labelAt(labels, at(13))).toEqual(codex);
    expect(labels.map(({ runtime, model }) => [runtime, model])).toEqual([["Claude Code", "opus"], ["Codex", "gpt-6.2-sol"]]);
  });

  test("a change followed by a run and then a switch applies to that run only", () => {
    const labels = deriveRunLabels([...events, event(at(10), codex, 1)], [{ at: at(5), model: "haiku", effort: "low" }], [at(2), at(6), at(12)]);
    expect(labelAt(labels, at(7))).toEqual({ runtime: "Claude Code", model: "haiku", effort: "low" });
    expect(labelAt(labels, at(13))).toEqual(codex);
  });

  test("two changes before one run both apply to it, in log order whatever order they are given", () => {
    const rows = [{ at: at(4), effort: "high" }, { at: at(3), model: "haiku", effort: "low" }];
    const labels = deriveRunLabels(events, rows, [at(2), at(8)]);
    expect(labelAt(labels, at(7))).toEqual(claude);
    expect(labelAt(labels, at(9))).toEqual({ runtime: "Claude Code", model: "haiku", effort: "high" });
  });

  test("a change made after a switch applies to the new runtime's next run", () => {
    const labels = deriveRunLabels([...events, event(at(10), codex, 1)], [{ at: at(11), effort: "low" }], [at(2), at(12)]);
    expect(labelAt(labels, at(13))).toEqual({ runtime: "Codex", model: "gpt-6.2-sol", effort: "low" });
  });

  test("a change names only what it changed", () => {
    const labels = deriveRunLabels(events, [{ at: at(3), effort: "high" }], [at(4)]);
    expect(labelAt(labels, at(5))).toEqual({ runtime: "Claude Code", model: "opus", effort: "high" });
  });

  test("a change with no runtime in force before it is dropped (its model would belong to nothing)", () => {
    expect(deriveRunLabels([], [{ at: at(3), model: "haiku" }], [at(4)])).toEqual([]);
  });
});

describe("foldHeaderEvents", () => {
  test("keeps the genesis, adds one event per accepted switch, and ignores a rewrite that starts no runtime", () => {
    let events = foldHeaderEvents([], at(1), header("claude", 0, { model: "opus", effort: "medium" }).data, false);
    events = foldHeaderEvents(events, at(9), header("claude", 0, { mode: "auto_edit" }).data, false);
    expect(events).toEqual([{ at: at(1), runtimeEpoch: 0, ...claude }]);
    events = foldHeaderEvents(events, at(10), header("codex", 1, { model: "gpt-6.2-sol", effort: "high" }).data, false);
    events = foldHeaderEvents(events, at(30), header("codex", 1, { title: "renamed" }).data, false);
    events = foldHeaderEvents(events, at(40), header("claude", 2, { model: "opus", effort: "medium" }).data, false);
    expect(events.map(({ at: point, runtimeEpoch, runtime }) => [point.seq, runtimeEpoch, runtime])).toEqual([[1, 0, "Claude Code"], [10, 1, "Codex"], [40, 2, "Claude Code"]]);
  });

  test("a switch back to the first runtime is a new epoch and a new event", () => {
    const events = foldHeaderEvents([event(at(1), claude, 0)], at(5), header("claude", 1, { model: "opus" }).data, false);
    expect(events).toHaveLength(2);
  });

  test("a header known only through a snapshot: epoch 0 covers the whole history, a later epoch only what follows", () => {
    const plain = foldHeaderEvents([], at(1, 3), header("claude", 0, { model: "opus" }).data, true);
    expect(plain[0]!.at).toEqual({ epoch: 0, seq: 0 });
    const moved = foldHeaderEvents([], at(1, 3), header("codex", 2, { model: "gpt-6.2-sol" }).data, true);
    expect(moved[0]!.at).toEqual({ epoch: 3, seq: 2 });
  });
});

describe("what a stored header gives", () => {
  test("the events the fold kept, validated", () => {
    const events = [event(at(1), claude, 0), event(at(10), codex, 1)];
    expect(storedEvents({ ...header("codex", 1), runtimeEvents: events })).toEqual(events);
    expect(storedEvents({ ...header("codex", 1), runtimeEvents: [{ at: { epoch: -1, seq: 1 }, runtimeEpoch: 0 }, 7, null] })).toEqual([]);
  });

  test("a header stored before the fold kept them: epoch 0 is the whole thread, a later epoch needs its start (settingsStart)", () => {
    expect(storedEvents(header("claude", 0, { model: "opus" }))).toEqual([{ at: { epoch: 0, seq: 0 }, runtimeEpoch: 0, runtime: "Claude Code", model: "opus" }]);
    expect(storedEvents(header("codex", 2))).toEqual([]);
    expect(storedEvents({ ...header("codex", 2), settingsStart: { epoch: 0, seq: 7 } })).toEqual([{ at: { epoch: 0, seq: 7 }, runtimeEpoch: 2, runtime: "Codex" }]);
    expect(storedEvents({})).toEqual([]);
  });
});

describe("runLabelsOf", () => {
  const row = (item: { kind: string; status?: string; data?: Record<string, unknown> }, seq: number, extra: Record<string, number> = {}) =>
    ({ item: { data: {}, ...item }, position: { epoch: 0, seq, ...extra } });

  test("reads the runs and the settings notices from the rows, and the runtimes from the header's events", () => {
    const stored = { ...header("codex", 1), runtimeEvents: [event(at(1), claude, 0), event(at(20), codex, 1)] };
    const labels: RunLabels = runLabelsOf(stored, [
      row({ kind: "run" }, 3), row({ kind: "notice", status: "completed", data: { code: "settings_changed", model: "haiku", effort: "low" } }, 5),
      row({ kind: "run" }, 8), row({ kind: "run" }, 22),
      // Not settings changes: another notice code, and one still running.
      row({ kind: "notice", status: "completed", data: { code: "runtime_handoff" } }, 21),
      row({ kind: "notice", status: "running", data: { code: "settings_changed", model: "x" } }, 4),
    ]);
    expect(labels.map(({ at: point, runtime, model, effort }) => [point.seq, runtime, model, effort])).toEqual([
      [1, "Claude Code", "opus", "medium"], [8, "Claude Code", "haiku", "low"], [20, "Codex", "gpt-6.2-sol", "high"],
    ]);
  });

  test("a run rewritten in place keeps its first position; a notice edited later keeps where it began", () => {
    const stored = { ...header("claude", 0), runtimeEvents: [event(at(1), claude, 0)] };
    const labels = runLabelsOf(stored, [
      row({ kind: "run" }, 40, { firstEpoch: 0, firstSeq: 7 }),
      row({ kind: "notice", status: "completed", data: { code: "settings_changed", effort: "high" } }, 50, { firstEpoch: 0, firstSeq: 3 }),
    ]);
    expect(labelAt(labels, at(7))).toEqual({ runtime: "Claude Code", model: "opus", effort: "high" });
  });
});
