import { describe, expect, test } from "bun:test";
import type { QuestionItem, QueuedMessage, TimelineItem, UserItem } from "../types.ts";
import { answeredQuestions, answeredText, followUpReply, readQuestionReply, readSubtaskResult, repliesOf, settleFollowUps, withoutRepeatedQuestions } from "./thread-messages.ts";

const option = (label: string) => ({ label });
const question = (over: Partial<QuestionItem> = {}): QuestionItem => ({
  kind: "question",
  id: "q",
  machine: "box",
  runtime: "Codex",
  followUp: true,
  state: "answered",
  ts: 10,
  questions: [{ id: "q1", header: "", prompt: "用哪种颜色？", options: [option("蓝"), option("蓝绿")], multiSelect: false, allowOther: true }],
  ...over,
});
const user = (md: string, over = {}): TimelineItem => ({ kind: "user", id: `u_${md}`, md, ts: 20, ...over });
const said = (md: string): TimelineItem => ({ kind: "assistant", id: `a_${md}`, md, ts: 9, streaming: false });

describe("follow-up questions", () => {
  test("stay open until the person's next message, which answers all of them", () => {
    const card = question();
    settleFollowUps([user("开始"), card, said("我先继续")], []);
    expect(card.state).toBe("waiting");
    settleFollowUps([card, user("done", { subtaskResult: { taskId: "tsk_1", failed: false } })], []);
    expect(card.state).toBe("waiting");
    settleFollowUps([card], [{ id: "q", text: "蓝", createdAt: 11 } as QueuedMessage]);
    expect(card.state).toBe("answered");
    settleFollowUps([card, user("蓝")], []);
    expect(card.state).toBe("answered");
  });

  test("count as answered while the reply waits for an offline machine, unless it failed", () => {
    const card = question();
    const reply = { id: "w", text: "蓝", files: 0, sentAt: 11 };
    settleFollowUps([card], [], [{ ...reply, failed: true }]);
    expect(card.state).toBe("waiting");
    settleFollowUps([card], [], [reply]);
    expect(card.state).toBe("answered");
  });

  test("leave questions that the agent waits for, and skipped ones, alone", () => {
    const { followUp: _, ...rest } = question();
    const waited = rest as QuestionItem;
    const skipped = question({ state: "skipped" });
    settleFollowUps([waited, skipped], []);
    expect([waited.state, skipped.state]).toEqual(["answered", "skipped"]);
  });

  test("are answered with the option itself, or with every question named when there are several", () => {
    const one = question();
    expect(followUpReply(one, { q1: { selected: ["蓝"], other: " 深一点 " } })).toBe("蓝，深一点");
    const two = question({ questions: [...one.questions, { ...one.questions[0]!, id: "q2", prompt: "多大？" }] });
    expect(followUpReply(two, { q1: { selected: ["蓝"], other: null }, q2: { selected: [], other: "中号" } })).toBe(
      "用哪种颜色？\n蓝\n\n多大？\n中号",
    );
  });

  test("hide the message that only repeats them", () => {
    const card = question();
    for (const repeated of ["用哪种颜色？", "用哪种颜色？\n\n1. 蓝\n2. 蓝绿", "**用哪种颜色？**\n- 蓝绿\n- 蓝"]) {
      expect(withoutRepeatedQuestions([said(repeated), card])).toEqual([card]);
    }
    const more = [said("改好了。用哪种颜色？"), card];
    expect(withoutRepeatedQuestions(more)).toEqual(more);
  });
});

test("only the daemon's own item says whose result a message is", () => {
  expect(readSubtaskResult("itm_task_result_tsk_1.a1", "[result of tsk_1] (failed)\n没有权限")).toEqual({
    md: "没有权限",
    subtaskResult: { taskId: "tsk_1", failed: true },
  });
  expect(readSubtaskResult("itm_task_result_tsk_1.a1", "[result of tsk_1]\n好了").subtaskResult?.failed).toBe(false);
  expect(readSubtaskResult("itm_usr_1", "[result of tsk_1]\n好了")).toEqual({ md: "[result of tsk_1]\n好了" });
});

