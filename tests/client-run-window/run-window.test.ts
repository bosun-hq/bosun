// The window of an opened run (data/run-window.ts): a run of 12 steps or fewer shows them all; a longer one shows its newest 8 and
// every failed and still-running step in order, with `前面 N 步` / `中间 N 步` lines that reveal 50 at a time; a run that opened
// by itself on a failure shows only the failures and the step before each. Pure, like the module: apps/client is ignored by
// `bun test`, so this file lives here.
import { expect, test } from "bun:test";
import {
  followTail, holdTail, HELD_MAX, lineLabel, lineText, pinsLabel, pinsText, reveal, revealPins, revealStep, showAll, windowLabel, windowOf, WINDOW_LIMIT, WINDOW_REVEAL, WINDOW_TAIL,
  type WindowState, type WindowStep,
} from "../../apps/client/src/data/run-window";

const steps = (count: number, failed: number[] = [], running: number[] = []): WindowStep[] =>
  Array.from({ length: count }, (_, i) => ({ id: `s${i}`, failed: failed.includes(i), running: running.includes(i) }));
const ids = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `s${from + i}`);

test("a run of 12 steps or fewer shows every step and no line", () => {
  for (const count of [0, 1, 8, 12]) {
    const view = windowOf(steps(count, [2], [3]));
    expect(view.mode).toBe("all");
    expect(view.ids).toEqual(ids(0, count));
    expect(view.lines).toEqual([]);
    expect(view.hidden).toBe(0);
    expect(view.total).toBe(count);
  }
  // Failing does not change that, even when the run opened by itself.
  expect(windowOf(steps(12, [5]), {}, true).ids).toEqual(ids(0, 12));
});

test("13 steps: the newest 8 and one 前面 line holding the 5 before them", () => {
  const view = windowOf(steps(13));
  expect(view.mode).toBe("window");
  expect(view.ids).toEqual(ids(5, 13));
  expect(view.lines).toEqual([{ key: "s0", kind: "front", hidden: 5, before: "s5" }]);
  expect(view.hidden).toBe(5);
  expect(WINDOW_LIMIT).toBe(12);
  expect(WINDOW_TAIL).toBe(8);
});

test("every failed and still-running step is shown, in order, with a 中间 line between the blocks", () => {
  for (const count of [30, 200, 1000]) {
    const failed = count > 41 ? [3, 40, 41] : [3];
    const view = windowOf(steps(count, failed, [10]));
    expect(view.ids).toEqual([...new Set(["s3", "s10", ...failed.map(i => `s${i}`), ...ids(count - 8, count)])].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))));
    expect(view.ids).toEqual([...view.ids].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))));
    // Lines add up: shown + hidden = total, and each line's `before` is a shown step.
    expect(view.ids.length + view.lines.reduce((sum, line) => sum + line.hidden, 0)).toBe(count);
    for (const line of view.lines) expect(view.ids).toContain(line.before);
    expect(view.lines[0]!.kind).toBe("front");
    expect(view.lines[0]!.key).toBe("s0");
    expect(view.lines.slice(1).every(line => line.kind === "middle")).toBe(true);
  }
  const view = windowOf(steps(30, [3], [10]));
  expect(view.lines.map(line => [line.kind, line.hidden, line.before])).toEqual([["front", 3, "s3"], ["middle", 6, "s10"], ["middle", 11, "s22"]]);
});

test("a failed step in the newest block adds nothing and one just before it leaves no line", () => {
  const view = windowOf(steps(30, [22, 23], [29]));
  expect(view.ids).toEqual(ids(22, 30));
  expect(view.lines).toEqual([{ key: "s0", kind: "front", hidden: 22, before: "s22" }]);
});

