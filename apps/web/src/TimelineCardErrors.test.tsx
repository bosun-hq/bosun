import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ApprovalItem, QuestionItem, SecretItem } from "@bosun/client-core";
import { ApprovalCard } from "./components/cards/ApprovalCard.tsx";
import { QuestionCard } from "./components/cards/QuestionCard.tsx";
import { SecretCard } from "./components/cards/SecretCard.tsx";

afterEach(cleanup);

const approval: ApprovalItem = {
  kind: "approval",
  id: "apr_1",
  requestId: "apr_1",
  bindDigest: "bind_1",
  type: "command",
  who: "Codex · Workstation",
  cwd: "bosun",
  command: "rm -rf build",
  reason: "",
  state: "pending",
  ts: 1,
};

const secret: SecretItem = {
  kind: "secret",
  id: "sec_1",
  machine: "Workstation",
  runtime: "Codex",
  label: "API_KEY",
  reason: "",
  consumer: null,
  login: null,
  ttlHours: 2,
  state: "waiting",
  ts: 1,
};

it("says that a request nobody answered was cancelled, not declined", () => {
  render(<ApprovalCard item={{ ...approval, state: "cancelled" }} onApprove={vi.fn()} />);
  render(<SecretCard item={{ ...secret, state: "cancelled" }} onProvide={vi.fn()} onDecline={vi.fn()} />);
  expect(screen.getByTestId("approval-receipt:apr_1")).toHaveTextContent("运行 rm -rf build的请求已取消");
  expect(screen.getByTestId("secret-card-head:sec_1")).toHaveTextContent("已取消");
});

it("shows what a subtask approval starts, and the input of a tool", () => {
  const task = { text: "修好登录\n再跑测试", where: ["工作站", "Codex"] };
  const card = render(<ApprovalCard item={{ ...approval, type: "tool", tasks: [task] }} onApprove={vi.fn()} />);
  expect(screen.getByTestId("approval-task:apr_1:0")).toHaveTextContent("工作站 · Codex修好登录 再跑测试");
  const tool = { server: "github", name: "create_issue", writes: false, args: [["title", "坏了"]] as [string, string][] };
  card.rerender(<ApprovalCard item={{ ...approval, type: "tool", tool }} onApprove={vi.fn()} />);
  expect(screen.getByTestId("approval-card:apr_1")).toHaveTextContent("github · create_issuetitle坏了");
});

it("takes one press of 批准 and shows that it is on its way", async () => {
  let refuse!: (err: Error) => void;
  const onApprove = vi.fn(() => new Promise<never>((_, reject) => (refuse = reject)));
  render(<ApprovalCard item={approval} onApprove={onApprove} />);
  const card = screen.getByTestId("approval-card:apr_1");
  const approve = screen.getByTestId("approve-once:apr_1");
  fireEvent.click(approve);
  fireEvent.click(approve);
  expect(onApprove).toHaveBeenCalledTimes(1);
  expect(card).toHaveTextContent("正在批准…");
  refuse(new Error("机器离线"));
  expect(await screen.findByRole("alert")).toHaveTextContent("机器离线");
  expect(approve).toBeEnabled();
});

