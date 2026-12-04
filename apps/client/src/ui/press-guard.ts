// Press protection for a decision button (批准一次, 拒绝, 接单, 确认批准 N 项, ...): the pure state machine, no nsh import
// (`decisionGuard.ts` wires it to views, `tests/client-approval/press-guard.test.ts` drives it with a fake clock).
//
// Why: a decision is signed by one press of one button, so that press has to be the person's own and about the request they
// were looking at. Three ways a press can be someone else's: it lands in the first moments after a card appeared or after
// something moved under the pointer (a layout shift, a scroll, a new card taking the place of the one just decided); it
// starts on one control and ends on another (a card replaced between press-down and release); or it is not a pointer press
// at all (⏎ or Space on a focused button, an assistive technology's press). The rules:
// - A guard is ARMED once PRESS_GUARD_MS passed since it was last re-armed. Until then a button is off (disabled) and
//   nothing it hears decides.
// - Re-armed by: the card appearing (mount), the request or its bind changing, the card's position changing (layout, scroll),
//   and a card becoming the open one after another settled. Every re-arm drops a press-down in progress.
// - A pointer press decides only if its press-down was bound on THIS button of THIS request (key) while armed, and its
//   release is the same button, the same key, in the same arming. A release that reaches a button with no press-down of its
//   own is not a pointer press that began there.
// - A press with no press-down (a key, VoiceOver's AXPress) decides only when armed, when the handler it reaches was made for
//   the request that is current (a handler of a card that was replaced never decides the new one), and when no pointer press
//   is in progress anywhere (a mouse button held down is not an assistive press).
// - Hover and focus changes never reach this: only a press does.
//
// The delay: the incident on the Mac mini (5 unexplained decisions of 5, each 0.27-0.35 s after a physical mouse press, about
// 3 s after a new card appeared) says presses arrive well inside half a second of what moved; 500 ms is longer than every
// one of them and short enough that a person who looked at the card first never notices it.

export const PRESS_GUARD_MS = 500;
/** A pointer press on a button this soon after a press of that button that ran is a double click. */
export const DOUBLE_CLICK_MS = 350;

export type Clock = () => number;
export type RearmReason = "mount" | "request" | "position" | "scroll" | "top";
export type Timers = { set(run: () => void, ms: number): unknown; clear(handle: unknown): void };

const realClock: Clock = () => performance.now();
const realTimers: Timers = { set: (run, ms) => setTimeout(run, ms), clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) };

/** How long a pointer press may be down before it is no longer taken as one in progress (its release can be lost: a window
 * that lost the focus, a card torn down under it). */
const POINTER_STALE_MS = 1500;
/** A release this recent is still a pointer press, not an assistive one (the platform may report release and press in either order). */
const POINTER_AFTER_MS = 120;

/** Whether a mouse button or finger is down somewhere in the window: an assistive press is never one that overlaps it. */
export type PointerTracker = { down(): void; up(): void; busy(): boolean; /** When the window last saw a pointer go down / come up (clock terms, -Infinity if never). */ times(): { downAt: number; upAt: number } };

export function pointerTracker(now: Clock = realClock): PointerTracker {
  let downAt = -Infinity;
  let lastDown = -Infinity;
  let upAt = -Infinity;
  return {
    down() { downAt = now(); lastDown = downAt; },
    up() { upAt = now(); downAt = -Infinity; },
    busy() { const at = now(); return at - downAt < POINTER_STALE_MS || at - upAt < POINTER_AFTER_MS; },
    times() { return { downAt: lastDown, upAt }; },
  };
}

/** The window's pointer: the shell reports into it (`decisionGuard.pointerWatch`), every guard reads it. */
export const windowPointer: PointerTracker = pointerTracker();

/** Tracks the most recent decision executed in the window so a rapid click after a card collapses cannot fall through onto another request. */
export type DecisionCooldown = {
  record(key: string): void;
  activeForOther(key: string, windowMs: number): boolean;
  reset(): void;
};

