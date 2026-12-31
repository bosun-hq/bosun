import React from "react";
import { expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { ThreadPullRequest } from "./components/TaskRow.tsx";

it("shows the pull request of a thread with its checks and a link", () => {
  const url = "https://github.com/acme/app/pull/7";
  render(<ThreadPullRequest pr={{ repo: "acme/app", number: 7, url, title: "Lock rows", state: "checks_failed" }} />);
  expect(screen.getByTestId("thread-pr")).toHaveTextContent("#7检查未通过");
  expect(screen.getByRole("link").title).toContain("Lock rows");
  expect(screen.getByRole("link")).toHaveAttribute("href", url);
});
