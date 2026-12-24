import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ApprovalItem, QuestionItem, SecretItem } from "@bosun/client-core";
import { ApprovalCard, QuestionCard, SecretCard } from "./components/TimelineCards.tsx";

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

describe("Refused card actions", () => {
  it("keeps the typed decline reason and shows why it was refused", async () => {
    const onApprove = vi.fn().mockRejectedValue(new Error("feedback_unsupported"));
    render(<ApprovalCard item={approval} onApprove={onApprove} />);
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    const reason = screen.getByPlaceholderText("可选：说明拒绝原因或替代指令");
    fireEvent.change(reason, { target: { value: "Use trash instead" } });
    fireEvent.click(screen.getByRole("button", { name: "确认拒绝" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("feedback_unsupported");
    expect(onApprove).toHaveBeenCalledWith("apr_1", "decline", "Use trash instead");
    expect(reason).toHaveValue("Use trash instead");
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
    fireEvent.click(screen.getByRole("button", { name: "SQLite" }));
    fireEvent.click(screen.getByRole("button", { name: "提交回答" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(onAnswer.mock.calls).toEqual([
      ["req_1", null],
      ["req_1", { db: { selected: ["SQLite"], other: null } }],
    ]);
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
