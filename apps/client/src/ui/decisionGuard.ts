// The views' side of press protection (press-guard.ts has the rules): one guard per card, its buttons' touch and press handlers,
// and what re-arms it that only a view can see: where the BUTTONS' rows are on screen (their page position, so layout shifts and scrolls
// alike) and the window's pointer.
//
//   const guard = decisionGuard({ key: () => `${item().id}|${item().request}|${item().approvalBind}` });
//   <View ref={guard.rowRef} onLayout={guard.onLayout} ...>      the row of decision buttons (`guard.row()` for each further row)
//     <Button disabled={guard.locked() || busy()} press={guard.press("approve", () => void approve())} />
//
// `locked()` is the buttons' not-yet-active state for the KEYBOARD and assistive technology (dimmed and disabled): the card has only
// just appeared or its request was re-written. It never includes a position check or a failed measure: the key path has no position rule.
// A POINTER press waits as well after the buttons moved: the buttons are then only dimmed (`press.dim()`), not disabled, so a focused ⏎
// still works while content above a card keeps streaming and the mouse waits.
// `press(button, run)` gives the handlers of one button: press-down binds the button and the request, the press decides only with that
// binding, and a pointer press only after one more measure of the PRESSED button's row says it is where it was at press-down and when
// the buttons were last armed (nsh has no synchronous measure, so the decision waits for it). A measure that FAILS (rejects, never
// answers, takes over 400 ms) is not a move: the press then decides only if the row was seen standing still a moment ago (see `fallback`);
// otherwise the buttons dim for a moment (a visible "not now") and the person clicks again. `press(button, run, { narrow: true })` is for
// a button that only narrows (拒绝, 停止这一轮): the pointer is held by the request's own delay and the press-down binding, not by moves.
import { cleanup, effect, signal, untracked, type ViewRef } from "nsh";
import { monotonic } from "./cards/clock";
import { createPressGuard, decisionCooldown, PRESS_GUARD_MS, type PressGuard, type RearmReason, windowPointer } from "./press-guard";

/** A short stable tag of a request key for the trace: the key carries ids, binds and pairing data a stored trace must not hold. */
const tag = (text: string): string => {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, "0");
};

/** The touch and press handlers of one decision button. */
export type PressProps = {
  onPress: (e?: { clickCount?: number }) => void; onTouchStart: () => void; onTouchEnd: () => void; onTouchCancel: () => void;
  /** The buttons are dimmed for the pointer (they moved a moment ago) though a key may still decide. Reactive. */
  dim: () => boolean;
};
/** A row of decision buttons to measure: spread `ref` and `onLayout` on its view, pass the handle to `press` for the buttons in it. */
export type RowHandle = { ref: (view: ViewRef | null | undefined) => void; onLayout: () => void; handle: unknown };

/** How often the buttons' place is read while a card is up or has recently moved. Events usually say it sooner; the press itself measures once more. */
const WATCH_MS = 120;
/** How often once the card has been armed and still for a while (any layout event or touch brings the fast poll back). */
const WATCH_STILL_MS = 500;
const STILL_AFTER_MS = 2000;
/** A move of less than this (points) is rounding, not a move. */
const MOVED = 1;
/** A measure that does not come back in this long is a failure. */
const MEASURE_MS = 400;
/** A card the list re-creates (it does that on timeline pushes) takes over the state of its predecessor if that was last seen this recently. */
const REMEMBER_MS = 5000;
/** A successor that has not been able to measure its rows in this long stops being held for the pointer by that. */
const UNMEASURED_MS = 2000;
/** The fallback of a failed press-time measure needs the rows seen still this recently (plus one poll interval) and this many stable looks since arming. */
const FRESH_MS = 150;
const STABLE_LOOKS = 2;
/** This many press-time measures in a row that fail for one row, and the press is allowed (armed, press-down intact). */
const UNMEASURABLE_PRESSES = 3;
/** How long a refused press dims the buttons. */
const REFUSED_MS = 250;
/** A press-down stays bound this long after the pointer lifted (a platform may deliver the press after the release); a press this close to a touch on that button is a pointer press. */
const TOUCH_KEEP_MS = 300;

type Place = { x: number; y: number };
const memory = new Map<string, { armedAt: { pointer: number; keys: number }; places: Record<number, Place>; at: number }>();
const windowCooldown = decisionCooldown(monotonic);

