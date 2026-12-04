// Delayed loading indicator (>300ms skeleton/label, >10s explicit wait reason) respecting reduceMotion().
import { cleanup, computed, effect, reduceMotion, signal, Text, View } from "nsh";
import { LOADING_DELAY_MS, SLOW_WAIT_MS, type LoadPhase } from "../data/loading-copy";

export { LOADING_DELAY_MS, SLOW_WAIT_MS, type LoadPhase };

/**
 * Transitions `"idle"` -> `"loading"` after 300ms and -> `"slow"` after 10s while `busy()` stays true.
 * Memoizes `Boolean(busy())` so unrelated signal ticks never reset timers or regress `"slow"` back to `"loading"`.
 * When `key` is supplied, changing the key resets the phase to `"idle"` and restarts the timers for the new target.
 */
export function createLoadPhase(busy: () => boolean, key?: () => unknown): () => LoadPhase {
  const phase = signal<LoadPhase>("idle");
  const active = computed(() => Boolean(busy()));
  const scope = key ? computed(key) : undefined;
  effect(() => {
    scope?.();
    phase.set("idle");
    if (!active()) return;
    const showTimer = setTimeout(() => phase.set("loading"), LOADING_DELAY_MS);
    const slowTimer = setTimeout(() => phase.set("slow"), SLOW_WAIT_MS);
    return () => {
      clearTimeout(showTimer);
      clearTimeout(slowTimer);
    };
  });
  cleanup(() => phase.set("idle"));
  return phase;
}

/** One quiet skeleton pill in `fill-weak`; pulses only when reduced motion is off. */
export function SkeletonBar(props: { width?: number | `${number}%`; height?: number; class?: string; testID?: string }) {
  return (
    <View
      testID={props.testID}
      accessibilityElementsHidden
      class={`rounded-full bg-fill-weak ${props.class ?? ""}`}
      classList={{ "animate-pulse": !reduceMotion() }}
      style={{ width: props.width ?? "60%", height: props.height ?? 10 }}
    />
  );
}

const ROW_WIDTHS: readonly `${number}%`[] = ["68%", "52%", "80%", "44%"];

/** Quiet placeholder rows with an accessible status label and an explicit >10s waiting reason. */
export function SkeletonRows(props: {
  rows?: number;
  label: string;
  slow?: boolean;
  slowText?: string;
  testID?: string;
  class?: string;
}) {
  const count = () => Math.max(1, Math.min(ROW_WIDTHS.length, props.rows ?? 3));
  const widths = () => ROW_WIDTHS.slice(0, count());
  return (
    <View testID={props.testID} role="group" accessibilityLabel={props.slow && props.slowText ? props.slowText : props.label} class={`gap-2.5 py-2 ${props.class ?? ""}`}>
      <Each of={widths()} key="index">
        {(w) => <SkeletonBar width={w()} height={10} />}
      </Each>
      <Text testID={props.testID ? `${props.testID}:label` : undefined} class="text-xs text-description">
        {props.slow && props.slowText ? props.slowText : props.label}
      </Text>
    </View>
  );
}
