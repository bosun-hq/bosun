// The question card (Desktop-Interactions · 提问): Claude AskUserQuestion, Codex requestUserInput
// and ACP elicitation as one card. Single or multi select, a recommended option, a preview beside
// the options, a free-text "other", number keys, several questions, answered and skipped states.
// With several questions the footer is 上一题 / 下一题 as on the board; 跳过 returns on the last one.
import { cleanup, effect, type JSX, keyboardFrame, keymap, Scroll, type ScrollRef, signal, Text, token, View, type ViewRef, windowSize } from "nsh";
import { Input } from "nsh/base";
import type { Question, QuestionAnswer, QuestionItem } from "../../data/types";
import { CardSegments } from "./CardSegments";
import { questionPage } from "./CardMotion";
import { questionInDock } from "./questionFocus";
import type { Store } from "../../store";
import { compositionTracker, imeComposing } from "../ime";
import { decisionGuard } from "../decisionGuard";
import { Badge, Button, Icon, ink, TaskCard, type Tone } from "../kit";
import { Indicator, Kbd, OptionRow, Origin, RawData } from "./parts";
import { cardFocus } from "../waitingWalk";

type Picks = Record<string, string[]>;
type Others = Record<string, string>;

export const picks = (s: Store, id: string) => s.card<Picks>(id, "picks", {});
export const others = (s: Store, id: string) => s.card<Others>(id, "others", {});
export const tab = (s: Store, id: string) => s.card<number>(id, "tab", 0);

/** The press guards of the waiting questions on screen, by item: the global ⏎ of the thread (ThreadView) waits for them too. */
const guards = new Map<string, () => boolean>();
/** No guard registered for a question (its card is not mounted, or was just replaced) means locked: the thread's ⏎ never answers one it cannot see. */
export const questionLocked = (id: string): boolean => { const hold = guards.get(id); return hold ? hold() : true; };

export const answered = (s: Store, item: QuestionItem, q: Question) =>
  (picks(s, item.id)[q.id]?.length ?? 0) > 0 || !!others(s, item.id)[q.id]?.trim();

/** Picks option `n` (1-based) of the current question; `n` one past the options picks "other". */
export function pickOption(s: Store, item: QuestionItem, n: number): void {
  if (s.chatSettingsOpen()) return;
  const q = item.questions[tab(s, item.id)];
  if (!q) return;
  const option = q.options[n - 1];
  if (!option) return;
  const current = picks(s, item.id)[q.id] ?? [];
  const next = q.multiSelect
    ? current.includes(option.label)
      ? current.filter((l) => l !== option.label)
      : [...current, option.label]
    : [option.label];
  const o = others(s, item.id);
  s.setCard(item.id, {
    picks: { ...picks(s, item.id), [q.id]: next },
    // A single-select answer is either an option or "other".
    others: q.multiSelect ? o : { ...o, [q.id]: "" },
  });
}

/** ⏎ / 确定 / 下一题: moves to the next question, or sends the answers of all of them. */
export function submitQuestion(s: Store, item: QuestionItem, submit?: (answer: QuestionAnswer) => void): void {
  if (s.chatSettingsOpen()) return;
  const i = tab(s, item.id);
  const q = item.questions[i];
  if (!q || !answered(s, item, q)) return;
  if (i < item.questions.length - 1) {
    s.setCard(item.id, { tab: i + 1 });
    return;
  }
  if (!item.questions.every((x) => answered(s, item, x))) return;
  const answer: QuestionAnswer = {};
  for (const x of item.questions) {
    const other = others(s, item.id)[x.id]?.trim() || null;
    answer[x.id] = { selected: other && !x.multiSelect ? [] : (picks(s, item.id)[x.id] ?? []), other };
  }
  if (submit) submit(answer);
  else sendAnswer(s, item, answer);
}

function sendAnswer(s: Store, item: QuestionItem, answer: QuestionAnswer): void {
  const kept = { picks: picks(s, item.id), others: others(s, item.id), tab: tab(s, item.id) };
  s.clearCard(item.id);
  const sent = s.answerQuestion(item.id, answer);
  // A card that may be declined stays open when its writer refuses the answer: give the picks back and say so.
  if (!item.declinable) void sent;
  else sent.catch((error: unknown) => {
    if (refusedAnswer(error)) s.setCard(item.id, { ...kept, refused: true });
  });
}