/** What made a guard re-arm, for measurements and tests (`via`: mount, resume, request, layout, poll, touch, press, press-failed, caller); nothing reads it in the app. */
export const guardTrace: {
  on?: (event: { guard: number; reason: RearmReason; via: string; at: number; key: string }) => void;
  /** One event per press that reached a decision button (a verifier reads it for the native check): what kind of press it was and in what order the platform delivered it. */
  press?: (event: {
    guard: number; button: string; key: string; kind: "pointer" | "narrow" | "key" | "fallback" | "refused"; outcome: string; clickCount: number | undefined;
    touchStartAt: number | undefined; touchEndAt: number | undefined; pressAt: number; pointerDownAt: number; pointerUpAt: number;
  }) => void;
} = {};
/** Tests replace the measure (to make it reject, never answer, answer late, or report no view); nothing else sets it. */
export const guardTest: { measure?: (view: ViewRef) => Promise<{ bounds: { size: { width: number; height: number } }; pagePosition: { x: number; y: number } } | null> } = {};
let guards = 0;
/** Tests start a card as a new one: nothing remembered from an earlier card of the same request. */
export const forgetGuards = () => { memory.clear(); windowCooldown.reset(); };

const withTimeout = <T,>(make: () => Promise<T>, ms: number): Promise<T | null> =>
  new Promise((resolve) => {
    const t = setTimeout(() => resolve(null), ms);
    let promise: Promise<T>;
    try { promise = make(); } catch { clearTimeout(t); resolve(null); return; }
    void promise.then((v) => { clearTimeout(t); resolve(v); }, () => { clearTimeout(t); resolve(null); });
  });

