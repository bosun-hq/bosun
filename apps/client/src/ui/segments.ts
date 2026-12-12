import { cleanup, createAnimatedValue, effect, reduceMotion, signal, token, type Bounds, type ViewStyle } from "nsh";
import { animateTo, MOTION } from "./motion";

/** Keep the visible rail independent from the 44pt hit areas on touch screens. */
export const segmentRail = "flex-row items-center gap-0.5 rounded-[8px] bg-fill-weak p-0.5";
export const mobileSegmentRail = "flex-row items-center gap-0.5 rounded-[10px] bg-fill-weak p-0.5";
export const segmentThumb = (selected: boolean) =>
  selected ? "rounded-[6px] bg-surface-strong" : "rounded-[6px]";
export const segmentLabel = (selected: boolean) =>
  selected ? "whitespace-nowrap font-medium text-title" : "whitespace-nowrap font-medium text-description hover:text-title";
export const segmentShadow = (selected: boolean) =>
  selected ? { boxShadow: [{ x: 0, y: 1, blur: 2, color: token("segment-shadow") }] } : {};

/** One raised thumb behind all the buttons. Measure the hit areas in their parent's
 * coordinates, leaving the visible rail independent of any extra touch padding. */
export function segmentGlide(insetY = 0, mobile = false) {
  const x = createAnimatedValue(0);
  const stretch = createAnimatedValue(1);
  const press = createAnimatedValue(1);
  const frame = signal<{ width: number; height: number; top: number } | undefined>(undefined);
  const visible = signal(false);
  let baseWidth = 0;
  let owner: (() => boolean) | undefined;

  function item(selected: () => boolean, disabled: () => boolean = () => false) {
    let bounds: Bounds | undefined;
    const hide = () => {
      if (owner !== selected) return;
      press.set(1);
      owner = undefined;
      visible.set(false);
    };
    function place(layout: boolean) {
      if (!selected()) return hide();
      if (!bounds || !bounds.size.width) return;
      const target = bounds;
      const { size, origin } = target;
      if (owner !== selected) press.set(1);
      owner = selected;
      const settle = () => {
        baseWidth = size.width;
        x.set(origin.x);
        stretch.set(1);
        frame.set({ width: baseWidth, height: Math.max(0, size.height - 2 * insetY), top: origin.y + insetY });
      };
      visible.set(true);
      if (layout || !baseWidth || reduceMotion()) return settle();
      // Scaling around the centre moves both edges. Restore the real width at
      // rest so even a much wider option keeps a circular 6pt corner radius.
      void animateTo(x, origin.x + (size.width - baseWidth) / 2, MOTION.standard);
      void animateTo(stretch, size.width / baseWidth, MOTION.standard).then(({ finished }) => {
        if (finished && owner === selected && target === bounds && size.width !== baseWidth) settle();
      });
    }
    effect(() => place(false));
    effect(() => { if (disabled() && owner === selected) press.set(1); });
    cleanup(hide);
    return {
      onLayout: (e: { bounds: Bounds }) => { bounds = e.bounds; place(true); },
      onPressDown: () => { if (owner === selected && !disabled()) void animateTo(press, 0.97, MOTION.instant); },
      onPressUp: () => { if (owner === selected) void animateTo(press, 1, MOTION.instant); },
    };
  }
  return {
    item,
    railClass: mobile ? mobileSegmentRail : segmentRail,
    thumbClass: mobile ? "absolute left-0 rounded-[8px] bg-surface-strong" : "absolute left-0 rounded-[6px] bg-surface-strong",
    style: (): ViewStyle => ({
      ...segmentShadow(true), ...frame(), pointerEvents: "none", opacity: visible() ? 1 : 0,
      transform: [{ translateX: x }, { scaleX: stretch }, { scale: press }],
    }),
  };
}
