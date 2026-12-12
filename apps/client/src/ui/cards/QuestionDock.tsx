import { cleanup, computed, effect, reduceMotion, signal, View, type ViewRef } from "nsh";
import type { QuestionItem } from "../../data/types";
import type { Store } from "../../store";
import { MobileQuestionCard } from "../mobile/cards/QuestionCard";
import { cardMotionTrace, foldLayout } from "./CardMotion";
import { QuestionCard, questionStatus } from "./QuestionCard";
import { registerQuestionDock, returnQuestionFocus } from "./questionFocus";

/** Only the latest top-level question (the one ThreadView binds to the number keys)
 * can leave its row. Read-only, free-text and subagent questions stay in context. */
export function QuestionDock(props: { store: Store; phone?: boolean }) {
  const s = props.store;
  const current = signal<string | undefined>(undefined);
  const top = registerQuestionDock(s, current);
  const active = computed(() => {
    if (!top() || s.readOnly() || !s.loadedId() || s.selectedId() !== s.loadedId() || s.summary()?.historyUnavailable) return;
    const item = s.items().findLast((i): i is QuestionItem => i.kind === "question" && i.state === "waiting" && !i.subagent);
    if (!item || questionStatus(s, item).textOnly) return;
    return item;
  });
  let panel: ViewRef | undefined;
  let thread = s.selectedId();
  let previous: string | undefined;
  let focusTimer: ReturnType<typeof setTimeout> | undefined;
  effect(() => {
    const id = active()?.id;
    const selected = s.selectedId();
    if (top() && id === previous && selected === thread) return;
    clearTimeout(focusTimer);
    const resolved = top() && previous && !id && selected === thread && s.loadedId() === selected &&
      !s.items().some(i => i.kind === "question" && !i.subagent && i.state === "waiting") &&
      s.items().some(i => i.kind === "question" && i.id === previous && (i.state === "answered" || i.state === "skipped" || i.state === "declined"));
    const retired = previous;
    previous = id;
    thread = selected;
    current.set(id);
    if (!resolved) return;
    foldLayout(panel);
    if (!reduceMotion()) cardMotionTrace.on?.({ identity: `${selected}:${retired}`, kind: "question", duration: 220 });
    const focus = () => {
      if (top() && s.selectedId() === selected && s.loadedId() === selected && !active()) returnQuestionFocus(s);
    };
    if (reduceMotion()) focus();
    else focusTimer = setTimeout(focus, 220);
  });
  cleanup(() => clearTimeout(focusTimer));
  return (
    <View ref={node => { panel = node ?? undefined; }} class="min-w-0 overflow-hidden">
      <Each of={active() ? [active()!] : []} key={item => item.id}>
        {item => (
          <View testID="question-dock" class={props.phone ? "px-4 pb-2" : "w-full max-w-[808px] self-center px-6 pb-2"}>
            {props.phone
              ? <MobileQuestionCard item={item} store={s} docked />
              : <QuestionCard item={item} store={s} docked />}
          </View>
        )}
      </Each>
    </View>
  );
}
