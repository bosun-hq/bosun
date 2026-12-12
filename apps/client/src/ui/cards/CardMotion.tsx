import { createAnimatedValue, effect, type JSX, reduceMotion, signal, ShaderTransition, View, type ViewRef } from "nsh";
import { Icon, ink } from "../kit";
import { animateTo, EASE, followValue } from "../motion";

/** Animate only the frames displaced by this panel. Global layout animation would also
 * move unrelated streaming rows and decisions in the same render. */
export function foldLayout(panel: ViewRef | undefined, duration = 220) {
  if (!reduceMotion()) panel?.animateLayout({ type: "bezier", bezier: [0.22, 1, 0.36, 1], duration });
}

// Only the previous pixels survive the swap. The old controls and their
// handlers retire at once. Drive the native crossfade with the exit curve.
const decisionFade = `
  struct Uniforms { opacity: f32, }
  fn shade(uv: vec2f) -> vec4f {
    return mix(sample_from(uv), sample_to(uv), uniforms.opacity);
  }
`;

export function DecisionFold(props: { pending: boolean; children: JSX.Element }) {
  let panel: ViewRef | undefined;
  let pending = props.pending;
  const opacity = createAnimatedValue(0);
  const fading = signal(false);
  const active = () => !reduceMotion() && (props.pending || fading());
  effect(() => {
    const next = props.pending;
    if (pending && !next && !reduceMotion()) {
      foldLayout(panel, 240);
      fading.set(true);
      opacity.set(0);
      void animateTo(opacity, 1, 140, EASE.in).then(({ finished }) => {
        if (finished) fading.set(false);
      });
    } else if (next || reduceMotion()) {
      fading.set(false);
      opacity.set(next ? 0 : 1);
    }
    pending = next;
  });
  return (
    <View ref={node => { panel = node ?? undefined; }} class="min-w-0 overflow-hidden">
      <ShaderTransition value={props.pending} duration={active() ? 140 : 0} fallback="none"
        source={active() ? decisionFade : undefined} uniforms={active() ? { opacity } : undefined}>
        {props.children}
      </ShaderTransition>
    </View>
  );
}

export function DisclosureArrow(props: { open: boolean; size?: number }) {
  const turn = followValue(() => props.open ? 90 : 0, 160);
  return (
    <View class="shrink-0" style={{ transform: [{ rotate: turn }] }}>
      <Icon name="chevronRight" size={props.size ?? 14} color={ink.description} />
    </View>
  );
}

/** Bind the returned ref to a stable parent of the conditional content. */
export function disclosure(open: () => boolean) {
  let panel: ViewRef | undefined;
  let previous = open();
  const opacity = createAnimatedValue(previous ? 1 : 0);
  effect(() => {
    const next = open();
    if (next === previous) return;
    previous = next;
    foldLayout(panel);
    if (next) void animateTo(opacity, 1, 220);
    else opacity.set(0);
  });
  return { ref: (node?: ViewRef | null) => { panel = node ?? undefined; }, opacity };
}

export function questionPage(page: () => number) {
  let panel: ViewRef | undefined;
  let previous = page();
  const opacity = createAnimatedValue(1);
  const x = createAnimatedValue(0);
  effect(() => {
    const next = page();
    if (previous === next) return;
    previous = next;
    foldLayout(panel, 180);
    if (!reduceMotion()) {
      opacity.set(0);
      x.set(8);
    }
    void animateTo(opacity, 1, 180);
    void animateTo(x, 0, 180);
  });
  return { ref: (node?: ViewRef | null) => { panel = node ?? undefined; }, style: { opacity, transform: [{ translateX: x }] } };
}

export function stepArrival() {
  const opacity = createAnimatedValue(reduceMotion() ? 1 : 0);
  const y = createAnimatedValue(reduceMotion() ? 0 : 4);
  void animateTo(opacity, 1, 180);
  void animateTo(y, 0, 180);
  return { opacity, transform: [{ translateY: y }] };
}

export function ThinkingDot() {
  const opacity = createAnimatedValue(1);
  effect(() => {
    if (!reduceMotion()) void opacity.keyframes([1, 0.45, 1], { iterations: "infinite", duration: 1400, easing: EASE.inOut });
    return () => opacity.set(1);
  });
  return <View class="h-1.5 w-1.5 shrink-0 rounded-full bg-description" style={{ opacity }} />;
}
