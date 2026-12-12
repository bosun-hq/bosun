// 提问 on the iPhone (Desktop-Interactions · 提问, one column): Claude AskUserQuestion, Codex requestUserInput and ACP elicitation as
// one card. Options are 44pt rows, the preview of an option sits under the options, several questions are tabs, and the
// footer is 上一题 / 跳过 / 确定 as 44pt pills. Picking and sending go through the desktop card's own functions.
import { Text, token, View } from "nsh";
import type { Question, QuestionAnswer, QuestionItem } from "../../../data/types";
import { questionPage } from "../../cards/CardMotion";
import { questionInDock } from "../../cards/questionFocus";
import type { Store } from "../../../store";
import {
  ANSWER_REFUSED, answered, declinableNotes, declineQuestion, others, pickOption, picks, questionCaption, questionPreview,
  questionStatus, questionWhere, submitQuestion, tab,
} from "../../cards/QuestionCard";
import { Icon } from "../../kit";
import { decisionGuard } from "../../decisionGuard";
import { touch } from "../touch";
import { Caption, CardBadge, CardButton, CardField, PhoneCard } from "./kit";

/** An option row: 44pt, radio or checkbox, the label, a 推荐 mark, its description. */
function Option(props: { testID: string; checked: boolean; multi: boolean; label: string; recommended?: boolean; description?: string; onPress: () => void }) {
  return (
    <View ref={touch(props.testID)} role={props.multi ? "checkbox" : "radio"} testID={props.testID} accessibilityLabel={props.label}
      accessibilityState={{ checked: props.checked }} onPress={props.onPress}
      class="flex-row items-start gap-2.5 rounded-xl border-2 px-3 py-2.5"
      classList={{ "border-primary bg-surface": props.checked, "border-transparent bg-fill-weak active:bg-fill": !props.checked }}
      style={{ minHeight: 44 }}>
      <View class={`mt-0.5 items-center justify-center border-[1.5px] ${props.multi ? "rounded-[5px]" : "rounded-full"}`}
        classList={{ "border-primary bg-primary": props.checked, "border-border": !props.checked }} style={{ width: 20, height: 20 }}>
        <If when={props.checked}><Icon name="check" size={12} color={token("primary-foreground")} /></If>
      </View>
      <View class="min-w-0 flex-1 gap-0.5">
        <View class="flex-row flex-wrap items-center gap-1.5">
          <Text class="text-[15px] font-medium leading-5 text-title">{props.label}</Text>
          <If when={props.recommended}>
            <View class="h-5 flex-row items-center rounded-full bg-success-bg px-2">
              <Text class="text-[11px] font-medium text-success-fg">推荐</Text>
            </View>
          </If>
        </View>
        <If when={props.description}>{(d) => <Text class="text-[13px] leading-[18px] text-description">{d()}</Text>}</If>
      </View>
    </View>
  );
}

/** The question being asked: tabs, prompt, options, other, preview and the footer. `onAnswer` hands the answers to a caller
 * (a subtask's signed reply) instead of the store's own `answerQuestion`. */