const refusedAnswer = (error: unknown) => (error as { code?: unknown } | null)?.code === "invalid_answer";

/** Signs the decline of a declinable card, once while it is on its way. */
export function declineQuestion(s: Store, item: QuestionItem): void {
  if (s.chatSettingsOpen() || s.card<boolean>(item.id, "declining", false)) return;
  s.setCard(item.id, { declining: true, refused: false });
  s.declineQuestion(item.id).then((sent) => { if (!sent) s.setCard(item.id, { declining: false }); }, (error: unknown) => {
    s.setCard(item.id, { declining: false, refused: refusedAnswer(error) });
  });
}

/** The line above the prompt: its header and whether several options may be picked. Empty when there is neither. */
export const questionCaption = (q: Question) => [q.header, q.multiSelect ? "可多选" : ""].filter(Boolean).join(" · ");

export const ANSWER_REFUSED = "回答不符合这张提问卡的要求，没有发送给智能体。请检查后重试。";

/** What a declinable card says: who is asking, and, under its own input, where an answer goes. */
export function declinableNotes(s: Store, item: QuestionItem) {
  const runtime = questionWhere(s, item).runtime || "智能体";
  return {
    origin: `${runtime} 在本轮提问`,
    other: `回答会保存在线程记录中并发给 ${runtime}，请不要在这里输入密码或密钥。`,
  };
}

/** The preview beside the options: the picked option's, else the recommended one's; null when no option has one. */
export function questionPreview(s: Store, id: string, q: Question): string | null {
  if (!q.options.some((o) => o.preview)) return null;
  const label = (picks(s, id)[q.id] ?? [])[0];
  return q.options.find((o) => o.label === label)?.preview ?? q.options.find((o) => o.recommended)?.preview ?? q.options[0]?.preview ?? "";
}

/** In the dock, only the page scrolls. The card header, tabs, decision
 * guard and footer stay in place when a long option is revealed. */
export function QuestionPage(props: {
  docked?: boolean; phone?: boolean; multiple: boolean; index: number;
  page: ReturnType<typeof questionPage>; children: JSX.Element;
}) {
  let scroll: ScrollRef | undefined;
  const limit = () => {
    const available = windowSize().height - keyboardFrame().height;
    const fixed = props.phone ? 120 : 104;
    const tabs = props.multiple ? (props.phone ? 56 : 40) : 0;
    return Math.max(68, available * 0.46 - fixed - tabs);
  };
  let previous = props.index;
  effect(() => {
    if (previous !== props.index) scroll?.scrollTo({ y: 0, animated: false });
    previous = props.index;
  });
  return (
    <View ref={props.page.ref} style={props.page.style} class="min-w-0 gap-2">
      <If when={props.docked} else={props.children}>
        <Scroll ref={node => { scroll = node ?? undefined; }} testID="question-pages"
          style={{ maxHeight: limit() }} contentClass="gap-2 px-0.5 py-0.5">
          {props.children}
        </Scroll>
      </If>
    </View>
  );
}