export function decisionCooldown(now: Clock = realClock): DecisionCooldown {
  let lastAt = -Infinity;
  let lastKey = "";
  return {
    record(key: string) { lastAt = now(); lastKey = key; },
    activeForOther(key: string, windowMs: number) {
      return windowMs > 0 && lastKey !== "" && lastKey !== key && now() - lastAt < windowMs;
    },
    reset() { lastAt = -Infinity; lastKey = ""; },
  };
}

export type PressGuardOptions = {
  /** The request the buttons are for: its id, request and bind. A different one is a different request. */
  key: string;
  now?: Clock;
  /** Milliseconds a re-arm waits (default PRESS_GUARD_MS); read at every re-arm. */
  delayMs?: number | (() => number);
  timers?: Timers;
  pointer?: PointerTracker;
  /** Shared window-level cooldown preventing rapid clicks from falling through onto a different request. */
  cooldown?: DecisionCooldown;
  /** The guard became armed or was re-armed (a view re-reads `armed()`). */
  onChange?: () => void;
  /** Carry the state of an earlier guard of the same request over (a card the list re-created): armed or not as that one was
   * (`pointer` and `keys` are the two armed-at times, in the clock's terms) instead of starting a new delay. */
  resume?: { pointer: number; keys: number };
  /** A re-arm set the armed-at times (for whoever remembers them across a re-creation). */
  onArm?: (armedAt: { pointer: number; keys: number }) => void;
};

export type PressGuard = ReturnType<typeof createPressGuard>;

type Down = { button: string; key: string; epoch: number; armed: boolean; keyArmed: boolean; seq: number; dead: boolean; deadKeys: boolean };

/**
 * Two arming levels. A POINTER press (press-down and release) waits after everything that can put a different control under the
 * pointer: the card appearing, its request being re-written, its buttons moving (layout, scroll), a card taking the place of another.
 * A KEY or assistive press (⏎/Space on a focused button, AXPress) cannot land on the wrong control because something moved, so it
 * waits only after what makes the request itself new: mount, request or bind change, a confirmation opening ("top").
 */