test("an answered follow-up question shows which options the reply named", () => {
  const ask = (reply: string) => {
    const question = {
      kind: "question", id: "q", machine: "m", runtime: "Codex", state: "waiting", followUp: true, ts: 1,
      questions: [{ id: "q0", prompt: "颜色？", options: [{ label: "蓝" }, { label: "红，亮" }, { label: "绿" }], multiSelect: true }],
    } as QuestionItem;
    settleFollowUps([question, { kind: "user", id: "u", md: reply, ts: 2 } as UserItem], []);
    return [question.state, question.answer?.q0?.selected];
  };
  expect(ask("蓝")).toEqual(["answered", ["蓝"]]);
  expect(ask("红，亮")).toEqual(["answered", ["红，亮"]]);
  expect(ask("蓝，绿")).toEqual(["answered", ["蓝", "绿"]]);
  expect(ask("都不要，换成蓝")).toEqual(["answered", undefined]);
});

describe("a question that its machine ties to the answer", () => {
  const linked = (id: string, over: Partial<QuestionItem> = {}) => question({ id: `request:${id}`, recordId: id, linked: true, ...over });
  const reply = (id: string, label = "蓝") => ({ question: id, questions: [{ id: "q1", header: "", prompt: "用哪种颜色？" }], answer: { q1: { selected: [label], other: null } } });

  test("is not closed by an ordinary message, even one with the words of an option", () => {
    const card = linked("a");
    settleFollowUps([card, user("蓝"), user("顺便看下日志")], [{ createdAt: 30 }], [{ id: "w", text: "蓝", files: 0, sentAt: 31 }]);
    expect(card.state).toBe("waiting");
    expect(card.answer).toBeUndefined();
    expect(repliesOf([card, user("蓝")]).size).toBe(0);
  });

  test("is answered by the message that names it, and the others stay open", () => {
    const [a, b] = [linked("a"), linked("b")];
    const items = [a, b, user("普通消息"), user("蓝", { answers: reply("b") })];
    settleFollowUps(items, []);
    expect([a.state, b.state, b.answeredBy]).toEqual(["waiting", "answered", "u_蓝"]);
    expect(b.answer).toEqual(reply("b").answer);
    expect([...repliesOf(items).keys()]).toEqual(["u_蓝"]);
  });

  test("counts as answered while its answer is queued or on its way, and waits again when that failed", () => {
    const card = linked("a");
    settleFollowUps([card], [{ createdAt: 30, answers: reply("a") }]);
    expect(card.state).toBe("answered");
    const way = { id: "w", text: "蓝", files: 0, sentAt: 31, answers: reply("a") };
    settleFollowUps([card], [], [way]);
    expect(card.state).toBe("answered");
    settleFollowUps([card], [], [{ ...way, failed: true }]);
    expect(card.state).toBe("waiting");
  });
});

test("a message of before the link is an answer only when its text fits one question", () => {
  const card = question();
  settleFollowUps([card, user("先看看日志")], []);
  expect([card.state, card.answeredBy, card.followedBy]).toEqual(["answered", undefined, "u_先看看日志"]);
  const twins = [question({ id: "a" }), question({ id: "b" })];
  settleFollowUps([...twins, user("蓝")], []);
  expect(twins.map(q => q.answeredBy)).toEqual([undefined, undefined]);
  const form = question({ questions: [card.questions[0]!, { ...card.questions[0]!, id: "q2", prompt: "多大？" }] });
  settleFollowUps([form, user("用哪种颜色？\n蓝\n\n多大？\n中号")], []);
  expect(form.answer).toEqual({ q1: { selected: ["蓝"], other: null }, q2: { selected: [], other: "中号" } });
});

test("questions and answers are read from a record and written as text, each answer under its question", () => {
  const raw = {
    question: "itm_1",
    questions: [{ id: "a", header: "", prompt: "颜色？" }, { id: "b", header: "", prompt: "大小？" }],
    answer: { a: { selected: ["蓝"], other: null }, b: { selected: ["大", "中"], other: "都要" } },
  };
  const { answers } = readQuestionReply(raw);
  expect(answers?.question).toBe("itm_1");
  expect(answeredText(answeredQuestions(answers!))).toBe("问题 1：颜色？\n回答：蓝\n\n问题 2：大小？\n回答：大，中，都要");
  expect(answeredText([{ label: "提问", prompt: "颜色？", answer: "" }], "随便")).toBe("提问：颜色？\n回答：随便");
  for (const broken of [undefined, {}, { ...raw, question: 1 }, { ...raw, answer: null }]) expect(readQuestionReply(broken)).toEqual({});
});
