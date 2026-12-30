import { expect, it } from "vitest";
import { render, screen } from "@testing-library/react";

import { FileChangesCard } from "./FileChanges.tsx";

it("says that an edit was refused, and counts no lines for it", () => {
  const diff = { path: "src/a.ts", kind: "update" as const, added: 2, removed: 1, lines: [] };
  const card = (status: "declined" | "failed") =>
    <FileChangesCard row={{ kind: "files", id: "f", turn: false, files: [{ id: "f", path: diff.path, kind: diff.kind, status, diff }] }} />;
  const { rerender } = render(card("declined"));
  const row = screen.getByTestId("file-row:f");
  expect(row).toHaveTextContent("修改 a.ts · 已拒绝");
  expect(row).not.toHaveTextContent("+2");
  expect(row.querySelector(".work-state")).toHaveAttribute("data-state", "declined");
  rerender(card("failed"));
  expect(row).toHaveTextContent("修改 a.ts · 失败");
});
