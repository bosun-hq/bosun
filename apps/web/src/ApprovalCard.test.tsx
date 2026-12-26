import React from "react";
import { expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ApprovalItem } from "@bosun/client-core";
import { ApprovalCard, type FullAccess } from "./components/cards/ApprovalCard.tsx";
import { QuestionCard } from "./components/cards/QuestionCard.tsx";

const approval = (more: Partial<ApprovalItem> = {}): ApprovalItem => ({
  kind: "approval", id: "ap", requestId: "ap", bindDigest: "b", type: "command", who: "Codex · 工作站", cwd: "web", command: "bun test", reason: "", state: "pending", ts: 1,
  scopes: ["session", "project", "machine"], canStopTurn: true, ...more,
});

it("says exactly what is remembered before it remembers it", () => {
  const onApprove = vi.fn(async () => {});
  render(<ApprovalCard item={approval()} onApprove={onApprove} />);
  fireEvent.click(screen.getByTestId("allow-menu:ap"));
  fireEvent.click(screen.getByTestId("approve-project:ap"));
  expect(onApprove).not.toHaveBeenCalled();
  expect(screen.getByTestId("remember:ap")).toHaveTextContent("将记住这一个精确操作：运行 bun test（目录：web） · 范围：此项目");
  fireEvent.click(screen.getByTestId("remember-confirm:ap"));
  expect(onApprove).toHaveBeenCalledWith("ap", "approve_project", undefined);
});

it("takes a long command only after all of it was shown", () => {
  const command = Array.from({ length: 9 }, (_, n) => `echo ${n}`).join("\n");
  render(<ApprovalCard item={approval({ command })} onApprove={vi.fn()} />);
  expect(screen.getByTestId("command-hidden:ap")).toHaveTextContent("还有 3 行未显示");
  expect(screen.getByTestId("approve-once:ap")).toBeDisabled();
  fireEvent.click(screen.getByTestId("command-toggle:ap"));
  expect(screen.getByTestId("approval-command:ap")).toHaveTextContent("echo 8");
  expect(screen.getByTestId("approve-once:ap")).toBeEnabled();
});

it("stops the turn, and declines from the keyboard only while a decision has the focus", () => {
  const onApprove = vi.fn(() => new Promise<void>(() => {}));
  const { unmount } = render(<ApprovalCard item={approval()} onApprove={onApprove} />);
  fireEvent.keyDown(screen.getByTestId("allow-menu:ap"), { key: "Backspace" });
  expect(onApprove).not.toHaveBeenCalled();
  fireEvent.keyDown(screen.getByTestId("approve-once:ap"), { key: "Backspace" });
  expect(onApprove).toHaveBeenLastCalledWith("ap", "decline", undefined);
  unmount();
  render(<ApprovalCard item={approval()} onApprove={onApprove} />);
  fireEvent.click(screen.getByTestId("stop-turn:ap"));
  expect(onApprove).toHaveBeenLastCalledWith("ap", "cancel", undefined);
});

it("approves with full access only after the machine gave the thread full access", async () => {
  const onApprove = vi.fn(async () => {});
  const access = { machine: "工作站", folder: "/Users/me", turnOn: vi.fn().mockRejectedValueOnce(new Error("机器离线")).mockResolvedValue(undefined) } satisfies FullAccess;
  render(<ApprovalCard item={approval()} fullAccess={access} onApprove={onApprove} />);
  fireEvent.click(screen.getByTestId("allow-menu:ap"));
  fireEvent.click(screen.getByTestId("allow-full-access:ap"));
  expect(screen.getByTestId("full-access-confirm-dialog")).toHaveTextContent("是，放行范围较大");
  fireEvent.click(screen.getByTestId("full-access-confirm-submit"));
  expect(await screen.findByTestId("full-access-confirm-error")).toHaveTextContent("切换权限失败，未批准当前请求：机器离线");
  expect(onApprove).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId("full-access-confirm-submit"));
  await waitFor(() => expect(screen.queryByTestId("full-access-confirm-dialog")).not.toBeInTheDocument());
  expect(onApprove).toHaveBeenCalledWith("ap", "approve_once", undefined);
});

it("shows a decision as one line that opens to who made it and about what", () => {
  const receipt = { decision: "approve_session", by: "iPhone", at: 1, signaturePreview: "" } as const;
  const { rerender } = render(<ApprovalCard item={approval({ state: "approved", receipt })} onApprove={vi.fn()} />);
  expect(screen.getByTestId("approval-receipt:ap")).toHaveTextContent("你批准了运行 bun test（本会话）");
  fireEvent.click(screen.getByRole("button", { expanded: false }));
  expect(screen.getByTestId("approval-details:ap")).toHaveTextContent("由iPhone批准");
  rerender(<ApprovalCard item={approval({ state: "declined", receipt: { ...receipt, decision: "decline", by: "策略" } })} onApprove={vi.fn()} />);
  expect(screen.getByTestId("approval-receipt:ap")).toHaveTextContent("策略拒绝了");
});

it("takes back an approval that the machine remembers, and says when it could not", async () => {
  const onRevoke = vi.fn().mockRejectedValueOnce(new Error("机器离线")).mockResolvedValue(undefined);
  const once = { decision: "approve_once", by: "iPhone", at: 1, signaturePreview: "" } as const;
  const { rerender } = render(<ApprovalCard item={approval({ state: "approved", receipt: once })} onApprove={vi.fn()} onRevoke={onRevoke} />);
  expect(screen.queryByTestId("revoke:ap")).not.toBeInTheDocument();
  rerender(<ApprovalCard item={approval({ state: "approved", receipt: { ...once, rule: "exact_1" } })} onApprove={vi.fn()} onRevoke={onRevoke} />);
  fireEvent.click(screen.getByTestId("revoke:ap"));
  expect(await screen.findByText("没能撤销")).toBeInTheDocument();
  fireEvent.click(screen.getByTestId("revoke:ap"));
  expect(await screen.findByTestId("revoked:ap")).toHaveTextContent("已撤销");
  expect(onRevoke).toHaveBeenLastCalledWith("exact_1");
  expect(screen.queryByTestId("revoke:ap")).not.toBeInTheDocument();
  expect(screen.queryByText("没能撤销")).not.toBeInTheDocument();
});

it("answers several questions one at a time, from the keyboard", () => {
  const onAnswer = vi.fn(async () => {});
  const ask = (id: string, multiSelect: boolean) => ({ id, header: id, prompt: `${id}？`, multiSelect, allowOther: true, options: [{ label: "甲" }, { label: "乙" }] });
  render(<QuestionCard item={{ kind: "question", id: "q", machine: "工作站", runtime: "Codex", questions: [ask("一", false), ask("二", true)], state: "waiting", ts: 1 }} as="dock" keys onAnswer={onAnswer} />);
  const press = (key: string) => fireEvent.keyDown(document.body, { key });
  const head = screen.getByTestId("question-card-head:q");
  expect(head).toHaveTextContent("1 / 2");
  press("Enter");
  expect(head).toHaveTextContent("1 / 2");
  press("2");
  press("Enter");
  expect(head).toHaveTextContent("2 / 2");
  press("1");
  press("2");
  expect(screen.getByTestId("question-submit:q")).toHaveTextContent("确定（2 项）");
  fireEvent.keyDown(screen.getByTestId("question-own:q"), { key: "1" });
  press("Enter");
  expect(onAnswer).toHaveBeenCalledWith("q", { 一: { selected: ["乙"], other: null }, 二: { selected: ["甲", "乙"], other: null } });
});
