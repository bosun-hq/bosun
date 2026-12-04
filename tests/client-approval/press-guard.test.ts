// Press protection of a decision button (apps/client/src/ui/press-guard.ts): pure, no UI. A fake clock and fake timers drive it.
import { expect, test } from "bun:test";
import { createPressGuard, decisionCooldown, PRESS_GUARD_MS, pointerTracker } from "../../apps/client/src/ui/press-guard";

function rig(key = "R1") {
  let t = 10_000;
  const due: { at: number; run: () => void; id: number }[] = [];
  let next = 0;
  const timers = {
    set: (run: () => void, ms: number) => { const id = ++next; due.push({ at: t + ms, run, id }); return id; },
    clear: (id: unknown) => { const i = due.findIndex((d) => d.id === id); if (i >= 0) due.splice(i, 1); },
  };
  const advance = (ms: number) => {
    t += ms;
    for (const d of due.filter((x) => x.at <= t)) { due.splice(due.indexOf(d), 1); d.run(); }
  };
  const pointer = pointerTracker(() => t);
  let changes = 0;
  const guard = createPressGuard({ key, now: () => t, timers, pointer, onChange: () => { changes++; } });
  return { guard, advance, pointer, changes: () => changes };
}

test("500 ms is the one named delay, and a new guard is off until it passed", () => {
  expect(PRESS_GUARD_MS).toBe(500);
  const { guard, advance } = rig();
  expect(guard.armed()).toBe(false);
  expect(guard.reason()).toBe("mount");
  advance(PRESS_GUARD_MS - 1);
  expect(guard.armed()).toBe(false);
  advance(1);
  expect(guard.armed()).toBe(true);
  expect(guard.reason()).toBe("");
});

test("a press during the delay decides nothing, pointer or not; after it a down and up on the same button decides once", () => {
  const { guard, advance } = rig();
  guard.down("approve", "R1");
  expect(guard.press("approve", "R1")).toBe(false);
  expect(guard.press("approve", "R1")).toBe(false);
  advance(PRESS_GUARD_MS);
  guard.down("approve", "R1");
  expect(guard.press("approve", "R1")).toBe(true);
  // The press-down is used up: the same release cannot decide twice.
  expect(guard.press("approve", "R1")).toBe(true); // a key press (no down) is a separate press
});

test("a press-down inside the delay is not completed by a release after it", () => {
  const { guard, advance } = rig();
  guard.down("approve", "R1");
  advance(PRESS_GUARD_MS + 50);
  expect(guard.armed()).toBe(true);
  expect(guard.press("approve", "R1")).toBe(false);
});

test("down on one button and release on another decides nothing", () => {
  const { guard, advance } = rig();
  advance(PRESS_GUARD_MS);
  guard.down("approve", "R1");
  expect(guard.press("decline", "R1")).toBe(false);
});

test("a card replaced between down and up: the release never decides the new request, and the old handler is stale", () => {
  const { guard, advance } = rig();
  advance(PRESS_GUARD_MS);
  guard.down("approve", "R1");
  guard.setKey("R2");
  expect(guard.reason()).toBe("request");
  advance(PRESS_GUARD_MS);
  // The re-arm dropped the press-down: nothing is left of it for the new request's button to complete.
  guard.down("approve", "R1");
  expect(guard.press("approve", "R2")).toBe(false);
  // And a handler made for R1 does not decide R2.
  guard.down("approve", "R1");
  expect(guard.press("approve", "R1")).toBe(false);
});

test("a press-down bound to R1 never decides R2 even when the key changed back and forth inside armed time", () => {
  const { guard, advance } = rig();
  advance(PRESS_GUARD_MS);
  guard.down("approve", "R1");
  guard.setKey("R2");
  advance(PRESS_GUARD_MS);
  expect(guard.press("approve", "R2")).toBe(false); // the down of R1 died with the re-arm: its release decides nothing
  expect(guard.press("approve", "R2")).toBe(true); // and is used up: the next press with no down is the keyboard/AX path
  guard.down("approve", "R2");
  guard.setKey("R3");
  advance(PRESS_GUARD_MS);
  guard.down("approve", "R2");
  expect(guard.press("approve", "R3")).toBe(false);
});

test("a key or an assistive press has no down: it decides only when armed, for the current request, with no pointer in progress", () => {
  const { guard, advance, pointer } = rig();
  expect(guard.press("approve", "R1")).toBe(false);
  advance(PRESS_GUARD_MS);
  expect(guard.press("approve", "R1")).toBe(true);
  // A handler made for a request that is no longer current never decides the new one.
  guard.setKey("R2");
  advance(PRESS_GUARD_MS);
  expect(guard.press("approve", "R1")).toBe(false);
  expect(guard.press("approve", "R2")).toBe(true);
  // A mouse button held down somewhere: an overlapping press is a pointer release that began elsewhere.
  pointer.down();
  expect(guard.press("approve", "R2")).toBe(false);
  pointer.up();
  expect(guard.press("approve", "R2")).toBe(false);
  advance(200);
  expect(guard.press("approve", "R2")).toBe(true);
});

