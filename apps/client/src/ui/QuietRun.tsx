// One quiet line near the working indicator when the open thread's run has shown nothing new for a while: the fact and how long
// (data/quiet-run.ts), updated as the minutes pass. It offers nothing and does nothing on its own; it goes as soon as anything
// new shows or the run ends, and it is absent while the run waits for the person, a usage limit or the connection.
import { computed } from "nsh";
import { quietRunText } from "../data/quiet-run";
import type { Store } from "../store";
import { QuestionDock } from "./cards/QuestionDock";
import { Clock } from "./Clock";

export function QuietRun(props: { store: Store; phone?: boolean }) {
  const since = () => props.store.quietRunSince();
  const running = computed(() => since() !== null);
  return (
    <>
      <Clock
        testID="quiet-run"
        class={props.phone ? "px-5 pb-1 text-center tabular-nums text-[13px] text-description" : "px-6 pb-2 text-center tabular-nums text-xs text-description"}
        running={running}
        read={(now) => quietRunText(since(), now)}
      />
      <QuestionDock store={props.store} phone={props.phone} />
    </>
  );
}
