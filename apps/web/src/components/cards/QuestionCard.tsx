import React, { useEffect, useRef, useState } from "react";
import type { QuestionAnswer, QuestionItem, QuestionPrompt } from "@bosun/client-core";
import { Icon } from "../Icon.tsx";
import { ActionButton } from "../kit.tsx";
import { Card, CardError, Choice, errorText, Indicator, Kbd, useSettled, type CardTone } from "./Card.tsx";

/** Such a question lists no options and no field of its own: the next message is the answer. */
const textOnly = (item: QuestionItem) => item.questions.every(q => q.options.length === 0 && !q.allowOther) && !item.followUp;

/** The agent does not wait for a follow-up, and one press can be the whole reply. */
const onePress = (item: QuestionItem) => item.followUp === true && item.questions.length === 1 && !item.questions[0]!.multiSelect;

/** The question that is answered above the message box, not in its place in the conversation. */
export const docksQuestion = (item: QuestionItem) => item.state === "waiting" && !item.followUp && !textOnly(item);

export interface QuestionCardProps {
  item: QuestionItem;
  highlighted?: boolean;
  onAnswer: (itemId: string, answer: QuestionAnswer | null) => Promise<void>;
  /** Where the card is drawn: `line` marks its place while it is answered above the message box. */
  as?: "card" | "dock" | "line";
  /** The number keys, the arrows and Enter answer it, except while the person types. */
  keys?: boolean;
}

export function QuestionCard({ item, highlighted, onAnswer, as = "card", keys = false }: QuestionCardProps) {
  const [at, setAt] = useState(0);
  if (as === "line") {
    return <p id={`timeline-item-${item.id}`} className="ask-line truncate" data-testid={`question-line:${item.id}`}>提问 · {item.questions[0]?.prompt}</p>;
  }
  const waiting = item.state === "waiting";
  const total = item.questions.length;
  const badge: { text: string; tone: CardTone } = item.state === "answered" ? { text: "已回答", tone: "success" }
    : item.state === "skipped" ? { text: "已跳过", tone: "neutral" }
    : textOnly(item) ? { text: "等你回复", tone: "info" }
    : { text: total > 1 ? `${Math.min(at, total - 1) + 1} / ${total}` : "等你选择", tone: "info" };
  return (
    <Card
      id={as === "dock" ? undefined : item.id} testId={`question-card:${item.id}`} label={`提问：${badge.text}`} ring={waiting ? "info" : "neutral"} icon="help"
      origin={{ what: "提问", machine: item.machine, runtime: item.runtime }} badge={badge} highlighted={highlighted}
    >
      {waiting && !textOnly(item)
        ? <WaitingQuestion key={item.requestId ?? item.id} item={item} at={Math.min(at, total - 1)} onMove={setAt} onAnswer={onAnswer} keys={keys} />
        : item.questions.map(question => <Answered key={question.id} question={question} item={item} />)}
    </Card>
  );
}

function Answered({ question, item }: { question: QuestionPrompt; item: QuestionItem }) {
  const given = item.answer?.[question.id];
  const answer = [...(given?.selected ?? []), given?.other].filter(Boolean).join("、");
  return (
    <div className="ask-question">
      <p>{question.prompt}</p>
      {answer && <p className="ask-answer"><Icon name="check" size={14} />{answer}</p>}
      {item.resolution && item.resolution !== answer && <p className="ask__small">{item.resolution}</p>}
    </div>
  );
}

const editable = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || target.closest("input, textarea, select") !== null);

