import { cleanup, createAnimatedValue, effect, reduceMotion, signal, type Bounds, type ViewStyle } from "nsh";
import { animateTo, EASE, MOTION } from "./motion";

/** One non-interactive layer behind sibling rows. Row coordinates are local to
 * the containing menu or scroll content, so scrolling needs no JS updates. */
export function glidingHighlight() {
  const opacity = createAnimatedValue(0);
  const y = createAnimatedValue(0);
  const stretch = createAnimatedValue(1);
  const frame = signal<{ left: number; width: number; height: number }>();
  const danger = signal(false);
  let placed = false;
  let owner: { active: boolean } | undefined;
  let revision = 0;
  let height = 0;

  function fade(reset: boolean) {
    if (reset) placed = false;
    if (!owner) return;
    owner.active = false;
    owner = undefined;
    const request = ++revision;
    void animateTo(opacity, 0, MOTION.instant, EASE.in).then(() => {
      if (revision === request) placed = false;
    });
  }

  function row(destructive: boolean, disabled: () => boolean) {
    const id = { active: false };
    let bounds: Bounds | undefined;
    function show(layout = false) {
      if (disabled()) return;
      id.active = true;
      if (!bounds?.size.height || !bounds.size.width) return;
      const { origin, size } = bounds;
      const request = ++revision;
      const move = placed && !layout && !reduceMotion();
      const appear = !owner;
      if (owner && owner !== id) owner.active = false;
      owner = id;
      placed = true;
      danger.set(destructive);
      const settle = () => {
        height = size.height;
        y.set(origin.y);
        stretch.set(1);
        frame.set({ left: origin.x, width: size.width, height });
      };
      if (appear) void animateTo(opacity, 1, layout ? 0 : MOTION.instant);
      if (!move) return settle();
      void animateTo(y, origin.y + (size.height - height) / 2, 160, EASE.out);
      // Restore real dimensions so the resting corner radius never stretches.
      void animateTo(stretch, size.height / height, 160, EASE.out).then(() => {
        if (revision === request && owner === id) settle();
      });
    }
    function leave(reset = false) {
      id.active = false;
      if (owner === id) fade(reset);
    }
    effect(() => { if (disabled()) leave(true); });
    cleanup(() => leave(true));
    const onLayout = ({ bounds: next }: { bounds: Bounds }) => {
      bounds = next;
      if (id.active && (!owner || owner === id)) show(true);
    };
    return { onLayout, show, leave };
  }

  return {
    class: () => `absolute top-0 rounded-lg ${danger() ? "bg-danger-bg" : "bg-fill-weak"}`,
    style: (): ViewStyle => ({
      ...frame(), opacity, pointerEvents: "none", transform: [{ translateY: y }, { scaleY: stretch }],
    }),
    hide: () => fade(true),
    item: (destructive = false, disabled: () => boolean = () => false) => {
      const target = row(destructive, disabled);
      const enter = () => target.show();
      const leave = () => target.leave();
      return { onLayout: target.onLayout, onMouseEnter: enter, onMouseLeave: leave, onFocus: enter, onBlur: leave };
    },
    /** Selection-driven lists (including touch) own their cursor. */
    selected: (active: () => boolean) => {
      const target = row(false, () => false);
      effect(() => { if (active()) target.show(); else target.leave(); });
      return target.onLayout;
    },
  };
}