export function MobileWaitingQuestion(props: {
  item: () => QuestionItem; store: Store; onAnswer?: (answer: QuestionAnswer) => void; disabled?: boolean;
}) {
  const s = props.store;
  const id = () => props.item().id;
  const n = () => props.item().questions.length;
  const i = () => Math.min(tab(s, id()), n() - 1);
  const q = () => props.item().questions[i()]!;
  const page = questionPage(i);
  const selected = (label: string) => (picks(s, id())[q().id] ?? []).includes(label);
  const preview = () => questionPreview(s, id(), q());
  const other = () => others(s, id())[q().id] ?? "";
  const count = () => (picks(s, id())[q().id] ?? []).length;
  const last = () => i() === n() - 1;
  // The answer is sent by 确定 on the last question and by 跳过: pressed down and released on that button of this question, after the
  // card has settled. 下一题 only turns the page and is never held.
  const guard = decisionGuard({ key: () => `question|${id()}` });
  const holds = () => last() && guard.locked();
  const submit = () => { if (!props.disabled && !holds()) submitQuestion(s, props.item(), props.onAnswer); };
  return (
    <View class="gap-3">
      <If when={n() > 1}>
        <View role="tablist" class="flex-row flex-wrap">
          <Each of={props.item().questions} key={(x) => x.id}>
            {(x, k) => (
              <View ref={touch(`qtab:${id()}:${k() + 1}`)} role="tab" testID={`qtab:${id()}:${k() + 1}`} accessibilityLabel={x().header || `问题 ${k() + 1}`}
                accessibilityState={{ selected: k() === i() }} onPress={() => s.setCard(id(), { tab: k() })}
                class="justify-center pr-2" style={{ minHeight: 44 }}>
                <View class="h-[34px] flex-row items-center gap-1 rounded-full px-3.5"
                  classList={{ "bg-primary": k() === i(), "bg-fill": k() !== i() }}>
                  <If when={k() !== i() && answered(s, props.item(), x())}>
                    <Icon name="check" size={13} color={token("success-fg")} />
                  </If>
                  <Text class={`text-[15px] ${k() === i() ? "text-primary-foreground" : "text-subtitle"}`}>{x().header || `问题 ${k() + 1}`}</Text>
                </View>
              </View>
            )}
          </Each>
        </View>
      </If>
      <View ref={page.ref} style={page.style} class="gap-2">
        <View class="gap-0.5">
          <If when={props.item().declinable}>
            <Text testID={`qorigin:${id()}`} class="text-[13px] leading-[18px] text-description">{declinableNotes(s, props.item()).origin}</Text>
          </If>
          <If when={questionCaption(q())}>
            {(caption) => <Text class="text-[13px] font-medium text-description">{caption()}</Text>}
          </If>
          <Text class="text-[15px] font-medium leading-[21px] text-title">{q().prompt}</Text>
        </View>
        <View class="gap-2">
          <Each of={q().options} key="index">
            {(o, k) => (
              <Option testID={`option:${id()}:${k() + 1}`} checked={selected(o().label)} multi={q().multiSelect} label={o().label}
                recommended={o().recommended} description={preview() === null ? o().description : undefined}
                onPress={() => pickOption(s, props.item(), k() + 1)} />
            )}
          </Each>
          <If when={q().allowOther}>
            <CardField testID={`other:${id()}`} label="其他回答" placeholder="其他，自己写…" value={other()} onSubmit={submit}
              onChange={(value) => {
                const patch: Record<string, unknown> = { others: { ...others(s, id()), [q().id]: value } };
                if (!q().multiSelect && value.trim()) patch.picks = { ...picks(s, id()), [q().id]: [] };
                s.setCard(id(), patch);
              }} />
            <If when={props.item().declinable}>
              <Text testID={`qwarning:${id()}`} class="text-[13px] leading-[18px] text-description">{declinableNotes(s, props.item()).other}</Text>
            </If>
          </If>
        </View>
        <If when={preview()}>
          {(text) => (
            <View testID={`preview:${id()}`} class="rounded-[10px] bg-fill-weak px-3 py-2.5">
              <Text class="select-text font-mono text-[13px] leading-[18px] text-body">{text()}</Text>
            </View>
          )}
        </If>
      </View>
      <If when={s.card<boolean>(id(), "refused", false)}>
        <Text testID={`qrefused:${id()}`} role="alert" class="text-[13px] leading-[18px] text-danger">{ANSWER_REFUSED}</Text>
      </If>
      <View ref={guard.rowRef} onLayout={guard.onLayout} class="flex-row flex-wrap gap-2">
        <If when={n() > 1 && i() > 0}>
          <CardButton testID={`qprev:${id()}`} label="上一题" variant="plain" onPress={() => s.setCard(id(), { tab: i() - 1 })} />
        </If>
        <If when={!props.onAnswer && props.item().declinable && s.canDeclineQuestion()}>
          <CardButton testID={`decline:${id()}`} label="不回答" variant="plain"
            disabled={guard.locked() || s.card<boolean>(id(), "declining", false)}
            press={guard.press("decline", () => declineQuestion(s, props.item()))} />
        </If>
        <If when={!props.onAnswer && s.canSkipQuestion() && (n() === 1 || last())}>
          <CardButton testID={`skip:${id()}`} label="跳过" variant="plain" disabled={guard.locked()}
            press={guard.press("skip", () => void s.answerQuestion(id(), null))} />
        </If>
        <CardButton testID={`submit:${id()}`} variant="primary" grow disabled={props.disabled || !answered(s, props.item(), q()) || holds()}
          onPress={last() ? undefined : submit}
          press={last() ? guard.press("submit", () => { if (!props.disabled) submitQuestion(s, props.item(), props.onAnswer); }) : undefined}
          label={!last() ? "下一题" : q().multiSelect && count() > 0 ? `确定（${count()} 项）` : "确定"} />
      </View>
    </View>
  );
}

