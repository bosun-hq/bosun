import { cleanup, computed, effect, keyboardFrame, reduceMotion, Scroll, View, type ViewRef, windowSize } from "nsh";
import type { QuestionItem } from "../../data/types";
import type { Store } from "../../store";
import { MobileQuestionCard } from "../mobile/cards/QuestionCard";
import { foldLayout } from "./CardMotion";
import { QuestionCard, questionStatus } from "./QuestionCard";
import { questionInDock, returnQuestionFocus } from "./questionFocus";

/** Only the latest top-level question (the one ThreadView binds to the number keys)
 * can leave its row. Read-only, free-text and subagent questions stay in context. */
export function QuestionDock(props: { store: Store; phone?: boolean }) {
  const s = props.store;
  const current = questionInDock(s);
  const active = computed(() => {
    if (s.readOnly() || !s.loadedId() || s.selectedId() !== s.loadedId() || s.summary()?.historyUnavailable) return;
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
    if (id === previous && selected === thread) return;
    clearTimeout(focusTimer);
    const resolved = previous && !id && selected === thread && s.loadedId() === selected &&
      s.items().some(i => i.kind === "question" && i.id === previous && i.state === "answered");
    previous = id;
    thread = selected;
    current.set(id);
    if (!resolved) return;
    foldLayout(panel);
    const focus = () => {
      if (s.selectedId() === selected && !s.readOnly() && !s.chatSettingsOpen() && !active()) returnQuestionFocus(s);
    };
    if (reduceMotion()) focus();
    else focusTimer = setTimeout(focus, 220);
  });
  cleanup(() => {
    clearTimeout(focusTimer);
    if (current() === previous) current.set(undefined);
  });
  const available = () => Math.max(100, (windowSize().height - keyboardFrame().height) * 0.46);
  return (
    <View ref={node => { panel = node ?? undefined; }} class="min-w-0 overflow-hidden">
      <Each of={active() ? [active()!] : []} key={item => item.id}>
        {item => (
          <View testID="question-dock" class={props.phone ? "px-4 pb-2" : "w-full max-w-[808px] self-center px-6 pb-2"}>
            <Scroll testID="question-pages" style={{ maxHeight: available() }}>
              {props.phone
                ? <MobileQuestionCard item={item} store={s} docked />
                : <QuestionCard item={item} store={s} docked />}
            </Scroll>
          </View>
        )}
      </Each>
    </View>
  );
}