export function WaitingQuestion(props: {
  item: () => QuestionItem; store: Store; docked?: boolean; onAnswer?: (answer: QuestionAnswer) => void; disabled?: boolean;
}) {
  const s = props.store;
  const id = () => props.item()?.id ?? "";
  const n = () => props.item().questions.length;
  const i = () => Math.min(tab(s, id()), n() - 1);
  const q = () => props.item().questions[i()]!;
  const page = questionPage(i, () => `${s.loadedId()}:${id()}`);
  const selected = (label: string) => (picks(s, id())[q().id] ?? []).includes(label);
  const preview = () => questionPreview(s, id(), q());
  const other = () => others(s, id())[q().id] ?? "";
  const count = () => (picks(s, id())[q().id] ?? []).length;
  const last = () => i() === n() - 1;
  // The answer is sent by 确定 on the last question and by 跳过: pressed down and released on that button of this question, after the
  // card has settled. 下一题 only turns the page and is never held.
  const guard = decisionGuard({ key: () => `question|${id()}` });
  const holds = () => last() && guard.locked();
  let registered = "";
  effect(() => {
    const mine = id();
    if (registered && registered !== mine && guards.get(registered) === holds) guards.delete(registered);
    guards.set(mine, holds);
    registered = mine;
  });
  // Only this card's own entry goes with it: a successor that registered the same question first keeps its own.
  cleanup(() => { if (registered && guards.get(registered) === holds) guards.delete(registered); });
  const submit = () => { if (!props.disabled && !holds()) submitQuestion(s, props.item(), props.onAnswer); };

  const composition = compositionTracker();
  const rows = new Map<number, ViewRef>();
  let activeIndex = -1;
  let current = "";
  effect(() => {
    const identity = `${id()}:${i()}:${q().id}`;
    if (current !== identity) activeIndex = -1;
    current = identity;
  });
  const choose = (index: number) => {
    activeIndex = index;
    pickOption(s, props.item(), index + 1);
  };
  const choicesFocused = signal(false);
  const blocked = () => imeComposing() || props.disabled || s.searchOpen() || s.findOpen() ||
    s.approvalReviewOpen() || s.chatSettingsOpen();
  const move = (key: string) => {
    if (blocked() || (key !== "ArrowUp" && key !== "ArrowDown")) return;
    const count = q().options.length;
    if (!count) return;
    const next = key === "ArrowDown" ? (activeIndex + 1) % count : (activeIndex < 1 ? count - 1 : activeIndex - 1);
    choose(next);
    rows.get(next)?.reveal({ animated: false });
  };
  // A focused group uses NSH's shortcut path. Child rows instead bubble
  // hardware key events to the group, so the same key never picks twice.
  effect(() => {
    if (!choicesFocused() || blocked()) return;
    return keymap.bind({ down: () => move("ArrowDown"), up: () => move("ArrowUp") },
      { when: "notEditing", forFocus: true, repeat: false });
  });
  const options = () => (
    <View class="gap-1.5">
      <View class="gap-1.5" focusable={q().options.length > 0} testID={`choices:${id()}`}
        focusVisibleStyle={{ outlineWidth: 2, outlineOffset: -1, outlineColor: token("ring") }}
        onFocus={() => choicesFocused.set(true)} onBlur={() => choicesFocused.set(false)}
        captureKeys={["up", "down"]} onKeyDown={event => {
          if (!event.repeat && !choicesFocused()) move(event.key);
        }}>
      <Each of={q().options} key="index">
        {(o, k) => (
          <OptionRow
            testID={`option:${id()}:${k() + 1}`}
            checked={selected(o().label)}
            multi={q().multiSelect}
            label={o().label}
            recommended={o().recommended}
            description={preview() === null ? o().description : undefined}
            hint={String(k() + 1)}
            rowRef={node => { if (node) rows.set(k(), node); else rows.delete(k()); }}
            onPress={() => choose(k())}
          />
        )}
      </Each>
      </View>
      <If when={q().allowOther}>
        <View class="flex-row items-center gap-2.5 rounded-xl border-2 border-transparent bg-fill-weak px-3 py-2">
          <Indicator checked={!!other().trim()} multi={q().multiSelect} />
          <Input
            testID={`other:${id()}`}
            accessibilityLabel="其他回答"
            placeholder="其他，自己写…"
            value={other()}
            onChange={({ value }) => {
              const patch: Record<string, unknown> = { others: { ...others(s, id()), [q().id]: value } };
              if (!q().multiSelect && value.trim()) patch.picks = { ...picks(s, id()), [q().id]: [] };
              s.setCard(id(), patch);
            }}
            onCompositionChange={({ composing }) => composition(composing)}
            onBlur={() => composition(false)}
            onSubmit={() => { if (!imeComposing()) submit(); }}
            class="flex-1 text-sm text-body placeholder:text-helper"
          />
          <Kbd>{String(q().options.length + 1)}</Kbd>
        </View>
        <If when={props.item().declinable}>
          <Text testID={`qwarning:${id()}`} class="text-xs text-description">{declinableNotes(s, props.item()).other}</Text>
        </If>
      </If>
    </View>
  );

  return (
    <>
      <If when={n() > 1}>
        <CardSegments tabs items={props.item().questions} label={(x, k) => x.header || `问题 ${k + 1}`}
          id={(_, k) => `qtab:${id()}:${k + 1}`} selected={(_, k) => k === i()}
          done={x => answered(s, props.item(), x)} select={(_, k) => s.setCard(id(), { tab: k })} />
      </If>
      <QuestionPage page={page} docked={props.docked} multiple={n() > 1} index={i()}>
        <View class="gap-0.5">
          <If when={props.item().declinable}>
            <Text testID={`qorigin:${id()}`} class="text-xs text-description">{declinableNotes(s, props.item()).origin}</Text>
          </If>
          <If when={questionCaption(q())}>
            {(caption) => <Text class="text-xs font-medium text-description">{caption()}</Text>}
          </If>
          <Text class="text-sm font-medium text-title">{q().prompt}</Text>
        </View>
        <If when={preview() !== null} else={options()}>
          <View class="flex-row items-start gap-3">
            <View class="flex-1">{options()}</View>
            <View testID={`preview:${id()}`} class="flex-[1.2] rounded-[10px] bg-fill-weak px-3 py-2.5">
              <Text class="select-text font-mono text-xs leading-[19px] text-body">{preview() ?? ""}</Text>
            </View>
          </View>
        </If>
      </QuestionPage>
      <If when={s.card<boolean>(id(), "refused", false)}>
        <Text testID={`qrefused:${id()}`} role="alert" class="text-xs text-danger">{ANSWER_REFUSED}</Text>
      </If>
      <View ref={guard.rowRef} onLayout={guard.onLayout} class="flex-row flex-wrap items-center gap-2">
        <If when={n() > 1 && i() > 0}>
          <Button testID={`qprev:${id()}`} label="上一题" variant="tertiary" onPress={() => s.setCard(id(), { tab: i() - 1 })} />
        </If>
        <View class="flex-1" />
        <If when={n() === 1 && !props.onAnswer}>
          <Text class="text-xs text-description">数字键选择 · ↵ 提交</Text>
        </If>
        <If when={!props.onAnswer && props.item().declinable && s.canDeclineQuestion()}>
          <Button testID={`decline:${id()}`} label="不回答" variant="tertiary"
            disabled={guard.locked() || s.card<boolean>(id(), "declining", false)}
            press={guard.press("decline", () => declineQuestion(s, props.item()))} />
        </If>
        <If when={!props.onAnswer && s.canSkipQuestion() && (n() === 1 || last())}>
          <Button testID={`skip:${id()}`} label="跳过" variant="tertiary" disabled={guard.locked()}
            press={guard.press("skip", () => void s.answerQuestion(id(), null))} />
        </If>
        <Button
          testID={`submit:${id()}`}
          label={!last() ? "下一题" : q().multiSelect && count() > 0 ? `确定（${count()} 项）` : "确定"}
          variant="primary"
          disabled={props.disabled || !answered(s, props.item(), q()) || holds()}
          onPress={last() ? undefined : submit}
          press={last() ? guard.press("submit", () => { if (!props.disabled) submitQuestion(s, props.item(), props.onAnswer); }) : undefined}
        />
      </View>
    </>
  );
}

