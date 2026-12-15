// The one-second clock of a running thing (a subagent card, a group row, the run-progress pill). The tick
// lives in this leaf: only its digits redraw, never the card or the row around it, and it stops (and the
// number freezes) when `running()` turns false. One interval serves every clock that is counting.
import { computed, effect, signal, Text, View } from "nsh";

const tabular = { fontVariant: "tabular-nums" };
const now = signal(Date.now());
let counting = 0;
let timer: ReturnType<typeof setInterval> | undefined;

/** Starts the shared tick for as long as the returned stop has not been called. */
function watch() {
  now.set(Date.now());
  if (counting++ === 0) timer = setInterval(() => now.set(Date.now()), 1000);
  return () => {
    if (--counting === 0) clearInterval(timer);
  };
}

/**
 * `read(now)` is the clock's text; `now` is the wall clock while `running()`, and the text must not depend on
 * it once settled (it is not read then). An empty text draws nothing.
 */
export function Clock(props: {
  read: (now: number) => string | undefined;
  running: () => boolean;
  testID?: string;
  class?: string;
}) {
  // Memoize the boolean so upstream timestamp updates don't re-run `watch()` and broadcast global `now`.
  const active = computed(() => props.running());
  effect(() => (active() ? watch() : undefined));
  const text = () => props.read(active() ? now() : 0);
  // The id sits on a view around the text, so a test can ask for the text inside it.
  return (
    <If when={text()}>
      {(label) => (
        <View testID={props.testID} class={props.class?.includes("shrink") ? "min-w-0 shrink" : "shrink-0"}>
          <Text class={props.class ?? "text-[13px] text-description"} style={tabular}>{label()}</Text>
        </View>
      )}
    </If>
  );
}