test("a position change or a scroll re-arms and drops a press-down in progress", () => {
  const { guard, advance } = rig();
  advance(PRESS_GUARD_MS);
  guard.down("approve", "R1");
  guard.rearm("position");
  expect(guard.armed()).toBe(false);
  expect(guard.reason()).toBe("position");
  advance(PRESS_GUARD_MS);
  expect(guard.press("approve", "R1")).toBe(false); // the dead down is used up by its own release
  expect(guard.press("approve", "R1")).toBe(true); // armed, no down any more: the key path
  guard.rearm("scroll");
  guard.down("approve", "R1");
  expect(guard.press("approve", "R1")).toBe(false);
});

test("a card that was still for 5 s and then moves is off again for the whole delay", () => {
  const { guard, advance } = rig();
  advance(5_000);
  expect(guard.armed()).toBe(true);
  guard.rearm("position");
  advance(PRESS_GUARD_MS - 1);
  guard.down("approve", "R1");
  expect(guard.press("approve", "R1")).toBe(false);
  advance(1);
  guard.down("approve", "R1");
  expect(guard.press("approve", "R1")).toBe(true);
});

test("setting the same key again is not a change", () => {
  const { guard, advance } = rig();
  advance(PRESS_GUARD_MS);
  guard.setKey("R1");
  expect(guard.armed()).toBe(true);
});

test("the view hears when the guard becomes armed", () => {
  const { guard, advance, changes } = rig();
  const before = changes();
  advance(PRESS_GUARD_MS);
  expect(changes()).toBeGreaterThan(before);
  expect(guard.armed()).toBe(true);
});

test("a cancelled press-down (the pointer lifted elsewhere) leaves no binding, but never drops a newer one", () => {
  const { guard, advance } = rig();
  advance(PRESS_GUARD_MS);
  const first = guard.down("approve", "R1");
  const second = guard.down("approve", "R1");
  guard.cancel(first);
  expect(guard.press("approve", "R1")).toBe(true);
  guard.down("decline", "R1");
  guard.cancel(second);
  expect(guard.press("decline", "R1")).toBe(true);
});

test("a disposed guard decides nothing", () => {
  const { guard, advance } = rig();
  advance(PRESS_GUARD_MS);
  guard.dispose();
  expect(guard.press("approve", "R1")).toBe(false);
});

test("the delay is read at every re-arm", () => {
  let ms = 500;
  let t = 0;
  const guard = createPressGuard({ key: "R", now: () => t, delayMs: () => ms, timers: { set: () => 0, clear: () => {} }, pointer: pointerTracker(() => t) });
  t = 500;
  expect(guard.armed()).toBe(true);
  ms = 40;
  guard.rearm("position");
  t = 539;
  expect(guard.armed()).toBe(false);
  t = 540;
  expect(guard.armed()).toBe(true);
});

test("a press-down held across a re-arm is dead: its release never decides, even long after, and is not taken for a key press", () => {
  const { guard, advance } = rig();
  advance(PRESS_GUARD_MS);
  guard.down("approve", "R1");
  guard.setKey("R1b");
  advance(1700);
  expect(guard.armed()).toBe(true);
  // The release arrives with the pointer tracker long stale (no touch end seen): still no decision, and the dead down is used up.
  expect(guard.press("approve", "R1b")).toBe(false);
  expect(guard.press("approve", "R1b")).toBe(true);
});

test("a position re-arm during a hold kills the press-down just the same", () => {
  const { guard, advance } = rig();
  advance(PRESS_GUARD_MS);
  guard.down("approve", "R1");
  guard.rearm("position");
  advance(PRESS_GUARD_MS * 4);
  expect(guard.press("approve", "R1")).toBe(false);
});

test("a guard resumed from an earlier one (the list re-created the card) is armed or not exactly as that one was", () => {
  let t = 1000;
  const timers = { set: () => 0, clear: () => {} };
  const pointer = pointerTracker(() => t);
  const first = createPressGuard({ key: "R1", now: () => t, timers, pointer });
  const armedAt = first.armedAt();
  t = 1200;
  const resumed = createPressGuard({ key: "R1", now: () => t, timers, pointer, resume: armedAt });
  expect(resumed.armed()).toBe(false);
  t = 1500;
  expect(resumed.armed()).toBe(true);
  // A fresh request has no such memory.
  const fresh = createPressGuard({ key: "R2", now: () => t, timers, pointer });
  expect(fresh.armed()).toBe(false);
});

test("a click count of two or more is not for the guard to see: it only judges the press-down binding", () => {
  const { guard, advance } = rig();
  advance(PRESS_GUARD_MS);
  guard.down("approve", "R1");
  expect(guard.press("approve", "R1")).toBe(true);
});