function Answered(props: { item: () => QuestionItem; store: Store }) {
  const value = (q: Question) => {
    const a = props.item().answer?.[q.id];
    return a ? (a.other ?? a.selected.join("、")) : "";
  };
  return (
    <View class="gap-1.5">
      <Each of={props.item().questions} key={(q) => q.id}>
        {(q) => (
          <View class="gap-1">
            <Text class="text-[13px] text-subtitle">{q().prompt}</Text>
            <If when={value(q())}>
              {(answer) => (
                <View class="flex-row items-center gap-1.5">
                  <Icon name="check" size={14} color={ink.successFg} />
                  <Text class="text-sm font-medium text-title">{answer()}</Text>
                  <If when={props.item().resolution}>{(r) => <Text class="text-xs text-description">{`· ${r()}`}</Text>}</If>
                </View>
              )}
            </If>
          </View>
        )}
      </Each>
      <RawData store={props.store} itemId={props.item().id} raw={props.item().raw} />
    </View>
  );
}

/** What a question card says about its state, apart from its layout (the iPhone card reads it too). */
export function questionStatus(store: Store, item: QuestionItem) {
  const state = item.state;
  const historical = state === "waiting" && store.questionReadOnly();
  // A record that lists no options and no free-text answer is just the question: answered in the composer.
  const textOnly = state === "waiting" && !historical && item.questions.every(q => !q.options.length && !q.allowOther);
  const label = historical ? "历史提问" : textOnly ? "等你回复" : state === "answered" ? "已回答"
    : state === "unanswered" ? "未记录回答" : state === "skipped" ? "已跳过" : state === "declined" ? "不回答" : "等你选择";
  const n = item.questions.length;
  /** The badge: "2 / 3" while several questions wait, else the label. */
  const badge: { text: string; tone: Tone } = historical ? { text: label, tone: "muted" }
    : state === "answered" ? { text: label, tone: "success" }
    : state !== "waiting" ? { text: label, tone: "neutral" }
    : { text: !textOnly && n > 1 ? `${tab(store, item.id) + 1} / ${n}` : label, tone: "info" };
  return { historical, textOnly, label, badge, attention: state === "waiting" && !historical };
}

