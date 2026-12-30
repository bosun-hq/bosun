import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { noticeItem } from "@bosun/client-core";
import { ThreadChangeRow } from "./ThreadChangeRow.tsx";

afterEach(cleanup);

const at = new Date(2026, 11, 30, 14, 47).getTime();

test("a switch of runtimes is a card with both marks, the model and the time", () => {
  const item = noticeItem("notice", "s", {
    code: "runtime_switched", runtimeEpoch: 1,
    from: { runtime: "codex", model: "gpt-6.3-astra", effort: "max", mode: "full_access" },
    to: { runtime: "agy", model: "gemini-4-carbon", effort: null, mode: "auto_edit" },
  }, at)!;
  const { container } = render(<ThreadChangeRow item={item} />);
  const card = screen.getByTestId("change:runtime:s");
  expect(card.textContent).toContain("换到 Antigravity");
  expect(card.textContent).toContain("gemini-4-carbon");
  expect(card.textContent).toContain("权限改为自动");
  expect(card.textContent).toContain("14:47");
  expect(container.querySelectorAll(".runtime-tile")).toHaveLength(2);
  expect(container.querySelector(".change-level")).toBeNull();
  // Read as one sentence.
  expect(container.querySelector(".sr-only")!.textContent).toMatch(/^从 Codex 换到 Antigravity，模型 gemini-4-carbon，从下一条消息接手/);
});

test("settings of the same runtime are one line with the old and the new values", () => {
  const item = noticeItem("notice", "s", {
    code: "settings_changed", model: "sonnet", effort: "high", fast: false, from: { model: "opus", effort: "low", fast: false }, running: false,
  }, at)!;
  const { container } = render(<ThreadChangeRow item={item} />);
  expect([...container.querySelectorAll("s")].map(old => old.textContent)).toEqual(["opus", "低"]);
  expect([...container.querySelectorAll(".change-level")].map(level => level.getAttribute("data-level"))).toEqual(["1", "3"]);
  expect(screen.getByTestId("change:settings:s").textContent).toContain("从下一条消息开始");
});
