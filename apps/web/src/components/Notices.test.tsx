import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { noticeItem, type NoticeItem } from "@bosun/client-core";
import { Notice } from "./Notices.tsx";

it("names the agent and the machine whose sign-in ran out, and says what to do there", () => {
  const item = { kind: "notice", id: "n", ts: 1, title: "运行时登录验证失败", tone: "danger", body: "请重新登录。", code: "runtime_auth_retry" } as unknown as NoticeItem;
  render(<Notice item={item} working={false} location={{ runtime: "Claude Code", machineName: "书房的 Mac" }} />);
  const card = screen.getByTestId("notice:n");
  expect(card).toHaveTextContent("Claude Code 在 书房的 Mac 上的登录已失效");
  expect(card).toHaveTextContent("/login");
});

it("names them too when a run failed because the agent is signed out", () => {
  const item = noticeItem("error", "n", { class: "runtime_unavailable", message: "Not logged in · Please run /login" }, 1)!;
  const { rerender } = render(<Notice item={item} working={false} location={{ runtime: "Claude Code", machineName: "书房的 Mac" }} />);
  const card = screen.getByTestId("notice:n");
  expect(card).toHaveTextContent("Claude Code 在 书房的 Mac 上的登录已失效");
  expect(card).toHaveTextContent("/login");
  // This run has ended, so nothing is retried, even while the next one runs.
  rerender(<Notice item={item} working location={{ runtime: "Claude Code", machineName: "书房的 Mac" }} />);
  expect(card).not.toHaveTextContent("正在重试");
});
