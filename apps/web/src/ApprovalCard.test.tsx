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

const lines = (count: number) => Array.from({ length: count }, (_, n) => `echo ${n}`).join("\n");

it.each([
  ["six lines", lines(6), false], ["seven lines", lines(7), true],
  ["480 characters", "x".repeat(480), false], ["481 characters", "x".repeat(481), true],
  ["many long lines", Array.from({ length: 14 }, (_, n) => `${n} `.padEnd(300, "字")).join("\n"), true],
])("shows all of a command of %s from the start, and does not approve it by itself", (_, command, folds) => {
  const onApprove = vi.fn(async () => {});
  render(<ApprovalCard item={approval({ command })} onApprove={onApprove} />);
  expect(screen.getByTestId("approval-command:ap").textContent).toBe(command);
  expect(screen.queryByTestId("command-hidden:ap")).not.toBeInTheDocument();
  expect(screen.queryByTestId("command-toggle:ap") !== null).toBe(folds);
  expect(onApprove).not.toHaveBeenCalled();
  expect(screen.getByTestId("approve-once:ap")).toBeEnabled();
});

it("takes a command that the person folded only after all of it is shown again", () => {
  const onApprove = vi.fn(async () => {});
  const access = { machine: "工作站", folder: "/w", turnOn: vi.fn() } satisfies FullAccess;
  render(<ApprovalCard item={approval({ command: lines(9) })} fullAccess={access} onApprove={onApprove} />);
  fireEvent.click(screen.getByTestId("allow-menu:ap"));
  fireEvent.click(screen.getByTestId("approve-session:ap"));
  fireEvent.click(screen.getByTestId("command-toggle:ap"));
  expect(screen.getByTestId("command-hidden:ap")).toHaveTextContent("还有 3 行未显示");
  for (const button of ["approve-once:ap", "remember-confirm:ap"]) expect(screen.getByTestId(button)).toBeDisabled();
  expect(screen.getByTestId("decline-btn:ap")).toBeEnabled();
  fireEvent.click(screen.getByTestId("command-toggle:ap"));
  expect(screen.getByTestId("approval-command:ap")).toHaveTextContent("echo 8");
  fireEvent.click(screen.getByTestId("approve-once:ap"));
  fireEvent.click(screen.getByTestId("approve-once:ap"));
  expect(onApprove).toHaveBeenCalledTimes(1);
});

it("gives no full access for a command that is folded", () => {
  const access = { machine: "工作站", folder: "/w", turnOn: vi.fn() } satisfies FullAccess;
  render(<ApprovalCard item={approval({ command: lines(9) })} fullAccess={access} onApprove={vi.fn()} />);
  fireEvent.click(screen.getByTestId("command-toggle:ap"));
  fireEvent.click(screen.getByTestId("allow-menu:ap"));
  expect(screen.getByTestId("allow-full-access:ap")).toHaveTextContent("请先展开并看完整条命令");
  fireEvent.click(screen.getByTestId("allow-full-access:ap"));
  expect(screen.queryByTestId("full-access-confirm-dialog")).not.toBeInTheDocument();
});

it("says above a command why it asks and which files it touches, and copies all of it", async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const effects = { why: "会写到项目以外：~/Desktop/a.png", reads: ["~/.codex/a.png"], writes: ["~/Desktop/a.png", "out/prompt.txt"], deletes: [], more: true };
  const { rerender } = render(<ApprovalCard item={approval({ command: lines(9), effects })} onApprove={vi.fn()} />);
  const said = screen.getByTestId("command-effects:ap");
  expect(said).toHaveTextContent("需要确认：会写到项目以外：~/Desktop/a.png");
  expect(said).toHaveTextContent("读取~/.codex/a.png写入~/Desktop/a.png、out/prompt.txt还会运行其他程序");
  expect(said.compareDocumentPosition(screen.getByTestId("approval-command:ap"))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  fireEvent.click(screen.getByTestId("copy-command:ap"));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith(lines(9)));
  // A machine from before this says nothing about files.
  rerender(<ApprovalCard item={approval()} onApprove={vi.fn()} />);
  expect(screen.queryByTestId("command-effects:ap")).not.toBeInTheDocument();
});

it("names the approval for the conversation by the one operation it covers", () => {
  render(<ApprovalCard item={approval()} onApprove={vi.fn()} />);
  fireEvent.click(screen.getByTestId("allow-menu:ap"));
  expect(screen.getByTestId("approve-session:ap")).toHaveTextContent("本会话记住这条操作");
});

it("stops the turn, and declines from the keyboard only while a decision has the focus", () => {
  const onApprove = vi.fn(() => new Promise<void>(() => {}));
  const { unmount } = render(<ApprovalCard item={approval()} onApprove={onApprove} />);
  fireEvent.keyDown(screen.getByTestId("allow-menu:ap"), { key: "Backspace" });
  expect(onApprove).not.toHaveBeenCalled();
  fireEvent.keyDown(screen.getByTestId("approve-once:ap"), { key: "Backspace" });
  expect(onApprove).toHaveBeenLastCalledWith("ap", "decline", undefined);
  unmount();
  render(<ApprovalCard item={approval({ id: "ap2", requestId: "ap2" })} onApprove={onApprove} />);
  fireEvent.click(screen.getByTestId("stop-turn:ap2"));
  expect(onApprove).toHaveBeenLastCalledWith("ap2", "cancel", undefined);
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
  render(<QuestionCard item={{ kind: "question", id: "q", machine: "工作站", runtime: "Codex", questions: [ask("一", false), ask("二", true)], state: "waiting", ts: 1 }} keys onAnswer={onAnswer} />);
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
  expect(screen.getByTestId("question-submit:q")).toHaveTextContent("回答（2 项）");
  fireEvent.keyDown(screen.getByTestId("question-own:q"), { key: "1" });
  press("Enter");
  expect(onAnswer).toHaveBeenCalledWith("q", { 一: { selected: ["乙"], other: null }, 二: { selected: ["甲", "乙"], other: null } });
});
