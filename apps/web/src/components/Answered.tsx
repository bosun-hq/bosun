import { useContext, type ReactNode } from "react";
import { answeredQuestions, answeredText, type AnsweredQuestion, type QuestionItem, type QuestionReply } from "@bosun/client-core";
import { matterTitle } from "../state/matters.ts";
import { MatterPlace, useItemPlace } from "./cards/Card.tsx";
import { optionName } from "./cards/QuestionCard.tsx";
import { Clamped } from "./Clamped.tsx";
import { Icon } from "./Icon.tsx";
import { MarkdownBody } from "./MarkdownBody.tsx";

/** What was asked and what the person said, as one message. `md` is the answer where only the text of the message has it. */
export interface Asked { questions: readonly AnsweredQuestion[]; md: string; text: string }

export function askedOf(reply: Pick<QuestionReply, "questions" | "answer">, md = ""): Asked {
  const questions = answeredQuestions(reply);
  const known = questions.some(question => question.answer);
  return { questions, md: known ? "" : md, text: known ? questions.map(q => answeredText([{ ...q, answer: q.answer || "未回答" }])).join("\n\n") : answeredText(questions, md) };
}

export function QaText({ questions, md }: Pick<Asked, "questions" | "md">) {
  const answer = (text: ReactNode) => <div className="qa__answer"><span className="qa__label">回答：</span><div className="qa__said">{text}</div></div>;
  return (
    <div className="qa">
      {questions.map((question, index) => (
        <div key={index} className="qa__pair">
          <Clamped><div className="qa__question"><span className="qa__label">{question.label}：</span><MarkdownBody markdown={question.prompt} size="card" /></div></Clamped>
          {!md && answer(question.answer || "未回答")}
        </div>
      ))}
      {md && answer(<MarkdownBody markdown={md} typed />)}
    </div>
  );
}

/** What can be answered, so that the person knows it before they open it. */
function choicesOf({ questions }: QuestionItem): string {
  const [first] = questions;
  if (questions.length !== 1 || !first) return "";
  return first.options.map(option => optionName(option.label)).join("、");
}

/** The place of a question in the conversation. It leads to where it is answered, or to its answer. */
export function QuestionLine({ item, highlighted, onJump }: { item: QuestionItem; highlighted: boolean; onJump: (itemId: string) => void }) {
  const place = useItemPlace(item.id);
  const { open } = useContext(MatterPlace);
  const waiting = item.state === "waiting";
  const answer = item.answeredBy ?? item.followedBy;
  const inPanel = open && (() => open(item.id));
  const [said, does, act] = waiting ? ["等你回答", "去回答", inPanel] as const
    : item.state === "skipped" ? [item.followUp ? "已忽略" : "已跳过", "查看", inPanel] as const
    : [item.answeredBy || !item.followedBy ? "已回答" : "已回复", answer ? item.answeredBy ? "查看回答" : "查看后续消息" : "查看", answer ? () => onJump(answer) : inPanel] as const;
  const choices = waiting ? choicesOf(item) : "";
  const face = waiting ? (
    <>
      <Icon name="help" size={16} />
      <span className="ask-link__what">
        <strong className="ask-link__title">{matterTitle(item)}</strong>
        <span className="ask-link__state"><b>{said}</b>{choices && <span className="truncate">{choices}</span>}</span>
      </span>
      {act && <span className="card-go">回答<Icon name="chevron-right" size={14} /></span>}
    </>
  ) : (
    <>
      <Icon name={item.state === "skipped" ? "circle-minus" : "check"} size={14} />
      <span className="ask-link__state">{said}</span>
      <span className="ask-link__title">{matterTitle(item)}</span>
      {act && <Icon name="chevron-right" size={14} />}
    </>
  );
  const props = { ...place, className: "ask-link", "data-testid": `question-line:${item.id}`, "data-waiting": waiting || undefined, "data-highlight": highlighted || undefined };
  return act ? <button type="button" {...props} title={does} onClick={act}>{face}</button> : <div {...props}>{face}</div>;
}
