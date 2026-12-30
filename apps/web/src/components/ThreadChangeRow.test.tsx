import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { noticeItem, type ModelCatalog } from "@bosun/client-core";
import { ThreadChangeRow } from "./ThreadChangeRow.tsx";

afterEach(cleanup);

/** How high the wave goes on each side. */
const waves = (root: HTMLElement) =>
  [...root.querySelectorAll("path[d^='M-12']")].map(path => Math.abs(Number(path.getAttribute("d")!.split("c4 ")[1]!.split(" ")[0])) * 0.75);

const at = new Date(2026, 11, 30, 14, 47).getTime();

test("a switch of runtimes names both, the model and the time", () => {
  const item = noticeItem("notice", "s", {
    code: "runtime_switched", runtimeEpoch: 1,
    from: { runtime: "codex", model: "gpt-6.3-astra", effort: "max", mode: "full_access" },
    to: { runtime: "agy", model: "gemini-4-carbon", effort: null, mode: "auto_edit" },
  }, at)!;
  const { container } = render(<ThreadChangeRow item={item} />);
  const card = screen.getByTestId("change:runtime:s");
  expect(card.querySelector("b")!.textContent).toBe("Antigravity");
  expect(card.textContent).toContain("gemini-4-carbon");
  expect(card.textContent).toContain("权限改为自动");
  expect(card.textContent).toContain("14:47");
  expect(container.querySelectorAll(".runtime-logo")).toHaveLength(2);
  // Highest before, and calm after: nobody knows the new level.
  expect(waves(container)).toEqual([5, 1.5]);
  // Read as one sentence.
  expect(container.querySelector(".sr-only")!.textContent).toMatch(/^从 Codex 换到 Antigravity，模型 gemini-4-carbon，从下一条消息接手/);
});

test("a screen reader hears the name of a model that the page shows, and not its ID", () => {
  const catalogs = [{ runtime: "Antigravity", models: [{ id: "gemini-4-carbon", name: "Gemini 4 Carbon" }, { id: "gemini-4-neon", name: "Gemini 4 Neon" }] }] as unknown as ModelCatalog[];
  const switched = noticeItem("notice", "s", {
    code: "runtime_switched", runtimeEpoch: 1, from: { runtime: "codex", model: "gpt-6.3-astra" }, to: { runtime: "agy", model: "gemini-4-carbon" },
  }, at)!;
  const changed = noticeItem("notice", "c", {
    code: "settings_changed", model: "gemini-4-neon", effort: null, fast: false, from: { model: "gemini-4-carbon", effort: null, fast: false }, running: false,
  }, at)!;
  const { container } = render(<><ThreadChangeRow item={switched} catalogs={catalogs} /><ThreadChangeRow item={changed} catalogs={catalogs} /></>);
  const said = [...container.querySelectorAll(".sr-only")].map(text => text.textContent);
  expect(said[0]).toContain("模型 Gemini 4 Carbon，");
  expect(said[1]).toContain("模型从Gemini 4 Carbon改为Gemini 4 Neon");
});

test("settings of the same runtime are one line with the old and the new values", () => {
  const item = noticeItem("notice", "s", {
    code: "settings_changed", model: "sonnet", effort: "high", fast: false, from: { model: "opus", effort: "low", fast: false }, running: false,
  }, at)!;
  const { container } = render(<ThreadChangeRow item={item} />);
  expect([...container.querySelectorAll(".change-divider__old")].map(old => old.textContent)).toEqual(["opus", "低"]);
  expect([...container.querySelectorAll("b")].map(value => value.textContent)).toEqual(["sonnet", "高"]);
  expect(waves(container)).toEqual([1, 3]);
  expect(screen.getByTestId("change:settings:s").textContent).toContain("从下一条消息开始");
});