test("a press on a line shows the next 50 hidden steps nearest the rows after it; the line keeps its key", () => {
  let state: WindowState = {};
  const total = steps(200);
  let view = windowOf(total, state);
  expect(view.lines).toEqual([{ key: "s0", kind: "front", hidden: 192, before: "s192" }]);
  state = reveal(total, state, "s0");
  view = windowOf(total, state);
  expect(view.ids).toEqual(ids(142, 200));
  expect(view.lines).toEqual([{ key: "s0", kind: "front", hidden: 142, before: "s142" }]);
  expect(lineText(view.lines[0]!)).toBe("前面 142 步");
  state = reveal(total, state, "s0");
  state = reveal(total, state, "s0");
  view = windowOf(total, state);
  expect(view.lines).toEqual([{ key: "s0", kind: "front", hidden: 42, before: "s42" }]);
  // The last press shows what is left (fewer than 50) and the line is gone.
  state = reveal(total, state, "s0");
  view = windowOf(total, state);
  expect(view.ids).toEqual(ids(0, 200));
  expect(view.lines).toEqual([]);
  expect(WINDOW_REVEAL).toBe(50);
});

test("a 中间 line reveals the 50 nearest the rows after it and leaves its own key and the other lines alone", () => {
  const total = steps(300, [5, 200]);
  let state: WindowState = {};
  let view = windowOf(total, state);
  expect(view.lines.map(line => [line.key, line.kind, line.hidden])).toEqual([["s0", "front", 5], ["s6", "middle", 194], ["s201", "middle", 91]]);
  state = reveal(total, state, "s6");
  view = windowOf(total, state);
  expect(view.lines.map(line => [line.key, line.kind, line.hidden, line.before])).toEqual([["s0", "front", 5, "s5"], ["s6", "middle", 144, "s150"], ["s201", "middle", 91, "s292"]]);
  expect(view.ids.slice(0, 3)).toEqual(["s5", "s150", "s151"]);
  expect(view.ids.length).toBe(1 + 50 + 1 + 8);
  // An unknown key is no press.
  expect(reveal(total, state, "nope")).toBe(state);
});

test("a revealed step stays while the run grows at its end, in order, and the window slides over the newest block", () => {
  const first = steps(30);
  const state = reveal(first, {}, "s0");
  const before = windowOf(first, state).ids;
  for (const count of [31, 32, 40, 200, 1000]) {
    const grown = steps(count);
    const view = windowOf(grown, state);
    // What was revealed is still shown; the newest 8 of the longer run are shown; the order is the run's.
    for (const shown of ids(0, 30).filter(id => before.includes(id) && Number(id.slice(1)) < 22)) expect(view.ids).toContain(shown);
    expect(view.ids.slice(-WINDOW_TAIL)).toEqual(ids(count - 8, count));
    expect([...view.ids].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))).toEqual(view.ids);
  }
});

test("a held tail grows with the run instead of sliding, so the rows being read keep their place; following slides it again", () => {
  const first = steps(40);
  let state: WindowState = holdTail(first, {});
  expect(state.from).toBe("s32");
  const grown = steps(43);
  const view = windowOf(grown, state);
  expect(view.ids).toEqual(ids(32, 43));
  expect(view.lines).toEqual([{ key: "s0", kind: "front", hidden: 32, before: "s32" }]);
  // Holding again changes nothing; a short run pins its first step (see the 9 to 12 step test).
  expect(holdTail(grown, state)).toBe(state);
  expect(holdTail(steps(12), {})).toEqual({ from: "s0" });
  state = followTail(state);
  expect(state).toEqual({});
  expect(windowOf(grown, state).ids).toEqual(ids(35, 43));
  expect(followTail({})).toEqual({});
});

test("a step that settled drops out of the window unless it is new enough, and a running one is always shown", () => {
  const running = windowOf(steps(30, [], [12]));
  expect(running.ids).toContain("s12");
  const settled = windowOf(steps(30));
  expect(settled.ids).not.toContain("s12");
});

test("revealStep extends the window with just that step; a step already shown or unknown changes nothing", () => {
  const total = steps(200);
  const state = revealStep(total, {}, "s100");
  const view = windowOf(total, state);
  expect(view.ids).toEqual(["s100", ...ids(192, 200)]);
  expect(view.lines.map(line => [line.key, line.kind, line.hidden, line.before])).toEqual([["s0", "front", 100, "s100"], ["s101", "middle", 91, "s192"]]);
  expect(revealStep(total, state, "s100")).toBe(state);
  expect(revealStep(total, {}, "s199")).toEqual({});
  expect(revealStep(total, {}, "missing")).toEqual({});
  // Idempotent: the same state gives the same view.
  expect(windowOf(total, state)).toEqual(windowOf(total, { ...state }));
});

