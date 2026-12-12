import { cleanup, createAnimatedValue, Easing, effect, platform, reduceMotion, untracked, type AnimatedValue } from "nsh";

export const MOTION = { instant: 100, quick: 150, standard: 200, structural: 260 } as const;
const move = Easing.bezier(0.22, 1, 0.36, 1);
export const EASE = { out: move, in: Easing.bezier(0.4, 0, 1, 1), inOut: Easing.bezier(0.4, 0, 0.2, 1) } as const;

/** A new target interrupts the current native animation. Check finished before unmounting an exit. */
export function animateTo(value: AnimatedValue, to: number, duration: number, easing: Easing = EASE.out) {
  if (reduceMotion() || duration <= 0) {
    value.set(to);
    return Promise.resolve({ finished: true });
  }
  return value.timing(to, { duration, easing });
}

/** Start at the actual reading, even on first mount. Retarget only on changes. */
export function followValue(target: () => number, duration: number) {
  let last = untracked(target);
  const value = createAnimatedValue(last);
  effect(() => {
    const next = target();
    if (reduceMotion()) value.set(next);
    else if (next !== last) void animateTo(value, next, duration);
    last = next;
  });
  return value;
}

/** One group per toolbar. Passing over a trigger without seeing a tip never warms its neighbours. */
export function tooltipWarmGroup() {
  let pending: ReturnType<typeof setTimeout> | undefined;
  let active: string | undefined;
  let shown = false;
  let warmUntil = 0;
  function leave(id: string) {
    if (active !== id) return;
    clearTimeout(pending);
    active = undefined;
    if (shown) warmUntil = Date.now() + 300;
    shown = false;
  }
  function enter(id: string, show: () => void) {
    if (!platform.desktop || active === id) return;
    if (active !== undefined) leave(active);
    active = id;
    const reveal = () => {
      if (active !== id) return;
      shown = true;
      show();
    };
    if (Date.now() < warmUntil) reveal();
    else pending = setTimeout(reveal, 380);
  }
  cleanup(() => clearTimeout(pending));
  return { enter, leave };
}

const outCurve = "cubic-bezier(0.22, 1, 0.36, 1)" as const;

/** Declarative NSH transitions keep the target opacity available to layout and accessibility. */
export function opacityTransition(duration: number) {
  return { transitionProperty: "opacity", transitionDuration: reduceMotion() ? 0 : duration, transitionTimingFunction: outCurve };
}

/** NSH's native popup lifecycle holds the surface through its exit and turns off
 * hit testing immediately. The trigger stays outside the transformed surface. */
export function popupMotion(side: "top" | "bottom", align: "start" | "end") {
  if (reduceMotion()) return {};
  const edge = {
    opacity: 0,
    transform: [{ translateY: side === "top" ? 4 : -4 }, { scale: 0.96 }],
  };
  return {
    style: {
      transformOrigin: `${align === "end" ? "right" : "left"} ${side === "top" ? "bottom" : "top"}`,
      transitionProperty: "opacity, transform",
      transitionDuration: 180,
      transitionTimingFunction: outCurve,
    },
    start: edge,
    end: { ...edge, transitionDuration: 130, transitionTimingFunction: "cubic-bezier(0.4, 0, 1, 1)" as const },
  };
}
