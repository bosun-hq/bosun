import React from "react";
import { expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { stepListItem } from "@bosun/client-core";
import { StepListCard } from "./components/cards/StepListCard.tsx";

const data = { steps: [{ text: "读代码", status: "completed" }, { text: "改登录", status: "running" }, { text: "测试", status: "pending" }] };

it("shows each step of the agent and how far it is", () => {
  render(<StepListCard item={stepListItem("p", "running", data, 1)!} />);
  expect(screen.getByRole("region", { name: "任务清单，已完成 1 / 3" })).toBeInTheDocument();
  expect(screen.getAllByRole("listitem").map(step => step.dataset.state)).toEqual(["done", "running", "pending"]);
});

it("has nothing to show without steps or a text", () => {
  expect(stepListItem("p", "completed", { steps: [{ text: " " }] }, 1)).toBeNull();
  expect(stepListItem("p", "completed", { text: "先读代码" }, 1)).toMatchObject({ md: "先读代码", active: false });
});