function WaitingQuestion({ item, at, onMove, onAnswer, keys }: {
  item: QuestionItem;
  at: number;
  onMove: (at: number) => void;
  onAnswer: QuestionCardProps["onAnswer"];
  keys: boolean;
}) {
  const { id, questions } = item;
  const [picks, setPicks] = useState<Record<string, string[]>>({});
  const [own, setOwn] = useState<Record<string, string>>({});
  const [sending, setSending] = useState<"answer" | "skip">();
  const inFlight = useRef(false);
  const [error, setError] = useState<string>();
  const page = useRef<HTMLDivElement>(null);
  const settled = useSettled(id);
  const question = questions[at]!;
  const last = at === questions.length - 1;
  const instant = onePress(item);
  const written = (q: QuestionPrompt) => (own[q.id] ?? "").trim();
  const picked = (q: QuestionPrompt) => picks[q.id] ?? [];
  const answered = (q: QuestionPrompt) => picked(q).length > 0 || written(q) !== "";

  useEffect(() => { if (page.current) page.current.scrollTop = 0; }, [at]);

  const send = async (answer: QuestionAnswer | null) => {
    if (inFlight.current || !settled) return;
    inFlight.current = true;
    setSending(answer ? "answer" : "skip");
    setError(undefined);
    try {
      await onAnswer(id, answer);
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      inFlight.current = false;
      setSending(undefined);
    }
  };

  const pick = (label: string) => {
    if (instant) return send({ [question.id]: { selected: [label], other: null } });
    const now = picked(question);
    setPicks({ ...picks, [question.id]: !question.multiSelect ? [label] : now.includes(label) ? now.filter(one => one !== label) : [...now, label] });
    // An answer to a question that takes one option is that option or the person's own words.
    if (!question.multiSelect) setOwn({ ...own, [question.id]: "" });
  };

  const write = (text: string) => {
    setOwn({ ...own, [question.id]: text });
    if (!question.multiSelect && text.trim()) setPicks({ ...picks, [question.id]: [] });
  };

  const next = () => {
    if (!answered(question)) return;
    if (!last) return onMove(at + 1);
    const open = questions.findIndex(q => !answered(q));
    if (open >= 0) return onMove(open);
    return send(Object.fromEntries(questions.map(q => [q.id, { selected: picked(q), other: written(q) || null }])));
  };

  const onKey = (event: globalThis.KeyboardEvent) => {
    if (event.defaultPrevented || event.repeat || event.isComposing || event.metaKey || event.ctrlKey || event.altKey || editable(event.target)) return;
    if (document.querySelector("[role=dialog], [role=menu]")) return;
    const { options } = question;
    // The focus goes along, away from the button that opened this conversation: Enter would press that one.
    const choose = (index: number) => {
      void pick(options[index]!.label);
      page.current?.querySelectorAll<HTMLElement>("button.ask-option")[index]?.focus();
    };
    const target = event.target instanceof Element ? event.target : null;
    const onButton = target?.closest("button, a, [role=button]");
    const digit = /^[1-9]$/.test(event.key) ? Number(event.key) : 0;
    if (digit > 0 && digit <= options.length) choose(digit - 1);
    else if (digit === options.length + 1 && page.current?.querySelector("input")) page.current.querySelector("input")!.focus();
    else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && options.length > 0 && !question.multiSelect && !instant) {
      const now = options.findIndex(option => picked(question).includes(option.label));
      const to = event.key === "ArrowDown" ? (now + 1) % options.length : now < 1 ? options.length - 1 : now - 1;
      choose(to);
    } else if (event.key === "Enter" && (!onButton || page.current?.contains(onButton)) && answered(question)) void next();
    else return;
    event.preventDefault();
  };
  const latest = useRef(onKey);
  latest.current = onKey;
  useEffect(() => {
    if (!keys) return;
    const listen = (event: globalThis.KeyboardEvent) => latest.current(event);
    window.addEventListener("keydown", listen);
    return () => window.removeEventListener("keydown", listen);
  }, [keys]);

  const caption = [question.header, question.multiSelect ? "可多选" : ""].filter(Boolean).join(" · ");
  const shown = question.options.find(option => picked(question).includes(option.label)) ?? question.options.find(option => option.recommended) ?? question.options[0];
  const preview = question.options.some(option => option.preview) ? shown?.preview ?? "" : undefined;
  const chosen = picked(question).length;

  const options = (
    <div className="ask-options" role={question.multiSelect ? "group" : "radiogroup"} aria-label={question.prompt}>
      {question.options.map((option, index) => {
        const on = picked(question).includes(option.label);
        return (
          <ActionButton
            key={option.label} className="ask-option" role={question.multiSelect ? "checkbox" : "radio"} aria-checked={on} data-testid={`question-option:${id}:${index + 1}`}
            disabled={sending !== undefined || (instant && !settled)} onClick={() => pick(option.label)}
          >
            <Indicator checked={on} multi={question.multiSelect} />
            <span className="ask-option__text">
              <strong>{option.label}{option.recommended && <span className="ask-option__good">推荐</span>}</strong>
              {option.description && preview === undefined && <span>{option.description}</span>}
            </span>
            {keys && <Kbd>{index + 1}</Kbd>}
          </ActionButton>
        );
      })}
      {(question.allowOther || item.followUp) && (
        <label className="ask-option ask-option--own">
          <Indicator checked={written(question) !== ""} multi={question.multiSelect} />
          <input
            aria-label={`${question.prompt} 自己写回答`} data-testid={`question-own:${id}`} placeholder={question.options.length > 0 ? "其他，自己写…" : "写下你的回答"}
            value={own[question.id] ?? ""} onChange={event => write(event.target.value)}
            onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); void next(); } }}
          />
          {keys && <Kbd>{question.options.length + 1}</Kbd>}
        </label>
      )}
    </div>
  );

  return (
    <>
      {questions.length > 1 && (
        <div className="ask-tabs" role="tablist">
          {questions.map((q, index) => (
            <button key={q.id} type="button" role="tab" aria-selected={index === at} data-testid={`question-tab:${id}:${index + 1}`} onClick={() => onMove(index)}>
              {answered(q) && <Icon name="check" size={12} />}
              {q.header || `问题 ${index + 1}`}
            </button>
          ))}
        </div>
      )}
      <div ref={page} className="ask-question">
        <div>
          {caption && <span className="ask__small">{caption}</span>}
          <p className="ask-question__prompt">{question.prompt}</p>
        </div>
        {preview === undefined ? options : <div className="ask-question__both">{options}<div className="ask__code">{preview}</div></div>}
      </div>
      {error && <CardError testId={`question-error:${id}`}>{error}</CardError>}
      <div className="ask__row">
        {at > 0 && <Choice testId={`question-back:${id}`} label="上一题" variant="tertiary" onClick={() => onMove(at - 1)} />}
        <span className="ask__space" />
        {keys && questions.length === 1 && <span className="ask__small">数字键选择 · ↵ 提交</span>}
        {!item.followUp && last && (
          <Choice testId={`question-skip:${id}`} label="跳过" variant="tertiary" busy={sending === "skip"} disabled={!settled || sending !== undefined} onClick={() => send(null)} />
        )}
        {(!instant || question.options.length === 0 || written(question)) && (
          <Choice
            testId={`question-submit:${id}`} label={!last ? "下一题" : question.multiSelect && chosen > 0 ? `确定（${chosen} 项）` : "确定"} variant="primary"
            busy={sending === "answer"} disabled={!answered(question) || sending !== undefined || (last && !settled)} onClick={next}
          />
        )}
      </div>
    </>
  );
}
