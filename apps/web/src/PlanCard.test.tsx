import React from "react";
import { expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { PlanReviewItem } from "@bosun/client-core";
import { PlanReviewCard } from "./components/cards/PlanReviewCard.tsx";

const plan: PlanReviewItem = {
  kind: "plan_review", id: "p", machine: "工作站", runtime: "Claude Code", title: "改登录", markdown: "# 改登录\n\n先读 `auth.ts`。\n\n1. 改\n2. 测", steps: ["改", "测"],
  allowedModes: ["approval_required", "auto_edit"], currentMode: "auto_edit", state: "waiting", ts: 1,
};

it("shows the whole plan, and starts it as the agent wrote it", () => {
  const onReview = vi.fn(async () => {});
  render(<PlanReviewCard item={plan} onReview={onReview} />);
  expect(screen.getByTestId("plan-body:p")).toHaveTextContent("先读 auth.ts。");
  fireEvent.click(screen.getByTestId("plan-approve:p"));
  expect(onReview).toHaveBeenCalledWith("p", { start: true, mode: "auto_edit" });
});

it("sends changed steps in the place of the plan", () => {
  const onReview = vi.fn(async () => {});
  render(<PlanReviewCard item={plan} onReview={onReview} />);
  fireEvent.click(screen.getByTestId("plan-edit-toggle:p"));
  fireEvent.change(screen.getByTestId("plan-step-input:1"), { target: { value: "只测登录" } });
  fireEvent.click(screen.getByTestId("plan-approve:p"));
  expect(onReview).toHaveBeenCalledWith("p", { start: true, mode: "auto_edit", steps: ["改", "只测登录"] });
});

it("sends the plan back when the person writes what to change", () => {
  const onReview = vi.fn(async () => {});
  render(<PlanReviewCard item={plan} onReview={onReview} />);
  expect(screen.getByTestId("plan-revise:p")).toBeDisabled();
  fireEvent.change(screen.getByTestId("plan-feedback:p"), { target: { value: "先写测试" } });
  expect(screen.getByTestId("plan-approve:p")).toBeDisabled();
  fireEvent.click(screen.getByTestId("plan-revise:p"));
  expect(onReview).toHaveBeenCalledWith("p", { start: false, feedback: "先写测试" });
});