export function decisionGuard(options: { key: () => string; delayMs?: () => number }) {
  const gid = ++guards;
  const changed = signal(0);
  // The list may hand a row it is taking away a null item for a moment before it disposes the card: the key is then the last one read.
  let lastKey = options.key();
  const keyNow = () => { try { lastKey = options.key(); } catch { /* the row is going: keep the last key */ } return lastKey; };
  const key0 = lastKey;
  const trace = (reason: RearmReason, via: string) => guardTrace.on?.({ guard: gid, reason, via, at: monotonic(), key: keyNow() });
  for (const [k, m] of memory) if (monotonic() - m.at >= REMEMBER_MS) memory.delete(k);
  const remembered = memory.get(key0);
  const remember = () => {
    const m = memory.get(keyNow()) ?? { armedAt: guard.armedAt(), places: {}, at: 0 };
    m.armedAt = guard.armedAt();
    m.at = monotonic();
    memory.set(keyNow(), m);
    return m;
  };
  const guard: PressGuard = createPressGuard({
    key: key0,
    now: monotonic,
    delayMs: options.delayMs ?? (() => PRESS_GUARD_MS),
    cooldown: windowCooldown,
    onChange: () => changed.update((n) => n + 1),
    ...(remembered && { resume: remembered.armedAt }),
    onArm: (armedAt) => { const m = memory.get(keyNow()) ?? { armedAt, places: {}, at: 0 }; m.armedAt = armedAt; m.at = monotonic(); memory.set(keyNow(), m); },
  });
  trace(remembered ? "request" : "mount", remembered ? "resume" : "mount");
  if (!remembered) remember();
  cleanup(() => { remember(); guard.dispose(); });
  // A successor that takes over an armed state has no position check until its rows have been measured once: the MOUSE waits for that
  // (never the keyboard), and never longer than UNMEASURED_MS (a view that cannot be measured at all must not hold the buttons for good).
  const unmeasured = signal(!!remembered);
  if (remembered) { const t = setTimeout(() => unmeasured.set(false), UNMEASURED_MS); cleanup(() => clearTimeout(t)); }
  // A refused press shows: the buttons dim for a moment (no motion, no text) and come back at once unless they are truly moving, so a
  // refused press never leaves a button looking enabled and dead.
  const refused = signal(false);
  let refusedTimer: ReturnType<typeof setTimeout> | undefined;
  const refuse = (via: string) => {
    trace("position", via);
    refused.set(true);
    clearTimeout(refusedTimer);
    refusedTimer = setTimeout(() => refused.set(false), REFUSED_MS);
  };
  cleanup(() => clearTimeout(refusedTimer));
  let stable = 0;
  // A different request (or the same one re-written) is a different decision.
  effect(() => {
    const next = keyNow();
    if (next !== untracked(() => guard.key())) { stable = 0; trace("request", "request"); }
    guard.setKey(next);
  });

  // Each row of buttons is measured on its own (a card can have a tool row and an actions row).
  type Row = { index: number; view?: ViewRef; place?: Place; okAt?: number; failedPresses: number };
  const rows = new Set<Row>();
  let nextRow = 0;
  let watching = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastActivity = monotonic();
  // Position only (x, y): a row that re-wraps (a focus hint appearing in a narrow pane) changes its size without moving its buttons.
  const moved = (a: Place | undefined, b: Place) => !!a && (Math.abs(a.x - b.x) > MOVED || Math.abs(a.y - b.y) > MOVED);
  const snapshot = () => new Map([...rows].filter((r) => r.place).map((r) => [r, r.place!] as const));
  const pollMs = () => guard.armed() && monotonic() - lastActivity > STILL_AFTER_MS ? WATCH_STILL_MS : WATCH_MS;
  type Seen = "still" | "moved" | "failed";
  /**
   * Reads where the rows are (all of them, or only `only`). A move since the last look (or since `reference`, the places at press-down)
   * re-arms the guard ("moved"); a measure that fails or times out is "failed", not a move, and re-arms nothing.
   */
  const look = async (via: string, reference?: Map<Row, Place>, only?: Row): Promise<Seen> => {
    const list = [...rows].filter((r) => r.view && (!only || r === only));
    if (!list.length) { unmeasured.set(false); return "still"; }
    const at = await Promise.all(list.map((r) => withTimeout(() => (guardTest.measure ?? ((v: ViewRef) => v.measure()))(r.view!), MEASURE_MS)));
    let failed = false;
    let wentAway = false;
    list.forEach((r, i) => {
      const m = at[i];
      if (!m) { failed = true; return; }
      const next: Place = { x: m.pagePosition.x, y: m.pagePosition.y };
      if (moved(r.place, next) || moved(reference?.get(r), next)) wentAway = true;
      r.place = next;
      r.okAt = monotonic();
      r.failedPresses = 0;
      remember().places[r.index] = next;
    });
    // Every row measured, moved or not: the successor's first measure is in.
    if (!failed) unmeasured.set(false);
    if (wentAway) { stable = 0; lastActivity = monotonic(); trace("position", via); guard.rearm("position"); return "moved"; }
    if (failed) return "failed";
    stable++;
    return "still";
  };
  /** The look of an event (layout, touch, mount): it also brings the fast poll back. */
  const lookNow = (via: string) => { lastActivity = monotonic(); void look(via).catch(() => {}); watch(); };
  const watch = () => {
    clearTimeout(timer);
    if (!watching) return;
    timer = setTimeout(() => { void look("poll").catch(() => {}).finally(watch); }, pollMs());
  };
  cleanup(() => { watching = false; clearTimeout(timer); });
  // A press whose measure failed may still decide if the row was seen standing still a moment ago, for long enough, and as it was at press-down.
  const fallback = (reference: Map<Row, Place> | undefined, since: number, only: Row | undefined) => {
    if (stable < STABLE_LOOKS) return false;
    const list = [...rows].filter((r) => r.view && (!only || r === only));
    if (!list.length) return false;
    return list.every((r) => r.place && r.okAt !== undefined && since - r.okAt <= pollMs() + FRESH_MS && !moved(reference?.get(r) ?? r.place, r.place));
  };

  /** One row of decision buttons: its `ref` and `onLayout` (spread them on the row's View, or the button itself). */
  const row = (): RowHandle => {
    const r: Row = { index: nextRow++, failedPresses: 0 };
    rows.add(r);
    return {
      handle: r,
      ref: (view: ViewRef | null | undefined) => {
        // A view that goes away calls the ref with null, possibly after its replacement has registered: only a new view changes the row
        // (a stale view fails its measure, which is a failed look, never a move; the whole guard goes with its card).
        if (!view) return;
        r.view = view;
        r.place = remembered?.places[r.index];
        watching = true;
        lookNow("mount");
      },
      onLayout: () => lookNow("layout"),
    };
  };
  const main = row();
  const inFlight = new Set<string>();
  const buttons = new Map<string, { token: number; atDown: Map<Row, Place> | undefined; touchStartAt: number | undefined; touchEndAt: number | undefined }>();

  return {
    /** The buttons are off for the keyboard and assistive technology: the card has only just appeared or been re-written. Reactive. */
    locked: () => { changed(); return !guard.keyArmed(); },
    /** The buttons are dimmed for the pointer too: they moved a moment ago. Reactive. */
    dim: () => { changed(); return !guard.armed() || unmeasured() || refused(); },
    /** Why the pointer is held ("" once armed). Reactive. */
    reason: (): RearmReason | "" => { changed(); return guard.reason(); },
    armed: () => guard.armed(),
    rearm: (reason: RearmReason) => { trace(reason, "caller"); guard.rearm(reason); },
    /** The `ref` and `onLayout` of the (first) row of decision buttons (the pointer's target). */
    rowRef: main.ref,
    onLayout: main.onLayout,
    row,
    /** The handlers of one decision button: `run` is called only when the press is the person's, on this request. */
    press(button: string, run: () => void, opts: { row?: RowHandle; narrow?: boolean } = {}): PressProps {
      // The request is read when the press happens, never captured: a re-written request has re-armed the guard (the buttons are
      // off), and the press-down's request is compared with the press's own by the guard.
      // What this button has seen lives on the guard, not in this call: a view may ask for its handlers again at any moment.
      const st = buttons.get(button) ?? { token: 0, atDown: undefined, touchStartAt: undefined, touchEndAt: undefined };
      buttons.set(button, st);
      const mine = (opts.row ?? main).handle as Row;
      const dim = () => { changed(); return opts.narrow ? !guard.keyArmed() || refused() : !guard.armed() || unmeasured() || refused(); };
      return {
        dim,
        onTouchStart: () => { st.touchStartAt = monotonic(); st.touchEndAt = undefined; st.token = guard.down(button, keyNow()); st.atDown = snapshot(); lookNow("touch"); },
        // The press (onPress) may come before or after the release, and a platform may deliver it a moment later: the press-down stays
        // bound for TOUCH_KEEP_MS after the pointer lifted, or until its press.
        onTouchEnd: () => { st.touchEndAt = monotonic(); const t = st.token; setTimeout(() => guard.cancel(t), TOUCH_KEEP_MS); },
        onTouchCancel: () => guard.cancel(st.token),
        onPress: (e) => {
          // A second press of this button while the first one's measure is out never runs twice (and shows it).
          if (inFlight.has(button)) { refuse("in-flight"); return; }
          const at = monotonic();
          const key = keyNow();
          const reference = st.atDown;
          st.atDown = undefined;
          const kind = guard.judge(button, key, !!opts.narrow);
          const times = windowPointer.times();
          const log = (k: "pointer" | "narrow" | "key" | "fallback" | "refused", outcome: string) => guardTrace.press?.({
            guard: gid, button, key: tag(key), kind: k, outcome, clickCount: e?.clickCount, touchStartAt: st.touchStartAt, touchEndAt: st.touchEndAt, pressAt: at, pointerDownAt: times.downAt, pointerUpAt: times.upAt,
          });
          // A press this close to a touch on this button came from a pointer: without a live press-down it is refused, never taken for a key.
          const fromPointer = (st.touchStartAt !== undefined && at - st.touchStartAt < TOUCH_KEEP_MS + 100) || (st.touchEndAt !== undefined && at - st.touchEndAt < TOUCH_KEEP_MS);
          if (!kind || (kind === "key" && fromPointer)) {
            // Refused (a press-down that died, on another button, or none): show it, unless the buttons are already off.
            if (guard.armed() && guard.keyArmed()) refuse("press-refused");
            log("refused", kind ? "key-from-pointer" : "judge");
            return;
          }
          // The second press of a double click (one that ran on this button a moment ago; refused presses do not count): shown as refused.
          if (kind === "double") { refuse("double-click"); log("refused", "double-click"); return; }
          // A key or an assistive press cannot land on the wrong control because something moved: no position check. A narrowing
          // button's pointer press is held only by the request's own delay (judged above), not by position.
          if (kind === "key" || kind === "narrow") { log(kind, "run"); guard.ran(button); run(); return; }
          // The poll has a gap: measure once more and decide only if the buttons are where they were at press-down and when armed.
          inFlight.add(button);
          const since = monotonic();
          void look("press", reference, mine).then((seen) => {
            if (seen === "still") { if (guard.armed() && keyNow() === key) { log("pointer", "run"); guard.ran(button); run(); } else log("refused", "rearmed"); return; }
            if (seen === "failed") {
              // The measure failed (not a move): decide only on the evidence of the looks before it, else show a "not now" and let the person click again.
              if (guard.armed() && keyNow() === key && fallback(reference, since, mine)) { trace("position", "press-fallback"); log("fallback", "run"); guard.ran(button); run(); return; }
              // A view that cannot be measured at all must not refuse the mouse for good: the third failed press-time measure in a row
              // for this row, with the card armed and the press-down binding intact (judged above), decides.
              mine.failedPresses++;
              if (mine.failedPresses >= UNMEASURABLE_PRESSES && guard.armed() && keyNow() === key) { trace("position", "fallback-unmeasurable"); log("fallback", "run:unmeasurable"); guard.ran(button); run(); return; }
              refuse("press-failed");
              log("refused", "press-failed");
              return;
            }
            log("refused", "moved");
          }).catch(() => {}).finally(() => { inFlight.delete(button); });
        },
      };
    },
  };
}

/** The window's pointer, for the shell's root view: spread it on the outermost View, so a press that began on a view that is gone
 * (a card replaced under the pointer) is known to be a pointer press and not an assistive one. */
export const pointerWatch = {
  onTouchStartCapture: () => windowPointer.down(),
  onTouchEndCapture: () => windowPointer.up(),
  onTouchCancelCapture: () => windowPointer.up(),
};