/** A live record does not name the machine (it is the thread's) or the runtime (the one in force where the question began). */
export function questionWhere(store: Store, item: QuestionItem) {
  const location = store.summary()?.location;
  return {
    machine: item.machine || (location && store.machine(location.machineId)?.name) || "",
    runtime: item.runtime || store.runLabelOf(item.id).runtime || "",
  };
}

export function QuestionCard(props: { item: () => QuestionItem; store: Store; docked?: boolean }) {
  const current = questionInDock(props.store);
  return (
    <If when={props.docked || current() !== props.item().id} else={
      <Text class="truncate text-[13px] text-description">{`提问 · ${props.item().questions[0]?.prompt ?? ""}`}</Text>
    }>
      <QuestionBody item={props.item} store={props.store} docked={props.docked} />
    </If>
  );
}

function QuestionBody(props: { item: () => QuestionItem; store: Store; docked?: boolean }) {
  const state = () => props.item().state;
  const status = () => questionStatus(props.store, props.item());
  const historical = () => status().historical;
  const textOnly = () => status().textOnly;
  const statusLabel = () => status().label;
  const where = () => questionWhere(props.store, props.item());
  const badge = () => <Badge text={status().badge.text} tone={status().badge.tone} />;
  return (
    <TaskCard
      testID={`question:${props.item().id}`}
      focusRequest={state() === "waiting" && !historical() ? cardFocus(props.store, () => props.item().id) : undefined}
      label={`提问：${statusLabel()}`}
      ring={state() === "waiting" && !historical() ? "info" : "neutral"}
      icon="help"
      header={<Origin what="提问" machine={where().machine} runtime={where().runtime} />}
      badge={badge()}
    >
      <If when={state() === "waiting" && !historical() && !textOnly()}>
        <WaitingQuestion item={props.item} store={props.store} docked={props.docked} />
      </If>
      <If when={historical() || textOnly() || state() === "unanswered"}>
        <Each of={props.item().questions} key="index">
          {(question) => (
            <View class="gap-1">
              <Text class="text-[13px] text-subtitle">{question().prompt}</Text>
              <If when={state() === "unanswered"}>
                <Each of={question().options} key="index">
                  {(option) => <Text class="text-[13px] text-body">{option().label}</Text>}
                </Each>
              </If>
            </View>
          )}
        </Each>
      </If>
      <If when={state() === "unanswered" && !props.store.readOnly() && props.item().note}>
        {(note) => <Text class="text-xs text-description">{note()}</Text>}
      </If>
      <If when={state() === "answered"}>
        <Answered item={props.item} store={props.store} />
      </If>
      <If when={state() === "skipped" || state() === "declined"}>
        <Text class="text-[13px] leading-5 text-body">{props.item().note ?? "已跳过"}</Text>
      </If>
    </TaskCard>
  );
}
