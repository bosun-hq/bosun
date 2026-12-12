import { cleanup, createAnimatedValue, effect, type JSX, reduceMotion, shadersAvailable, signal, ShaderTransition, untracked, View, type ViewRef } from "nsh";
import { Icon, ink } from "../kit";
import { animateTo, EASE, followValue } from "../motion";

/** Animate only the frames displaced by this panel. Global layout animation would also
 * move unrelated streaming rows and decisions in the same render. */
export function foldLayout(panel: ViewRef | undefined, duration = 220) {
  if (!reduceMotion()) panel?.animateLayout({ type: "bezier", bezier: [0.4, 0, 0.2, 1], duration });
}

// The host keeps the old pixels, never the old controls. Crop from the bottom
// as the box closes, keeping the original line height in the outgoing picture.
const decisionFade = `
  struct Uniforms { opacity: f32, height: f32, }
  fn shade(uv: vec2f) -> vec4f {
    let prior = vec2f(uv.x, uv.y * nsh.size.y / max(1.0, uniforms.height));
    return mix(sample_from(prior), sample_to(uv), uniforms.opacity);
  }
`;

type Fold = { identity: string; kind: "decision" | "disclosure" | "question"; fade?: "shader" | "fade" | "none"; duration: number };
/** Optional observer for headless hosts where outgoing pixels aren't inspectable. */
export const cardMotionTrace: { on?: (fold: Fold) => void; shadersAvailable?: () => boolean } = {};

export function DecisionFold(props: { identity: () => string; pending: boolean; resolved: boolean; children: JSX.Element }) {
  let panel: ViewRef | undefined;
  let height = 0;
  let identity = props.identity();
  let pending = props.pending;
  let generation = 0;
  let disposed = false;
  const opacity = createAnimatedValue(1);
  // Publish the transition key and its parameters together. In particular the
  // pending flag changing cannot itself commit a zero-duration transition.
  const frame = signal({ key: 0, active: false, height: 0 });
  const active = () => frame().active && !reduceMotion();
  const shader = () => active() && (cardMotionTrace.shadersAvailable ?? shadersAvailable)() && frame().height > 0;
  const fallback = () => active() && !shader() ? "fade" : "none";
  effect(() => {
    const id = props.identity();
    const next = props.pending;
    const resolved = props.resolved;
    const reduced = reduceMotion();
    const recycled = identity !== id;
    const decide = !recycled && pending && !next && resolved && !reduced;
    pending = next;
    identity = id;
    if (recycled || !resolved || reduced) {
      if (!untracked(frame).active) return;
      // Changing the key without a duration also retires an interrupted
      // snapshot when a virtualized row is handed to another item.
      ++generation;
      opacity.set(1);
      frame.set({ key: generation, active: false, height: 0 });
      return;
    }
    if (!decide) return;
    const key = ++generation;
    foldLayout(panel, 240);
    opacity.set(0);
    frame.set({ key, active: true, height });
    cardMotionTrace.on?.({ identity, kind: "decision", fade: untracked(shader) ? "shader" : untracked(fallback), duration: 240 });
    void animateTo(opacity, 1, 140, EASE.in).then(({ finished }) => {
      if (finished && !disposed && generation === key) frame.set({ key, active: false, height: 0 });
    });
  });
  cleanup(() => {
    disposed = true;
    void opacity.stop();
  });
  return (
    <View ref={node => { panel = node ?? undefined; }} class="min-w-0 overflow-hidden"
      onLayout={({ bounds }) => { height = bounds.size.height; }}>
      {/* NSH starts the native transition when it applies value. Keep it
          last so the renderer, uniforms and duration are already installed. */}
      <ShaderTransition source={shader() ? decisionFade : undefined} uniforms={shader() ? { opacity, height: frame().height } : undefined}
        fallback={fallback()} duration={active() ? 140 : 0} value={frame().key}>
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
export function disclosure(open: () => boolean, identity: () => string) {
  let id = identity();
  let panel: ViewRef | undefined;
  let previous = open();
  const opacity = createAnimatedValue(previous ? 1 : 0);
  effect(() => {
    const next = open();
    const current = identity();
    if (current !== id || reduceMotion()) {
      id = current;
      previous = next;
      opacity.set(next ? 1 : 0);
      return;
    }
    if (next === previous) return;
    cardMotionTrace.on?.({ identity: id, kind: "disclosure", duration: 220 });
    previous = next;
    foldLayout(panel);
    if (next) void animateTo(opacity, 1, 220);
    else opacity.set(0);
  });
  cleanup(() => { void opacity.stop(); });
  return { ref: (node?: ViewRef | null) => { panel = node ?? undefined; }, opacity };
}

export function questionPage(page: () => number, identity: () => string) {
  let id = identity();
  let panel: ViewRef | undefined;
  let previous = page();
  const opacity = createAnimatedValue(1);
  const x = createAnimatedValue(0);
  effect(() => {
    const next = page();
    const current = identity();
    if (current !== id || reduceMotion()) {
      id = current;
      previous = next;
      opacity.set(1);
      x.set(0);
      return;
    }
    if (previous === next) return;
    previous = next;
    foldLayout(panel, 180);
    opacity.set(0);
    x.set(8);
    void animateTo(opacity, 1, 180);
    void animateTo(x, 0, 180);
  });
  cleanup(() => { void opacity.stop(); void x.stop(); });
  return { ref: (node?: ViewRef | null) => { panel = node ?? undefined; }, style: { opacity, transform: [{ translateX: x }] } };
}

/** Don't animate an entire snapshot a second time when its parent opens.
 * Advancing an existing run can still introduce new rows one by one. */
export function stepArrivals(identity: () => string, rows: () => readonly { id: string }[]) {
  let run = untracked(identity);
  const arrived = new Set(untracked(rows).map(row => row.id));
  return (id: string) => {
    if (run !== identity()) {
      run = identity();
      arrived.clear();
      for (const row of rows()) arrived.add(row.id);
    }
    if (arrived.has(id)) return;
    arrived.add(id);
    return stepArrival();
  };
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
    if (!reduceMotion()) void opacity.keyframes([1, 0.22, 1], { iterations: "infinite", duration: 1400, easing: EASE.inOut });
    return () => opacity.set(1);
  });
  return <View class="h-1.5 w-1.5 shrink-0 rounded-full bg-description" style={{ opacity }} />;
}