export function createPressGuard(options: PressGuardOptions) {
  const now = options.now ?? realClock;
  const timers = options.timers ?? realTimers;
  const pointer = options.pointer ?? windowPointer;
  const cooldown = options.cooldown;
  const delay = () => typeof options.delayMs === "function" ? options.delayMs() : options.delayMs ?? PRESS_GUARD_MS;
  let key = options.key;
  let armedAt = -Infinity;
  let keysAt = -Infinity;
  let why: RearmReason | "" = "";
  let epoch = 0;
  let seq = 0;
  let down: Down | undefined;
  let timer: unknown;
  let keyTimer: unknown;
  let disposed = false;
  const ran = new Map<string, number>();

  // The timers are what tell the views a delay is over; the clock covers a decision that comes before a late timer.
  let ready = false;
  let keysReady = false;
  const armed = () => ready || now() >= armedAt;
  const keyArmed = () => keysReady || now() >= keysAt;
  const startTimers = (pointerMs: number, keyMs: number | undefined) => {
    timers.clear(timer);
    timer = timers.set(() => { ready = true; why = ""; options.onChange?.(); }, pointerMs);
    if (keyMs !== undefined) {
      timers.clear(keyTimer);
      keyTimer = timers.set(() => { keysReady = true; options.onChange?.(); }, keyMs);
    }
  };
  const rearm = (reason: RearmReason) => {
    if (disposed) return;
    epoch++;
    // A press-down in progress is dead from here on: its release is never taken for a press with no down (a key or an assistive press).
    const forKeys = reason !== "position" && reason !== "scroll";
    if (down) { down.dead = true; if (forKeys) down.deadKeys = true; }
    armedAt = now() + delay();
    ready = false;
    why = reason;
    if (forKeys) { keysAt = armedAt; keysReady = false; }
    options.onArm?.({ pointer: armedAt, keys: keysAt });
    startTimers(delay(), forKeys ? delay() : undefined);
    options.onChange?.();
  };
  if (options.resume !== undefined) {
    armedAt = options.resume.pointer;
    keysAt = options.resume.keys;
    ready = now() >= armedAt;
    keysReady = now() >= keysAt;
    why = "mount";
    if (!ready) timer = timers.set(() => { ready = true; why = ""; options.onChange?.(); }, Math.max(0, armedAt - now()));
    if (!keysReady) keyTimer = timers.set(() => { keysReady = true; options.onChange?.(); }, Math.max(0, keysAt - now()));
  } else rearm("mount");

  return {
    armedAt: () => ({ pointer: armedAt, keys: keysAt }),
    /** The pointer may decide. */
    armed,
    /** A key or assistive press may decide (position and scroll do not matter to it). */
    keyArmed,
    /** Why the buttons are off for the pointer, "" once armed. */
    reason: (): RearmReason | "" => armed() ? "" : why,
    key: () => key,
    rearm,
    /** The request the buttons are for changed (a different id, or the same one re-written): the person has to look again. */
    setKey(next: string) {
      if (next === key) return;
      key = next;
      rearm("request");
    },
    /** A pointer went down on `button`, made for the request `rendered`. Always noted (even unarmed): the release that
     * follows must not be taken for a press with no down. */
    down(button: string, rendered: string): number {
      down = { button, key: rendered, epoch, armed: armed(), keyArmed: keyArmed(), seq: ++seq, dead: false, deadKeys: false };
      return down.seq;
    },
    /** The press-down is over (the pointer lifted or was cancelled); `seq` keeps a newer press-down from being dropped. */
    cancel(token?: number) {
      if (down && (token === undefined || down.seq === token)) down = undefined;
    },
    /**
     * A button of the request `rendered` was pressed (its `onPress`): what kind of press may decide, or false. "pointer": its
     * press-down was bound on this button (the view then checks the position too); "key": no press-down of its own (a key, an
     * assistive technology, or a pointer release that began somewhere else, which a pointer in progress anywhere rules out).
     */
    judge(button: string, rendered: string, narrow = false): "pointer" | "narrow" | "key" | "double" | false {
      const began = down;
      down = undefined;
      if (disposed || rendered !== key) return false;
      // A button that only narrows (拒绝, 停止这一轮) is held for the pointer by what makes the request new (mount, request, bind), not by
      // moves: press-down and release on that button after the key-level delay, whatever moved in between.
      let kind: "pointer" | "narrow" | "key" | false;
      if (narrow && began) kind = !began.deadKeys && keyArmed() && began.keyArmed && began.button === button && began.key === key ? "narrow" : false;
      else if (began?.dead) return false;
      else if (began) kind = armed() && began.armed && began.epoch === epoch && began.button === button && began.key === key ? "pointer" : false;
      else kind = keyArmed() && !pointer.busy() ? "key" : false;
      // A pointer press this soon after one that RAN on this button is the second click of a double click, whatever the OS counter says.
      // Presses that were refused do not count: a cadence of clicks cannot lock a button out, the first one that is allowed decides.
      if (kind && kind !== "key" && now() - (ran.get(button) ?? -Infinity) < DOUBLE_CLICK_MS) return "double";
      // A rapid follow-up press right after a DIFFERENT request was decided cannot fall through onto this request.
      if (kind && cooldown?.activeForOther(key, delay())) return "double";
      return kind;
    },
    /** A press of `button` ran (its decision was taken): the double-click and cross-request cooldown windows start. */
    ran(button: string) { ran.set(button, now()); cooldown?.record(key); },
    press(button: string, rendered: string): boolean { const kind = this.judge(button, rendered); return kind !== false && kind !== "double"; },
    dispose() { disposed = true; down = undefined; timers.clear(timer); timers.clear(keyTimer); },
  };
}