test("a position or scroll re-arm holds the pointer but not a key or an assistive press; a mount or request re-arm holds both", () => {
  const { guard, advance } = rig();
  advance(PRESS_GUARD_MS);
  guard.rearm("position");
  expect(guard.armed()).toBe(false);
  expect(guard.keyArmed()).toBe(true);
  expect(guard.press("approve", "R1")).toBe(true);
  guard.down("approve", "R1");
  expect(guard.press("approve", "R1")).toBe(false);
  advance(PRESS_GUARD_MS);
  guard.rearm("scroll");
  expect(guard.press("approve", "R1")).toBe(true);
  guard.setKey("R2");
  expect(guard.keyArmed()).toBe(false);
  expect(guard.press("approve", "R2")).toBe(false);
  advance(PRESS_GUARD_MS);
  expect(guard.keyArmed()).toBe(true);
});

test("a narrowing button is held for the pointer by the request's own delay and its press-down, not by moves", () => {
  const { guard, advance } = rig();
  expect(guard.judge("decline", "R1", true)).toBe(false);
  advance(PRESS_GUARD_MS);
  // A position re-arm kills the pointer press-down of an ordinary button, not a narrowing one.
  guard.down("decline", "R1");
  guard.rearm("position");
  expect(guard.judge("decline", "R1", true)).toBe("narrow");
  guard.down("approve", "R1");
  guard.rearm("position");
  expect(guard.judge("approve", "R1")).toBe(false);
  // A request re-write kills both.
  advance(PRESS_GUARD_MS);
  guard.down("decline", "R1");
  guard.setKey("R1b");
  expect(guard.judge("decline", "R1b", true)).toBe(false);
  // And a press-down inside the request's delay is not completed after it.
  guard.down("decline", "R1b");
  advance(PRESS_GUARD_MS);
  expect(guard.judge("decline", "R1b", true)).toBe(false);
  // Another button's press-down does not count.
  guard.down("approve", "R1b");
  expect(guard.judge("decline", "R1b", true)).toBe(false);
});

test("refused presses never start the double-click window: clicks at 0.2 s, 0.45 s and 0.6 s decide at 0.6 s", () => {
  const { guard, advance } = rig();
  const click = (button = "approve") => { guard.down(button, "R1"); return guard.judge(button, "R1"); };
  advance(200);
  expect(click()).toBe(false);
  advance(250);
  expect(click()).toBe(false);
  advance(150);
  expect(click()).toBe("pointer");
});

test("clicking every 300 ms from the card's appearance is not refused forever: the first click after the delay decides, the one 300 ms after it is a double click", () => {
  const { guard, advance } = rig();
  const decided: number[] = [];
  for (let t = 0; t <= 3000; t += 300) {
    guard.down("approve", "R1");
    const kind = guard.judge("approve", "R1");
    if (kind === "pointer") { decided.push(t); guard.ran("approve"); }
    advance(300);
  }
  // 0 and 300 ms are inside the delay; the first click after it decides (on a real card that ends it: the card becomes a receipt);
  // the next one, 300 ms later, is a double click and is refused.
  expect(decided[0]).toBe(600);
  guard.down("approve", "R1");
  expect(decided.includes(900)).toBe(false);
});

test("a second press right after a press that ran is a double click, for an ordinary and a narrowing button; a key press is not", () => {
  const { guard, advance } = rig();
  advance(PRESS_GUARD_MS);
  guard.down("approve", "R1");
  expect(guard.judge("approve", "R1")).toBe("pointer");
  guard.ran("approve");
  advance(100);
  guard.down("approve", "R1");
  expect(guard.judge("approve", "R1")).toBe("double");
  advance(300);
  guard.down("approve", "R1");
  expect(guard.judge("approve", "R1")).toBe("pointer");
  guard.down("decline", "R1");
  expect(guard.judge("decline", "R1", true)).toBe("narrow");
  guard.ran("decline");
  advance(100);
  guard.down("decline", "R1");
  expect(guard.judge("decline", "R1", true)).toBe("double");
  // A key or assistive press is never a double click on the same card.
  expect(guard.judge("approve", "R1")).toBe("key");
});

test("a rapid follow-up press after deciding R1 cannot fall through onto R2 (pointer, narrow decline, or key)", () => {
  let t = 10_000;
  const timers = { set: () => 0, clear: () => {} };
  const pointer = pointerTracker(() => t);
  const cooldown = decisionCooldown(() => t);
  const first = createPressGuard({ key: "R1", now: () => t, timers, pointer, cooldown });
  const second = createPressGuard({ key: "R2", now: () => t, timers, pointer, cooldown });

  t += PRESS_GUARD_MS;
  first.down("approve", "R1");
  expect(first.judge("approve", "R1")).toBe("pointer");
  first.ran("approve");

  // 120 ms later, R2 has slid under the pointer: every rapid decision path on R2 is refused.
  t += 120;
  second.down("approve", "R2");
  expect(second.judge("approve", "R2")).toBe("double");
  second.down("decline", "R2");
  expect(second.judge("decline", "R2", true)).toBe("double");
  expect(second.judge("approve", "R2")).toBe("double");

  // Once the full PRESS_GUARD_MS cooldown passes after R1's decision, R2 can be decided cleanly.
  t += PRESS_GUARD_MS - 120;
  second.down("approve", "R2");
  expect(second.judge("approve", "R2")).toBe("pointer");
});