test("a run that opened by itself on a failure shows only the failed steps and the one before each, no lines", () => {
  for (const count of [13, 30, 200, 1000]) {
    const total = steps(count, [7, 8, count - 1]);
    const view = windowOf(total, {}, true);
    expect(view.mode).toBe("failures");
    expect(view.ids).toEqual(["s6", "s7", "s8", `s${count - 2}`, `s${count - 1}`]);
    expect(view.lines).toEqual([]);
    expect(view.hidden).toBe(count - 5);
    expect(view.total).toBe(count);
  }
  // A failure at the very start has no step before it.
  expect(windowOf(steps(20, [0]), {}, true).ids).toEqual(["s0"]);
  // The reader's own choice (not auto) is the ordinary window.
  expect(windowOf(steps(30, [7]), {}, false).mode).toBe("window");
});

test("查看全部 leaves the failures view for the ordinary window; a search hit in the failures view adds just that step", () => {
  const total = steps(200, [7]);
  const all = windowOf(total, showAll({}), true);
  expect(all.mode).toBe("window");
  expect(all.ids).toEqual(["s7", ...ids(192, 200)]);
  expect(showAll({ all: true })).toEqual({ all: true });
  const hit = revealStep(total, {}, "s120", true);
  expect(windowOf(total, hit, true).ids).toEqual(["s6", "s7", "s120"]);
});

test("the labels say the real total and what is shown; the line label says how many a press shows", () => {
  expect(windowLabel(windowOf(steps(5)))).toBe("步骤列表，共 5 步");
  expect(windowLabel(windowOf(steps(200)))).toBe("步骤列表，共 200 步，显示其中 8 步");
  // Everything revealed is the whole list again.
  expect(windowLabel(windowOf(steps(13), { shown: ids(0, 5) }))).toBe("步骤列表，共 13 步");
  expect(lineLabel({ kind: "front", hidden: 192 })).toBe("显示前面的 50 步，还有 142 步没有显示");
  expect(lineLabel({ kind: "middle", hidden: 30 })).toBe("显示中间的 30 步");
  expect(lineText({ kind: "middle", hidden: 30 })).toBe("中间 30 步");
});

test("a 1,000-step run with scattered failures is windowed in one pass and every id is unique", () => {
  const failed = Array.from({ length: 40 }, (_, i) => i * 25 + 3);
  const total = steps(1000, failed, [999]);
  const view = windowOf(total, {});
  expect(new Set(view.ids).size).toBe(view.ids.length);
  expect(view.ids.length).toBe(40 + 8 - (failed.includes(999) ? 1 : 0));
  expect(view.lines.length).toBe(41);
  // Reveal every line to the end: all 1,000 steps, no line.
  let state: WindowState = {};
  for (let guard = 0; guard < 100 && windowOf(total, state).lines.length; guard++) {
    const line = windowOf(total, state).lines[0]!;
    state = reveal(total, state, line.key);
  }
  expect(windowOf(total, state).ids).toEqual(ids(0, 1000));
});

test("at most 50 failed and running steps are pinned: running first, then failed, newest first; the rest are a pins line", () => {
  const failed = Array.from({ length: 200 }, (_, i) => i * 2);          // every even step of 400
  const total = steps(400, failed, [10, 11]);
  const view = windowOf(total, {});
  expect(view.mode).toBe("window");
  // The newest 8 are shown anyway; of the other 192 failed steps the newest 48 are pinned, with the two running ones first.
  const pinned = view.ids.filter(id => Number(id.slice(1)) < 392);
  expect(pinned.length).toBe(50);
  expect(pinned).toContain("s10");
  expect(pinned).toContain("s11");
  expect(pinned).toContain("s390");
  expect(pinned).not.toContain("s0");
  expect(view.pinsHidden).toBe(147);
  expect(view.ids.length).toBe(50 + 8);
  expect(pinsText(view)).toBe("还有 147 个失败/运行中");
  expect(pinsLabel(view)).toBe("还有 147 个失败/运行中，显示其中 50 个");
  // A press adds 50 more; the last press shows the rest and the line is gone.
  let state: WindowState = revealPins({});
  expect(windowOf(total, state).pinsHidden).toBe(97);
  expect(windowOf(total, state).ids.length).toBe(100 + 8);
  state = revealPins(revealPins(state));
  expect(windowOf(total, state).pinsHidden).toBe(0);
  expect(windowOf(total, state).ids.length).toBe(197 + 8);
});