/** What was answered, one line per question. */
function Answered(props: { item: () => QuestionItem }) {
  const value = (q: Question) => {
    const a = props.item().answer?.[q.id];
    return a ? (a.other ?? a.selected.join("、")) : "";
  };
  return (
    <View class="gap-2">
      <Each of={props.item().questions} key={(q) => q.id}>
        {(q) => (
          <View class="gap-1">
            <Text class="text-[13px] leading-[18px] text-subtitle">{q().prompt}</Text>
            <If when={value(q())}>
              {(answer) => (
                <View class="flex-row items-start gap-1.5">
                  <View class="pt-0.5"><Icon name="check" size={14} color={token("success-fg")} /></View>
                  <Text class="min-w-0 flex-1 text-[15px] font-medium leading-5 text-title">{answer()}</Text>
                </View>
              )}
            </If>
          </View>
        )}
      </Each>
      <If when={props.item().resolution}>{(r) => <Caption>{r()}</Caption>}</If>
    </View>
  );
}

export function MobileQuestionCard(props: { item: () => QuestionItem; store: Store; docked?: boolean }) {
  const current = questionInDock(props.store);
  return (
    <If when={props.docked || current() !== props.item().id} else={
      <Text class="truncate text-[13px] text-description">{`提问 · ${props.item().questions[0]?.prompt ?? ""}`}</Text>
    }>
      <QuestionBody item={props.item} store={props.store} />
    </If>
  );
}

function QuestionBody(props: { item: () => QuestionItem; store: Store }) {
  const state = () => props.item().state;
  const status = () => questionStatus(props.store, props.item());
  const where = () => questionWhere(props.store, props.item());
  return (
    <PhoneCard
      testID={`question:${props.item().id}`}
      label={`提问：${status().label}`}
      ring={status().attention ? "info" : "neutral"}
      icon="help"
      title={["提问", where().runtime].filter(Boolean).join(" · ")}
      badge={<CardBadge large text={status().badge.text} tone={status().badge.tone} />}
    >
      <If when={status().attention && !status().textOnly}>
        <MobileWaitingQuestion item={props.item} store={props.store} />
      </If>
      <If when={status().historical || status().textOnly || state() === "unanswered"}>
        <Each of={props.item().questions} key="index">
          {(question) => (
            <View class="gap-1">
              <Text class="text-[15px] leading-[21px] text-title">{question().prompt}</Text>
              <If when={state() === "unanswered"}>
                <Each of={question().options} key="index">
                  {(option) => <Text class="text-[13px] leading-[18px] text-body">{option().label}</Text>}
                </Each>
              </If>
            </View>
          )}
        </Each>
      </If>
      <If when={state() === "unanswered" && !props.store.readOnly() && props.item().note}>
        {(note) => <Caption>{note()}</Caption>}
      </If>
      <If when={state() === "answered"}><Answered item={props.item} /></If>
      <If when={state() === "skipped" || state() === "declined"}>
        <Text class="text-[15px] leading-[21px] text-body">{props.item().note ?? "已跳过"}</Text>
      </If>
    </PhoneCard>
  );
}