describe("Refused card actions", () => {
  it("keeps the typed decline reason and shows why it was refused", async () => {
    const onApprove = vi.fn().mockRejectedValue(new Error("feedback_unsupported"));
    render(<ApprovalCard item={approval} onApprove={onApprove} />);
    const reason = screen.getByTestId("deny-feedback:apr_1");
    fireEvent.change(reason, { target: { value: "Use trash instead" } });
    fireEvent.submit(reason.closest("form")!);
    expect(await screen.findByRole("alert")).toHaveTextContent("feedback_unsupported");
    expect(onApprove).toHaveBeenCalledWith("apr_1", "decline", "Use trash instead");
    expect(reason).toHaveValue("Use trash instead");
  });

  it.each([
    ["the button", () => fireEvent.click(screen.getByTestId("decline-btn:apr_1"))],
    ["the key", () => fireEvent.keyDown(screen.getByTestId("decline-btn:apr_1"), { key: "Escape" })],
  ])("sends the typed reason with %s, too", async (_, press) => {
    const onApprove = vi.fn().mockResolvedValue(undefined);
    render(<ApprovalCard item={approval} onApprove={onApprove} />);
    fireEvent.change(screen.getByTestId("deny-feedback:apr_1"), { target: { value: "先别删" } });
    press();
    await waitFor(() => expect(onApprove).toHaveBeenCalledWith("apr_1", "decline", "先别删"));
  });

  it("shows why skipping a question was refused and lets it be answered", async () => {
    const question: QuestionItem = {
      kind: "question",
      id: "req_1",
      machine: "Workstation",
      runtime: "Codex",
      questions: [
        { id: "db", header: "DB", prompt: "Database?", multiSelect: false, allowOther: false, options: [{ label: "SQLite" }] },
      ],
      state: "waiting",
      ts: 1,
    };
    const onAnswer = vi.fn().mockRejectedValueOnce(new Error("invalid_answer")).mockResolvedValue(undefined);
    render(<QuestionCard item={question} onAnswer={onAnswer} />);
    fireEvent.click(screen.getByRole("button", { name: "跳过" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("invalid_answer");
    fireEvent.click(screen.getByRole("radio", { name: "SQLite" }));
    fireEvent.click(screen.getByRole("button", { name: "回答" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(onAnswer.mock.calls).toEqual([
      ["req_1", null],
      ["req_1", { db: { selected: ["SQLite"], other: null } }],
    ]);
  });

  it("sends a follow-up question's option with one click, or a written answer", () => {
    const question: QuestionItem = {
      kind: "question",
      id: "q_follow",
      machine: "Workstation",
      runtime: "Codex",
      followUp: true,
      questions: [{ id: "c", header: "", prompt: "用哪种颜色？", multiSelect: false, allowOther: true, options: [{ label: "蓝" }] }],
      state: "waiting",
      ts: 1,
    };
    const onAnswer = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(<QuestionCard item={question} onAnswer={onAnswer} />);
    expect(screen.getByText("用哪种颜色？")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "跳过" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "回答" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: "蓝" }));
    expect(onAnswer).toHaveBeenLastCalledWith("q_follow", { c: { selected: ["蓝"], other: null } });
    rerender(<QuestionCard key="again" item={{ ...question, id: "q_next" }} onAnswer={onAnswer} />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "绿" } });
    fireEvent.click(screen.getByRole("button", { name: "回答" }));
    expect(onAnswer).toHaveBeenLastCalledWith("q_next", { c: { selected: [], other: "绿" } });
  });

  it("shows an answered question with its answer, and one without a known answer only as answered", () => {
    const question: QuestionItem = {
      kind: "question",
      id: "q_done",
      machine: "Workstation",
      runtime: "Codex",
      questions: [{ id: "c", header: "", prompt: "用哪种颜色？", multiSelect: false, allowOther: true, options: [{ label: "蓝", recommended: true }] }],
      state: "answered",
      ts: 1,
    };
    const { rerender } = render(<QuestionCard item={question} onAnswer={vi.fn()} />);
    const card = screen.getByTestId("question-card:q_done");
    expect(card).toHaveTextContent("已回答");
    expect(card).not.toHaveTextContent("蓝");
    rerender(<QuestionCard item={{ ...question, answer: { c: { selected: ["蓝"], other: null } } }} onAnswer={vi.fn()} />);
    expect(card).toHaveTextContent("蓝");
  });

  it("shows why declining a secret was refused", async () => {
    render(
      <SecretCard
        item={secret}
        onProvide={async () => {}}
        onDecline={async () => {
          throw new Error("unsupported_op");
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("unsupported_op");
  });
});