test("the failures-only view pins at most 50 failures too, with the step before each", () => {
  const failed = Array.from({ length: 120 }, (_, i) => 10 + i * 3);
  const total = steps(500, failed);
  const view = windowOf(total, {}, true);
  expect(view.mode).toBe("failures");
  expect(view.ids.filter(id => total.find(step => step.id === id)!.failed).length).toBe(50);
  expect(view.ids.length).toBe(100);
  expect(view.ids).toContain(`s${failed.at(-1)}`);
  expect(view.ids).toContain(`s${failed.at(-1)! - 1}`);
  expect(view.pinsHidden).toBe(70);
  expect(pinsText(view)).toBe("还有 70 个失败");
  expect(windowOf(total, revealPins({}), true).pinsHidden).toBe(20);
});

test("a step hidden by the pin cap is still opened by exactly that step when it is jumped to", () => {
  const total = steps(300, Array.from({ length: 100 }, (_, i) => i));
  const before = windowOf(total, {});
  expect(before.ids).not.toContain("s3");
  const state = revealStep(total, {}, "s3");
  const view = windowOf(total, state);
  expect(view.ids).toContain("s3");
  expect(view.ids.length).toBe(before.ids.length + 1);
  expect(view.pinsHidden).toBe(before.pinsHidden - 1);
});

test("a reader away from a 9 to 12 step run keeps every row when the 13th step arrives (no flip from all to a window)", () => {
  const state = holdTail(steps(10), {});
  expect(state.from).toBe("s0");
  expect(holdTail(steps(0), {})).toEqual({});
  for (const count of [11, 12, 13, 14, 40]) {
    const view = windowOf(steps(count), state);
    expect(view.ids).toEqual(ids(0, count));
    expect(view.lines).toEqual([]);
  }
  // Following again: the 13th step makes the window.
  expect(windowOf(steps(13), followTail(state)).ids).toEqual(ids(5, 13));
});

test("a held block is capped: past HELD_MAX rows it slides again and the rows left behind are one 前面 line", () => {
  const state = holdTail(steps(40), {});
  const view = windowOf(steps(40 + 500), state);
  expect(view.ids.length).toBe(HELD_MAX);
  expect(view.ids.at(-1)).toBe("s539");
  expect(view.ids[0]).toBe(`s${540 - HELD_MAX}`);
  expect(view.lines).toEqual([{ key: "s0", kind: "front", hidden: 540 - HELD_MAX, before: `s${540 - HELD_MAX}` }]);
  // Below the cap it still grows.
  expect(windowOf(steps(40 + 100), state).ids.length).toBe(100 + 8);
});

test("the failures-only view also shows the newest running step, one row, so a live run's progress is visible", () => {
  const view = windowOf(steps(100, [10], [90, 95]), {}, true);
  expect(view.mode).toBe("failures");
  expect(view.ids).toEqual(["s9", "s10", "s95"]);
  expect(windowOf(steps(100, [10]), {}, true).ids).toEqual(["s9", "s10"]);
});

test("adjacent failures shown as the step before another are not counted as hidden by the pins line", () => {
  const failed = Array.from({ length: 80 }, (_, i) => 10 + i);   // s10 .. s89 all failed
  const view = windowOf(steps(200, failed), {}, true);
  // The newest 50 failed (s40 .. s89) and s39, the step before s40, which is a failed step too: 51 shown, 29 hidden.
  expect(view.ids.length).toBe(51);
  expect(view.ids[0]).toBe("s39");
  expect(view.pinsHidden).toBe(29);
  expect(pinsText(view)).toBe("还有 29 个失败");
});
